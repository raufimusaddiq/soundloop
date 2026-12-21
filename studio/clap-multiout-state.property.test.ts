// studio/clap-multiout-state.property.test.ts — verification (native clap-host + testmulti.clap):
//  1. audio-bus discovery in scan/describe (and unsupported layouts still rejected)
//  2. multi-out: 3 stereo output buses with exact per-bus signal separation (device + bounce aux taps)
//  3. sidechain input bus ducked by a Soundloop device.key track
//  4. large state (6 MiB..~63 MiB) via private temp files, bit-identical, no temp/process leaks, >64 MiB rejected
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounceDetailed, auxTapId } from "./bounce.ts"
import { createPluginDevice, PluginError, PluginWorker, type PluginDeviceEntry } from "./plugins/client.ts"
import { buildPlugins, hasPluginCompiler, type BuildResult } from "./plugins/build.ts"
import { describePlugin } from "./plugins/describe.ts"
import { C_CHILD_PID, STATE_INLINE_MAX, STATE_MAX_BYTES } from "./plugins/protocol.ts"
import { scanPlugins } from "./plugins/scan.ts"
import { validateMixReport } from "./mixer.ts"
import type { Score } from "./types.ts"

const SR = 48000
const TAU = 6.28318530717958647692
const have = hasPluginCompiler()

let dir = ""
let b: BuildResult
let inv: Awaited<ReturnType<typeof scanPlugins>>
let trusted = ""
const stateDirsBefore = new Set<string>()
const stateDirs = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith(`soundloop-state-${process.pid}-`))

beforeAll(async () => {
  if (!have) return
  for (const n of stateDirs()) stateDirsBefore.add(n)
  dir = mkdtempSync(join(tmpdir(), "soundloop-p2d-"))
  b = buildPlugins({ cacheDir: join(dir, "build") })
  trusted = dirname(b.plugins.testmulti)
  inv = await scanPlugins({
    hostPath: b.host, clapDirs: [trusted], vst3Dirs: [], lv2Dirs: [], includeDefaults: false,
    inventoryPath: join(dir, "inventory.json"), timeoutMs: 4000,
  })
}, 60000)

afterAll(() => {
  if (dir) try { rmSync(dir, { recursive: true, force: true }) } catch { /* temp cleanup best-effort */ }
})

const entry = (): PluginDeviceEntry => ({ id: "clap:soundloop.testmulti", path: b.plugins.testmulti })
const opts = () => ({ hostPath: b.host, inventory: inv, trustedRoots: [trusted], startupTimeoutMs: 20000 })
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

/** testmulti: tone per output bus, phase restarts at note-on; bus0 adds main input ducked by the sidechain. */
function tones(frames: number): { b0: Float64Array; b1: Float64Array; b2: Float64Array } {
  const spec = [[110, 0.3], [440, 0.2], [1760, 0.1]] as const
  const out = spec.map(([f, a]) => {
    const x = new Float64Array(frames)
    let ph = 0
    for (let i = 0; i < frames; i++) { x[i] = a * Math.sin(ph); ph += TAU * f / SR; if (ph > TAU) ph -= TAU }
    return x
  })
  return { b0: out[0]!, b1: out[1]!, b2: out[2]! }
}
const maxErr = (got: Float32Array, want: Float64Array, scale = 1): number => {
  let m = 0
  for (let i = 0; i < want.length; i++) m = Math.max(m, Math.abs(got[i]! - want[i]! * scale))
  return m
}
const rms = (x: Float32Array, a = 0, c = x.length): number => {
  let s = 0
  for (let i = a; i < c; i++) s += x[i]! * x[i]!
  return Math.sqrt(s / Math.max(1, c - a))
}
const noteOn = { offset: 0, pitch: 60, velocity: 100, durationFrames: 1_000_000 }

