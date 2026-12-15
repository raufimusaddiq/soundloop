import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import { analyzeEachTap, analyzeTapMetrics, bounceDetailed, planRenderMemory } from "./bounce.ts"
import { compileDsl } from "./dsp/compiler.ts"
import type { Score } from "./types.ts"

const BUDGET = 512 * 1024 * 1024
const MAX_FRAMES = 600 * 48000

type Curve = "linear" | "step" | "hold" | "exp" | "log" | "scurve"
type PluginMeta =
  | "deterministic-feature" | "bit-exact-feature" | "deterministic-flag" | "bitExact-flag"
  | "nondeterministic-feature" | "nondeterministic-flag" | "unknown" | "irrelevant-feature"

type Act =
  | {
      op: "delay-automation"; normalized: boolean; baseMs: number; count: number
      sampleRate: number; curve: Curve
      normA: number; normB: number; msA: number; msB: number; tickB: number; critical: boolean
    }
  | {
      op: "aggregate-budget"; kind: "fixed" | "boundary"
      delays: number; baseMs: number; automationMs: number; taps: number; delta: number
    }
  | {
      op: "samples-residency"; count: number; framesA: number; framesB: number
      mode: "distinct" | "shared" | "views"; critical: boolean
    }
  | { op: "dsl-page-rounding"; delays: number[]; legacy: boolean; sampleRate: number }
  | { op: "stream-metrics"; untilFrame: number; tapCount: number }
  | { op: "each-tap"; tapCount: number; meta: PluginMeta; gainDb: number }

interface Reply {
  op: Act["op"]
  code?: string
  bounceCode?: string
  message?: string
  effectBytes?: number
  effectStatic?: number
  effectMulti?: number
  effectSingle?: number
  effectNormMax?: number
  effectNormMin?: number
  effectStaticMax?: number
  effectStaticMin?: number
  fixedBytes?: number
  tapBytes?: number
  totalBytes?: number
  perTapBytes?: number
  frames?: number
  tapIds?: string[]
  batches?: string[][]
  batchBytes?: number[]
  peakBytes?: number
  overBudget?: boolean
  baselineFixed?: number
  delta?: number
  expectedBytes?: number
  sumViewBytes?: number
  dslBytes?: number
  expectedDslBytes?: number
  compiledMemoryBytes?: number
  pageBytesOk?: boolean
  streamBytes?: number
  metricsKind?: Record<string, string>
  metricsReason?: Record<string, string>
  audibility?: Record<string, { audible: boolean; frames: number }>
  renderCount?: number
}

function baseScore(): Score {
  return {
    version: 1,
    bpm: 120,
    patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
    tracks: [{
      id: "lead", name: "Lead",
      clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
      gainDb: 0, pan: 0, mute: false,
    }],
  }
}

function delayScore(count: number, time: number, automationMs: number): Score {
  const score = baseScore()
  const devices = Array.from({ length: count }, (_, i) => ({
    id: `d${i}`, type: "stock.delay", params: { time },
  }))
  score.devices = devices
  score.chains = [{ id: "c", owner: "lead", order: devices.map((d) => d.id) }]
  score.automation = devices.map((d, i) => ({
    id: `a${i}`, device: d.id, parameter: "time", unit: "ms|division" as const,
    curve: "linear" as const, points: [{ tick: 0, value: automationMs }],
  }))
  return score
}

function automationDelayScore(
  count: number, baseMs: number, normalized: boolean, curve: Curve,
  values: number[], tickB: number,
): Score {
  const score = baseScore()
  const devices = Array.from({ length: count }, (_, i) => ({
    id: `d${i}`, type: "stock.delay", params: { time: baseMs },
  }))
  score.devices = devices
  score.chains = [{ id: "c", owner: "lead", order: devices.map((d) => d.id) }]
  score.automation = devices.map((d) => ({
    id: `a-${d.id}`, device: d.id, parameter: "time",
    unit: normalized ? "normalized" : "ms|division",
    curve, points: [
      { tick: 0, value: values[0]! },
      { tick: Math.max(1, tickB), value: values[1] ?? values[0]! },
    ],
  }))
  return score
}

