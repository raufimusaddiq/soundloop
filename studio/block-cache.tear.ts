// studio/block-cache.tear.ts — real-renderer differential models for stateful block reuse.
// Supported audio-clip tracks with small-state stock FX chains reuse prefix blocks
// across localized edits; every warm render must equal a cold render bit-for-bit
// (audio and telemetry), restore exact device state at edit boundaries, stay
// within the cache budget, and leave unsupported paths on the cold fallback.
import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { audioKey } from "./audioclip.ts"
import { BLOCK_CACHE_EFFECTS, BLOCK_CACHE_ENTRY_OVERHEAD, BLOCK_CACHE_FRAMES, BlockCache, type BlockCacheStats } from "./block-cache.ts"
import { bounceDetailed, planRenderMemory } from "./bounce.ts"
import { canonical } from "./project.ts"
import type { AudioClip, Score } from "./types.ts"

const SR = 48000
const UNTIL = 50000 // 3 cache blocks: 24576 + 24576 + 848
const CHUNKS = Math.ceil(UNTIL / BLOCK_CACHE_FRAMES)
const ASSET = "a".repeat(64)
const baseL = new Float32Array(UNTIL)
const baseR = new Float32Array(UNTIL)
for (let i = 0; i < UNTIL; i++) {
  const env = 0.04 + 0.45 * (0.5 + 0.5 * Math.sin(i / 2100)) ** 2
  baseL[i] = env * (Math.sin(i * 0.061) + 0.35 * Math.sin(i * 0.47))
  baseR[i] = env * (Math.cos(i * 0.053) + 0.35 * Math.sin(i * 0.39))
}
const samples = new Map([[audioKey(ASSET), [baseL, baseR] as [Float32Array, Float32Array]]])

const SUPPORTED_ORDER = ["g", "eq", "flt", "bc", "gate"]

function fixture(clip2: Partial<AudioClip> = {}, extra: "delay" | "compressor" | "automation" | null = null, clip1GainDb = 0): Score {
  const devices: NonNullable<Score["devices"]> = [
    { id: "g", type: "stock.gain", params: { trimDb: 1, width: 1.2 } },
    { id: "eq", type: "stock.eq", params: {
      hpHz: 120, lpHz: 9000, bellGainDb: 4, bellHz: 800,
      band1Type: "bell", band1Hz: 1500, band1GainDb: 3, band1Q: 1.2,
      band1DynRangeDb: 6, band1DynThresholdDb: -32, band1DynAttackMs: 5, band1DynReleaseMs: 80,
    } },
    { id: "flt", type: "stock.filter", params: { mode: "lp24", cutoffHz: 2400, q: 2.4, driveDb: 4, lfoRateHz: 1.7, lfoDepth: 0.35, mix: 0.9 } },
    { id: "bc", type: "stock.bitcrusher", params: { bits: 9, downsample: 4, mix: 0.4 } },
    { id: "gate", type: "stock.gate", params: { thresholdDbfs: -30, attackMs: 1, holdMs: 20, releaseMs: 60, rangeDb: -30 } },
  ]
  const order = [...SUPPORTED_ORDER]
  if (extra === "delay") {
    devices.push({ id: "x", type: "stock.delay", params: { time: 25, feedback: 0.35, mix: 0.3 } })
    order.push("x")
  } else if (extra === "compressor") {
    devices.push({ id: "x", type: "stock.compressor", params: { thresholdDbfs: -20, ratio: 4, attackMs: 5, releaseMs: 80 } })
    order.push("x")
  }
  return {
    version: 1, bpm: 120, patterns: [],
    tracks: [{
      id: "a", name: "A", clips: [], gainDb: -2, pan: 0.1,
      audioClips: [
        { id: "c1", asset: ASSET, anchor: { frame: 0 }, sourceStartFrame: 0, sourceEndFrame: 40000, gainDb: clip1GainDb },
        { id: "c2", asset: ASSET, anchor: { frame: 49200 }, sourceStartFrame: 0, sourceEndFrame: 10000, ...clip2 },
      ],
    }],
    devices,
    chains: [{ id: "ch", owner: "a", order }],
    ...(extra === "automation" ? { automation: [{
      id: "au", target: { kind: "track" as const, id: "a", parameter: "gainDb" as const },
      unit: "dB", curve: "linear" as const, points: [{ tick: 0, value: -2 }, { tick: 960, value: -6 }],
    }] } : {}),
  }
}