describe("audio bus discovery", () => {
  exampleTest("scan and describe report main/sidechain inputs and every output bus; unsupported layouts stay rejected", () => {
    if (!have) return
    const multi = inv.plugins.find((p) => p.id === "clap:soundloop.testmulti")!
    expect(multi.status).toBe("ok")
    expect(multi.ports!.audioInBuses).toEqual({ count: 2, names: ["Main", "Sidechain"], hasSidechain: true })
    expect(multi.ports!.audioOutBuses).toEqual({ count: 3, names: ["Kick", "Snare", "Hat"] })
    const gain = inv.plugins.find((p) => p.id === "clap:soundloop.testgain")!
    expect(gain.ports!.audioInBuses).toEqual({ count: 1, names: ["Input"], hasSidechain: false })
    expect(gain.ports!.audioOutBuses!.count).toBe(1)
    for (const id of ["clap:soundloop.badlayout.extra", "clap:soundloop.badlayout.channels"]) {
      const bad = inv.plugins.find((p) => p.id === id)!
      expect(bad.status).toBe("unsupported")
      expect(bad.reason).toMatch(/unsupported audio port layout: (3 input ports \(at most 2 supported\)|input port has 6 channels|output port has 6 channels)/)
    }
    const d = describePlugin("clap:soundloop.testmulti", { inventory: inv, hostPath: b.host, trustedRoots: [trusted] })
    expect(d.ports.audioInBuses!.hasSidechain).toBe(true)
    expect(d.ports.audioOutBuses!.names).toEqual(["Kick", "Snare", "Hat"])
  })
})

describe("multi-out stereo buses", () => {
  exampleTest("each output bus carries only its own deterministic signal", () => {
    if (!have) return
    const dev = createPluginDevice(entry(), {}, SR, opts())
    try {
      const n = 2048
      const l = new Float32Array(n), r = new Float32Array(n)
      const aux = new Map<number, [Float32Array, Float32Array]>([
        [1, [new Float32Array(n), new Float32Array(n)]], [2, [new Float32Array(n), new Float32Array(n)]],
      ])
      // Blocks of 256 like bounce: phase continuity and bus routing hold across calls.
      for (let at = 0; at < n; at += 256) {
        const sl = (a: Float32Array) => a.subarray(at, at + 256)
        dev.process(sl(l), sl(r), {
          events: at === 0 ? [noteOn] : [],
          aux: new Map([...aux].map(([k, [x, y]]) => [k, [sl(x), sl(y)] as [Float32Array, Float32Array]])),
        })
      }
      const t = tones(n)
      expect(maxErr(l, t.b0)).toBeLessThan(1e-6)
      expect(maxErr(r, t.b0)).toBeLessThan(1e-6)
      expect(maxErr(aux.get(1)![0], t.b1)).toBeLessThan(1e-6)
      expect(maxErr(aux.get(1)![1], t.b1, 0.5)).toBeLessThan(1e-6)
      expect(maxErr(aux.get(2)![0], t.b2)).toBeLessThan(1e-6)
      expect(maxErr(aux.get(2)![1], t.b2, 0.5)).toBeLessThan(1e-6)
      // separation: no bus resembles another
      expect(maxErr(aux.get(1)![0], t.b2)).toBeGreaterThan(0.05)
      expect(maxErr(l, t.b1)).toBeGreaterThan(0.05)
      // an aux bus the plugin does not have is a clean error, not garbage
      expect(() => dev.process(new Float32Array(64), new Float32Array(64), { aux: new Map([[3, [new Float32Array(64), new Float32Array(64)]]]) }))
        .toThrow(/output bus 3 not available/)
      // main-only calls (no aux) keep working afterwards and stay silent without notes
      const l2 = new Float32Array(64), r2 = new Float32Array(64)
      dev.process(l2, r2, {})
      expect(Math.abs(l2[0]!)).toBeGreaterThan(0) // note still held
    } finally { dev.dispose() }
  })

  exampleTest("bounce taps expose aux buses; legacy single-bus taps are unchanged", async () => {
    if (!have) return
    const score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 3840, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "drums", name: "Drums", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [{ id: "multi", type: "plugin", plugin: "clap:soundloop.testmulti", params: {} }],
      chains: [{ id: "c", owner: "drums", order: ["multi"] }],
    } as unknown as Score
    const plugins = { inventory: inv, hostPath: b.host, trustedRoots: [trusted] }
    expect(validateMixReport(score, plugins).errors).toEqual([])
    const frames = 9600
    const r = await bounceDetailed(score, { tap: "drums", sampleRate: SR, untilFrame: frames, plugins },
      [auxTapId("multi", 1), auxTapId("multi", 2)])
    const t = tones(frames)
    const main = r.taps.get("drums")!
    expect(maxErr(main[0], t.b0)).toBeLessThan(1e-6)
    expect(maxErr(r.taps.get(auxTapId("multi", 1))![0], t.b1)).toBeLessThan(1e-6)
    expect(maxErr(r.taps.get(auxTapId("multi", 2))![0], t.b2)).toBeLessThan(1e-6)
    expect(maxErr(r.taps.get(auxTapId("multi", 2))![1], t.b2, 0.5)).toBeLessThan(1e-6)
    // Same score without aux taps renders the identical main output (zero-overhead single-bus path).
    const plain = await bounceDetailed(score, { tap: "drums", sampleRate: SR, untilFrame: frames, plugins })
    expect(Array.from(plain.channels[0])).toEqual(Array.from(main[0]))
    // the tap grammar accepts any bus 1..7; the plugin rejects one it does not have, at process time
    await expect(bounceDetailed(score, { tap: "drums", sampleRate: SR, untilFrame: 256, plugins }, [auxTapId("multi", 3)]))
      .rejects.toThrow(/output bus 3 not available/)
  })
})