function staticDelayScore(count: number, staticMs: number): Score {
  const score = delayScore(count, staticMs, 0)
  delete score.automation
  return score
}

function planEffect(score: Score, sampleRate: number): number {
  return planRenderMemory(score, { untilFrame: 1000, sampleRate }).effectBytes
}

function compilePages(source: string): { pagesBytes: number; memoryBytes: number } {
  const compiled = compileDsl(source)
  if (!compiled.ok) throw new Error(`dsl-test-source-compiles: ${compiled.error.message}`)
  return {
    pagesBytes: compiled.compiled.layout.pages * 65536,
    memoryBytes: compiled.compiled.layout.memoryBytes,
  }
}

const dslSource = (delaySamples: number): string =>
  `const delays = { echo: ${delaySamples} }\nfunction process(inL, inR, p, s, d, ctx) {\n  const x = readDelay(d.echo, 1)\n  writeDelay(d.echo, inL)\n  return [x, inR]\n}`

const legacyDslSource = "function process(inL, inR, p, s, d, ctx) {\n  return [inL, inR]\n}"

const LEGACY_DELAY_COUNT = 710
const LEGACY_DELAY_MS = 2000

const pluginScore = (gainDb: number): Score => {
  const score = baseScore()
  score.devices = [{
    id: "fx", type: "plugin", plugin: "clap:soundloop.testgain",
    params: gainDb === 0 ? {} : { "1": gainDb },
  }]
  score.chains = [{ id: "c", owner: "lead", order: ["fx"] }]
  return score
}

let built: ReturnType<typeof buildPlugins> | undefined
function pluginOptions(meta: PluginMeta): PluginRuntimeOptions {
  if (!built) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-taps-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    built = buildPlugins({ cacheDir })
  }
  const path = built.plugins.testgain
  const extra: Record<string, unknown> = {}
  if (meta === "deterministic-feature") extra.features = ["deterministic"]
  else if (meta === "bit-exact-feature") extra.features = ["bit-exact"]
  else if (meta === "irrelevant-feature") extra.features = ["utility", "audio-effect"]
  else if (meta === "deterministic-flag") extra.deterministic = true
  else if (meta === "bitExact-flag") extra.bitExact = true
  else if (meta === "nondeterministic-feature") extra.features = ["nondeterministic"]
  else if (meta === "nondeterministic-flag") extra.nondeterministic = true
  return {
    hostPath: built.host,
    inventory: {
      version: 1, updatedAt: "", blocklist: [], trustedRoots: [built.dir],
      plugins: [{
        id: "clap:soundloop.testgain", format: "clap", status: "ok",
        name: "Test Gain", vendor: "Soundloop", version: "1", path,
        kind: "effect", headless: true, latency: 64, features: [],
        binaryDigest: hashBinaryFile(path), ...extra,
      } as never],
    },
  }
}

const errorInfo = (e: unknown): { code?: string; message: string } => {
  const x = e as { code?: string; message?: string }
  return { code: x?.code, message: x?.message ?? String(e) }
}

