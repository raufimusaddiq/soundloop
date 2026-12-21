// The real-time live monitor block-rendering path.
// The engine (studio/live-monitor.ts) is proven pure-TS: block-streaming
// parity with bounceDetailed, live parameter tweaks on the next block with no
// re-render, deterministic loop wraps and seeks. The daemon protocol
// (stream_open/push/close) and the NativeTransport live wiring run on the real
// miniaudio daemon: sample-exact on the "offline" device, headless real time
// on the null device.
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildDaemon, DAEMON_BINARY_NAME } from "./audio/build.ts"
import { MonitorDaemon } from "./audio/monitor.ts"
import { bounceDetailed } from "./bounce.ts"
import { LiveMonitorEngine } from "./live-monitor.ts"
import { hasCCompiler } from "./plugins/build.ts"
import { NativeTransport, TICKS_PER_BAR } from "./transport.ts"
import type { Score } from "./types.ts"
import { encodeWav } from "./wav.ts"

const SR = 48000
const BPM = 120
const BAR = SR * 2 // one 4/4 bar at 120 bpm = 2 s = 96000 frames
const WINDOW = 2 * BAR // the test monitor window: 2 bars

// A stock synth + bell EQ + DSL tremolo: the in-process graph the live
// renderer streams. The DSL device is an effect (function process entry).
const DSL_FX = [
  "const state = { phase: 0 }",
  "function process(inL, inR, p, s, d, ctx) {",
  "  const lfo = 0.9 + 0.1 * Math.sin(s.phase)",
  "  s.phase = s.phase + 0.05",
  "  return [inL * lfo, inR * lfo]",
  "}",
].join("\n")

function score(withPlugin = false): Score {
  const s: Score = {
    version: 1, bpm: BPM,
    patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, pitch: 69, velocity: 100, duration: 1920 }] }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }],
    devices: [
      { id: "syn", type: "stock.synth", params: { waveform: "sine", cutoffHz: 2000 } },
      { id: "eq", type: "stock.eq", params: { bellGainDb: 0, bellHz: 880, bellQ: 1.4 } },
      { id: "trem", type: "dsl", source: DSL_FX, params: {} },
    ],
    chains: [{ id: "c", owner: "lead", order: ["syn", "eq", "trem"] }],
  }
  if (withPlugin) {
    s.devices!.push({ id: "pl", type: "plugin", plugin: "some.plug", params: {} })
    s.chains![0]!.order.push("pl")
  }
  return s
}

const engineOpts = (): { sampleRate: number; fromFrame: number; untilFrame: number } => ({ sampleRate: SR, fromFrame: 0, untilFrame: WINDOW })

/** Collect every delivered block of a full linear render. */
async function renderAllBlocks(engine: LiveMonitorEngine): Promise<{ frame: number; l: Float32Array; r: Float32Array }[]> {
  const seen: { frame: number; l: Float32Array; r: Float32Array }[] = []
  engine.onBlock((frame, l, r) => seen.push({ frame, l: l.slice(), r: r.slice() }))
  await engine.renderAll()
  return seen
}

const maxStep = (a: Float32Array): number => {
  let m = 0
  for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - a[i - 1]!))
  return m
}