function compareAudio(a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]): string | undefined {
  if (a[0].length !== b[0].length) return `length ${a[0].length} != ${b[0].length}`
  for (let c = 0; c < 2; c++)
    for (let i = 0; i < a[c]!.length; i++)
      if (a[c]![i] !== b[c]![i]) return `${c ? "R" : "L"}[${i}] ${a[c]![i]} != ${b[c]![i]}`
  return undefined
}
function compareTelemetry(a: unknown, b: unknown): string | undefined {
  const ca = canonical(a), cb = canonical(b)
  return ca === cb ? undefined : `telemetry differs: warm=${ca.slice(0, 220)} cold=${cb.slice(0, 220)}`
}
function statsDelta(before: BlockCacheStats, after: BlockCacheStats) {
  return {
    blockHits: after.blockHits - before.blockHits,
    blockMisses: after.blockMisses - before.blockMisses,
    stateRestores: after.stateRestores - before.stateRestores,
    stateFallbacks: after.stateFallbacks - before.stateFallbacks,
    unsupported: after.unsupported - before.unsupported,
    bypasses: after.bypasses - before.bypasses,
    evictions: after.evictions - before.evictions,
    hitFrames: after.hitFrames - before.hitFrames,
  }
}

// ---- stateful random model: edits, renders, unsupported fallbacks -----------
type Act =
  | { op: "render" }
  | { op: "clip2"; frame: number; gainDb: number }
  | { op: "clip1"; gainDb: number }
  | { op: "unsupported"; kind: "delay" | "compressor" | "automation" }
  | { op: "supported" }

interface Reply {
  op: Act["op"]
  mismatch?: string
  telemetryMismatch?: string
  delta?: ReturnType<typeof statsDelta>
  supported?: boolean
  expectRepeat?: boolean
  resident?: number
  budget?: number
}
interface Snap { resident: number; budget: number }
interface App { score: Score; cache: BlockCache; lastRenderKey?: string }

const isSupported = (score: Score): boolean =>
  (score.devices ?? []).every((d) => BLOCK_CACHE_EFFECTS.has(d.type)) && (score.automation ?? []).length === 0