const scenarios = host<Record<string, never>, Act, Reply>({
  open: () => ({}),
  async act(_app, a) {
    try {
      if (a.op === "delay-automation") {
        const vA = a.normalized ? a.normA / 100 : a.msA
        const vB = a.normalized ? a.normB / 100 : a.msB
        const maxValue = Math.max(vA, vB)
        const multiScore = automationDelayScore(a.count, a.baseMs, a.normalized, a.curve, [vA, vB], a.tickB)
        const singleScore = automationDelayScore(a.count, a.baseMs, a.normalized, a.curve, [maxValue, maxValue], a.tickB)
        const effectBytes = planEffect(multiScore, a.sampleRate)
        const effectSingle = planEffect(singleScore, a.sampleRate)
        const effectStatic = a.normalized
          ? undefined
          : planEffect(staticDelayScore(a.count, Math.max(a.baseMs, maxValue)), a.sampleRate)
        const zeroBaseMax = automationDelayScore(a.count, 0, true, a.curve, [1, 1], a.tickB)
        const zeroBaseMin = automationDelayScore(a.count, 0, true, a.curve, [0, 0], a.tickB)
        return {
          op: a.op,
          effectBytes,
          effectStatic,
          effectMulti: effectBytes,
          effectSingle,
          effectNormMax: planEffect(zeroBaseMax, a.sampleRate),
          effectNormMin: planEffect(zeroBaseMin, a.sampleRate),
          effectStaticMax: planEffect(staticDelayScore(a.count, 2000), a.sampleRate),
          effectStaticMin: planEffect(staticDelayScore(a.count, 0), a.sampleRate),
        }
      }
      if (a.op === "aggregate-budget") {
        if (a.kind === "fixed") {
          const score = delayScore(LEGACY_DELAY_COUNT, 1, LEGACY_DELAY_MS)
          let planCode: string | undefined
          let bounceCode: string | undefined
          let message: string | undefined
          try {
            planRenderMemory(score, { untilFrame: 1000 })
          } catch (e) {
            const info = errorInfo(e)
            planCode = info.code ?? "ERROR"
            message = info.message
          }
          try {
            await bounceDetailed(score, { untilFrame: 1000 })
            bounceCode = "OK"
          } catch (e) {
            bounceCode = errorInfo(e).code ?? "ERROR"
          }
          return { op: a.op, code: planCode, bounceCode, message }
        }
        const score = baseScore()
        const devices = Array.from({ length: a.delays }, (_, i) => ({
          id: `d${i}`, type: "stock.delay", params: { time: a.baseMs },
        }))
        score.devices = devices
        score.chains = [{ id: "c", owner: "master", order: devices.map((d) => d.id) }]
        score.automation = devices.map((d) => ({
          id: `a-${d.id}`, device: d.id, parameter: "time", unit: "ms|division" as const,
          curve: "linear" as const, points: [{ tick: 0, value: a.automationMs }],
        }))
        score.tracks = [
          { id: "lead", name: "Lead", clips: [] },
          { id: "t1", name: "T1", clips: [] },
          { id: "t2", name: "T2", clips: [] },
        ]
        const probe = planRenderMemory(score, { untilFrame: 0 })
        const fixed = probe.fixedBytes
        let frames = Math.floor((BUDGET - fixed) / (8 * a.taps)) + a.delta
        frames = Math.max(1, Math.min(MAX_FRAMES, frames))
        const extras = ["lead", "t1", "t2"].slice(0, Math.max(0, a.taps - 1))
        let memory
        try {
          memory = planRenderMemory(score, { untilFrame: frames }, extras)
        } catch (e) {
          return { op: a.op, code: errorInfo(e).code ?? "ERROR", message: errorInfo(e).message }
        }
        const overBudget = memory.totalBytes > memory.budgetBytes
        let bounceCode = "SKIPPED"
        if (overBudget) {
          try {
            await bounceDetailed(score, { untilFrame: frames }, extras)
            bounceCode = "OK"
          } catch (e) {
            bounceCode = errorInfo(e).code ?? "ERROR"
          }
        }
        return {
          op: a.op, fixedBytes: memory.fixedBytes, tapBytes: memory.tapBytes,
          totalBytes: memory.totalBytes, perTapBytes: memory.perTapBytes, frames: memory.frames,
          tapIds: memory.tapIds, batches: memory.batches, batchBytes: memory.batchBytes,
          peakBytes: memory.peakBytes, overBudget, bounceCode,
        }
      }
      if (a.op === "samples-residency") {
        const score = baseScore()
        const devices: NonNullable<Score["devices"]> = []
        const chains: NonNullable<Score["chains"]> = []
        const tracks = score.tracks
        const samples = new Map<string, [Float32Array, Float32Array]>()
        const buffers = new Set<ArrayBufferLike>()
        let sumViewBytes = 0
        for (let i = 0; i < a.count; i++) {
          const id = `s${i}`
          const frames = i === 0 ? a.framesA : a.framesB
          devices.push({ id, type: "stock.sampler", params: {} })
          if (i > 0) tracks.push({ id: `t${i}`, name: `T${i}`, clips: [] })
          const trackId = i === 0 ? "lead" : `t${i}`
          chains.push({ id: `c${i}`, owner: trackId, order: [id] })
          let pair: [Float32Array, Float32Array]
          if (a.mode === "distinct") {
            pair = [new Float32Array(frames), new Float32Array(frames)]
          } else if (a.mode === "shared") {
            const b = new Float32Array(frames)
            pair = [b, b]
          } else {
            const offset = Math.max(0, Math.floor(frames / 2))
            const backing = new ArrayBuffer((offset + frames) * 4)
            pair = [
              new Float32Array(backing, 0, frames),
              new Float32Array(backing, offset * 4, frames),
            ]
          }
          for (const ch of pair) {
            buffers.add(ch.buffer)
            sumViewBytes += ch.byteLength
          }
          samples.set(id, pair)
        }
        score.devices = devices
        score.chains = chains
        const baseline = planRenderMemory(score, { untilFrame: 1000 })
        const withSamples = planRenderMemory(score, { untilFrame: 1000, samples })
        const expected = [...buffers].reduce((n, b) => n + b.byteLength, 0)
        return {
          op: a.op,
          baselineFixed: baseline.fixedBytes,
          fixedBytes: withSamples.fixedBytes,
          delta: withSamples.fixedBytes - baseline.fixedBytes,
          expectedBytes: expected,
          sumViewBytes,
        }
      }
      if (a.op === "dsl-page-rounding") {
        const sources = a.legacy ? [legacyDslSource] : a.delays.map((n) => dslSource(n))
        const score = baseScore()
        score.devices = sources.map((source, i) => ({ id: `d${i}`, type: "dsl", source, params: {} }))
        score.chains = [{ id: "c", owner: "lead", order: sources.map((_, i) => `d${i}`) }]
        let pagesBytes = 0
        let memoryBytes = 0
        let pageBytesOk = true
        for (const source of sources) {
          const c = compilePages(source)
          pagesBytes += c.pagesBytes
          memoryBytes += c.memoryBytes
          if (c.pagesBytes < c.memoryBytes || c.pagesBytes - c.memoryBytes >= 65536) pageBytesOk = false
        }
        const plan = planRenderMemory(score, { untilFrame: 1000, sampleRate: a.sampleRate })
        return {
          op: a.op, dslBytes: plan.dslBytes, expectedDslBytes: pagesBytes,
          compiledMemoryBytes: memoryBytes, pageBytesOk,
        }
      }
      if (a.op === "stream-metrics") {
        const score = baseScore()
        score.patterns = [{
          id: "p", length: 480,
          notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }],
        }]
        const untilFrame = a.untilFrame
        const taps = a.tapCount === 1 ? [] : ["lead", "master"]
        const baseline = planRenderMemory(score, { untilFrame }, taps)
        const result = await analyzeTapMetrics(score, { untilFrame }, taps)
        const metricsKind: Record<string, string> = {}
        const metricsReason: Record<string, string> = {}
        for (const [id, metrics] of Object.entries(result.taps)) {
          metricsKind[id] = metrics.lufs.kind
          metricsReason[id] = metrics.lufs.kind === "unknown" ? (metrics.lufs.reason ?? "") : ""
        }
        return {
          op: a.op,
          baselineFixed: baseline.fixedBytes,
          fixedBytes: result.memory.fixedBytes,
          delta: result.memory.fixedBytes - baseline.fixedBytes,
          streamBytes: result.memory.streamBytes,
          totalBytes: result.memory.totalBytes,
          frames: result.memory.frames,
          tapIds: result.memory.tapIds,
          metricsKind, metricsReason,
        }
      }
      const taps = a.tapCount === 1 ? ["lead"] : ["lead", "master"]
      const audibility: Record<string, { audible: boolean; frames: number }> = {}
      let renderCount = 0
      await analyzeEachTap(
        pluginScore(a.gainDb),
        { plugins: pluginOptions(a.meta), untilFrame: 256 },
        taps,
        (id, [left]) => {
          renderCount++
          audibility[id] = {
            audible: left.some((x) => Math.abs(x) > 0.001),
            frames: left.length,
          }
        },
      )
      const ok = taps.every((id) => audibility[id]?.audible)
      return { op: a.op, code: ok ? "OK" : "SILENT", audibility, renderCount }
    } catch (e) {
      const info = errorInfo(e)
      return { op: a.op, code: info.code ?? "ERROR", message: info.message }
    }
  },
})