describe("live monitor engine (pure TS, no daemon)", () => {
  exampleTest("block-streaming parity: engine output is bit-identical to bounceDetailed", async () => {
    const s = score()
    const opts = engineOpts()
    const expected = await bounceDetailed(s, opts)
    const engine = LiveMonitorEngine.open(s, opts)
    const seen = await renderAllBlocks(engine)
    expect(engine.ended).toBe(true)
    expect(engine.rerenders).toBe(0)
    expect(engine.renderedBlocks).toBe(expected.plan.blockCount)
    // Contiguous coverage of the tap window, then exact element parity.
    const outL = new Float32Array(expected.channels[0].length)
    const outR = new Float32Array(expected.channels[1].length)
    let covered = 0
    for (const b of seen) {
      expect(b.frame).toBe(engine.firstFrame + covered)
      expect(b.l.length).toBe(b.r.length)
      outL.set(b.l, covered)
      outR.set(b.r, covered)
      covered += b.l.length
    }
    expect(covered).toBe(expected.channels[0].length)
    for (let i = 0; i < covered; i++) {
      expect(outL[i]).toBe(expected.channels[0][i])
      expect(outR[i]).toBe(expected.channels[1][i])
    }
    engine.dispose()
  })

  exampleTest("live tweak lands on the next block, click-free, with zero full re-render", async () => {
    const s = score()
    const opts = engineOpts()
    // Reference: the same score rendered with no tweak.
    const ref = LiveMonitorEngine.open(s, opts)
    const refBlocks = await renderAllBlocks(ref)
    const refRendered = ref.renderedBlocks
    ref.dispose()

    const engine = LiveMonitorEngine.open(s, opts)
    const seen: { frame: number; l: Float32Array }[] = []
    engine.onBlock((frame, l) => seen.push({ frame, l: l.slice() }))
    engine.play()
    const K = 40 // deliveries before the tweak
    for (let i = 0; i < K; i++) expect(await engine.step()).toBe(true)
    expect(engine.setParam("lead", "eq", "bellGainDb", 12)).toBe(true)
    expect(engine.setParam("lead", "syn", "cutoffHz", 9000)).toBe(true)
    expect(engine.setParam("lead", "nope", "bellGainDb", 1)).toBe(false) // unknown device
    let guard = 0
    while (guard++ < 2000 && await engine.step()) { /* to the window end */ }
    expect(engine.ended).toBe(true)

    // Same delivery schedule; the past is untouched (no re-render), the
    // present carries the tweak starting with the very next block.
    expect(seen.length).toBe(refBlocks.length)
    for (let i = 0; i < K; i++) {
      expect(seen[i]!.frame).toBe(refBlocks[i]!.frame)
      for (let j = 0; j < seen[i]!.l.length; j++) expect(seen[i]!.l[j]).toBe(refBlocks[i]!.l[j])
    }
    let differs = false
    for (let i = K; i < seen.length; i++) {
      const a = seen[i]!.l, b = refBlocks[i]!.l
      for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) { differs = true; break }
      if (differs) break
    }
    expect(differs).toBe(true)
    // The first post-tweak block differs from the reference but stays
    // continuous with the last pre-tweak sample: the P0 smoother ramps the
    // change instead of cutting.
    let firstBlockDiffers = false
    const post = seen[K]!.l, refPost = refBlocks[K]!.l
    for (let j = 0; j < post.length; j++) if (post[j] !== refPost[j]) { firstBlockDiffers = true; break }
    expect(firstBlockDiffers).toBe(true)
    const continuity = Math.abs(post[0]! - seen[K - 1]!.l[seen[K - 1]!.l.length - 1]!)
    expect(continuity).toBeLessThan(0.05)
    expect(maxStep(post)).toBeLessThan(8 * maxStep(refPost) + 0.05)
    for (const b of seen) for (let j = 0; j < b.l.length; j++) expect(Number.isFinite(b.l[j])).toBe(true)
    // Zero full re-renders: every block rendered exactly once, in order.
    expect(engine.rerenders).toBe(0)
    expect(engine.renderedBlocks).toBe(refRendered)
    engine.dispose()
  })

  exampleTest("loop wrap and seek are deterministic and glitch-free", async () => {
    const s = score()
    const opts = engineOpts()
    // Unbroken reference: block content keyed by song frame.
    const ref = LiveMonitorEngine.open(s, opts)
    const refBlocks = new Map<number, Float32Array>()
    ref.onBlock((frame, l) => refBlocks.set(frame, l.slice()))
    await ref.renderAll()
    ref.dispose()

    const engine = LiveMonitorEngine.open(s, opts)
    const seq: { frame: number; l: Float32Array }[] = []
    engine.onBlock((frame, l) => seq.push({ frame, l: l.slice() }))
    engine.setLoop(BAR, WINDOW) // second bar, end exclusive
    engine.play()
    let guard = 0
    let wrapAt = -1
    while (guard++ < 1600) {
      const n = seq.length
      const more = await engine.step()
      if (seq.length > n && wrapAt < 0 && seq.length >= 2 && seq[seq.length - 1]!.frame < seq[seq.length - 2]!.frame) wrapAt = seq.length - 2
      if (!more) break
      if (wrapAt >= 0 && seq.length >= wrapAt + 20) break
    }
    expect(wrapAt).toBeGreaterThan(0)
    expect(engine.loops).toBe(1)
    expect(engine.rerenders).toBe(1)
    // The wrap resumes on a block boundary inside the loop region.
    const wrapFrame = seq[wrapAt + 1]!.frame
    expect(wrapFrame).toBeGreaterThanOrEqual(BAR)
    expect(wrapFrame).toBeLessThan(BAR + 256)
    // Monotone within each pass, no NaN anywhere.
    for (let i = 1; i <= wrapAt; i++) expect(seq[i]!.frame).toBeGreaterThan(seq[i - 1]!.frame)
    for (let i = wrapAt + 2; i < seq.length; i++) expect(seq[i]!.frame).toBeGreaterThan(seq[i - 1]!.frame)
    for (const b of seq) for (let j = 0; j < b.l.length; j++) expect(Number.isFinite(b.l[j])).toBe(true)

    // Seek mid-window: with Minor #1 trimming, delivery starts exactly at
    // the seek point (sample-accurate, not block-aligned) and matches the
    // unbroken render bit-for-bit at that offset.
    await engine.seek(150_000)
    expect(await engine.step()).toBe(true)
    const after = seq[seq.length - 1]!
    expect(after.frame).toBe(150_000)
    const refAligned = Math.floor(after.frame / 256) * 256
    const refBlock = refBlocks.get(refAligned)
    expect(refBlock).toBeDefined()
    for (let i = 0; i < after.l.length; i++) expect(after.l[i]).toBe(refBlock![after.frame - refAligned + i])

    // stop() then step() is clean, and dispose is idempotent.
    engine.stop()
    expect(await engine.step()).toBe(false)
    engine.dispose()
    engine.dispose()
    expect(await engine.step()).toBe(false)
  })

  exampleTest("latent graph: firstFrame excludes tapLatency (limiter lookahead)", async () => {
    const s: Score = {
      version: 1, bpm: BPM,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, pitch: 69, velocity: 100, duration: 1920 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }],
      devices: [
        { id: "syn", type: "stock.synth", params: { waveform: "sine", cutoffHz: 2000 } },
        { id: "lim", type: "stock.limiter", params: { lookaheadMs: 4, ceilingDbtp: -1 } },
      ],
      chains: [{ id: "c", owner: "lead", order: ["syn", "lim"] }],
    }
    const opts = { sampleRate: SR, fromFrame: 0, untilFrame: WINDOW }
    const expected = await bounceDetailed(s, opts)
    expect(expected.plan.latencyFrames).toBeGreaterThan(0) // 192 @ 48 kHz
    const engine = LiveMonitorEngine.open(s, opts)
    expect(engine.firstFrame).toBe(0) // was 192 (tapLatency) — B3
    const seen: { frame: number; l: Float32Array }[] = []
    engine.onBlock((frame, l) => seen.push({ frame, l: l.slice() }))
    await engine.renderAll()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[0]!.frame).toBe(0)
    // Full parity with bounceDetailed (latency-aligned window).
    let covered = 0
    for (const b of seen) { expect(b.frame).toBe(covered); covered += b.l.length }
    expect(covered).toBe(expected.channels[0].length)
    // Seek lands at the exact song frame (was off by latency).
    const seq: { frame: number; l: Float32Array }[] = []
    engine.onBlock((frame, l) => seq.push({ frame, l: l.slice() }))
    await engine.seek(20000)
    engine.play()
    expect(await engine.step()).toBe(true)
    const first = seq[seq.length - 1]!
    expect(first.frame).toBeGreaterThanOrEqual(20000)
    expect(first.frame).toBeLessThan(20000 + 256)
    const refSlice = expected.channels[0].subarray(first.frame, first.frame + first.l.length)
    for (let i = 0; i < first.l.length; i++) expect(first.l[i]).toBe(refSlice[i])
    // Loop from 0 must not truncate by the latency.
    engine.setLoop(0, 10000)
    expect(engine.frame).toBeGreaterThanOrEqual(0)
    engine.clearLoop()
    engine.dispose()
  })

  exampleTest("setParam validation: unknown/structural/invalid rejected, never poisons overrides", async () => {
    const engine = LiveMonitorEngine.open(score(), engineOpts())
    engine.play()
    // Before first build: unknown node/device must be false (was true).
    expect(engine.setParam("bogus", "nope", "x", 1)).toBe(false)
    expect(engine.setParam("lead", "nope", "bellGainDb", 1)).toBe(false)
    // Unknown param on a real device: false, and does NOT poison (was: throw now + on every seek).
    expect(engine.setParam("lead", "eq", "bogusParam", 1)).toBe(false)
    // Non-finite / out-of-range: false.
    expect(engine.setParam("lead", "eq", "bellGainDb", Number.NaN)).toBe(false)
    expect(engine.setParam("lead", "eq", "bellGainDb", 999)).toBe(false)
    await engine.step()
    await engine.seek(1000) // must not throw the poisoned bogusParam error
    expect(await engine.step()).toBe(true)
    // Valid tweak still works after the invalid attempts.
    expect(engine.setParam("lead", "eq", "bellGainDb", 6)).toBe(true)
    engine.dispose()
  })

  exampleTest("auto:false structural params rejected (limiter lookaheadMs, eq phaseMode)", async () => {
    const s: Score = {
      version: 1, bpm: BPM,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, pitch: 69, velocity: 100, duration: 1920 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [
        { id: "syn", type: "stock.synth", params: { waveform: "sine" } },
        { id: "eq", type: "stock.eq", params: { bellGainDb: 0 } },
        { id: "lim", type: "stock.limiter", params: { lookaheadMs: 2 } },
      ],
      chains: [{ id: "c", owner: "lead", order: ["syn", "eq", "lim"] }],
    }
    const engine = LiveMonitorEngine.open(s, engineOpts())
    engine.play()
    await engine.step() // build devices
    expect(engine.setParam("lead", "lim", "lookaheadMs", 10)).toBe(false) // structural latency
    expect(engine.setParam("lead", "eq", "phaseMode", 1)).toBe(false) // structural enum (numeric also invalid)
    expect(engine.setParam("lead", "eq", "bellGainDb", 3)).toBe(true)
    engine.dispose()
  })

  exampleTest("automated param: live override sticks (lane events skipped)", async () => {
    const s = score()
    // Automate the EQ bell from -12 to +12 across the window.
    s.automation = [{
      id: "a1", device: "eq", parameter: "bellGainDb", curve: "linear", unit: "dB",
      points: [{ tick: 0, value: -12 }, { tick: 3840, value: 12 }],
    }] as never
    const opts = engineOpts()
    const ref = LiveMonitorEngine.open(s, opts)
    const refBlocks = await renderAllBlocks(ref)
    ref.dispose()
    const engine = LiveMonitorEngine.open(s, opts)
    const seen: { frame: number; l: Float32Array }[] = []
    engine.onBlock((frame, l) => seen.push({ frame, l: l.slice() }))
    engine.play()
    for (let i = 0; i < 40; i++) expect(await engine.step()).toBe(true)
    expect(engine.setParam("lead", "eq", "bellGainDb", -12)).toBe(true)
    let guard = 0
    while (guard++ < 2000 && await engine.step()) { /* drain */ }
    // Post-tweak audio must differ from the automated reference (the lane
    // would otherwise overwrite the tweak on the very next block).
    let differs = false
    for (let i = 40; i < seen.length && i < refBlocks.length; i++) {
      const a = seen[i]!.l, b = refBlocks[i]!.l
      for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) { differs = true; break }
      if (differs) break
    }
    expect(differs).toBe(true)
    engine.dispose()
  })

  exampleTest("plugin graphs fall back to the pre-rendered path", async () => {
    const engine = LiveMonitorEngine.open(score(true), engineOpts())
    expect(engine.live).toBe(false)
    expect(engine.fallback).toBe("plugins")
    expect(engine.plan).toBeNull()
    expect(engine.play()).toBe(false)
    expect(await engine.step()).toBe(false)
    expect(engine.setParam("lead", "eq", "bellGainDb", 6)).toBe(false)
    await engine.seek(1000) // dormant: no-op, no throw
    engine.dispose()
  })

  exampleTest("sustained sink underruns flip the engine to the overrun fallback", async () => {
    const engine = LiveMonitorEngine.open(score(), {
      ...engineOpts(), maxUnderruns: 2,
      sink: { free: () => 4096, push: async () => {}, underruns: () => 1 },
    })
    engine.play()
    for (let i = 0; i < 5; i++) await engine.step()
    expect(engine.fallback).toBe("overrun")
    expect(engine.underruns).toBeGreaterThanOrEqual(3)
    engine.dispose()
  })

  exampleTest("live headroom: the stock+DSL mix renders the window well above real time", async () => {
    const engine = LiveMonitorEngine.open(score(), engineOpts())
    const t0 = performance.now()
    await engine.renderAll()
    const ms = performance.now() - t0
    engine.dispose()
    // WINDOW = 4 s of audio: rendering it in < 1 s means >= 4x real-time
    // headroom, the premise of tweak-without-re-render on typical mixes.
    expect(ms).toBeLessThan(1000)
  }, 60_000)
})

