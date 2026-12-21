// Native miniaudio monitor daemon + transport wiring. Real-time behaviour is
// proven on miniaudio's null device (no speakers); sample-exact behaviour on the
// "offline" device, where the same mixer is pumped deterministically.
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildDaemon, DAEMON_BINARY_NAME } from "./audio/build.ts"
import { MonitorDaemon } from "./audio/monitor.ts"
import { Soundloop } from "./host.ts"
import { detectCompiler, hasCCompiler } from "./plugins/build.ts"
import { NativeTransport, Transport, TICKS_PER_BAR, type Audio } from "./transport.ts"
import { encodeWav } from "./wav.ts"

const SR = 48000
const BPM = 240 // 1 bar = 48000 frames = 1 s
const BAR = 48000
const BARS = 4
const here = dirname(fileURLToPath(import.meta.url))
// bun's expect().rejects does not pump child-process I/O, so await the rejection by hand
const fails = async (p: Promise<unknown>): Promise<Error> => { try { await p } catch (e) { return e as Error } throw new Error("expected rejection") }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const tone = (hz: number, phase: number, frames = BAR * BARS) =>
  Float32Array.from({ length: frames }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / SR + phase))

function strayDaemons(): number {
  const r = process.platform === "win32"
    ? Bun.spawnSync(["tasklist", "/FI", `IMAGENAME eq ${DAEMON_BINARY_NAME}`, "/FO", "CSV", "/NH"], { stdout: "pipe" })
    : Bun.spawnSync(["pgrep", "-x", DAEMON_BINARY_NAME], { stdout: "pipe" })
  return new TextDecoder().decode(r.stdout).split(/\r?\n/).filter((l) => l.includes(DAEMON_BINARY_NAME) || /^\d+$/.test(l.trim())).length
}

const f32 = (path: string): Float32Array => {
  const b = readFileSync(path)
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}

const run = hasCCompiler() ? describe : describe.skip

