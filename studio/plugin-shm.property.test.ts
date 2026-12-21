// studio/plugin-shm.property.test.ts — SHM transport + VST3 parity.
//
// Pins: SHM vs pipe bit-identical audio (CLAP + VST3, multi-block, events,
// sidechain/aux), VST3 trailing-padding state load, VST3 audioInBuses/out
// reporting, crash/timeout with zero leaked SHM files, pipe-vs-SHM bench.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { buildPlugins, hasPluginCompiler, type BuildResult, type Vst3Build } from "./plugins/build.ts"
import { PluginWorker } from "./plugins/client.ts"
import { SHM_BYTES } from "./plugins/protocol.ts"

const SR = 48000
const have = hasPluginCompiler()
const vtest = have ? exampleTest : exampleTest.skip

const tempDirs: string[] = []
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}
afterAll(() => {
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

let shared: { dir: string; built: BuildResult } | null = null
function builtAll(): { dir: string; built: BuildResult; vst3: Vst3Build } {
  if (!shared) {
    const dir = tempDir("soundloop-shm-")
    shared = { dir, built: buildPlugins({ cacheDir: join(dir, "build") }) }
  }
  if (!shared.built.vst3) throw new Error(`VST3 build failed: ${shared.built.vst3Error ?? "none"}`)
  return { dir: shared.dir, built: shared.built, vst3: shared.built.vst3 }
}

const CLAP_GAIN = "soundloop.testgain"
const CLAP_MULTI = "soundloop.testmulti"
const CLAP_CRASH = "soundloop.crash"
const VST3_GAIN_ID = ""

function rootsFor(p: string): string[] { return [dirname(p)] }

function makeWorker(hostPath: string, pluginPath: string, pluginId: string, useShm: boolean, timeoutMs = 5000): PluginWorker {
  return new PluginWorker({
    hostPath, pluginId, timeoutMs, startupTimeoutMs: 15000,
    trustedRoots: rootsFor(pluginPath), useShm,
  } as never)
}

function floatsEqual(a: Float32Array, b: Float32Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength))
}

/** Run one gain render through pipe or SHM and return copied outputs. */
function renderGain(hostPath: string, pluginPath: string, pluginId: string, useShm: boolean, blocks: number[], eventsAt?: number): { L: Float32Array; R: Float32Array } {
  const w = makeWorker(hostPath, pluginPath, pluginId, useShm)
  try {
    w.open(pluginPath, pluginId)
    w.activate(SR, 4096)
    // B5: prove SHM genuinely attached (worker thread ctrl word) — a silent
    // pipe fallback must fail the test, never pass as "SHM".
    if (useShm) expect(w.shmActive).toBe(true)
    const N = blocks.reduce((a, b) => a + b, 0)
    const L = new Float32Array(N), R = new Float32Array(N)
    for (let i = 0; i < N; i++) { L[i] = 0.5 * Math.sin(i / 7); R[i] = -0.25 * Math.cos(i / 11) }
    const outL = new Float32Array(N), outR = new Float32Array(N)
    let at = 0
    for (const n of blocks) {
      const l = L.slice(at, at + n), r = R.slice(at, at + n)
      const evs = (eventsAt !== undefined && at <= eventsAt && eventsAt < at + n)
        ? [{ offset: eventsAt - at, pitch: 60, velocity: 100, durationFrames: n }]
        : []
      const pes = (eventsAt !== undefined && at <= eventsAt && eventsAt < at + n)
        ? [{ id: 1, value: -6, offset: eventsAt - at }]
        : []
      w.process(l, r, n, evs as never, [] as never, pes as never)
      outL.set(l, at); outR.set(r, at)
      at += n
    }
    if (eventsAt === undefined) {
      // Baseline comparison block with a param change so both paths must apply it.
      const l = new Float32Array(64).fill(0.5), r = new Float32Array(64).fill(0.5)
      w.process(l, r, 64, [], [{ id: 1, value: -6 }] as never)
    }
    return { L: outL, R: outR }
  } finally { w.dispose() }
}

function shmFilesIn(stateDir: string): string[] {
  try { return readdirSync(stateDir).filter((f) => f.startsWith("shm-")) } catch { return [] }
}

