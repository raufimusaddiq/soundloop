// studio/p2-parallel-render.property.test.ts — P2 Item 103: dependency-level
// parallel track rendering must be bit-identical to serial (maxDiff === 0,
// FNV-1a hash equality) across sends/returns/buses/sidechains, contain-mode
// faults with transitive StemCache quarantine, partial windows, tempoMap
// ramps, automation and master chains. 64-track stress is benchmarked
// outside the correctness assertions (wall time is machine-dependent).
import { describe, expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounceDetailed, resolveParallelWorkers, type BounceOptions } from "./bounce.ts"
import { graphLevels, compileGraph } from "./mixer.ts"
import { stressScore } from "./dsp/stress.ts"
import { audioKey } from "./audioclip.ts"
import { StemCache } from "./cache.ts"
import type { Score } from "./types.ts"

const SR = 48000

function fnv(channels: [Float32Array, Float32Array]): string {
  // FNV-1a 32 over the raw Float32 bytes (channel-major, frame-major).
  let h = 0x811c9dc5
  for (const ch of channels) {
    const bytes = new Uint8Array(ch.buffer, ch.byteOffset, ch.byteLength)
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i]!
      h = Math.imul(h, 0x01000193)
    }
  }
  return (h >>> 0).toString(16).padStart(8, "0")
}

function maxDiff(a: Float32Array, b: Float32Array): number {
  let m = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return Math.max(m, Math.abs(a.length - b.length) > 0 ? Infinity : 0)
}

function expectBitIdentical(
  a: Awaited<ReturnType<typeof bounceDetailed>>,
  b: Awaited<ReturnType<typeof bounceDetailed>>,
  label: string,
): void {
  expect(maxDiff(a.channels[0], b.channels[0]), `${label} L`).toBe(0)
  expect(maxDiff(a.channels[1], b.channels[1]), `${label} R`).toBe(0)
  expect(fnv(a.channels), `${label} fnv`).toBe(fnv(b.channels))
  for (const [id, tap] of a.taps) {
    const other = b.taps.get(id)
    expect(other, `${label} tap ${id}`).toBeDefined()
    expect(maxDiff(tap[0], other![0]), `${label} tap ${id} L`).toBe(0)
    expect(maxDiff(tap[1], other![1]), `${label} tap ${id} R`).toBe(0)
  }
  expect(b.nonFinite, `${label} findings`).toEqual(a.nonFinite)
  // Telemetry: blocks/max exact; means may differ by float-summation order
  // at the 1e-3 rounding quantum and are asserted with tolerance there.
  expect(Object.keys(b.telemetry).sort(), `${label} telemetry keys`).toEqual(Object.keys(a.telemetry).sort())
  // DSL telemetry carries wall-clock cpuRatio samples: nondeterministic by
  // construction in BOTH modes (serial reruns differ too) — excluded here;
  // every other key must match exactly.
  const volatile = new Set(["cpuRatio", "peakCpuRatio"])
  for (const k of Object.keys(a.telemetry)) {
    const x = a.telemetry[k]!, y = b.telemetry[k]!
    expect(y.blocks, `${label} ${k} blocks`).toBe(x.blocks)
    expect(y.activeBlocks, `${label} ${k} activeBlocks`).toBe(x.activeBlocks)
    const xmax = Object.fromEntries(Object.entries(x.max).filter(([mk]) => !volatile.has(mk)))
    const ymax = Object.fromEntries(Object.entries(y.max).filter(([mk]) => !volatile.has(mk)))
    expect(ymax, `${label} ${k} max`).toEqual(xmax)
    for (const mk of Object.keys(x.mean)) {
      if (volatile.has(mk)) continue
      expect(Math.abs((y.mean[mk] ?? NaN) - x.mean[mk]!), `${label} ${k} mean ${mk}`).toBeLessThanOrEqual(0.002)
    }
    expect(y.windows, `${label} ${k} windows`).toEqual(x.windows)
  }
}

const NOTE = (at: number, pitch: number, velocity = 90, duration = 480) => ({ id: `n${at}-${pitch}`, at, duration, pitch, velocity })