const model = host<App, Act, Reply, Snap>({
  open: () => ({ score: fixture(), cache: new BlockCache(16 * 1024 * 1024) }),
  async act(app, a) {
    if (a.op === "render") {
      const key = canonical(app.score)
      const expectRepeat = app.lastRenderKey === key
      const before = app.cache.stats
      const opts = { sampleRate: SR, untilFrame: UNTIL, samples }
      const warm = await bounceDetailed(app.score, { ...opts, blockCache: app.cache })
      const cold = await bounceDetailed(app.score, opts)
      const after = app.cache.stats
      app.lastRenderKey = key
      const delta = statsDelta(before, after)
      return {
        op: a.op, mismatch: compareAudio(warm.channels, cold.channels),
        telemetryMismatch: compareTelemetry(warm.telemetry, cold.telemetry),
        delta, supported: isSupported(app.score), expectRepeat, resident: after.residentBytes, budget: app.cache.budget,
      }
    }
    const next = structuredClone(app.score)
    if (a.op === "clip2") {
      const c = next.tracks[0]!.audioClips![1]!
      c.anchor = { frame: a.frame }
      c.sourceStartFrame = 0
      c.sourceEndFrame = 10000
      c.gainDb = a.gainDb
    } else if (a.op === "clip1") {
      next.tracks[0]!.audioClips![0]!.gainDb = a.gainDb
    } else if (a.op === "unsupported") {
      next.devices = next.devices!.filter((d) => d.id !== "x")
      next.chains = next.chains!.map((c) => c.owner === "a" ? { ...c, order: [...SUPPORTED_ORDER] } : c)
      delete next.automation
      if (a.kind === "automation") {
        next.automation = [{
          id: "au", target: { kind: "track", id: "a", parameter: "gainDb" },
          unit: "dB", curve: "linear", points: [{ tick: 0, value: -2 }, { tick: 960, value: -6 }],
        }]
      } else {
        const dev: NonNullable<Score["devices"]>[number] = a.kind === "delay"
          ? { id: "x", type: "stock.delay", params: { time: 25, feedback: 0.35, mix: 0.3 } }
          : { id: "x", type: "stock.compressor", params: { thresholdDbfs: -20, ratio: 4, attackMs: 5, releaseMs: 80 } }
        next.devices = [...next.devices!, dev]
        next.chains = next.chains!.map((c) => c.owner === "a" ? { ...c, order: [...SUPPORTED_ORDER, "x"] } : c)
      }
    } else {
      next.devices = next.devices!.filter((d) => d.id !== "x")
      next.chains = next.chains!.map((c) => c.owner === "a" ? { ...c, order: [...SUPPORTED_ORDER] } : c)
      delete next.automation
    }
    app.score = next
    return { op: a.op }
  },
  observe: (app) => ({ resident: app.cache.residentBytes, budget: app.cache.budget }),
})

export default test<Act, undefined, { model: typeof model }>({
  id: "block-cache-stateful-model",
  description: "Stateful block cache stays bit-exact and bounded across localized edits and unsupported fallbacks",
  maxSteps: 10,
  hosts: { model },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "render" }, 4),
      generated<Extract<Act, { op: "clip2" }>>("clip2", g.object({
        op: g.constant("clip2"), frame: g.element([10000, 24576, 30000, 49152, 49200]), gainDb: g.int(-12, 6),
      })),
      generated<Extract<Act, { op: "clip1" }>>("clip1", g.object({ op: g.constant("clip1"), gainDb: g.int(-12, 6) })),
      generated<Extract<Act, { op: "unsupported" }>>("unsupported", g.object({
        op: g.constant("unsupported"), kind: g.element(["delay", "compressor", "automation"] as const),
      })),
      choice<Act>({ op: "supported" }, 2),
    ]
  },
  act(w, a) { w.hosts.model.send(a) },
  reply(_w, sent, raw) {
    if (sent.action.op !== "render") return
    const r = raw as Reply
    assert(r.mismatch === undefined, "warm-matches-cold", r.mismatch ?? "")
    assert(r.telemetryMismatch === undefined, "warm-telemetry-matches-cold", r.telemetryMismatch ?? "")
    assert(r.resident! <= r.budget!, "block-cache-bounded", `resident ${r.resident} > budget ${r.budget}`)
    const d = r.delta!
    if (!r.supported) {
      assert(d.blockHits === 0 && d.blockMisses === 0 && d.stateRestores === 0, "unsupported-no-block-reuse", JSON.stringify(d))
      assert(d.unsupported > 0, "unsupported-counted", JSON.stringify(d))
    } else {
      assert(d.unsupported === 0, "supported-no-unsupported-count", JSON.stringify(d))
      assert(d.blockHits + d.blockMisses > 0, "supported-blocks-planned", JSON.stringify(d))
      if (r.expectRepeat) {
        assert(d.blockHits === CHUNKS && d.blockMisses === 0 && d.stateRestores === 0, "repeat-all-hit", JSON.stringify(d))
        assert(d.hitFrames === UNTIL, "repeat-hit-frames", JSON.stringify(d))
      }
    }
  },
  check(w) {
    const s = w.snapshots.model
    assert(s.resident <= s.budget, "cache-within-budget", `resident ${s.resident} > budget ${s.budget}`)
  },
})