const withHost = { scenarios }

export default test<Act, undefined, typeof withHost>({
  id: "planner-delay-automation",
  maxSteps: 3,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "delay-automation" }>>("delay-automation", g.object({
        op: "delay-automation",
        normalized: g.bool(),
        baseMs: g.int(0, 2000),
        count: g.int(1, 2),
        sampleRate: g.element([44100, 48000]),
        curve: g.element(["linear", "step", "hold", "exp", "log", "scurve"]),
        normA: g.int(0, 100),
        normB: g.int(0, 100),
        msA: g.int(0, 2000),
        msB: g.int(0, 2000),
        tickB: g.int(1, 32),
        critical: false,
      }), 8),
      choice<Act>({
        op: "delay-automation", normalized: true, baseMs: 1, count: 1,
        sampleRate: 48000, curve: "linear", normA: 100, normB: 100, msA: 0, msB: 0,
        tickB: 4, critical: true,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, sent, raw) {
    const r = raw as Reply
    const act = sent.action as Extract<Act, { op: "delay-automation" }>
    assert(r.code !== "ERROR", "planner-delay-automation-succeeds", `code=${r.code} message=${r.message}`)
    if (r.effectBytes === undefined) return
    assert(r.effectBytes > 0, "planner-delay-positive-allocation", `effectBytes=${r.effectBytes}`)
    if (!act.normalized) {
      assert(r.effectBytes === r.effectStatic, "delay-automation-reserves-static-max",
        `automation=${r.effectBytes} static=${r.effectStatic}`)
    }
    assert(r.effectMulti === r.effectSingle, "delay-automation-max-over-points",
      `multi=${r.effectMulti} single=${r.effectSingle}`)
    assert(r.effectNormMax === r.effectStaticMax, "delay-normalized-endpoint-max",
      `normalized1=${r.effectNormMax} static2000=${r.effectStaticMax}`)
    assert(r.effectNormMin === r.effectStaticMin, "delay-normalized-endpoint-min",
      `normalized0=${r.effectNormMin} static0=${r.effectStaticMin}`)
    if (act.critical) {
      assert(r.effectBytes === 768008, "planner-delay-normalized-max", `effectBytes=${r.effectBytes}`)
    }
  },
})