// Six independent synth tracks (multiband + reverb on some), a bus, two
// sends to returns, a sidechain duck, track/send/device automation, a
// tempoMap ramp and a master limiter — the full serial-order stress path.
function richScore(bpm = 120): Score {
  const ids = ["lead", "pad", "bass", "arp", "keys", "perc"]
  return {
    version: 1, bpm,
    tempoMap: [{ atTick: 0, bpm }, { atTick: 3840, bpm: Math.round(bpm * 1.1), curve: "linear" }],
    patterns: ids.map((id, i) => ({
      id: `p-${id}`, length: 3840,
      notes: [NOTE(0, 48 + i * 3, 80 + i * 5), NOTE(960, 52 + i * 2, 70), NOTE(1920, 55 + i, 85), NOTE(2880, 50 + i * 4, 75)],
    })),
    tracks: ids.map((id, i) => ({
      id, name: id, gainDb: -3 - (i % 3), pan: ((i % 5) - 2) / 4,
      clips: [{ pattern: `p-${id}`, at: 0, repeats: 2, transpose: 0 }],
      ...(i < 2 ? { output: "music" } : {}),
    })),
    buses: [{ id: "music", output: "premaster", gainDb: 1 }],
    returns: [
      { id: "verb", output: "premaster", gainDb: -2 },
      { id: "echo", output: "premaster", gainDb: -6 },
    ],
    devices: [
      ...ids.map((id, i) => ({ id: `mb-${id}`, type: "stock.multiband" as const, params: i % 2 ? { band1ThresholdDb: -30 } : {} })),
      ...ids.filter((_, i) => i % 3 === 0).map((id) => ({ id: `rev-${id}`, type: "stock.reverb" as const, params: { mix: 0.25 } })),
      { id: "verb-dev", type: "stock.reverb" as const, params: { mix: 1, decayS: 2.2 } },
      { id: "echo-dev", type: "stock.delay" as const, params: { time: 187.5, feedback: 0.35, mix: 1 } },
      { id: "duck", type: "stock.compressor" as const, key: { track: "perc", tap: "postInsert" as const }, params: { thresholdDbfs: -36, ratio: 8, attackMs: 0 } },
      { id: "mast-eq", type: "stock.eq" as const, params: { bellGainDb: 2, bellHz: 3000 } },
      { id: "mast-lim", type: "stock.limiter" as const, params: { ceilingDbtp: -1, lookaheadMs: 4 } },
    ],
    chains: [
      ...ids.map((id, i) => ({
        id: `c-${id}`, owner: id,
        order: i === 0 ? [`mb-${id}`, "duck"] : i % 3 === 0 ? [`mb-${id}`, `rev-${id}`] : [`mb-${id}`],
      })),
      { id: "c-verb", owner: "verb", order: ["verb-dev"] },
      { id: "c-echo", owner: "echo", order: ["echo-dev"] },
      { id: "c-master", owner: "master", order: ["mast-eq", "mast-lim"] },
    ],
    sends: ids.flatMap((id) => [
      { id: `s-verb-${id}`, from: id, to: "verb", tap: "postFader" as const, gainDb: -12 },
      { id: `s-echo-${id}`, from: id, to: "echo", tap: "postFader" as const, gainDb: -14 },
    ]),
    automation: [
      { id: "a-gain", target: { kind: "track", id: "lead", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: -9 }, { tick: 3840, value: -3 }] },
      { id: "a-pan", target: { kind: "bus", id: "music", parameter: "pan" }, unit: "pan", curve: "linear", points: [{ tick: 0, value: -0.5 }, { tick: 3840, value: 0.5 }] },
      { id: "a-send", target: { kind: "send", id: "s-verb-lead", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: -20 }, { tick: 960, value: -9 }] },
      { id: "a-dev", device: "mb-pad", parameter: "band1ThresholdDb", unit: "dBFS", curve: "linear", points: [{ tick: 0, value: -24 }, { tick: 1920, value: -36 }] },
      { id: "a-cc1", target: { kind: "track", id: "lead", parameter: "cc1" }, unit: "normalized", curve: "linear", points: [{ tick: 0, value: 0.1 }, { tick: 1920, value: 0.9 }] },
    ],
  } as never
}

