import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import { analyzeEachTap, analyzeTapMetrics, bounceDetailed, planRenderMemory } from "./bounce.ts"
import { compileDsl } from "./dsp/compiler.ts"
import { TRUE_PEAK_TAPS } from "./perception.ts"
import type { Score } from "./types.ts"

type Act =
  | { op: "delay-normalized" }
  | { op: "delay-aggregate" }
  | { op: "samples-residency" }
  | { op: "dsl-page-rounding" }
  | { op: "stream-metrics-memory" }
  | { op: "each-tap-single-nondeterministic" }
  | { op: "each-tap-multi-unknown" }
  | { op: "each-tap-multi-deterministic" }

interface Reply {
  op: Act["op"]
  effectBytes?: number
  fixedBytes?: number
  baselineFixed?: number
  dslBytes?: number
  expectedBytes?: number
  code?: string
  bounceCode?: string
  message?: string
}

const baseScore = (): Score => ({
  version: 1,
  bpm: 120,
  patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
  tracks: [{
    id: "lead",
    name: "Lead",
    clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
    gainDb: 0,
    pan: 0,
    mute: false,
  }],
})

const delayScore = (count: number, normalized: boolean): Score => {
  const score = baseScore()
  const devices = Array.from({ length: count }, (_, i) => ({
    id: `d${i}`,
    type: "stock.delay",
    params: { time: 1 },
  }))
  score.devices = devices
  score.chains = [{ id: "c", owner: "lead", order: devices.map((d) => d.id) }]
  score.automation = devices.map((d, i) => ({
    id: `a${i}`,
    device: d.id,
    parameter: "time",
    unit: normalized ? "normalized" : "ms|division",
    curve: "linear" as const,
    points: [{ tick: 0, value: normalized ? 1 : 2000 }],
  }))
  return score
}

const pluginScore = (): Score => {
  const score = baseScore()
  score.devices = [{ id: "fx", type: "plugin", plugin: "clap:soundloop.testgain", params: {} }]
  score.chains = [{ id: "c", owner: "lead", order: ["fx"] }]
  return score
}

let built: ReturnType<typeof buildPlugins> | undefined
function pluginOptions(features: string[]): PluginRuntimeOptions {
  if (!built) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-taps-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    built = buildPlugins({ cacheDir })
  }
  const path = built.plugins.testgain
  return {
    hostPath: built.host,
    inventory: {
      version: 1, updatedAt: "", blocklist: [], trustedRoots: [built.dir],
      plugins: [{
        id: "clap:soundloop.testgain", format: "clap", status: "ok",
        name: "Test Gain", vendor: "Soundloop", version: "1", path,
        kind: "effect", headless: true, latency: 64, features, binaryDigest: hashBinaryFile(path),
      }],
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
      if (a.op === "delay-normalized") {
        const plan = planRenderMemory(delayScore(1, true), { untilFrame: 1000 })
        return { op: a.op, effectBytes: plan.effectBytes, fixedBytes: plan.fixedBytes }
      }
      if (a.op === "delay-aggregate") {
        const score = delayScore(710, false)
        let planError: { code?: string; message: string } | undefined
        let fixedBytes: number | undefined
        let effectBytes: number | undefined
        try {
          const plan = planRenderMemory(score, { untilFrame: 1000 })
          fixedBytes = plan.fixedBytes
          effectBytes = plan.effectBytes
        } catch (e) {
          planError = errorInfo(e)
        }
        let bounceCode: string | undefined
        if (planError?.code === "RENDER_MEMORY") {
          try {
            await bounceDetailed(score, { untilFrame: 1000 })
            bounceCode = "OK"
          } catch (e) {
            bounceCode = errorInfo(e).code ?? "ERROR"
          }
        }
        return {
          op: a.op, code: planError?.code, bounceCode,
          message: planError?.message, fixedBytes, effectBytes,
        }
      }
      if (a.op === "samples-residency") {
        const score = baseScore()
        score.devices = [{ id: "s1", type: "stock.sampler", params: {} }]
        score.chains = [{ id: "c", owner: "lead", order: ["s1"] }]
        const plain = planRenderMemory(score, { untilFrame: 1000 })
        const samples = new Map<string, [Float32Array, Float32Array]>([
          ["s1", [new Float32Array(1000), new Float32Array(1000)]],
        ])
        const withSamples = planRenderMemory(score, { untilFrame: 1000, samples })
        return { op: a.op, baselineFixed: plain.fixedBytes, fixedBytes: withSamples.fixedBytes, expectedBytes: 8000 }
      }
      if (a.op === "dsl-page-rounding") {
        const source = "function process(inL, inR, p, s, d, ctx) {\n  return [inL, inR]\n}"
        const compiled = compileDsl(source)
        assert(compiled.ok, "dsl-test-source-compiles", compiled.ok ? "" : compiled.error.message)
        const score = baseScore()
        score.devices = [{ id: "d1", type: "dsl", source, params: {} }]
        score.chains = [{ id: "c", owner: "lead", order: ["d1"] }]
        const plan = planRenderMemory(score, { untilFrame: 1000 })
        return { op: a.op, dslBytes: plan.dslBytes, expectedBytes: compiled.compiled.layout.pages * 65536 }
      }
      if (a.op === "stream-metrics-memory") {
        const score = baseScore()
        const untilFrame = 24000
        const frames = untilFrame
        const baseline = planRenderMemory(score, { untilFrame }, ["lead", "master"])
        const result = await analyzeTapMetrics(score, { untilFrame }, ["lead", "master"])
        const lufsBlock = Math.max(1, Math.floor(0.4 * 48000))
        const lufsHop = Math.max(1, Math.floor(lufsBlock / 4))
        const powers = frames >= lufsBlock ? Math.floor((frames - lufsBlock) / lufsHop) + 1 : 0
        const perTap = 2 * (TRUE_PEAK_TAPS * 4 + lufsBlock * 8) + powers * 8
        return {
          op: a.op,
          baselineFixed: baseline.fixedBytes,
          fixedBytes: result.memory.fixedBytes,
          expectedBytes: result.memory.tapIds.length * perTap,
        }
      }
      const single = a.op === "each-tap-single-nondeterministic"
      const features = single ? ["nondeterministic"] : a.op === "each-tap-multi-unknown" ? [] : ["deterministic"]
      const taps = single ? ["lead"] : ["lead", "master"]
      const audible = new Set<string>()
      await analyzeEachTap(pluginScore(), { plugins: pluginOptions(features), untilFrame: 256 }, taps,
        (id, [left]) => { if (left.some(x => Math.abs(x) > 0.001)) audible.add(id) })
      return { op: a.op, code: taps.every(id => audible.has(id)) ? "OK" : "SILENT" }
    } catch (e) {
      const info = errorInfo(e)
      return { op: a.op, code: info.code ?? "ERROR", message: info.message }
    }
  },
})