export const delayAggregate = test<Act, undefined, typeof withHost>({
  id: "planner-delay-aggregate-budget",
  maxSteps: 2,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "aggregate-budget" }>>("aggregate-boundary", g.object({
        op: "aggregate-budget",
        kind: g.constant("boundary"),
        delays: g.int(130, 150),
        baseMs: g.int(500, 1200),
        automationMs: g.int(1600, 2000),
        taps: g.int(2, 4),
        delta: g.int(-3, 3),
      }), 8),
      choice<Act>({
        op: "aggregate-budget", kind: "fixed", delays: LEGACY_DELAY_COUNT,
        baseMs: 1, automationMs: LEGACY_DELAY_MS, taps: 1, delta: 0,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, sent, raw) {
    const r = raw as Reply
    const act = sent.action as Extract<Act, { op: "aggregate-budget" }>
    if (act.kind === "fixed") {
      assert(r.code === "RENDER_MEMORY", "planner-aggregate-delay-rejected",
        `code=${r.code} message=${r.message}`)
      assert(r.bounceCode === "RENDER_MEMORY", "aggregate-bounce-rejects-before-allocation",
        `bounceCode=${r.bounceCode}`)
      return
    }
    assert(r.code !== "ERROR" && r.code !== "RENDER_MEMORY", "boundary-plan-succeeds",
      `code=${r.code} message=${r.message}`)
    if (r.totalBytes === undefined || r.fixedBytes === undefined || r.tapBytes === undefined || r.frames === undefined) return
    assert(r.perTapBytes === r.frames * 8, "boundary-per-tap-frames", `perTap=${r.perTapBytes} frames=${r.frames}`)
    assert(r.totalBytes === r.fixedBytes + r.tapBytes, "boundary-total-is-fixed-plus-taps",
      `total=${r.totalBytes} fixed=${r.fixedBytes} taps=${r.tapBytes}`)
    assert(r.tapIds!.length === act.taps, "boundary-all-taps-planned",
      `tapIds=${r.tapIds!.length} expected=${act.taps}`)
    assert(r.tapIds!.length === r.tapBytes! / r.perTapBytes!, "boundary-tap-bytes-per-tap",
      `tapBytes=${r.tapBytes} perTap=${r.perTapBytes}`)
    const batches = r.batches ?? []
    assert(batches.length >= 1, "boundary-has-batches", "no batches planned")
    assert(batches.flat().join(",") === r.tapIds!.join(","), "boundary-batches-cover-taps",
      `batches=${batches.flat().join(",")} taps=${r.tapIds!.join(",")}`)
    assert(batches.every((b) => b.length > 0), "boundary-batches-nonempty", JSON.stringify(batches))
    let maxBatch = r.fixedBytes
    for (let i = 0; i < batches.length; i++) {
      const expectedBytes = r.fixedBytes + batches[i]!.length * r.perTapBytes!
      assert(r.batchBytes![i] === expectedBytes, "boundary-batch-size",
        `batch ${i} bytes=${r.batchBytes![i]} expected=${expectedBytes}`)
      assert(r.batchBytes![i]! <= BUDGET, "boundary-batch-within-budget",
        `batch ${i} bytes=${r.batchBytes![i]}`)
      maxBatch = Math.max(maxBatch, r.batchBytes![i]!)
    }
    assert(r.peakBytes === maxBatch, "boundary-peak-bytes", `peak=${r.peakBytes} expected=${maxBatch}`)
    if (r.overBudget) {
      assert(batches.length >= 2, "boundary-over-budget-splits-batches", `batches=${batches.length}`)
      assert(r.bounceCode === "RENDER_MEMORY", "boundary-bounce-rejects-retained-over-budget",
        `bounceCode=${r.bounceCode}`)
    } else {
      assert(batches.length === 1, "boundary-under-budget-one-batch", `batches=${batches.length}`)
      assert(r.totalBytes <= BUDGET, "boundary-under-budget-total", `total=${r.totalBytes}`)
    }
  },
})