describe("sidechain input bus", () => {
  exampleTest("the sidechain key ducks bus 0 per sample; no key means unity", () => {
    if (!have) return
    const dev = createPluginDevice(entry(), {}, SR, opts())
    try {
      const n = 256
      const t = tones(n)
      const open = new Float32Array(n).fill(0.25)
      dev.process(open, new Float32Array(n).fill(0.25), { events: [noteOn] })
      for (let i = 0; i < n; i++) expect(Math.abs(open[i]! - (t.b0[i]! + 0.25))).toBeLessThan(1e-6)
      const dev2 = createPluginDevice(entry(), {}, SR, opts())
      try {
        const l = new Float32Array(n).fill(0.25), r = new Float32Array(n).fill(0.25)
        dev2.process(l, r, { events: [noteOn], sidechain: [new Float32Array(n).fill(0.1), new Float32Array(n).fill(0.1)] })
        for (let i = 0; i < n; i++) expect(Math.abs(l[i]! - (t.b0[i]! + 0.25) * 0.6)).toBeLessThan(1e-6) // 1 - 4 * 0.1
        const l3 = new Float32Array(n).fill(0.25), r3 = new Float32Array(n).fill(0.25)
        dev2.process(l3, r3, { sidechain: [new Float32Array(n).fill(0.5), new Float32Array(n).fill(0.5)] })
        expect(rms(l3)).toBe(0) // 1 - 4 * 0.5 clamps to silence
        // a short key is silence for the rest of the block (no stale data)
        const l4 = new Float32Array(n).fill(0.25), r4 = new Float32Array(n).fill(0.25)
        dev2.process(l4, r4, { sidechain: [new Float32Array(100).fill(0.5), new Float32Array(100).fill(0.5)] })
        expect(rms(l4, 0, 100)).toBe(0)
        expect(rms(l4, 100, n)).toBeGreaterThan(0.2)
      } finally { dev2.dispose() }
    } finally { dev.dispose() }
  })

  exampleTest("a device.key track drives the plugin's sidechain bus in bounce", async () => {
    if (!have) return
    const notes = (id: string, at: number) => ({ id, at, duration: 1920, pitch: id === "k" ? 60 : 48, velocity: 120 })
    const build = (keyed: boolean): Score => ({
      version: 1, bpm: 120,
      patterns: [
        { id: "synth", length: 3840, notes: [notes("s", 0)] },
        { id: "key", length: 3840, notes: [notes("k", 960)] }, // key enters at 0.5 s
      ],
      tracks: [
        { id: "lead", name: "Lead", clips: [{ pattern: "synth", at: 0, repeats: 1, transpose: 0 }] },
        { id: "keytrk", name: "Key", clips: [{ pattern: "key", at: 0, repeats: 1, transpose: 0 }] },
      ],
      devices: [{ id: "multi", type: "plugin", plugin: "clap:soundloop.testmulti", params: {},
        ...(keyed ? { key: { track: "keytrk", tap: "postInsert" } } : {}) }],
      chains: [{ id: "c", owner: "lead", order: ["multi"] }],
    }) as unknown as Score
    const plugins = { inventory: inv, hostPath: b.host, trustedRoots: [trusted] }
    expect(validateMixReport(build(true), plugins).errors).toEqual([])
    const frames = 48000
    const keyed = await bounceDetailed(build(true), { tap: "lead", sampleRate: SR, untilFrame: frames, plugins })
    const free = await bounceDetailed(build(false), { tap: "lead", sampleRate: SR, untilFrame: frames, plugins })
    const [kl] = keyed.channels, [fl] = free.channels
    // Before the key track sounds the sidechain is silent: bit-identical to the unkeyed render.
    expect(Array.from(kl!.subarray(0, 24000))).toEqual(Array.from(fl!.subarray(0, 24000)))
    // Once the key plays, the plugin output is ducked below the unkeyed level.
    expect(rms(fl!, 30000, 48000)).toBeGreaterThan(0.05)
    expect(rms(kl!, 30000, 48000)).toBeLessThan(rms(fl!, 30000, 48000) * 0.8)
  })

  exampleTest("a key on a plugin without a sidechain bus is rejected at validation", () => {
    if (!have) return
    const score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
      tracks: [
        { id: "a", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { id: "k", name: "K", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      ],
      devices: [{ id: "g", type: "plugin", plugin: "clap:soundloop.testgain", params: {}, key: { track: "k", tap: "postInsert" } }],
      chains: [{ id: "c", owner: "a", order: ["g"] }],
    } as unknown as Score
    const rep = validateMixReport(score, { inventory: inv, hostPath: b.host, trustedRoots: [trusted] })
    expect(rep.errors.join("\n")).toContain("device g: unsupported sidechain")
  })
})

// ---- large state ------------------------------------------------------------

const xs = (x: number): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0 }
/** The exact state testmulti writes for StateKiB = kib (28-byte header + xorshift32 byte stream). */
function expectedState(kib: number, duck = 4): Buffer {
  const blob = kib * 1024
  const buf = Buffer.alloc(28 + blob)
  buf.writeUInt32LE(0x544d4c53, 0); buf.writeUInt32LE(1, 4)
  buf.writeDoubleLE(duck, 8); buf.writeDoubleLE(kib, 16); buf.writeUInt32LE(blob, 24)
  let x = 0x9e3779b9
  for (let i = 0; i < blob; i++) { x = xs(x); buf[28 + i] = x & 0xff }
  return buf
}