run("native monitor daemon", () => {
  let dir = ""
  let bin = ""
  let wavA = "", wavB = "", rawC = ""
  const strayBefore = { n: 0 }

  beforeAll(() => {
    strayBefore.n = strayDaemons()
    dir = mkdtempSync(join(tmpdir(), "soundloop-p3-"))
    const a = tone(440, 0), b = tone(660, 1.5)
    wavA = join(dir, "a.wav"); wavB = join(dir, "b.wav"); rawC = join(dir, "c.f32")
    writeFileSync(wavA, encodeWav([a, a], SR, "float32"))
    writeFileSync(wavB, encodeWav([b, b], SR, "float32"))
    const c = new Float32Array(BAR * 2) // raw interleaved float32: constant 0.25 / -0.25
    for (let i = 0; i < BAR; i++) { c[2 * i] = 0.25; c[2 * i + 1] = -0.25 }
    writeFileSync(rawC, new Uint8Array(c.buffer))
  })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  exampleTest("compiles natively with the shared toolchain (MSVC cl.exe on Windows without gcc) and vendors upstream miniaudio", () => {
    const res = buildDaemon()
    bin = res.bin
    expect(existsSync(bin)).toBe(true)
    expect(bin.endsWith(DAEMON_BINARY_NAME)).toBe(true)
    if (process.platform === "win32" && !Bun.which("gcc")) expect(detectCompiler()?.kind).toBe("msvc")
    const header = readFileSync(join(here, "audio", "vendor", "miniaudio.h"), "utf8")
    expect(header).toMatch(/miniaudio - v0\.11\.\d+/)
    expect(header).toContain("MIT-0")
    expect(buildDaemon().skipped).toBe(true) // digest cache hit
  }, 240_000)

  exampleTest("offline device: exact frame progression across play/pause/seek/loop/end, 0 underruns", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline", sampleRate: SR, bufferFrames: 512 })
    try {
      expect(d.status!.bufferFrames).toBeLessThanOrEqual(512)
      await d.call({ cmd: "load", slot: 0, wavPath: wavA, bars: BARS, barFrames: BAR })
      expect((await d.call({ cmd: "play" })).playing).toBe(true)
      expect((await d.call({ cmd: "pump", frames: 1000 })).frame).toBe(1000)
      expect((await d.call({ cmd: "pump", frames: 777 })).frame).toBe(1777)
      const paused = await d.call({ cmd: "pause" })
      expect([paused.frame, paused.playing]).toEqual([1777, false])
      expect((await d.call({ cmd: "pump", frames: 4096 })).frame).toBe(1777) // paused: no progression
      expect((await d.call({ cmd: "seek", frame: 5000 })).frame).toBe(5000)
      await d.call({ cmd: "play" })
      expect((await d.call({ cmd: "pump", frames: 100 })).frame).toBe(5100)

      // loop [1000, 2000): from 1500, 3500 frames = 500 + 3 full laps
      await d.call({ cmd: "pause" })
      await d.call({ cmd: "loop", startFrame: 1000, endFrame: 2000, enabled: true })
      await d.call({ cmd: "seek", frame: 1500 })
      await d.call({ cmd: "play" })
      const looped = await d.call({ cmd: "pump", frames: 3500 })
      expect([looped.frame, looped.loops]).toEqual([1000 + ((3500 - 500) % 1000), 1 + Math.floor((3500 - 500) / 1000)])
      await d.call({ cmd: "pause" })

      // end of stream (no loop): stops exactly at the last frame
      await d.call({ cmd: "loop", startFrame: 0, endFrame: 1, enabled: false })
      await d.call({ cmd: "seek", frame: BAR * BARS - 300 })
      await d.call({ cmd: "play" })
      const end = await d.call({ cmd: "pump", frames: 1000 })
      expect([end.frame, end.playing, end.underruns]).toEqual([BAR * BARS, false, 0])
    } finally { await d.close() }
  }, 60_000)

  exampleTest("offline device: bar-quantized hot-swap is click-free, exact on the boundary and 0-underrun", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline", sampleRate: SR, bufferFrames: 256 })
    const out = join(dir, "swap.f32")
    try {
      await d.call({ cmd: "load", slot: 0, wavPath: wavA, bars: BARS, barFrames: BAR })
      await d.call({ cmd: "load", slot: 1, wavPath: wavB, bars: BARS, barFrames: BAR })
      await d.call({ cmd: "play" })
      await d.call({ cmd: "pump", frames: 10_000 })
      const queued = await d.call({ cmd: "swap", slot: 1, atBar: true })
      expect([queued.swapCount, queued.pendingSlot, queued.activeSlot]).toEqual([0, 1, 0])
      expect((await d.call({ cmd: "load", slot: 1, wavPath: wavB, bars: BARS, barFrames: BAR }).catch((e: Error) => e.message))).toMatch(/slot busy/)
      await d.call({ cmd: "pump", frames: BAR - 10_000, out }) // reaches the bar line, still on A
      const first = f32(out)
      const before = await d.call({ cmd: "status" })
      expect([before.frame, before.swapCount]).toEqual([BAR, 0])
      const crossing = await d.call({ cmd: "pump", frames: 2000, out: join(dir, "swap2.f32") })
      expect([crossing.swapCount, crossing.activeSlot, crossing.underruns]).toEqual([1, 1, 0])
      const second = f32(join(dir, "swap2.f32"))
      const a = tone(440, 0), b = tone(660, 1.5)
      // pre-boundary output is exactly slot A; 128 frames after the line it is exactly slot B
      for (const i of [10_000, 20_001, BAR - 1]) expect(first[2 * (i - 10_000)]).toBeCloseTo(a[i]!, 5) // `first` starts at frame 10000
      for (const i of [200, 1000, 1999]) expect(second[2 * i]).toBeCloseTo(b[BAR + i]!, 4)
      // a hard cut here would jump |B[BAR]-A[BAR-1]| ~ 0.5; the crossfade stays under 0.12
      expect(Math.abs(b[BAR]! - a[BAR - 1]!)).toBeGreaterThan(0.4)
      expect(crossing.maxStep!).toBeLessThan(0.12)
    } finally { await d.close() }
  }, 60_000)

  exampleTest("offline device: gain, mute, raw float32 slots and solo/mute auditioning through NativeTransport", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline", sampleRate: SR, bufferFrames: 512 })
    try {
      await d.call({ cmd: "load", slot: 3, shmPath: rawC, bars: 1, barFrames: BAR })
      expect((await d.call({ cmd: "status" })).activeSlot).toBe(3) // first load activates itself
      await d.call({ cmd: "play" })
      const raw = join(dir, "g.f32")
      await d.call({ cmd: "pump", frames: 4000, out: raw })
      expect([f32(raw)[2 * 3000], f32(raw)[2 * 3000 + 1]]).toEqual([0.25, -0.25])
      await d.call({ cmd: "gain", db: -6.0206 })
      await d.call({ cmd: "pump", frames: 4000, out: raw })
      expect(f32(raw)[2 * 3999]).toBeCloseTo(0.125, 3)
      await d.call({ cmd: "mute", on: true })
      expect((await d.call({ cmd: "pump", frames: 4000, out: raw })).muted).toBe(true)
      expect(Math.max(...f32(raw).slice(2 * 3000).map(Math.abs))).toBeLessThan(1e-3)
      await d.call({ cmd: "mute", on: false })
      await d.call({ cmd: "pump", frames: 4000, out: raw })
      expect(f32(raw)[2 * 3999]).toBeCloseTo(0.125, 3)
    } finally { await d.close() }

    // solo/mute switching: re-rendered material hot-swapped on the bar line
    const renders: { solo: string[]; mute: string[] }[] = []
    const material = (hz: number): Audio => { const x = tone(hz, 0); return [x, x] }
    const nt = await NativeTransport.open({
      bpm: BPM, device: "offline", bin, bufferFrames: 512,
      render: async (tracks) => { renders.push(tracks); return material(tracks.solo.length ? 880 : tracks.mute.length ? 220 : 440) },
    })
    try {
      await nt.hotSwapRevision(material(440), { revision: "r1" })
      await nt.play()
      await nt.daemon.call({ cmd: "pump", frames: 1000 })
      const soloed = await nt.solo(["bass"])
      expect(soloed.solo).toEqual(["bass"])
      expect(soloed.activeRevision).toBe("r1") // still on the old buffer until the bar line
      await nt.daemon.call({ cmd: "pump", frames: BAR })
      let st = await nt.status()
      expect([st.swapCount, st.underruns]).toEqual([1, 0])
      await nt.mute(["drums"]) // solo set stays; mute added
      await nt.solo([])
      await nt.daemon.call({ cmd: "pump", frames: BAR })
      st = await nt.status()
      expect(st.swapCount).toBeGreaterThanOrEqual(2)
      expect(renders).toEqual([{ solo: ["bass"], mute: [] }, { solo: ["bass"], mute: ["drums"] }, { solo: [], mute: ["drums"] }])
    } finally { await nt.close() }
  }, 60_000)

  exampleTest("null device (headless real time): streams at <=512 frames, loops, swaps on the bar, 0 underruns, counter works", async () => {
    const d = await MonitorDaemon.start({ bin, device: "default", forceNull: true, sampleRate: SR, bufferFrames: 256 })
    try {
      expect(d.status!.device.toLowerCase()).toBe("null")
      expect(d.status!.bufferFrames).toBeLessThanOrEqual(512)
      await d.call({ cmd: "load", slot: 0, wavPath: wavA, bars: BARS, barFrames: BAR })
      await d.call({ cmd: "load", slot: 1, wavPath: wavB, bars: BARS, barFrames: BAR })
      await d.call({ cmd: "play" })
      await sleep(400)
      const s1 = await d.call({ cmd: "status" })
      expect(s1.playing).toBe(true)
      expect(s1.frame).toBeGreaterThan(SR * 0.2)
      expect(s1.frame).toBeLessThan(SR * 1.0) // wall-clock paced, not free-running
      const p = await d.call({ cmd: "pause" })
      await sleep(100)
      expect((await d.call({ cmd: "status" })).frame).toBe(p.frame) // frozen after pause
      expect((await d.call({ cmd: "seek", frame: 12_345 })).frame).toBe(12_345)

      // swap on the next bar line (frame 48000), measured against the live clock
      await d.call({ cmd: "play" })
      await d.call({ cmd: "swap", slot: 1, atBar: true })
      let s = await d.call({ cmd: "status" })
      expect(s.swapCount).toBe(0)
      for (let i = 0; i < 200 && s.swapCount === 0; i++) { await sleep(20); s = await d.call({ cmd: "status" }) }
      expect(s.swapCount).toBe(1)
      expect(s.activeSlot).toBe(1)
      expect(s.frame).toBeGreaterThanOrEqual(BAR)
      expect(s.underruns).toBe(0)

      // loop wraps in real time
      await d.call({ cmd: "loop", startFrame: 1000, endFrame: 5000, enabled: true })
      await d.call({ cmd: "seek", frame: 1000 })
      await sleep(400)
      s = await d.call({ cmd: "status" })
      expect(s.loops).toBeGreaterThanOrEqual(1)
      expect(s.frame).toBeGreaterThanOrEqual(1000)
      expect(s.frame).toBeLessThan(5000)
      expect(s.underruns).toBe(0)

      // the counter is live: a 100 ms stall inside one audio period is a deadline miss
      await d.call({ cmd: "stall", us: 100_000 })
      await sleep(300)
      expect((await d.call({ cmd: "status" })).underruns).toBeGreaterThanOrEqual(1)
    } finally { await d.close() }
  }, 60_000)

  exampleTest("protocol errors keep the daemon alive; stdin EOF and quit leave no stray processes", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline" })
    expect((await fails(d.call({ cmd: "nope" }))).message).toMatch(/unknown cmd/)
    expect((await fails(d.call({ cmd: "play" }))).message).toMatch(/no audio loaded/)
    expect((await fails(d.call({ cmd: "seek", frame: -1 }))).message).toMatch(/frame/)
    expect((await fails(d.call({ cmd: "loop", startFrame: 5, endFrame: 5, enabled: true }))).message).toMatch(/startFrame < endFrame/)
    expect((await fails(d.call({ cmd: "load", slot: 0, wavPath: join(dir, "missing.wav"), bars: 1, barFrames: 1 }))).message).toMatch(/cannot read/)
    expect((await fails(d.call({ cmd: "gain", db: 99 }))).message).toMatch(/gain/)
    expect((await d.call({ cmd: "status" })).ok).toBe(true)
    const garbage = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    garbage.stdin.write("{not json\n" + '{"cmd":"status"}\n')
    await garbage.stdin.flush()
    const lines: string[] = []
    const reader = garbage.stdout.getReader()
    while (lines.join("").split("\n").length < 3) lines.push(new TextDecoder().decode((await reader.read()).value))
    expect(lines.join("")).toContain("invalid JSON")
    expect(lines.join("")).toContain("not initialized")
    garbage.stdin.end() // EOF without quit: parent-gone path
    expect(await Promise.race([garbage.exited, sleep(5000).then(() => -1)])).toBe(0)
    await d.close()
    // a daemon killed mid-playback also leaves nothing behind
    const k = await MonitorDaemon.start({ bin, device: "null" })
    await k.call({ cmd: "load", slot: 0, wavPath: wavA, bars: BARS, barFrames: BAR })
    await k.call({ cmd: "play" })
    process.kill(k.pid)
    await k.close()
    await sleep(200)
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 60_000)

  exampleTest("NativeTransport keeps Transport invariants on a real daemon (ticks, loop bars, pause/resume, revisions)", async () => {
    const nt = await NativeTransport.open({ bpm: BPM, device: "offline", bin, bufferFrames: 512 })
    try {
      const x = tone(440, 0)
      await nt.hotSwapRevision([x, x], { revision: "rev-1" })
      let st = await nt.status()
      expect([st.state, st.activeRevision, st.swapCount, st.durationTicks]).toEqual(["stopped", "rev-1", 0, BARS * TICKS_PER_BAR])
      await nt.setLoop(2, 3) // bar 2 .. bar 3 exclusive
      await nt.seek({ tick: TICKS_PER_BAR }) // bar 2 downbeat
      await nt.play()
      await nt.daemon.call({ cmd: "pump", frames: BAR / 2 })
      st = await nt.status()
      expect(st.state).toBe("playing")
      expect(st.frame).toBe(BAR + BAR / 2)
      expect(st.playheadTick).toBe(TICKS_PER_BAR + TICKS_PER_BAR / 2)
      await nt.daemon.call({ cmd: "pump", frames: BAR }) // wraps once inside [bar2, bar3)
      st = await nt.status()
      expect(st.frame).toBe(BAR + BAR / 2)
      expect(st.playheadTick).toBeGreaterThanOrEqual(TICKS_PER_BAR)
      expect(st.playheadTick).toBeLessThan(2 * TICKS_PER_BAR)
      // pause/resume keeps the exact frame (no tick-rounding drift)
      await nt.seek({ frame: 61_237 })
      await nt.pause()
      const paused = await nt.status()
      expect([paused.state, paused.frame]).toEqual(["paused", 61_237])
      await nt.play()
      expect((await nt.daemon.call({ cmd: "status" })).frame).toBe(61_237)
      // new revision queued mid-bar lands on the bar line, not before
      await nt.hotSwapRevision([x, x], { revision: "rev-2" })
      st = await nt.status()
      expect([st.activeRevision, st.pendingRevision]).toEqual(["rev-1", "rev-2"])
      await nt.clearLoop()
      await nt.daemon.call({ cmd: "pump", frames: 2 * BAR })
      st = await nt.status()
      expect([st.activeRevision, st.pendingRevision, st.swapCount, st.underruns]).toEqual(["rev-2", null, 1, 0])
      await nt.stop()
      st = await nt.status()
      expect([st.state, st.playing]).toEqual(["stopped", false])
      expect((await fails(nt.seek({ tick: BARS * TICKS_PER_BAR + 1 }))).name).toBe("RangeError")
      expect((await fails(nt.hotSwapRevision([new Float32Array(3), new Float32Array(2)]))).name).toBe("RangeError")
      expect((await fails(nt.solo(["a"]))).message).toMatch(/render callback/)
    } finally { await nt.close() }
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 60_000)

  exampleTest("host transport.* tools drive the daemon; bounce stays decoupled from audio hardware", async () => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-p3-host-"))
    const sl = new Soundloop(root)
    try {
      const { session } = await sl.call("create", {}) as { session: string }
      expect(await sl.call("transport.status", { session })).toEqual({ open: false })
      const base = (await sl.call("read", { session }) as { revision: string }).revision
      await sl.call("edit", { session, base, requestId: "p3", replace: [
        { kind: "pattern", id: "p", length: 3840, notes: [{ id: "n", at: 0, pitch: 69, velocity: 100, duration: 1920 }] },
        { kind: "track", id: "main", name: "Main", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 2 }] },
      ] })
      expect((await fails(sl.call("transport.play", { session, playing: true }))).message).toMatch(/transport.swap first/)
      const swapped = await sl.call("transport.swap", { session, fromBar: 1, untilBar: 3, device: "offline" }) as { activeRevision: string; device: string; durationTicks: number }
      expect([swapped.device, swapped.durationTicks]).toEqual(["offline", 2 * TICKS_PER_BAR])
      expect(swapped.activeRevision).toBeTruthy()
      await sl.call("transport.loop", { session, startBar: 1, endBar: 2 })
      const sought = await sl.call("transport.seek", { session, bar: 2 }) as { playheadTick: number; loop: { start: number; end: number } }
      expect(sought.playheadTick).toBe(TICKS_PER_BAR)
      expect(sought.loop).toEqual({ start: 0, end: TICKS_PER_BAR })
      expect((await fails(sl.call("transport.seek", { session }))).message).toMatch(/exactly one/)
      const status = await sl.call("transport.status", { session }) as { open: boolean; underruns: number; swapCount: number }
      expect([status.open, status.underruns, status.swapCount]).toEqual([true, 0, 0])
      await sl.call("close", { session })
    } finally { rmSync(root, { recursive: true, force: true }) }
    expect(strayDaemons()).toBe(strayBefore.n)

    // static decoupling: nothing bounce reaches imports the daemon client, transport or live preview
    const seen = new Set<string>()
    const walk = (file: string): void => {
      if (seen.has(file) || !existsSync(file)) return
      seen.add(file)
      for (const m of readFileSync(file, "utf8").matchAll(/from "(\.[^"]+\.ts)"/g)) walk(resolve(dirname(file), m[1]!))
    }
    walk(join(here, "bounce.ts"))
    const reached = [...seen].map((f) => f.slice(here.length + 1).replaceAll("\\", "/"))
    expect(reached).toContain("bounce.ts")
    expect(reached.filter((f) => /^(audio\/|transport\.ts|live\.ts)/.test(f))).toEqual([])
  }, 120_000)
})