export const samplesResidency = test<Act, undefined, typeof withHost>({
  id: "planner-sample-residency",
  maxSteps: 3,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "samples-residency" }>>("samples-residency", g.object({
        op: "samples-residency",
        count: g.int(1, 2),
        framesA: g.int(1, 2048),
        framesB: g.int(1, 2048),
        mode: g.element(["distinct", "shared", "views"]),
        critical: false,
      }), 8),
      choice<Act>({
        op: "samples-residency", count: 1, framesA: 1000, framesB: 1000,
        mode: "distinct", critical: true,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, sent, raw) {
    const r = raw as Reply
    assert(r.delta === r.expectedBytes, "planner-decoded-sample-residency",
      `delta=${r.delta} expected=${r.expectedBytes}`)
    assert(r.delta! > 0, "planner-sample-residency-positive", `delta=${r.delta}`)
    const act = sent.action as Extract<Act, { op: "samples-residency" }>
    if (act.critical) {
      assert(r.delta === 8000, "planner-sample-residency-legacy", `delta=${r.delta}`)
    }
    if (act.count === 1 && act.mode !== "distinct") {
      assert(r.delta! < r.sumViewBytes!, "planner-sample-residency-unique-buffers",
        `delta=${r.delta} sumViews=${r.sumViewBytes}`)
    }
  },
})