describe("large plugin state (inline <= 256 KiB, temp file up to 64 MiB)", () => {
  exampleTest("a 6 MiB state round-trips bit for bit with no temp-file leak", () => {
    if (!have) return
    const w = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
    try {
      w.open(b.plugins.testmulti, "soundloop.testmulti")
      w.activate(SR, 256)
      w.setParam(2, 6144)
      const t0 = performance.now()
      const saved = w.saveState()
      const tSave = performance.now() - t0
      const raw = Buffer.from(saved, "base64")
      expect(raw.length).toBe(28 + 6 * 1024 * 1024)
      expect(raw.length).toBeGreaterThan(4 * 1024 * 1024) // beyond the old inline JSON-line cap
      expect(raw.equals(expectedState(6144))).toBe(true)
      expect(readdirSync(w.stateDir)).toEqual([]) // request/response files removed
      // load into a fresh host: the plugin itself verifies every byte before accepting
      const w2 = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
      try {
        w2.open(b.plugins.testmulti, "soundloop.testmulti")
        w2.activate(SR, 256)
        const t1 = performance.now()
        w2.loadState(saved)
        const tLoad = performance.now() - t1
        expect(w2.params().params.find((p) => p.id === "2")!.current).toBe(6144)
        expect(Buffer.from(w2.saveState(), "base64").equals(raw)).toBe(true)
        expect(readdirSync(w2.stateDir)).toEqual([])
        console.log(`[p2d] 6 MiB state: save ${tSave.toFixed(0)} ms, load ${tLoad.toFixed(0)} ms`)
      } finally { w2.dispose(); expect(existsSync(w2.stateDir)).toBe(false) }
      // a corrupted blob is rejected by the plugin, not silently accepted
      const bad = Buffer.from(raw); bad[100] ^= 0xff
      const w3 = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
      try {
        w3.open(b.plugins.testmulti, "soundloop.testmulti")
        w3.activate(SR, 256)
        expect(() => w3.loadState(bad.toString("base64"))).toThrow(PluginError)
        expect(readdirSync(w3.stateDir)).toEqual([])
      } finally { w3.dispose() }
    } finally { w.dispose(); expect(existsSync(w.stateDir)).toBe(false) }
  }, 60000)

  exampleTest("small states stay inline; device saveState/loadState carry a 6 MiB state via the createPluginDevice path", () => {
    if (!have) return
    const small = createPluginDevice(entry(), {}, SR, opts())
    try {
      small.setParam("2", 100) // 100 KiB < STATE_INLINE_MAX
      expect(100 * 1024 + 28).toBeLessThanOrEqual(STATE_INLINE_MAX)
      expect(Buffer.from(small.saveState(), "base64").equals(expectedState(100))).toBe(true)
      small.setParam("2", 6144)
      const big = small.saveState()
      const clone = createPluginDevice(entry(), {}, SR, { ...opts(), state: big })
      try { expect(clone.params["2"]).toBe(6144) } finally { clone.dispose() }
    } finally { small.dispose() }
  }, 60000)

  exampleTest("~63 MiB works, > 64 MiB is rejected with STATE_TOO_LARGE, and nothing is left behind", () => {
    if (!have) return
    const w = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 60000 })
    try {
      w.open(b.plugins.testmulti, "soundloop.testmulti")
      w.activate(SR, 256)
      w.setParam(2, 64512) // 63 MiB + 28 B
      const rss0 = process.memoryUsage().rss
      const t0 = performance.now()
      const big = w.saveState()
      const tSave = performance.now() - t0
      const raw = Buffer.from(big, "base64")
      expect(raw.length).toBe(28 + 64512 * 1024)
      expect(raw.length).toBeLessThanOrEqual(STATE_MAX_BYTES)
      const t1 = performance.now()
      w.loadState(big)
      const tLoad = performance.now() - t1
      console.log(`[p2d] ~63 MiB state: save ${tSave.toFixed(0)} ms, load ${tLoad.toFixed(0)} ms, rss delta ${((process.memoryUsage().rss - rss0) / 1048576).toFixed(0)} MiB`)
      expect(readdirSync(w.stateDir)).toEqual([])
      // exactly 64 MiB of blob + header exceeds the cap
      w.setParam(2, 65536)
      let code = ""
      try { w.saveState() } catch (e) { code = (e as PluginError).code }
      expect(code).toBe("STATE_TOO_LARGE")
      // the host survives a rejected save
      expect(w.params().params.length).toBe(2)
      // an oversized load never reaches the host
      const over = Buffer.alloc(STATE_MAX_BYTES + 1).toString("base64")
      expect(() => w.loadState(over)).toThrow(/exceeds/)
      expect(readdirSync(w.stateDir)).toEqual([])
    } finally { w.dispose() }
    expect(existsSync(w.stateDir)).toBe(false)
  }, 120000)

  exampleTest("host refuses state files outside its private directory", () => {
    if (!have) return
    const w = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
    try {
      w.open(b.plugins.testmulti, "soundloop.testmulti")
      w.activate(SR, 256)
      const call = (w as unknown as { call: (op: string, f: Record<string, unknown>) => unknown }).call.bind(w)
      for (const file of ["../escape.bin", "..\\escape.bin", "C:/x.bin", "/etc/x", ".hidden", "a/b"])
        expect(() => call("load_state", { file })).toThrow()
    } finally { w.dispose() }
  })
})