// ---- native daemon: streaming protocol + transport wiring -------------------

const fails = async (p: Promise<unknown>): Promise<Error> => { try { await p } catch (e) { return e as Error } throw new Error("expected rejection") }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const f32 = (path: string): Float32Array => {
  const b = readFileSync(path)
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}
function strayDaemons(): number {
  const r = process.platform === "win32"
    ? Bun.spawnSync(["tasklist", "/FI", `IMAGENAME eq ${DAEMON_BINARY_NAME}`, "/FO", "CSV", "/NH"], { stdout: "pipe" })
    : Bun.spawnSync(["pgrep", "-x", DAEMON_BINARY_NAME], { stdout: "pipe" })
  return new TextDecoder().decode(r.stdout).split(/\r?\n/).filter((l) => l.includes(DAEMON_BINARY_NAME) || /^\d+$/.test(l.trim())).length
}
function interleavedTone(frames: number, hz: number): Float32Array {
  const out = new Float32Array(frames * 2)
  for (let i = 0; i < frames; i++) {
    const v = 0.5 * Math.sin((2 * Math.PI * hz * i) / SR)
    out[2 * i] = v
    out[2 * i + 1] = -v
  }
  return out
}

const run = hasCCompiler() ? describe : describe.skip

run("streaming daemon protocol + NativeTransport live wiring", () => {
  let dir = ""
  let bin = ""
  let wavA = ""
  const strayBefore = { n: 0 }

  beforeAll(() => {
    strayBefore.n = strayDaemons()
    dir = mkdtempSync(join(tmpdir(), "soundloop-p3lm-"))
    bin = buildDaemon().bin
    wavA = join(dir, "a.wav")
    const a = Float32Array.from({ length: SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR))
    writeFileSync(wavA, encodeWav([a, a], SR, "float32"))
  })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  exampleTest("stream_open/push/pump: exact PCM parity, ring-full and underrun reporting, close and slot compatibility", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline", sampleRate: SR, bufferFrames: 256 })
    const pushPath = join(dir, "stream.f32")
    try {
      let st = await d.streamOpen(1024)
      expect(st.stream).toEqual({ on: true, queued: 0, capacity: 1024, underruns: 0, pushed: 0, consumed: 0 })
      // Protocol errors keep the daemon alive.
      expect((await fails(d.streamPush(join(dir, "missing.f32")))).message).toMatch(/cannot read/)
      expect((await fails(d.call({ cmd: "stream_push", path: wavA }))).message).toMatch(/whole interleaved float32/)
      // A stream counts as audio: play without any loaded slot.
      expect((await d.call({ cmd: "play" })).playing).toBe(true)
      const tone = interleavedTone(1024, 440)
      writeFileSync(pushPath, new Uint8Array(tone.buffer))
      st = await d.streamPush(pushPath)
      expect([st.stream.queued, st.stream.pushed]).toEqual([1024, 1024])
      expect((await fails(d.streamPush(pushPath))).message).toMatch(/ring full/)
      // Pump exactly what was pushed: output == input past the 128-frame declick fade-in.
      const out = join(dir, "stream-out.f32")
      st = await d.call({ cmd: "pump", frames: 1024, out })
      const got = f32(out)
      for (let i = 128; i < 1024; i++) {
        expect(got[2 * i]).toBe(tone[2 * i])
        expect(got[2 * i + 1]).toBe(tone[2 * i + 1])
      }
      expect([st.frame, st.stream.consumed, st.stream.underruns]).toEqual([1024, 1024, 0])
      // Pump past the end: the ring runs dry, the playhead stalls, underruns count.
      st = await d.call({ cmd: "pump", frames: 512 })
      expect([st.frame, st.stream.underruns >= 1]).toEqual([1024, true])
      // Close: ring freed and playback ends while no slot is loaded.
      st = await d.streamClose()
      expect([st.stream.on, st.playing]).toEqual([false, false])
      // Re-open with the default capacity, then close again: the slot path is
      // untouched (load/swap backward compatibility on the same daemon).
      st = await d.streamOpen()
      expect(st.stream.capacity).toBe(4096)
      await d.streamClose()
      await d.call({ cmd: "load", slot: 0, wavPath: wavA, bars: 1, barFrames: SR })
      expect((await d.call({ cmd: "play" })).playing).toBe(true)
      expect((await d.call({ cmd: "pump", frames: 100 })).frame).toBe(100)
      // stop() cleanup: close exits the process promptly, no stray daemon.
      const t0 = performance.now()
      await d.close()
      expect(performance.now() - t0).toBeLessThan(2000)
    } finally { await d.close() }
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 60_000)

  exampleTest("mid-push ring wrap-around copies sample-exact (cap=1024, 600+600)", async () => {
    const d = await MonitorDaemon.start({ bin, device: "offline", sampleRate: SR, bufferFrames: 256 })
    const pushPath = join(dir, "wrap.f32")
    try {
      await d.streamOpen(1024)
      await d.call({ cmd: "play" })
      // Advance head/tail mid-ring (600), then push 600 more: the second push
      // wraps at frame 424 of the ring. The old byte-offset bug copied from
      // raw + n1*g_ch (1/4 the byte offset) instead of raw + n1*stride.
      const zeros = new Float32Array(600 * 2)
      writeFileSync(pushPath, new Uint8Array(zeros.buffer))
      await d.streamPush(pushPath)
      await d.call({ cmd: "pump", frames: 600 })
      const ramp = new Float32Array(600 * 2)
      for (let i = 0; i < 600; i++) { ramp[2 * i] = 0.001 * i; ramp[2 * i + 1] = 0.001 * i }
      writeFileSync(pushPath, new Uint8Array(ramp.buffer))
      await d.streamPush(pushPath)
      const out = join(dir, "wrap-out.f32")
      const st = await d.call({ cmd: "pump", frames: 600, out })
      expect(st.stream.consumed).toBe(1200)
      const got = f32(out)
      let mismatches = 0
      for (let i = 0; i < 600; i++) {
        if (got[2 * i] !== ramp[2 * i] || got[2 * i + 1] !== ramp[2 * i + 1]) mismatches++
      }
      expect(mismatches).toBe(0)
      // Non-power-of-two capacity rejected (keeps % cap aligned over 2^32 frames).
      expect((await fails(d.streamOpen(1000))).message).toMatch(/power of two/)
    } finally { await d.close() }
  }, 60_000)

  exampleTest("NativeTransport live mode: streams blocks through the daemon, loops on the bar, stops cleanly", async () => {
    const nt = await NativeTransport.open({
      bpm: BPM, fromBar: 1, device: "offline", bin, bufferFrames: 256,
      live: { score: score(), options: { ...engineOpts(), lookaheadBlocks: 4, maxUnderruns: 1000 } },
    })
    try {
      let st = await nt.status()
      expect(st.mode).toBe("live")
      expect(st.live!.lookaheadBlocks).toBe(4)
      await nt.play()
      // Pump-driven playback: the transport's feed loop refills the daemon's
      // ring as we pump (offline device: the control thread drives periods).
      for (let i = 0; i < 30; i++) {
        await nt.daemon.call({ cmd: "pump", frames: 512 })
        await sleep(5)
      }
      st = await nt.status()
      expect(st.playing).toBe(true)
      expect(st.frame).toBeGreaterThan(0)
      expect(st.live!.renderedBlocks).toBeGreaterThan(0)
      expect(st.mode).toBe("live")
      // Loop bars 1..2: the engine wraps inside the first bar.
      await nt.setLoop(1, 2)
      for (let i = 0; i < 240; i++) {
        await nt.daemon.call({ cmd: "pump", frames: 512 })
        await sleep(5)
        st = await nt.status()
        if (st.live!.loops >= 1) break
      }
      expect(st.live!.loops).toBeGreaterThanOrEqual(1)
      expect(st.playheadTick).toBeLessThan(TICKS_PER_BAR) // wrapped back inside bar 1
      // Seek mid-playback: the engine rewinds (history re-render) and playback
      // resumes at the seek point.
      await nt.seek({ frame: 20_000 })
      for (let i = 0; i < 20; i++) {
        await nt.daemon.call({ cmd: "pump", frames: 512 })
        await sleep(5)
      }
      st = await nt.status()
      expect(st.playing).toBe(true)
      expect(nt.liveEngine!.frame).toBeGreaterThanOrEqual(20_000)
      expect(st.playheadTick).toBeGreaterThanOrEqual(800) // 20000 frames = 800 ticks @120bpm
      // stop(): clean, and the transport stays live for the next play.
      await nt.stop()
      st = await nt.status()
      expect([st.state, st.playing]).toEqual(["stopped", false])
      expect(st.mode).toBe("live")
      // hotSwapRevision takes over: the stream yields and the slot path plays.
      const tone = interleavedTone(WINDOW, 440)
      const swapped = await nt.hotSwapRevision([tone, tone], { revision: "r-live" })
      expect(swapped.mode).toBe("prerendered")
      expect(swapped.activeRevision).toBe("r-live")
      await nt.play()
      await nt.daemon.call({ cmd: "pump", frames: 256 })
      st = await nt.status()
      expect([st.playing, st.frame > 0]).toEqual([true, true])
      expect(st.live!.fallback).toBeNull()
    } finally { await nt.close() }
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 120_000)

  exampleTest("NativeTransport: live seek(frame) + pause keep the engine playhead", async () => {
    const nt = await NativeTransport.open({
      bpm: BPM, fromBar: 1, device: "offline", bin, bufferFrames: 256,
      live: { score: score(), options: { ...engineOpts(), lookaheadBlocks: 4, maxUnderruns: 1000 } },
    })
    try {
      await nt.play()
      for (let i = 0; i < 15; i++) { await nt.daemon.call({ cmd: "pump", frames: 512 }); await sleep(5) }
      // Exact-frame seek in live mode: must go through the engine (no raw
      // daemon seek into the streaming ring) and keep playing.
      await nt.seek({ frame: 48000 })
      for (let i = 0; i < 15; i++) { await nt.daemon.call({ cmd: "pump", frames: 512 }); await sleep(5) }
      let st = await nt.status()
      expect(st.mode).toBe("live")
      expect(st.playing).toBe(true)
      expect(nt.liveEngine!.frame).toBeGreaterThanOrEqual(48000)
      const tickBefore = st.playheadTick
      expect(tickBefore).toBeGreaterThanOrEqual(1920) // 48000 frames = 1920 ticks @120bpm
      // Pause must align to the ENGINE playhead, not snap back to the
      // daemon's stream-relative frame (was: 1966 -> 1920 snap).
      await nt.pause()
      st = await nt.status()
      expect(st.playheadTick).toBeGreaterThanOrEqual(tickBefore - 1)
      expect(st.playing).toBe(false)
    } finally { await nt.close() }
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 120_000)

  exampleTest("a plugin graph keeps the transport on the pre-rendered path", async () => {
    const nt = await NativeTransport.open({
      bpm: BPM, fromBar: 1, device: "offline", bin, bufferFrames: 256,
      live: { score: score(true), options: engineOpts() },
    })
    try {
      const st = await nt.status()
      expect(st.mode).toBe("prerendered")
      expect(st.live!.fallback).toBe("plugins")
      // Without a hot-swapped revision there is no audio: the pre-rendered
      // path reports it exactly like a plain transport.
      expect((await fails(nt.play())).message).toMatch(/no audio loaded/)
    } finally { await nt.close() }
    expect(strayDaemons()).toBe(strayBefore.n)
  }, 60_000)
})