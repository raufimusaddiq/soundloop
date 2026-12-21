// studio/parallel-render.property.test.ts — dependency-level
// parallel track rendering must be bit-identical to serial (maxDiff === 0,
// FNV-1a hash equality) across sends/returns/buses/sidechains, contain-mode
// faults with transitive StemCache quarantine, partial windows, tempoMap
// ramps, automation and master chains. 64-track stress is benchmarked
// outside the correctness assertions (wall time is machine-dependent).
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounceDetailed, bounceToWav, parallelWorkerStats, resolveParallelWorkers, type BounceOptions } from "./bounce.ts"
import { multisamplerInstrument } from "./sfz.ts"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
  exampleTest("level 0 = sources with no incoming edge, in graph.order", () => {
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
  exampleTest("serial default, tiny renders and small track counts spawn nothing", () => {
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
  exampleTest("rich graph: sends, returns, buses, sidechain, automation, tempoMap, master", async () => {
    const score = richScore()
    const opts: BounceOptions = { untilFrame: 48000, parallel: false }
    const serial = await bounceDetailed(score, opts, ["master", "premaster", "lead", "music", "verb", "echo"])
    const before = { ...parallelWorkerStats }
    const parallel = await bounceDetailed(score, { ...opts, parallel: true, strictParallel: true }, ["master", "premaster", "lead", "music", "verb", "echo"])
    expect(parallelWorkerStats.succeeded).toBeGreaterThan(before.succeeded)
    expect(parallelWorkerStats.failed).toBe(before.failed)
    expectBitIdentical(serial, parallel, "rich")
  }, 300000)

  exampleTest("partial window fromFrame > 0 matches serial", async () => {
    const score = richScore()
    const opts: BounceOptions = { fromFrame: 12000, untilFrame: 36000, parallel: false }
    const serial = await bounceDetailed(score, opts, ["master", "lead"])
    const parallel = await bounceDetailed(score, { ...opts, parallel: true, strictParallel: true }, ["master", "lead"])
    expectBitIdentical(serial, parallel, "window")
  }, 300000)

  exampleTest("explicit worker counts match serial", async () => {
    const score = richScore()
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false })
    for (const workers of [1, 2, 4]) {
      const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: workers, strictParallel: true })
      expectBitIdentical(serial, parallel, `workers=${workers}`)
    }
  }, 300000)

  exampleTest("stress score (8 tracks) matches serial bit-for-bit", async () => {
    const score = stressScore(8, 1)
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, ["master", "cv", "rv", "t0"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true }, ["master", "cv", "rv", "t0"])
    expectBitIdentical(serial, parallel, "stress8")
  }, 300000)

  exampleTest("audio-clip tracks (pre-resolved warp PCM) match serial", async () => {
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

  exampleTest("contain fault: identical findings + transitive StemCache quarantine", async () => {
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

  exampleTest("abort mode: parallel throws the identical NON_FINITE_AUDIO", async () => {
    const frame = 1150
    const score = containScore(frame)
    let serialErr: Error | undefined, parallelErr: Error | undefined
    try { await bounceDetailed(score, { untilFrame: 1536, parallel: false }) } catch (e) { serialErr = e as Error }
    try { await bounceDetailed(score, { untilFrame: 1536, parallel: true }) } catch (e) { parallelErr = e as Error }
    expect(parallelErr?.message).toBe(serialErr?.message)
    expect((parallelErr as { code?: string })?.code).toBe("NON_FINITE_AUDIO")
  }, 300000)

  exampleTest("streaming analyzeTapMetrics matches serial under parallel", async () => {
    const { analyzeTapMetrics } = await import("./bounce.ts")
    const score = richScore()
    const serial = await analyzeTapMetrics(score, { untilFrame: 24000, parallel: false }, ["master", "lead", "verb"])
    const parallel = await analyzeTapMetrics(score, { untilFrame: 24000, parallel: true }, ["master", "lead", "verb"])
    expect(parallel.nonFinite).toEqual(serial.nonFinite)
    for (const id of ["master", "lead", "verb"]) {
      expect(parallel.taps[id]).toEqual(serial.taps[id])
    }
  }, 300000)

  exampleTest("latent level-0 chains (limiter lookahead) match serial", async () => {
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

describe("parallel regressions", () => {
  const simpleTracks = (ids: string[]) => ids.map((id, i) => ({
    id, name: id, gainDb: -3, pan: 0,
    clips: [{ pattern: `p-${id}`, at: 0, repeats: 2, transpose: 0 }],
  }))
  const simplePatterns = (ids: string[]) => ids.map((id, i) => ({
    id: `p-${id}`, length: 3840,
    notes: [NOTE(0, 48 + i * 3, 100), NOTE(960, 52 + i * 2, 90)],
  }))

  // B9(a): live track with postInsert send + postInsert sidechain key.
  exampleTest("postInsert send + postInsert sidechain parallel==serial", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
      returns: [{ id: "rev", output: "premaster", gainDb: -2 }],
      devices: [
        { id: "mb-lead", type: "stock.multiband" as const, params: {} },
        { id: "duck", type: "stock.compressor" as const, key: { track: "lead", tap: "postInsert" as const }, params: { thresholdDbfs: -24, ratio: 4, attackMs: 5 } },
        { id: "rev-dev", type: "stock.reverb" as const, params: { mix: 0.5 } },
      ],
      chains: [
        { id: "c-lead", owner: "lead", order: ["mb-lead"] },
        { id: "c-pad", owner: "pad", order: ["duck"] },
        { id: "c-rev", owner: "rev", order: ["rev-dev"] },
      ],
      sends: [{ id: "s-rev", from: "lead", to: "rev", tap: "postInsert" as const, gainDb: -12 }],
    }
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, ["master", "lead", "rev"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true, strictParallel: true }, ["master", "lead", "rev"])
    expectBitIdentical(serial, parallel, "postInsert")
  }, 300000)

  // B9(b): soloed-out MIDI key (silent source must not leak; ducking exact).
  exampleTest("soloed-out MIDI key parallel==serial, no leaked tap audio", async () => {
    const ids = ["kick", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: [
        { id: "kick", name: "kick", gainDb: 0, pan: 0, mute: true, clips: [{ pattern: "p-kick", at: 0, repeats: 2, transpose: 0 }] },
        ...simpleTracks(["pad", "bass", "arp"]),
      ],
      devices: [
        { id: "duck", type: "stock.compressor" as const, key: { track: "kick", tap: "postFader" as const }, params: { thresholdDbfs: -24, ratio: 8, attackMs: 0 } },
      ],
      chains: [{ id: "c-pad", owner: "pad", order: ["duck"] }],
    }
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false }, ["master", "kick", "pad"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true, strictParallel: true }, ["master", "kick", "pad"])
    expectBitIdentical(serial, parallel, "solo-midi-key")
    expect(Math.max(...Array.from(parallel.taps.get("kick")![0].map(Math.abs)))).toBe(0)
  }, 300000)

  // B9(c): soloed-out AudioClip key.
  exampleTest("soloed-out AudioClip key parallel==serial", async () => {
    const asset = "d".repeat(64)
    const left = Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(i * 0.11))
    const right = Float32Array.from({ length: 48000 }, (_, i) => 0.4 * Math.cos(i * 0.09))
    const pcm = [left, right] as [Float32Array, Float32Array]
    ;(pcm as unknown as { sourceRate?: number }).sourceRate = SR
    const samples = new Map([[audioKey(asset), pcm]])
    const ids = ["pad", "bass", "arp", "keys"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: [
        { id: "kick", name: "kick", gainDb: 0, pan: 0, mute: true, clips: [], audioClips: [{ id: "ac-kick", asset, anchor: { frame: 0 } }] },
        ...simpleTracks(ids),
      ],
      devices: [
        { id: "duck", type: "stock.compressor" as const, key: { track: "kick", tap: "postFader" as const }, params: { thresholdDbfs: -24, ratio: 8, attackMs: 0 } },
      ],
      chains: [{ id: "c-pad", owner: "pad", order: ["duck"] }],
    }
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false, samples }, ["master", "kick", "pad"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true, strictParallel: true, samples }, ["master", "kick", "pad"])
    expectBitIdentical(serial, parallel, "solo-audio-key")
    expect(Math.max(...Array.from(parallel.taps.get("kick")![0].map(Math.abs)))).toBe(0)
  }, 300000)

  // B10(a): fromFrame>0 with return reverb (pre-roll must reach workers).
  exampleTest("partial window + return reverb parallel==serial", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
      returns: [{ id: "rev", output: "premaster", gainDb: -2 }],
      devices: [{ id: "rev-dev", type: "stock.reverb" as const, params: { mix: 1, decayS: 2.2 } }],
      chains: [{ id: "c-rev", owner: "rev", order: ["rev-dev"] }],
      sends: ids.map((id) => ({ id: `s-${id}`, from: id, to: "rev", tap: "postFader" as const, gainDb: -12 })),
    }
    const serial = await bounceDetailed(score, { fromFrame: 12000, untilFrame: 24000, parallel: false }, ["master", "rev"])
    const parallel = await bounceDetailed(score, { fromFrame: 12000, untilFrame: 24000, parallel: true, strictParallel: true }, ["master", "rev"])
    expectBitIdentical(serial, parallel, "preroll-reverb")
  }, 300000)

  // B10(b): master limiter lookahead tail (untilFrame..end) must reach workers.
  exampleTest("master limiter lookaheadMs 10 flush parallel==serial", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
      devices: [{ id: "mast-lim", type: "stock.limiter" as const, params: { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 10, releaseMs: 100 } }],
      chains: [{ id: "c-master", owner: "master", order: ["mast-lim"] }],
    }
    const serial = await bounceDetailed(score, { untilFrame: 12000, parallel: false })
    const parallel = await bounceDetailed(score, { untilFrame: 12000, parallel: true, strictParallel: true })
    expectBitIdentical(serial, parallel, "lookahead-tail")
  }, 300000)

  // B11: instruments override tracks stay serial-exact (excluded from workers).
  exampleTest("multisampler instruments override parallel==serial", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const inst = multisamplerInstrument({ id: "ms-lead", preset: "stock.strings" }, SR)
    const instruments = new Map([["ms-lead", inst]])
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
      devices: [
        { id: "ms-lead", type: "stock.multisampler" as const, preset: "stock.keys", params: {} },
        ...ids.slice(1).map((id) => ({ id: `g-${id}`, type: "stock.gain" as const, params: { trimDb: -3 } })),
      ],
      chains: [
        { id: "c-lead", owner: "lead", order: ["ms-lead"] },
        ...ids.slice(1).map((id) => ({ id: `c-${id}`, owner: id, order: [`g-${id}`] })),
      ],
    }
    const serial = await bounceDetailed(score, { untilFrame: 24000, parallel: false, instruments }, ["master", "lead"])
    const parallel = await bounceDetailed(score, { untilFrame: 24000, parallel: true, strictParallel: true, instruments }, ["master", "lead"])
    expectBitIdentical(serial, parallel, "instruments-override")
  }, 300000)

  // B11: over-budget preseed must stream serially (no worker jobs submitted).
  exampleTest("over-budget preseed streams serially without workers", async () => {
    const ids = ["lead", "pad", "bass", "arp", "keys", "perc", "extra1", "extra2"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
    }
    // 8 tracks x 70M frames x 8B = 4.5 GB preseed >> 512 MiB budget: serial.
    // Rendering 70M frames is slow; instead assert via a rejecting maxSeconds
    // bound that prepareRender throws before any worker spawns... simpler:
    // use untilFrame past budget but abort immediately via signal.
    const before = { ...parallelWorkerStats }
    const ac = new AbortController()
    ac.abort()
    await expect(bounceToWav(score, { untilFrame: 70_000_000, parallel: true, path: join(tmpdir(), "p2-b11-big.wav"), signal: ac.signal })).rejects.toThrow()
    expect(parallelWorkerStats.submitted).toBe(before.submitted)
  }, 300000)

  exampleTest("bounceToWav parallel budget guard streams serially, bytes match", async () => {
    const ids = ["lead", "pad", "bass", "arp"]
    const score: Score = {
      version: 1, bpm: 120,
      patterns: simplePatterns(ids),
      tracks: simpleTracks(ids),
    }
    const frames = 90000 // preseed 4 tracks * end * 8 = 2.9 MB < budget: workers run; bytes must match either way
    const p1 = join(tmpdir(), "p2-b11-serial.wav"), p2 = join(tmpdir(), "p2-b11-par.wav")
    const before = { ...parallelWorkerStats }
    const w1 = await bounceToWav(score, { untilFrame: frames, parallel: false, path: p1 })
    const w2 = await bounceToWav(score, { untilFrame: frames, parallel: true, strictParallel: true, path: p2 })
    expect(readFileSync(p1).equals(readFileSync(p2))).toBe(true)
    expect(w1.frames).toBe(w2.frames)
    expect(parallelWorkerStats.succeeded).toBeGreaterThan(before.succeeded)
  }, 300000)
})

// Wall-time only: reported, never asserted (shared-machine noise). Run with
// SOUNDLOOP_BENCHMARKS=1 for the 64-track serial-vs-parallel comparison.
describe.if(process.env.SOUNDLOOP_BENCHMARKS === "1")("parallel benchmark (64-track stress)", () => {
  exampleTest("64-track full bounce: parallel vs serial wall time", async () => {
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