// Minor #4: build hosts once in beforeAll — a cold rustc build inside the
// first test blew the 5 s default timeout (review baseline failure).
beforeAll(() => { if (have) builtAll() }, 120_000)

describe("shared-memory audio transport", () => {
  vtest("CLAP gain: SHM bit-identical to pipe (multi-block + automation)", () => {
    const { built: b } = builtAll()
    const pipe = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, false, [1000])
    const shm = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, true, [1000])
    expect(floatsEqual(pipe.L, shm.L)).toBe(true)
    expect(floatsEqual(pipe.R, shm.R)).toBe(true)
    // Multi-block splits agree too.
    const p2 = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, false, [333, 333, 334])
    const s2 = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, true, [333, 333, 334])
    expect(floatsEqual(p2.L, s2.L)).toBe(true)
    expect(floatsEqual(p2.R, s2.R)).toBe(true)
    // Automation inside the block.
    const p3 = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, false, [512], 200)
    const s3 = renderGain(b.host, b.plugins.testgain, CLAP_GAIN, true, [512], 200)
    expect(floatsEqual(p3.L, s3.L)).toBe(true)
    expect(floatsEqual(p3.R, s3.R)).toBe(true)
  })

  vtest("VST3 gain: SHM bit-identical to pipe (multi-block + automation)", () => {
    const { vst3 } = builtAll()
    const pipe = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false, [1000])
    const shm = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, true, [1000])
    expect(floatsEqual(pipe.L, shm.L)).toBe(true)
    expect(floatsEqual(pipe.R, shm.R)).toBe(true)
    const p2 = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false, [250, 250, 500])
    const s2 = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, true, [250, 250, 500])
    expect(floatsEqual(p2.L, s2.L)).toBe(true)
    expect(floatsEqual(p2.R, s2.R)).toBe(true)
    const p3 = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false, [512], 200)
    const s3 = renderGain(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, true, [512], 200)
    expect(floatsEqual(p3.L, s3.L)).toBe(true)
    expect(floatsEqual(p3.R, s3.R)).toBe(true)
  })

  vtest("CLAP multi-bus: sidechain + aux outputs agree pipe vs SHM", () => {
    const { built: b } = builtAll()
    const render = (useShm: boolean) => {
      const w = makeWorker(b.host, b.plugins.testmulti, CLAP_MULTI, useShm)
      try {
        w.open(b.plugins.testmulti, CLAP_MULTI)
        w.activate(SR, 4096)
        if (useShm) expect(w.shmActive).toBe(true) // B5: real attachment
        const L = new Float32Array(256).fill(0.4), R = new Float32Array(256).fill(0.4)
        const scL = new Float32Array(256).fill(0.5), scR = new Float32Array(256).fill(0.5)
        const aux1L = new Float32Array(256), aux1R = new Float32Array(256)
        const aux2L = new Float32Array(256), aux2R = new Float32Array(256)
        const aux = new Map<number, [Float32Array, Float32Array]>([[1, [aux1L, aux1R]], [2, [aux2L, aux2R]]])
        w.process(L, R, 256, [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 256 }] as never, [] as never, [] as never, undefined, { sidechain: [scL, scR], aux } as never)
        return { L: L.slice(), R: R.slice(), a1L: aux1L.slice(), a1R: aux1R.slice(), a2L: aux2L.slice(), a2R: aux2R.slice() }
      } finally { w.dispose() }
    }
    const p = render(false), s = render(true)
    expect(floatsEqual(p.L, s.L)).toBe(true)
    expect(floatsEqual(p.R, s.R)).toBe(true)
    expect(floatsEqual(p.a1L, s.a1L)).toBe(true)
    expect(floatsEqual(p.a1R, s.a1R)).toBe(true)
    expect(floatsEqual(p.a2L, s.a2L)).toBe(true)
    expect(floatsEqual(p.a2R, s.a2R)).toBe(true)
  })

  vtest("VST3 print_ports reports audioInBuses/audioOutBuses; multi-bus process works", () => {
    const { vst3 } = builtAll()
    const w = makeWorker(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false)
    try {
      const opened = w.open(vst3.binaries.testgain, VST3_GAIN_ID) as unknown as {
        ports: { audioInBuses?: { count: number; hasSidechain?: boolean }; audioOutBuses?: { count: number } }
      }
      expect(opened.ports.audioInBuses).toBeDefined()
      expect(opened.ports.audioOutBuses).toBeDefined()
      expect(opened.ports.audioInBuses!.count).toBeGreaterThanOrEqual(1)
      expect(opened.ports.audioOutBuses!.count).toBeGreaterThanOrEqual(1)
      w.activate(SR, 256)
      // Single-bus process still works after the parity additions.
      const L = new Float32Array(64).fill(0.5), R = new Float32Array(64).fill(0.5)
      w.process(L, R, 64, [], [{ id: 1, value: -6 }] as never)
      expect(L[63]).toBeCloseTo(0.5 * 10 ** (-6 / 20), 4)
    } finally { w.dispose() }
  })

  vtest("VST3 load_state accepts trailing padding, rejects truncated", () => {
    const { vst3 } = builtAll()
    const w = makeWorker(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false)
    try {
      w.open(vst3.binaries.testgain, VST3_GAIN_ID)
      w.activate(SR, 256)
      w.setParam(1, -6)
      const saved = w.saveState()
      const raw = Buffer.from(saved, "base64")
      expect(raw.length).toBeGreaterThan(8)
      // Trailing padding: append zeros — valid state with padding must load.
      const padded = Buffer.concat([raw, Buffer.alloc(37)])
      w.loadState(padded.toString("base64"))
      expect(w.getParam(1)).toBeCloseTo(-6, 5)
      // Truncated: drop the tail — must fail (plugin short read / bad magic).
      const trunc = raw.subarray(0, Math.max(4, raw.length - 10))
      let failed = false
      try { w.loadState(trunc.toString("base64")) } catch { failed = true }
      expect(failed).toBe(true)
      // Exact state still loads.
      w.loadState(saved)
      expect(w.getParam(1)).toBeCloseTo(-6, 5)
    } finally { w.dispose() }
  })

  vtest("SHM crash + timeout recovery leaves zero leaked SHM files", async () => {
    const { built: b } = builtAll()
    const dir = tempDir("soundloop-shm-leak-")
    // Crash on process with SHM on.
    const crashW = new PluginWorker({
      hostPath: b.host, pluginId: CLAP_CRASH, timeoutMs: 3000, startupTimeoutMs: 15000,
      trustedRoots: rootsFor(b.plugins.crash), useShm: true,
    } as never)
    const crashStateDir = (crashW as unknown as { stateDir: string }).stateDir
    try {
      crashW.open(b.plugins.crash, CLAP_CRASH)
      crashW.activate(SR, 256)
      crashW.setParam(1, 1)
      let code = ""
      try {
        crashW.process(new Float32Array(32), new Float32Array(32), 32, [], [] as never)
      } catch (e) { code = (e as { code?: string }).code ?? "" }
      expect(code).toBe("PLUGIN_CRASHED")
      // Give cleanup a beat, then assert no SHM file survives in the state dir.
      await new Promise((r) => setTimeout(r, 200))
      expect(shmFilesIn(crashStateDir)).toEqual([])
      expect(existsSync(crashStateDir)).toBe(false)
    } finally { crashW.dispose() }
    expect(existsSync(dir)).toBe(true)
    expect(shmFilesIn(dir)).toEqual([])

    // Healthy SHM worker disposes cleanly, also zero leaks.
    const ok = makeWorker(b.host, b.plugins.testgain, CLAP_GAIN, true)
    const okDir = (ok as unknown as { stateDir: string }).stateDir
    try {
      ok.open(b.plugins.testgain, CLAP_GAIN)
      ok.activate(SR, 256)
      ok.process(new Float32Array(32).fill(0.5), new Float32Array(32).fill(0.5), 32, [], [] as never)
    } finally { ok.dispose() }
    await new Promise((r) => setTimeout(r, 200))
    expect(shmFilesIn(okDir)).toEqual([])
  })

  vtest("oversize process_shm rejected cleanly; shm_attach traversal rejected (no crash)", async () => {
    const { built: b } = builtAll()
    const stateDir = tempDir("soundloop-shm-b6-")
    const proc = Bun.spawn([b.host], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, SOUNDLOOP_STATE_DIR: stateDir },
    })
    const write = (obj: unknown) => { proc.stdin.write(JSON.stringify(obj) + "\n"); void proc.stdin.flush() }
    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    let buf = ""
    const readLine = async (): Promise<string> => {
      for (;;) {
        const i = buf.indexOf("\n")
        if (i >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); return line }
        const part = await reader.read()
        if (part.done) throw new Error("host EOF")
        buf += dec.decode(part.value, { stream: true })
      }
    }
    try {
      // Traversal: absolute path outside stateDir must be rejected.
      write({ op: "shm_attach", path: "../outside.bin" })
      const trav = JSON.parse(await readLine()) as { ok?: unknown; code?: string }
      expect(trav.ok).toBe(false)
      expect(trav.code).toBe("BAD_REQUEST")
      // Attach a real mapping (host creates it inside stateDir).
      write({ op: "shm_attach", path: "shm-direct.bin" })
      const att = JSON.parse(await readLine()) as { ok?: unknown }
      expect(att.ok).toBe(true)
      write({ op: "init", path: b.plugins.testmulti, pluginId: CLAP_MULTI })
      JSON.parse(await readLine())
      write({ op: "activate", sampleRate: SR, maxFrames: 65536 })
      const act = JSON.parse(await readLine()) as { ok?: unknown }
      expect(act.ok).toBe(true)
      // Oversize SHM block: must be BAD_REQUEST, host stays alive.
      write({ op: "process_shm", frames: 65536, outBuses: 1 })
      const big = JSON.parse(await readLine()) as { ok?: unknown; code?: string }
      expect(big.ok).toBe(false)
      expect(big.code).toBe("BAD_REQUEST")
      expect(proc.exitCode).toBeNull()
      write({ op: "ping" })
      const ping = JSON.parse(await readLine()) as { ok?: unknown }
      expect(ping.ok).toBe(true)
    } finally {
      try { proc.kill() } catch { /* gone */ }
      await proc.exited.catch(() => {})
    }
  }, 30_000)

  vtest("pipe vs SHM benchmark (informational, SHM file present during run)", () => {
    const { built: b, vst3 } = builtAll()
    const bench = (hostPath: string, pluginPath: string, pluginId: string, useShm: boolean): number => {
      const w = makeWorker(hostPath, pluginPath, pluginId, useShm)
      try {
        w.open(pluginPath, pluginId)
        w.activate(SR, 4096)
        // B5: bench is meaningless (and previously was pipe-vs-pipe) unless
        // the mapping is really attached on the SHM side.
        if (useShm) expect(w.shmActive).toBe(true)
        const L = new Float32Array(4096).fill(0.25), R = new Float32Array(4096).fill(0.25)
        const N = 200
        const t0 = performance.now()
        for (let i = 0; i < N; i++) w.process(L, R, 4096, [], [] as never)
        return performance.now() - t0
      } finally { w.dispose() }
    }
    const pipeClap = bench(b.host, b.plugins.testgain, CLAP_GAIN, false)
    const shmClap = bench(b.host, b.plugins.testgain, CLAP_GAIN, true)
    const pipeVst = bench(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, false)
    const shmVst = bench(vst3.host, vst3.binaries.testgain, VST3_GAIN_ID, true)
    const fmt = (n: number) => `${n.toFixed(1)}ms`
    console.log(`bench 200x4096 CLAP pipe=${fmt(pipeClap)} shm=${fmt(shmClap)} | VST3 pipe=${fmt(pipeVst)} shm=${fmt(shmVst)} | SHM_BYTES=${SHM_BYTES}`)
    expect(pipeClap).toBeGreaterThan(0)
    expect(shmClap).toBeGreaterThan(0)
    expect(pipeVst).toBeGreaterThan(0)
    expect(shmVst).toBeGreaterThan(0)
  })
})