export const dslPages = test<Act, undefined, typeof withHost>({
  id: "planner-dsl-page-rounding",
  maxSteps: 2,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "dsl-page-rounding" }>>("dsl-pages", g.object({
        op: "dsl-page-rounding",
        delays: g.array(g.int(1, 200000), { minLen: 1, maxLen: 2 }),
        legacy: false,
        sampleRate: g.element([44100, 48000]),
      }), 8),
      choice<Act>({
        op: "dsl-page-rounding", delays: [1], legacy: true, sampleRate: 48000,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, sent, raw) {
    const r = raw as Reply
    assert(r.dslBytes !== undefined && r.dslBytes === r.expectedDslBytes, "planner-dsl-wasm-pages",
      `dslBytes=${r.dslBytes} expected=${r.expectedDslBytes}`)
    assert(r.pageBytesOk === true, "planner-dsl-page-bounds", "compiled page bytes do not bound memory")
    assert(r.dslBytes! >= r.compiledMemoryBytes!, "planner-dsl-covers-memory",
      `dslBytes=${r.dslBytes} memory=${r.compiledMemoryBytes}`)
    const act = sent.action as Extract<Act, { op: "dsl-page-rounding" }>
    if (act.legacy) {
      assert(r.dslBytes === 131072, "planner-dsl-legacy-pages", `dslBytes=${r.dslBytes}`)
    }
  },
})

export const streamMetrics = test<Act, undefined, typeof withHost>({
  id: "planner-streaming-lufs-state",
  maxSteps: 1,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "stream-metrics" }>>("stream-metrics", g.object({
        op: "stream-metrics",
        untilFrame: g.int(1000, 26000),
        tapCount: g.int(1, 2),
      }), 8),
      choice<Act>({ op: "stream-metrics", untilFrame: 19199, tapCount: 2 }, 1),
      choice<Act>({ op: "stream-metrics", untilFrame: 19200, tapCount: 2 }, 1),
      choice<Act>({ op: "stream-metrics", untilFrame: 19201, tapCount: 1 }, 1),
      choice<Act>({ op: "stream-metrics", untilFrame: 24000, tapCount: 2 }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, sent, raw) {
    const r = raw as Reply
    const act = sent.action as Extract<Act, { op: "stream-metrics" }>
    assert(r.code !== "ERROR", "stream-metrics-succeeds", `code=${r.code} message=${r.message}`)
    if (r.streamBytes === undefined) return
    assert(r.streamBytes > 0, "planner-streaming-state-positive", `streamBytes=${r.streamBytes}`)
    assert(r.delta === r.streamBytes, "planner-streaming-fixed-delta", `delta=${r.delta} stream=${r.streamBytes}`)
    assert(r.totalBytes === r.fixedBytes, "planner-streaming-no-retained-taps",
      `total=${r.totalBytes} fixed=${r.fixedBytes}`)
    assert(r.frames === act.untilFrame, "planner-streaming-frames", `frames=${r.frames} expected=${act.untilFrame}`)
    assert(r.tapIds!.length === act.tapCount, "planner-streaming-tap-count",
      `taps=${r.tapIds!.join(",")} expected=${act.tapCount}`)
    const lufsBlock = Math.max(1, Math.floor(0.4 * 48000))
    const ids = act.tapCount === 1 ? ["master"] : ["master", "lead"]
    for (const id of ids) {
      assert(r.metricsKind?.[id] !== undefined, "planner-streaming-metrics-present", `missing metrics for ${id}`)
      if (act.untilFrame < lufsBlock) {
        assert(r.metricsKind?.[id] === "unknown" && r.metricsReason?.[id] === "too_short",
          "streaming-lufs-short-window", `${id}: kind=${r.metricsKind?.[id]} reason=${r.metricsReason?.[id]}`)
      } else {
        assert(r.metricsKind?.[id] === "measured", "streaming-lufs-measured-window",
          `${id}: kind=${r.metricsKind?.[id]} reason=${r.metricsReason?.[id]}`)
      }
    }
  },
})