// ---- exact scenario matrix: boundaries, state restores, bounded fallback ----
type MatrixAct = { op: "matrix"; lateGain: number; earlyGain: number }
interface MatrixReply {
  audioMismatch?: string
  telemetryMismatch?: string
  counterMismatch?: string
  memoryMismatch?: string
}
const matrixHost = host<null, MatrixAct, MatrixReply>({
  open: () => null,
  async act(_app, a) {
    const lateGain = a.lateGain === 0 ? -3 : a.lateGain
    const earlyGain = a.earlyGain === 0 ? -4 : a.earlyGain
    const opts = { sampleRate: SR, untilFrame: UNTIL, samples }
    const base = fixture()
    const editGain = fixture({ gainDb: lateGain })
    let audioMismatch: string | undefined
    let telemetryMismatch: string | undefined
    const counterIssues: string[] = []
    const memoryIssues: string[] = []
    const check = (label: string, warm: Awaited<ReturnType<typeof bounceDetailed>>, cold: Awaited<ReturnType<typeof bounceDetailed>>) => {
      const am = compareAudio(warm.channels, cold.channels)
      if (am && !audioMismatch) audioMismatch = `${label}: ${am}`
      const tm = compareTelemetry(warm.telemetry, cold.telemetry)
      if (tm && !telemetryMismatch) telemetryMismatch = `${label}: ${tm}`
    }
    const expectStats = (label: string, cache: BlockCache, before: BlockCacheStats, want: Partial<ReturnType<typeof statsDelta>>) => {
      const after = cache.stats
      if (after.residentBytes > cache.budget) memoryIssues.push(`${label}: resident ${after.residentBytes} > ${cache.budget}`)
      const d = statsDelta(before, after)
      for (const [k, v] of Object.entries(want))
        if (d[k as keyof typeof d] !== v)
          counterIssues.push(`${label}: ${k} ${d[k as keyof typeof d]} != ${v} (${JSON.stringify(d)})`)
    }
    // Direct cache accounting: zero budget rejects everything, small budgets cap slot count,
    // and getState/getBlock hits refresh both LRU queues.
    const pair = (): [Float32Array, Float32Array] => [new Float32Array(4), new Float32Array(4)]
    const zeroCache = new BlockCache(0)
    if (zeroCache.putBlock("p", { pair: pair(), telemetry: {}, windowKey: "w" })) memoryIssues.push("zero budget admitted block")
    if (zeroCache.putState("p", [Float64Array.of(1)])) memoryIssues.push("zero budget admitted state")
    if (zeroCache.residentBytes !== 0 || zeroCache.stats.cachedBlocks !== 0 || zeroCache.stats.cachedStates !== 0)
      memoryIssues.push("zero budget accumulated slots")
    const micro = new BlockCache(512)
    for (let i = 0; i < 100; i++) {
      micro.putState(`k${i}`, [Float64Array.of(1)])
      micro.putBlock(`b${i}`, { pair: pair(), telemetry: {}, windowKey: "w" })
    }
    if (micro.residentBytes > 512 || micro.stats.cachedBlocks + micro.stats.cachedStates > Math.floor(512 / BLOCK_CACHE_ENTRY_OVERHEAD))
      memoryIssues.push(`small budget slots/resident unbounded: ${micro.stats.cachedBlocks + micro.stats.cachedStates} / ${micro.residentBytes}`)
    const probeS = new BlockCache(4096)
    probeS.putState("a", [Float64Array.of(1)])
    const stateBytes = probeS.residentBytes
    if (stateBytes <= 0) memoryIssues.push("state entry missing overhead accounting")
    const lruS = new BlockCache(stateBytes * 2)
    lruS.putState("a", [Float64Array.of(1)]); lruS.putState("b", [Float64Array.of(1)])
    lruS.getState("a")
    lruS.putState("c", [Float64Array.of(1)])
    if (lruS.peekState("a") === undefined || lruS.peekState("c") === undefined || lruS.peekState("b") !== undefined)
      memoryIssues.push("getState did not refresh state LRU")
    const probeB = new BlockCache(4096)
    probeB.putBlock("a", { pair: pair(), telemetry: {}, windowKey: "w" })
    const blockBytes = probeB.residentBytes
    if (blockBytes <= 16) memoryIssues.push("block entry missing metadata overhead")
    const lruB = new BlockCache(blockBytes * 2)
    lruB.putBlock("a", { pair: pair(), telemetry: {}, windowKey: "w" }); lruB.putBlock("b", { pair: pair(), telemetry: {}, windowKey: "w" })
    lruB.getBlock("a")
    lruB.putBlock("c", { pair: pair(), telemetry: {}, windowKey: "w" })
    if (lruB.peekBlock("a") === undefined || lruB.peekBlock("c") === undefined || lruB.peekBlock("b") !== undefined)
      memoryIssues.push("getBlock did not refresh block LRU")

    const cache = new BlockCache(4 * 1024 * 1024)
    const coldBase = await bounceDetailed(base, opts)
    let before = cache.stats
    const warmBase = await bounceDetailed(base, { ...opts, blockCache: cache })
    expectStats("cold-fill", cache, before, { blockHits: 0, blockMisses: 3, stateRestores: 0, unsupported: 0 })
    check("cold-fill", warmBase, coldBase)
    before = cache.stats
    const warmRepeat = await bounceDetailed(base, { ...opts, blockCache: cache })
    expectStats("repeat-all-hit", cache, before, { blockHits: 3, blockMisses: 0, stateRestores: 0, hitFrames: UNTIL })
    check("repeat-all-hit", warmRepeat, coldBase)

    // Edit inside chunk 2 only: chunks 0..1 hit, then state snapshot restored at 49152.
    before = cache.stats
    const warmEdit = await bounceDetailed(editGain, { ...opts, blockCache: cache })
    const coldEdit = await bounceDetailed(editGain, opts)
    expectStats("late-edit", cache, before, { blockHits: 2, blockMisses: 1, stateRestores: 1, hitFrames: 2 * BLOCK_CACHE_FRAMES })
    check("late-edit", warmEdit, coldEdit)

    // Clip begins exactly at cache block boundaries.
    before = cache.stats
    const boundary2 = fixture({ anchor: { frame: 49152 } })
    const warmB2 = await bounceDetailed(boundary2, { ...opts, blockCache: cache })
    const coldB2 = await bounceDetailed(boundary2, opts)
    expectStats("boundary-chunk2", cache, before, { blockHits: 2, blockMisses: 1, stateRestores: 1, hitFrames: 2 * BLOCK_CACHE_FRAMES })
    check("boundary-chunk2", warmB2, coldB2)
    before = cache.stats
    const boundary1 = fixture({ anchor: { frame: 24576 } })
    const warmB1 = await bounceDetailed(boundary1, { ...opts, blockCache: cache })
    const coldB1 = await bounceDetailed(boundary1, opts)
    expectStats("boundary-chunk1", cache, before, { blockHits: 1, blockMisses: 2, stateRestores: 1, hitFrames: BLOCK_CACHE_FRAMES })
    check("boundary-chunk1", warmB1, coldB1)

    // Edit in the middle of chunk 1 and in chunk 0 (no prefix reuse).
    before = cache.stats
    const mid = fixture({ anchor: { frame: 30000 } })
    const warmMid = await bounceDetailed(mid, { ...opts, blockCache: cache })
    const coldMid = await bounceDetailed(mid, opts)
    expectStats("mid-chunk-edit", cache, before, { blockHits: 1, blockMisses: 2, stateRestores: 1, hitFrames: BLOCK_CACHE_FRAMES })
    check("mid-chunk-edit", warmMid, coldMid)
    before = cache.stats
    const first = fixture({ anchor: { frame: 10000 }, gainDb: earlyGain })
    const warmFirst = await bounceDetailed(first, { ...opts, blockCache: cache })
    const coldFirst = await bounceDetailed(first, opts)
    expectStats("first-chunk-edit", cache, before, { blockHits: 0, blockMisses: 3, stateRestores: 0, hitFrames: 0 })
    check("first-chunk-edit", warmFirst, coldFirst)

    // Unsupported paths stay cold: another matrix action covers compressor and automation.
    before = cache.stats
    const unsupported = fixture({}, "delay")
    const residentBefore = cache.stats.residentBytes
    const warmU = await bounceDetailed(unsupported, { ...opts, blockCache: cache })
    const coldU = await bounceDetailed(unsupported, opts)
    expectStats("unsupported-delay", cache, before, { blockHits: 0, blockMisses: 0, stateRestores: 0, unsupported: 1 })
    if (cache.stats.residentBytes !== residentBefore) memoryIssues.push("unsupported-delay: cache mutated")
    check("unsupported-delay", warmU, coldU)

    // A changed render window must not reuse telemetry cached for another window.
    before = cache.stats
    const winOpts = { sampleRate: SR, fromFrame: 1000, untilFrame: 59000, samples }
    const warmWin = await bounceDetailed(base, { ...winOpts, blockCache: cache })
    const coldWin = await bounceDetailed(base, winOpts)
    expectStats("window-change", cache, before, { blockHits: 0, blockMisses: 3, stateRestores: 0 })
    check("window-change", warmWin, coldWin)

    // Scope rejects no-FX, muted and soloed tracks without allocating cache entries.
    for (const [label, score] of [
      ["no-fx", (() => { const x = fixture(); x.devices = []; x.chains = []; return x })()],
      ["muted", (() => { const x = fixture(); x.tracks[0]!.mute = true; return x })()],
      ["solo", (() => { const x = fixture(); x.tracks[0]!.solo = true; return x })()],
    ] as const) {
      const residentBefore = cache.stats.residentBytes
      before = cache.stats
      const warmS = await bounceDetailed(score, { ...opts, blockCache: cache })
      const coldS = await bounceDetailed(score, opts)
      expectStats(`unsupported-${label}`, cache, before, { blockHits: 0, blockMisses: 0, stateRestores: 0, unsupported: 1 })
      if (cache.stats.residentBytes !== residentBefore) memoryIssues.push(`${label}: cache mutated`)
      check(`unsupported-${label}`, warmS, coldS)
    }

    // Memory planning accounts for block-cache retention + transient pending chunks;
    // a cache too large for the render budget is bypassed cleanly.
    const planned = planRenderMemory(base, { ...opts, blockCache: cache })
    if (planned.blockCacheResidentBytes !== cache.residentBytes || planned.blockCacheTransientBytes <= 0)
      memoryIssues.push(`plan missing block cache accounting: ${JSON.stringify(planned)}`)
    if (planned.fixedBytes < cache.residentBytes + planned.blockCacheTransientBytes)
      memoryIssues.push("plan fixedBytes does not include block cache retention")
    const hugePlanCache = new BlockCache(600 * 1024 * 1024)
    const hugePlan = planRenderMemory(base, { ...opts, blockCache: hugePlanCache })
    if (hugePlan.fixedBytes > hugePlan.budgetBytes || hugePlan.blockCacheResidentBytes !== 0 || hugePlan.blockCacheTransientBytes !== 0)
      memoryIssues.push("huge cache not bypassed in memory plan")
    if (hugePlanCache.stats.bypasses !== 1) counterIssues.push("huge plan bypass counter")
    const huge = new BlockCache(600 * 1024 * 1024)
    const warmHuge = await bounceDetailed(base, { ...opts, blockCache: huge })
    check("memory-bypass", warmHuge, coldBase)
    if (huge.stats.bypasses !== 1 || huge.stats.blockHits !== 0 || huge.stats.blockMisses !== 0 || huge.residentBytes !== 0)
      counterIssues.push(`memory bypass touched cache: ${JSON.stringify(huge.stats)}`)
    const zero = new BlockCache(0)
    const warmZero = await bounceDetailed(base, { ...opts, blockCache: zero })
    check("zero-budget", warmZero, coldBase)
    if (zero.stats.bypasses !== 1 || zero.residentBytes !== 0 || zero.stats.cachedBlocks !== 0) memoryIssues.push("zero budget bypass")

    // Bounded cache: evictions force fallback/recompute yet stay bit-exact and within budget.
    const budget = 250_000
    const small = new BlockCache(budget)
    const warmSmallBase = await bounceDetailed(base, { ...opts, blockCache: small })
    if (small.residentBytes > budget) memoryIssues.push(`budget: resident ${small.residentBytes} > ${budget}`)
    check("budget-base", warmSmallBase, coldBase)
    const warmSmallEdit = await bounceDetailed(editGain, { ...opts, blockCache: small })
    if (small.residentBytes > budget) memoryIssues.push(`budget-edit: resident ${small.residentBytes} > ${budget}`)
    check("budget-edit", warmSmallEdit, coldEdit)
    if (small.stats.evictions === 0) counterIssues.push("budget: expected evictions")
    return {
      ...(audioMismatch ? { audioMismatch } : {}),
      ...(telemetryMismatch ? { telemetryMismatch } : {}),
      ...(counterIssues.length ? { counterMismatch: counterIssues.join("; ") } : {}),
      ...(memoryIssues.length ? { memoryMismatch: memoryIssues.join("; ") } : {}),
    }
  },
})
export const blockCacheScenarios = test<MatrixAct, undefined, { matrix: typeof matrixHost }>({
  id: "block-cache-edit-boundaries-and-fallbacks",
  description: "Warm block reuse equals cold renders across chunk-boundary edits, state restores, unsupported paths and bounded caches",
  maxSteps: 1,
  hosts: { matrix: matrixHost },
  choices(): Choice<MatrixAct>[] {
    return [generated<MatrixAct>("matrix", g.object({ op: g.constant("matrix"), lateGain: g.int(-9, 3), earlyGain: g.int(-9, 3) }))]
  },
  act(w, a) { w.hosts.matrix.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as MatrixReply
    assert(r.audioMismatch === undefined, "warm-matches-cold", r.audioMismatch ?? "")
    assert(r.telemetryMismatch === undefined, "warm-telemetry-matches-cold", r.telemetryMismatch ?? "")
    assert(r.counterMismatch === undefined, "reuse-counters-exact", r.counterMismatch ?? "")
    assert(r.memoryMismatch === undefined, "cache-bounded", r.memoryMismatch ?? "")
  },
})