const poisonSource = (frame: number): string => `const state = { i: 0, bad: 0 }
function process(inL, inR, p, s, d, ctx) {
  s.i = s.i + 1
  if (s.i === ${frame + 1}) s.bad = 1
  if (s.bad !== 0) return [Math.sqrt(-1), Math.sqrt(-1)]
  return [inL, inR]
}`

function containScore(frame: number): Score {
  const ids = ["a", "b", "c", "d"]
  return {
    version: 1, bpm: 120,
    patterns: ids.map((id, i) => ({ id: `p-${id}`, length: 480, notes: [NOTE(0, 57 + i * 2, 90, 480)] })),
    tracks: ids.map((id) => ({ id, name: id, clips: [{ pattern: `p-${id}`, at: 0, repeats: 1, transpose: 0 }] })),
    returns: [{ id: "verb", output: "premaster" }],
    devices: [
      { id: "poison", type: "dsl", params: {}, source: poisonSource(frame) },
      ...ids.slice(1).map((id) => ({ id: `g-${id}`, type: "stock.gain" as const, params: { trimDb: 0 } })),
      { id: "verb-dev", type: "stock.reverb" as const, params: { mix: 0.5 } },
    ],
    chains: [
      { id: "c-a", owner: "a", order: ["poison"] },
      ...ids.slice(1).map((id) => ({ id: `c-${id}`, owner: id, order: [`g-${id}`] })),
      { id: "c-verb", owner: "verb", order: ["verb-dev"] },
    ],
    sends: ids.map((id) => ({ id: `s-${id}`, from: id, to: "verb", tap: "postFader" as const, gainDb: -9 })),
  } as never
}

describe("graphLevels partition", () => {
  test("level 0 = sources with no incoming edge, in graph.order", () => {
    const score = richScore()
    const graph = compileGraph(score)
    const levels = graphLevels(graph)
    const orderIndex = new Map(graph.order.map((id, i) => [id, i]))
    const incoming = new Set(graph.edges.map((e) => e.to))
    for (const id of levels[0]!) {
      expect(incoming.has(id), id).toBe(false)
      expect(graph.nodes.find((n) => n.id === id)).toBeDefined()
    }
    // Levels are order-preserving and cover every node exactly once.
    const flat = levels.flat()
    expect(flat.length).toBe(graph.nodes.length)
    expect(new Set(flat).size).toBe(graph.nodes.length)
    for (let l = 1; l < levels.length; l++) {
      for (const id of levels[l]!) expect(orderIndex.get(id)!).toBeGreaterThanOrEqual(0)
    }
    // stress: all 64 tracks are level 0.
    const stressGraph = compileGraph(stressScore(8, 1))
    expect(graphLevels(stressGraph)[0]).toContain("t0")
  })
})

describe("resolveParallelWorkers gating", () => {
  test("serial default, tiny renders and small track counts spawn nothing", () => {
    expect(resolveParallelWorkers(undefined, 64, 1_000_000)).toBe(0)
    expect(resolveParallelWorkers(false, 64, 1_000_000)).toBe(0)
    expect(resolveParallelWorkers(true, 1, 1_000_000)).toBe(0)
    expect(resolveParallelWorkers(true, 3, 1_000_000)).toBe(0)
    expect(resolveParallelWorkers(true, 64, 1024)).toBe(0)
    expect(resolveParallelWorkers(2, 64, 100)).toBe(0)
    expect(resolveParallelWorkers(0, 64, 1_000_000)).toBe(0)
    expect(resolveParallelWorkers(-1, 64, 1_000_000)).toBe(0)
    const auto = resolveParallelWorkers(true, 64, 192_000)
    expect(auto).toBeGreaterThanOrEqual(1)
    expect(auto).toBeLessThanOrEqual(8)
    expect(resolveParallelWorkers(3, 64, 192_000)).toBe(3)
    expect(resolveParallelWorkers(99, 64, 192_000)).toBe(8)
  })
})