const one = (a: Act): Choice<Act>[] => [choice<Act>(a)]
const withHost = { scenarios }

export default test<Act, undefined, typeof withHost>({
  id: "planner-delay-automation",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "delay-normalized" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.effectBytes === 768008, "planner-delay-normalized-max", `effectBytes=${r.effectBytes}`)
  },
})

export const delayAggregate = test<Act, undefined, typeof withHost>({
  id: "planner-delay-aggregate-budget",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "delay-aggregate" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "RENDER_MEMORY", "planner-aggregate-delay-rejected",
      `code=${r.code} fixedBytes=${r.fixedBytes} effectBytes=${r.effectBytes}`)
    assert(r.bounceCode === "RENDER_MEMORY", "aggregate-bounce-rejects-before-allocation",
      `bounceCode=${r.bounceCode}`)
  },
})

export const samplesResidency = test<Act, undefined, typeof withHost>({
  id: "planner-sample-residency",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "samples-residency" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    const delta = (r.fixedBytes ?? 0) - (r.baselineFixed ?? 0)
    assert(delta === r.expectedBytes, "planner-decoded-sample-residency", `delta=${delta} expected=${r.expectedBytes}`)
  },
})

export const dslPages = test<Act, undefined, typeof withHost>({
  id: "planner-dsl-page-rounding",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "dsl-page-rounding" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.dslBytes !== undefined && r.dslBytes === r.expectedBytes, "planner-dsl-wasm-pages", `dslBytes=${r.dslBytes} expected=${r.expectedBytes}`)
  },
})

export const streamMetrics = test<Act, undefined, typeof withHost>({
  id: "planner-streaming-lufs-state",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "stream-metrics-memory" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    const delta = (r.fixedBytes ?? 0) - (r.baselineFixed ?? 0)
    assert(r.expectedBytes !== undefined && delta >= r.expectedBytes, "planner-streaming-lufs-state",
      `delta=${delta} expected>=${r.expectedBytes}`)
  },
})

export const eachTapSingle = test<Act, undefined, typeof withHost>({
  id: "each-tap-single-nondeterministic",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "each-tap-single-nondeterministic" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "OK", "single-tap-never-rejects-nondeterminism",
      `code=${r.code} message=${r.message}`)
  },
})

export const eachTapMultiUnknown = test<Act, undefined, typeof withHost>({
  id: "each-tap-multi-unknown",
  maxSteps: 1,
  hosts: withHost,
  choices: () => one({ op: "each-tap-multi-unknown" }),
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
  choices: () => one({ op: "each-tap-multi-deterministic" }),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.code === "OK", "positive-deterministic-multipass-allowed",
      `code=${r.code} message=${r.message}`)
  },
})