// ---- eviction-pressure stateful model: hits under eviction stay exact ----
const EVICT_BUDGET = 2 * (BLOCK_CACHE_FRAMES * 8 + 600) + 4000
function evictionFixture(clip2GainDb = 0): Score {
  return {
    version: 1, bpm: 120, patterns: [],
    tracks: [{
      id: "a", name: "A", clips: [], gainDb: -2, pan: 0.1,
      audioClips: [
        { id: "c1", asset: ASSET, anchor: { frame: 0 }, sourceStartFrame: 0, sourceEndFrame: 40000, gainDb: 0 },
        { id: "c2", asset: ASSET, anchor: { frame: 49200 }, sourceStartFrame: 0, sourceEndFrame: 800, gainDb: clip2GainDb },
      ],
    }],
    devices: [
      { id: "g", type: "stock.gain", params: { trimDb: 0.1 + 5 * 0.0137, width: 1.2 } },
      { id: "gate", type: "stock.gate", params: { thresholdDbfs: -30, attackMs: 1, holdMs: 20, releaseMs: 60, rangeDb: -30 } },
    ],
    chains: [{ id: "ch", owner: "a", order: ["g", "gate"] }],
  } as Score
}
type EvictionAct =
  | { op: "render" }
  | { op: "clip2"; frame: number; gainDb: number }