export const eachTapSingle = test<Act, undefined, typeof withHost>({
  id: "each-tap-single-nondeterministic",
  maxSteps: 1,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "each-tap" }>>("each-tap-single", g.object({
        op: "each-tap",
        tapCount: g.constant(1),
        meta: g.element([
          "deterministic-feature", "bit-exact-feature", "deterministic-flag", "bitExact-flag",
          "nondeterministic-feature", "nondeterministic-flag", "unknown", "irrelevant-feature",
        ]),
        gainDb: g.int(-12, 6),
      }), 8),
      choice<Act>({
        op: "each-tap", tapCount: 1, meta: "nondeterministic-feature", gainDb: 0,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "OK", "single-tap-never-rejects-nondeterminism",
      `code=${r.code} message=${r.message}`)
    assert(r.renderCount === 1, "single-tap-rendered-once", `renders=${r.renderCount}`)
    assert(r.audibility?.lead?.frames === 256, "single-tap-window-length",
      `frames=${r.audibility?.lead?.frames}`)
  },
})

export const eachTapMultiUnknown = test<Act, undefined, typeof withHost>({
  id: "each-tap-multi-unknown",
  maxSteps: 1,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "each-tap" }>>("each-tap-multi-unknown", g.object({
        op: "each-tap",
        tapCount: g.constant(2),
        meta: g.element([
          "nondeterministic-feature", "nondeterministic-flag", "unknown", "irrelevant-feature",
        ]),
        gainDb: g.int(-12, 6),
      }), 8),
      choice<Act>({
        op: "each-tap", tapCount: 2, meta: "unknown", gainDb: 0,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "NONDETERMINISTIC_MULTIPASS", "multi-tap-requires-positive-determinism",
      `code=${r.code} message=${r.message}`)
  },
})

export const eachTapMultiDeterministic = test<Act, undefined, typeof withHost>({
  id: "each-tap-multi-deterministic",
  maxSteps: 1,
  hosts: withHost,
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "each-tap" }>>("each-tap-multi-deterministic", g.object({
        op: "each-tap",
        tapCount: g.constant(2),
        meta: g.element([
          "deterministic-feature", "bit-exact-feature", "deterministic-flag", "bitExact-flag",
        ]),
        gainDb: g.int(-12, 6),
      }), 8),
      choice<Act>({
        op: "each-tap", tapCount: 2, meta: "deterministic-feature", gainDb: 0,
      }, 1),
    ]
  },
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "OK", "positive-deterministic-multipass-allowed",
      `code=${r.code} message=${r.message}`)
    assert(r.renderCount === 2, "multi-tap-renders-each-tap", `renders=${r.renderCount}`)
    for (const id of ["lead", "master"] as const) {
      assert(r.audibility?.[id]?.frames === 256, "multi-tap-window-length",
        `${id}: frames=${r.audibility?.[id]?.frames}`)
    }
  },
})