describe("Transport.align and state-machine invariants (pure, no daemon)", () => {
  exampleTest("random command/telemetry sequences never leave the playhead outside [0, duration] or break the state set", () => {
    let seed = 12345
    const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n }
    for (let run = 0; run < 200; run++) {
      const t = new Transport()
      const duration = 4 * TICKS_PER_BAR
      t.setDuration(duration)
      for (let step = 0; step < 40; step++) {
        const op = rnd(8)
        if (op === 0) t.play()
        else if (op === 1) t.pause()
        else if (op === 2) t.stop()
        else if (op === 3) t.seek(rnd(duration + 1))
        else if (op === 4) { const s = rnd(duration - 1); t.setLoop(s, s + 1 + rnd(duration - s - 1)) }
        else if (op === 5) t.clearLoop()
        else if (op === 6) t.advance(rnd(2 * TICKS_PER_BAR))
        else t.align(rnd(duration + 1))
        const s = t.status()
        expect(["stopped", "playing", "paused"]).toContain(s.state)
        expect(s.playheadTick).toBeGreaterThanOrEqual(0)
        expect(s.playheadTick).toBeLessThanOrEqual(duration)
        expect(s.pendingCommands).toBeLessThanOrEqual(6)
        if (op === 7 && s.loop === null && s.playheadTick >= duration) expect(s.state).not.toBe("playing")
        t.drain()
      }
    }
  })

  exampleTest("a held revision flushes when the worker playhead crosses a bar line", () => {
    const t = new Transport()
    t.setDuration(8 * TICKS_PER_BAR)
    t.play()
    t.setRevision("r2")
    t.align(100)
    expect(t.status().pendingRevision).toBe("r2")
    t.align(TICKS_PER_BAR + 5)
    expect([t.status().revision, t.status().pendingRevision]).toEqual(["r2", null])
  })
})