interface EvictionReply {
  op: EvictionAct["op"]
  audioMismatch?: string
  telemetryMismatch?: string
  delta?: ReturnType<typeof statsDelta>
  resident: number
  budget: number
  hitUnderEviction: boolean
}
interface EvictionSnap { resident: number; budget: number; hitUnderEviction: boolean }
interface EvictionApp { score: Score; cache: BlockCache; hitUnderEviction: boolean }
const evictionModel = host<EvictionApp, EvictionAct, EvictionReply, EvictionSnap>({
  open: () => ({ score: evictionFixture(), cache: new BlockCache(EVICT_BUDGET), hitUnderEviction: false }),
  async act(app, a) {
    if (a.op !== "render") {
      const next = structuredClone(app.score)
      const c = next.tracks[0]!.audioClips![1]!
      c.anchor = { frame: a.frame }
      c.gainDb = a.gainDb
      app.score = next
      return {
        op: a.op, resident: app.cache.residentBytes, budget: app.cache.budget,
        hitUnderEviction: app.hitUnderEviction,
      }
    }
    const opts = { sampleRate: SR, untilFrame: UNTIL, samples }
    const before = app.cache.stats
    const warm = await bounceDetailed(app.score, { ...opts, blockCache: app.cache })
    const cold = await bounceDetailed(app.score, opts)
    const after = app.cache.stats
    const delta = statsDelta(before, after)
    if (delta.blockHits > 0 && delta.evictions > 0) app.hitUnderEviction = true
    return {
      op: a.op,
      audioMismatch: compareAudio(warm.channels, cold.channels),
      telemetryMismatch: compareTelemetry(warm.telemetry, cold.telemetry),
      delta, resident: after.residentBytes, budget: app.cache.budget,
      hitUnderEviction: app.hitUnderEviction,
    }
  },
  observe: (app) => ({ resident: app.cache.residentBytes, budget: app.cache.budget, hitUnderEviction: app.hitUnderEviction }),
})
export const blockCacheEviction = test<EvictionAct, undefined, { eviction: typeof evictionModel }>({
  id: "block-cache-eviction-pressure",
  description: "Eviction-pressure block hits preserve exact audio and telemetry across warm repeated and edited renders",
  maxSteps: 4,
  hosts: { eviction: evictionModel },
  choices(w): Choice<EvictionAct>[] {
    if (w.step <= 2) return [choice<EvictionAct>({ op: "render" })]
    if (w.step === 3) return [generated<Extract<EvictionAct, { op: "clip2" }>>("clip2", g.object({
      op: g.constant("clip2"), frame: g.element([49152, 49200, 49500]), gainDb: g.int(-9, 3),
    }))]
    return [choice<EvictionAct>({ op: "render" })]
  },
  act(w, a) { w.hosts.eviction.send(a) },
  reply(_w, sent, raw) {
    const r = raw as EvictionReply
    assert(r.resident <= r.budget, "cache-bounded", `resident ${r.resident} > budget ${r.budget}`)
    if (sent.action.op !== "render") return
    assert(r.audioMismatch === undefined, "warm-matches-cold", r.audioMismatch ?? "")
    assert(r.telemetryMismatch === undefined, "warm-telemetry-matches-cold", r.telemetryMismatch ?? "")
    const d = r.delta!
    assert(d.blockHits + d.blockMisses > 0, "supported-blocks-planned", JSON.stringify(d))
  },
  check(w) {
    const s = w.snapshots.eviction
    assert(s.resident <= s.budget, "cache-within-budget", `resident ${s.resident} > budget ${s.budget}`)
    if (w.step >= 2)
      assert(s.hitUnderEviction, "hit-reuse-under-eviction", "no render reused cached blocks while evicting")
  },
})