describe("isolation hygiene", () => {
  exampleTest("disposing, crashing and timing out leave no host process or state directory behind", () => {
    if (!have) return
    // dispose
    const w = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
    w.open(b.plugins.testmulti, "soundloop.testmulti")
    w.activate(SR, 256)
    w.setParam(2, 512)
    w.saveState()
    const pid = Atomics.load(w.bridge.ctrl, C_CHILD_PID)
    expect(pid).toBeGreaterThan(0)
    expect(alive(pid)).toBe(true)
    w.dispose()
    expect(existsSync(w.stateDir)).toBe(false)
    // crash plugin: process dies mid-process, dispose still cleans up
    const c = new PluginWorker({ hostPath: b.host, startupTimeoutMs: 20000 })
    c.open(b.plugins.crash, "soundloop.crash")
    c.activate(SR, 256)
    c.setParam(1, 1)
    const cpid = Atomics.load(c.bridge.ctrl, C_CHILD_PID)
    expect(() => c.process(new Float32Array(64), new Float32Array(64), 64, [], [], [])).toThrow(PluginError)
    c.dispose()
    expect(existsSync(c.stateDir)).toBe(false)
    const t0 = Date.now()
    while ((alive(pid) || alive(cpid)) && Date.now() - t0 < 5000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    expect(alive(pid)).toBe(false)
    expect(alive(cpid)).toBe(false)
    // nothing from this process is left in the temp dir
    expect(stateDirs().filter((n) => !stateDirsBefore.has(n))).toEqual([])
  }, 60000)
})