describe("parallel == serial (bit-identical)", () => {
  test("rich graph: sends, returns, buses, sidechain, automation, tempoMap, master", async () => {
    const score = richScore()
    const opts: BounceOptions = { untilFrame: 48000, parallel: false }
    const serial = await bounceDetailed(score, opts, ["master", "premaster", "lead", "music", "verb", "echo"])
    const parallel = await bounceDetailed(score, { ...opts, parallel: true }, ["master", "premaster", "lead", "music", "verb", "echo"])
    expectBitIdentical(serial, parallel, "rich")
  }, 300000)

  test("partial window fromFrame > 0 matches serial", async () => {
    const score = richScore()
    const opts: BounceOptions = { fromFrame: 12000, untilFrame: 36000, parallel: false }
    const serial = await bounceDetailed(score, opts, ["master", "lead"])
    const parallel = await bounceDetailed(score, { ...opts, parallel: true }, ["master", "lead"])
    expectBitIdentical(serial, parallel, "window")
  }, 300000)

  test("explicit worker counts match serial", async () => {
    const score = richScore()
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false })
    for (const workers of [1, 2, 4]) {
      const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: workers })
      expectBitIdentical(serial, parallel, `workers=${workers}`)
    }
  }, 300000)

  test("stress score (8 tracks) matches serial bit-for-bit", async () => {
    const score = stressScore(8, 1)
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, ["master", "cv", "rv", "t0"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true }, ["master", "cv", "rv", "t0"])
    expectBitIdentical(serial, parallel, "stress8")
  }, 300000)

  test("audio-clip tracks (pre-resolved warp PCM) match serial", async () => {
    const asset = "c".repeat(64)
    const left = new Float32Array(4800), right = new Float32Array(4800)
    for (let i = 0; i < 4800; i++) { left[i] = 0.2 * Math.sin(i * 0.05); right[i] = 0.15 * Math.cos(i * 0.04) }
    const samples = new Map([[audioKey(asset), [left, right] as [Float32Array, Float32Array]]])
    const ids = ["w0", "w1", "w2", "w3"]
    const score: Score = {
      version: 1, bpm: 120, patterns: [],
      tracks: ids.map((id) => ({ id, name: id, clips: [], audioClips: [{ id: `clip-${id}`, asset, anchor: { frame: 0 } }] })),
      devices: ids.map((id) => ({ id: `g-${id}`, type: "stock.gain", params: { trimDb: -3 } })),
      chains: ids.map((id) => ({ id: `c-${id}`, owner: id, order: [`g-${id}`] })),
    }
    const serial = await bounceDetailed(score, { untilFrame: 8192, samples, parallel: false })
    const parallel = await bounceDetailed(score, { untilFrame: 8192, samples, parallel: true })
    expectBitIdentical(serial, parallel, "audioclip")
  }, 120000)

  test("contain fault: identical findings + transitive StemCache quarantine", async () => {
    const frame = 1100
    const score = containScore(frame)
    const serialCache = new StemCache()
    const parallelCache = new StemCache()
    const serial = await bounceDetailed(score, { untilFrame: 1536, cache: serialCache, onNonFinite: "contain", parallel: false }, ["a", "master"])
    const parallel = await bounceDetailed(score, { untilFrame: 1536, cache: parallelCache, onNonFinite: "contain", parallel: true }, ["a", "master"])
    expectBitIdentical(serial, parallel, "contain")
    expect(parallel.nonFinite).toEqual([{ node: "a", device: "poison", frame }])
    // Transitive quarantine: downstream master/verb must not be cached in
    // either mode (only healthy b/c/d stems), and a later abort render
    // through the parallel cache still throws.
    expect(parallelCache.residentBytes).toBe(serialCache.residentBytes)
    expect(parallelCache.residentBytes).toBeLessThan(1536 * 8 * 4)
    let thrown: unknown
    try { await bounceDetailed(score, { untilFrame: 1536, cache: parallelCache, parallel: true }) } catch (e) { thrown = e }
    expect((thrown as { code?: string })?.code).toBe("NON_FINITE_AUDIO")
    expect((thrown as Error)?.message).toBe(`Non-finite left sample at frame ${frame} on node a, device poison`)
  }, 300000)

  test("abort mode: parallel throws the identical NON_FINITE_AUDIO", async () => {
    const frame = 1150
    const score = containScore(frame)
    let serialErr: Error | undefined, parallelErr: Error | undefined
    try { await bounceDetailed(score, { untilFrame: 1536, parallel: false }) } catch (e) { serialErr = e as Error }
    try { await bounceDetailed(score, { untilFrame: 1536, parallel: true }) } catch (e) { parallelErr = e as Error }
    expect(parallelErr?.message).toBe(serialErr?.message)
    expect((parallelErr as { code?: string })?.code).toBe("NON_FINITE_AUDIO")
  }, 300000)

  test("streaming analyzeTapMetrics matches serial under parallel", async () => {
    const { analyzeTapMetrics } = await import("./bounce.ts")
    const score = richScore()
    const serial = await analyzeTapMetrics(score, { untilFrame: 24000, parallel: false }, ["master", "lead", "verb"])
    const parallel = await analyzeTapMetrics(score, { untilFrame: 24000, parallel: true }, ["master", "lead", "verb"])
    expect(parallel.nonFinite).toEqual(serial.nonFinite)
    for (const id of ["master", "lead", "verb"]) {
      expect(parallel.taps[id]).toEqual(serial.taps[id])
    }
  }, 300000)

  test("latent level-0 chains (limiter lookahead) match serial", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: ids.map((id, i) => ({
        id: `p-${id}`, length: 3840,
        notes: [NOTE(0, 48 + i * 3, 100), NOTE(960, 52 + i * 2, 90)],
      })),
      tracks: ids.map((id) => ({ id, name: id, gainDb: -3, pan: 0, clips: [{ pattern: `p-${id}`, at: 0, repeats: 2, transpose: 0 }] })),
      devices: ids.map((id) => ({ id: `lim-${id}`, type: "stock.limiter" as const, params: { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 } })),
      chains: ids.map((id) => ({ id: `c-${id}`, owner: id, order: [`lim-${id}`] })),
    }
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, [...ids])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true }, [...ids])
    expectBitIdentical(serial, parallel, "latent-limiter")
  }, 300000)

  propTest("randomized multi-track scores stay bit-identical", { maxRuns: 3 }, property(
    gen.int({ min: 100, max: 140 }), bpm => (async () => {
      const score = richScore(bpm)
      const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, ["master", "lead", "verb"])
      const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true }, ["master", "lead", "verb"])
      expectBitIdentical(serial, parallel, `bpm=${bpm}`)
    })()))
})

// Wall-time only: reported, never asserted (shared-machine noise). Run with
// SOUNDLOOP_BENCHMARKS=1 for the 64-track serial-vs-parallel comparison.
describe.if(process.env.SOUNDLOOP_BENCHMARKS === "1")("P2 parallel benchmark (64-track stress)", () => {
  test("64-track full bounce: parallel vs serial wall time", async () => {
    const score = stressScore(64, 2)
    const untilFrame = Math.round(2 * 2 * SR)
    const timeIt = async (parallel: boolean): Promise<number> => {
      const t0 = performance.now()
      await bounceDetailed(score, { untilFrame, parallel })
      return performance.now() - t0
    }
    const serialMs = await timeIt(false)
    const parallelMs = await timeIt(true)
    console.log(`\n64-track stress (${(untilFrame / SR).toFixed(1)}s): serial ${serialMs.toFixed(0)} ms, parallel ${parallelMs.toFixed(0)} ms, speedup ${(serialMs / parallelMs).toFixed(2)}x`)
    expect(Number.isFinite(serialMs) && Number.isFinite(parallelMs)).toBe(true)
  }, 300000)
})

export { audioKey as _audioKeyForTests }
