import { assert, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { bounceDetailed } from "./bounce.ts"
import { createScoreDevice, type Device } from "./devices.ts"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import type { Score } from "./types.ts"

type Act = {
  op: "chord-cutoff-lane" | "chord-eq-lane" | "clap-timed-params" | "sidechain-detector"
  pitch: number
  offset: number
}

interface Reply {
  op: Act["op"]
  ok: boolean
  error?: string
  peak?: number
  diff?: number
  nonFinite?: number
  offsetProof?: {
    preDelay: number
    before: number
    atChange: number
    after: number
    expected: number
    blocks: number
  }
  synthProof?: { preDiff: number; postDiff: number; peak: number }
  bounceProof?: { blocks: number; expectedBlocks: number; diff: number; peak: number }
  sidechainProof?: { duckDiff: number; thresholdDiff: number; keyPeak: number; finite: boolean }
}

const SHIMMER_PAD = readFileSync(join(import.meta.dir, "dsp", "patches", "shimmer_pad.js"), "utf8")
const CHORD_FRAMES = 12000

function chordScore(notes: number[], withEq: boolean, lane: boolean): Score {
  const devices: NonNullable<Score["devices"]> = [
    { id: "pad", type: "dsl", source: SHIMMER_PAD, params: { attack: 0.05, release: 0.2 } },
  ]
  const order = ["pad"]
  if (withEq) {
    devices.push({ id: "eq", type: "stock.eq", params: { lpHz: 20000 } })
    order.push("eq")
  }
  const automation: NonNullable<Score["automation"]> = []
  if (lane) {
    automation.push(withEq
      ? {
          id: "lane", device: "eq", parameter: "lpHz", unit: "Hz", curve: "linear",
          points: [{ tick: 0, value: 200 }, { tick: 480, value: 20000 }],
        }
      : {
          id: "lane", device: "pad", parameter: "cutoff", unit: "Hz", curve: "linear",
          points: [{ tick: 0, value: 400 }, { tick: 480, value: 6000 }],
        })
  }
  return {
    version: 1,
    bpm: 120,
    patterns: [{
      id: "p", length: 480,
      notes: notes.map((pitch, i) => ({ id: `n${i}`, at: 0, duration: 240, pitch, velocity: 100 })),
    }],
    tracks: [{
      id: "lead", name: "Lead",
      clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
      gainDb: 0, pan: 0, mute: false,
    }],
    devices,
    chains: [{ id: "c", owner: "lead", order }],
    automation,
  }
}

function compareChannels(
  a: [Float32Array, Float32Array],
  b: [Float32Array, Float32Array],
): { peak: number; diff: number; nonFinite: number } {
  let peak = 0
  let diff = 0
  let nonFinite = 0
  for (let ch = 0; ch < 2; ch++) {
    for (let i = 0; i < a[ch]!.length; i++) {
      const x = a[ch]![i]!
      const y = b[ch]![i]!
      if (!Number.isFinite(x) || !Number.isFinite(y)) nonFinite++
      peak = Math.max(peak, Math.abs(x))
      diff = Math.max(diff, Math.abs(x - y))
    }
  }
  return { peak, diff, nonFinite }
}

let built: ReturnType<typeof buildPlugins> | undefined
function pluginOptions(): PluginRuntimeOptions {
  if (!built) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-automation-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    built = buildPlugins({ cacheDir })
  }
  const entry = (id: string, plugin: string, kind: "instrument" | "effect", latency: number, path: string) => ({
    id, format: "clap" as const, status: "ok" as const, name: plugin, vendor: "Soundloop", version: "1",
    path, kind, headless: true, latency, features: [] as string[], binaryDigest: hashBinaryFile(path),
  })
  return {
    hostPath: built.host,
    inventory: {
      version: 1, updatedAt: "", blocklist: [], trustedRoots: [built.dir],
      plugins: [
        entry("clap:soundloop.testgain", "Test Gain", "effect", 64, built.plugins.testgain),
        entry("clap:soundloop.testsynth", "Test Synth", "instrument", 0, built.plugins.testsynth),
        entry("clap:soundloop.manyparams", "Many Params", "effect", 0, built.plugins.manyparams),
      ],
    },
  }
}

const pluginDevice = (id: string, plugin: string, options: PluginRuntimeOptions): Device =>
  createScoreDevice({ id, type: "plugin", plugin, params: {} }, 48000, options)

const scenarios = host<Record<string, never>, Act, Reply>({
  open: () => ({}),
  async act(_app, a) {
    try {
      if (a.op === "chord-cutoff-lane" || a.op === "chord-eq-lane") {
        const eq = a.op === "chord-eq-lane"
        const notes = (eq ? [0, 4, 7] : [0, 4]).map(interval => a.pitch + interval)
        const auto = await bounceDetailed(chordScore(notes, eq, true), { untilFrame: CHORD_FRAMES })
        const flat = await bounceDetailed(chordScore(notes, eq, false), { untilFrame: CHORD_FRAMES })
        return { op: a.op, ok: true, ...compareChannels(auto.channels, flat.channels) }
      }
      if (a.op === "sidechain-detector") {
        const make = (keyOn: boolean, lane: boolean): Score => ({
          version: 1,
          bpm: 120,
          patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: a.pitch, velocity: 127 }] }],
          tracks: [
            {
              id: "target", name: "Target",
              clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 12 }],
              gainDb: 0, pan: 0, mute: false, solo: true,
            },
            {
              id: "key", name: "Key",
              clips: keyOn ? [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] : [],
              gainDb: 0, pan: 0, mute: false,
            },
          ],
          devices: [
            { id: "ts", type: "stock.synth", params: { waveform: "sine", attackS: 0.001, decayS: 0.1, sustain: 0.8, releaseS: 0.1 } },
            {
              id: "comp", type: "stock.compressor",
              params: { thresholdDbfs: -20, ratio: 10, attackMs: 1, releaseMs: 50 },
              key: { track: "key", tap: "postInsert" },
            },
            { id: "ks", type: "stock.synth", params: { waveform: "sine", attackS: 0.001, decayS: 0.1, sustain: 0.8, releaseS: 0.1 } },
          ],
          chains: [
            { id: "ct", owner: "target", order: ["ts", "comp"] },
            { id: "ck", owner: "key", order: ["ks"] },
          ],
          automation: lane
            ? [{
                id: "a", device: "comp", parameter: "thresholdDbfs", unit: "dBFS", curve: "linear",
                points: [{ tick: 0, value: -20 }, { tick: 480, value: -6 }],
              }]
            : [],
        })
        const until = 12000
        const keyed = await bounceDetailed(make(true, true), { untilFrame: until, tap: "target" })
        const keyless = await bounceDetailed(make(false, true), { untilFrame: until, tap: "target" })
        const flat = await bounceDetailed(make(true, false), { untilFrame: until, tap: "target" })
        const keyOut = await bounceDetailed(make(true, true), { untilFrame: until, tap: "key" })
        let keyPeak = 0
        let finite = true
        for (const ch of keyOut.channels) for (const v of ch) {
          if (!Number.isFinite(v)) finite = false
          keyPeak = Math.max(keyPeak, Math.abs(v))
        }
        const ducked = compareChannels(keyed.channels, keyless.channels)
        const automated = compareChannels(keyed.channels, flat.channels)
        return {
          op: a.op,
          ok: true,
          peak: ducked.peak,
          sidechainProof: { duckDiff: ducked.diff, thresholdDiff: automated.diff, keyPeak, finite },
        }
      }
      const options = pluginOptions()
      // Direct testgain fixture: gain changes after the 64-frame delay fills.
      const gain = pluginDevice("fx", "clap:soundloop.testgain", options)
      let offsetProof: Reply["offsetProof"]
      try {
        const L = new Float32Array(256).fill(1)
        const R = new Float32Array(256).fill(1)
        gain.process(L, R, {
          paramEvents: [
            { offset: 0, parameter: "1", value: 0 },
            { offset: a.offset, parameter: "1", value: -6 },
          ],
        })
        offsetProof = {
          preDelay: L[63]!,
          before: L[a.offset - 1]!,
          atChange: L[a.offset]!,
          after: L[255]!,
          expected: 10 ** (-6 / 20),
          blocks: gain.telemetry().blocks ?? -1,
        }
      } finally {
        gain.dispose?.()
      }
      // A cutoff event must not alter samples before its offset.
      const synthOnce = (secondCutoff?: number): [Float32Array, Float32Array] => {
        const dev = pluginDevice("syn", "clap:soundloop.testsynth", options)
        try {
          const L = new Float32Array(256)
          const R = new Float32Array(256)
          const paramEvents = [{ offset: 0, parameter: "1", value: 8000 }]
          if (secondCutoff !== undefined) paramEvents.push({ offset: a.offset, parameter: "1", value: secondCutoff })
          dev.process(L, R, {
            events: [{ offset: 0, pitch: a.pitch, velocity: 100, durationFrames: 256 }],
            paramEvents,
          })
          return [L, R]
        } finally {
          dev.dispose?.()
        }
      }
      const [synA] = synthOnce()
      const [synB] = synthOnce(100)
      let preDiff = 0
      let postDiff = 0
      let synthPeak = 0
      for (let i = 0; i < 256; i++) {
        const d = Math.abs(synA![i]! - synB![i]!)
        if (i < a.offset) preDiff = Math.max(preDiff, d)
        else postDiff = Math.max(postDiff, d)
        synthPeak = Math.max(synthPeak, Math.abs(synB![i]!))
      }
      // Bounce fixture: automated plugin runs a whole block per graph block, not per sample.
      const score = (lane: boolean): Score => ({
        version: 1,
        bpm: 120,
        patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
        tracks: [{
          id: "lead", name: "Lead",
          clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
          gainDb: 0, pan: 0, mute: false,
        }],
        devices: [{ id: "fx", type: "plugin", plugin: "clap:soundloop.testgain", params: {} }],
        chains: [{ id: "c", owner: "lead", order: ["fx"] }],
        automation: lane
          ? [{
              id: "lane", device: "fx", parameter: "1", unit: "native", curve: "linear",
              points: [{ tick: 0, value: 0 }, { tick: 480, value: -12 }],
            }]
          : [],
      })
      const untilFrame = 768 + a.offset
      const auto = await bounceDetailed(score(true), { plugins: options, untilFrame })
      const flat = await bounceDetailed(score(false), { plugins: options, untilFrame })
      // Testgain applies its gain after a 64-frame delay. The host sends
      // input-timeline events, then removes the delay from the exported PCM.
      for (let i = 0; i < untilFrame; i++) {
        const expected = flat.channels[0][i] * 10 ** ((-12 * (i + 64) / 12000) / 20)
        if (Math.abs(auto.channels[0][i] - expected) > 1e-6)
          throw Error(`gain ramp mismatch at compensated frame ${i}`)
      }
      const cmp = compareChannels(auto.channels, flat.channels)
      const blocks = auto.telemetry.fx?.max.blocks ?? -1
      const expectedBlocks = Math.ceil((untilFrame + auto.plan.latencyFrames) / 256)
      return {
        op: a.op,
        ok: true,
        offsetProof,
        synthProof: { preDiff, postDiff, peak: synthPeak },
        bounceProof: { blocks, expectedBlocks, diff: cmp.diff, peak: cmp.peak },
      }
    } catch (e) {
      return { op: a.op, ok: false, error: String((e as Error)?.message ?? e) }
    }
  },
})

type DenseAction = { lanes: number; hits: number }
const DENSE_NOTE_LEVEL = 0.01

const dense = host<Record<string, never>, DenseAction, {
  diff: number; checkDiff: number; checkMoved: number; nonFinite: number
  blocks: number; limit: string
}>({
  open: () => ({}),
  act(_, { lanes, hits }) {
    const device = pluginDevice("modulated", "clap:soundloop.manyparams", pluginOptions())
    try {
      const left = Float32Array.from({ length: 256 }, (_, i) => (i - 128) / 128)
      const right = left.slice().reverse()
      const original = [left.slice(), right.slice()]
      const ids = Array.from({ length: 69 }, (_, i) => i + 1).filter(i => i !== 3 && i % 10 !== 0)
      const paramEvents = ids.slice(0, lanes).flatMap(id => Array.from({ length: 256 }, (_, offset) => ({
        offset, parameter: String(id), value: (offset * 100 + id) / 256,
      })))
      const events = Array.from({ length: hits }, (_, i) => ({
        offset: i * 13 % 256, pitch: 36 + i % 60, velocity: 100, durationFrames: 32,
      }))
      // Phase 1: check mode on. The plugin must render the automation on the
      // plugin input timeline; a dense storm also splits into sub-block
      // requests, so boundaries are exercised on every generated case.
      device.setParam("70", 1)
      const checked = [left.slice(), right.slice()]
      device.process(checked[0]!, checked[1]!, { paramEvents, events })
      const blocks = device.telemetry().blocks
      // Phase 2: default passthrough preserved for callers.
      device.setParam("70", 0)
      device.process(left, right, { paramEvents, events })
      let limit = ""
      try {
        device.process(left, right, { events: Array(1100).fill({ ...events[0], offset: 0 }) })
      } catch (err) { limit = (err as {code: string}).code }
      // Expected output derived from the same event data, never from the
      // plugin: gain = last param-"1" event value at or before each sample
      // (flushed default 0 before the first event), each note adds
      // DENSE_NOTE_LEVEL from its offset until min(on + duration, block end).
      const gain = new Float64Array(256).fill(NaN)
      for (const e of paramEvents) if (e.parameter === "1") gain[e.offset] = e.value
      let prev = 0
      for (let t = 0; t < 256; t++) {
        if (Number.isNaN(gain[t]!)) gain[t] = prev
        else prev = gain[t]!
      }
      let checkDiff = 0
      let checkMoved = 0
      let nonFinite = 0
      for (let ch = 0; ch < 2; ch++) {
        const inp = original[ch]!
        const out = checked[ch]!
        for (let t = 0; t < 256; t++) {
          let active = 0
          for (const e of events) {
            const end = Math.min(e.offset + e.durationFrames, 256)
            if (e.offset <= t && t < end) active++
          }
          const expected = inp[t]! * (gain[t]! / 100) + DENSE_NOTE_LEVEL * active
          if (!Number.isFinite(out[t]!)) nonFinite++
          checkDiff = Math.max(checkDiff, Math.abs(out[t]! - expected))
          checkMoved = Math.max(checkMoved, Math.abs(expected - inp[t]!))
        }
      }
      const diff = Math.max(...[left, right].map((ch, i) => ch.reduce((delta, value, j) =>
        Math.max(delta, Math.abs(value - original[i][j])), 0)))
      return { diff, checkDiff, checkMoved, nonFinite, blocks, limit }
    } finally { device.dispose?.() }
  },
})

export const denseAutomation = test<DenseAction, undefined, { dense: typeof dense }>({
  id: "clap-dense-automation", maxSteps: 1, hosts: { dense },
  choices: () => [generated<DenseAction>("ramp", g.object({ lanes: g.int(7, 61), hits: g.int(1, 100) }))],
  act(w, a) { w.hosts.dense.send(a) },
  reply(_w, _sent, result) {
    const { diff, checkDiff, checkMoved, nonFinite, blocks, limit } =
      result as { diff: number; checkDiff: number; checkMoved: number; nonFinite: number; blocks: number; limit: string }
    assert(diff === 0, "dense-audio-preserved")
    assert(nonFinite === 0, "dense-check-finite")
    assert(checkDiff < 1e-5, "dense-check-matches-timeline", `checkDiff ${checkDiff}`)
    assert(checkMoved > 0.5, "dense-check-moved-audio", `checkMoved ${checkMoved}`)
    assert(blocks >= 2 && blocks <= 20, "bounded-dense-blocks", `processed ${blocks} blocks`)
    assert(limit === "PLUGIN_EVENT_LIMIT", "single-frame-overflow-rejected", limit)
  },
})

const scenario = (op: Act["op"]): Choice<Act>[] => [generated<Act>(op, g.object({
  op: g.constant(op), pitch: g.int(54, 72), offset: g.int(65, 240),
}))]
const hosts = { scenarios }

export default test<Act, undefined, typeof hosts>({
  id: "automation-chord-cutoff-lane",
  maxSteps: 1,
  hosts,
  choices: () => scenario("chord-cutoff-lane"),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.ok, "chord-cutoff-renders", `render failed: ${r.error}`)
    assert(r.nonFinite === 0, "chord-cutoff-finite", `${r.nonFinite} non-finite samples`)
    assert((r.peak ?? 0) > 0.01, "chord-cutoff-audible", `peak ${r.peak}`)
    assert((r.diff ?? 0) > 0.01, "chord-cutoff-automation-changes-sound", `diff ${r.diff}`)
  },
})

export const chordEq = test<Act, undefined, typeof hosts>({
  id: "automation-chord-eq-lane",
  maxSteps: 1,
  hosts,
  choices: () => scenario("chord-eq-lane"),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.ok, "chord-eq-renders", `render failed: ${r.error}`)
    assert(r.nonFinite === 0, "chord-eq-finite", `${r.nonFinite} non-finite samples`)
    assert((r.peak ?? 0) > 0.01, "chord-eq-audible", `peak ${r.peak}`)
    assert((r.diff ?? 0) > 0.01, "chord-eq-automation-changes-sound", `diff ${r.diff}`)
  },
})

export const clapTimed = test<Act, undefined, typeof hosts>({
  id: "automation-clap-timed-params",
  maxSteps: 1,
  hosts,
  choices: () => scenario("clap-timed-params"),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.ok, "clap-fixture-runs", `fixture failed: ${r.error}`)
    const p = r.offsetProof!
    assert(p.blocks === 1, "clap-one-ipc-block", `blocks ${p.blocks}`)
    assert(p.preDelay === 0, "clap-latency-untouched", `preDelay ${p.preDelay}`)
    assert(Math.abs(p.before - 1) < 1e-5, "clap-gain-before-event", `before ${p.before}`)
    assert(Math.abs(p.atChange - p.expected) < 1e-5, "clap-gain-at-event-offset", `atChange ${p.atChange} expected ${p.expected}`)
    assert(Math.abs(p.after - p.expected) < 1e-5, "clap-gain-after-event", `after ${p.after}`)
    const s = r.synthProof!
    assert(s.peak > 0.001, "testsynth-audible", `peak ${s.peak}`)
    assert(s.preDiff === 0, "testsynth-before-offset-identical", `preDiff ${s.preDiff}`)
    assert(s.postDiff > 1e-6, "testsynth-after-offset-changes", `postDiff ${s.postDiff}`)
    const b = r.bounceProof!
    assert(b.blocks === b.expectedBlocks, "clap-bounce-block-count", `blocks ${b.blocks} expected ${b.expectedBlocks}`)
    assert(b.peak > 0.01, "clap-bounce-audible", `peak ${b.peak}`)
    assert(b.diff > 0.001, "clap-bounce-automation-changes-sound", `diff ${b.diff}`)
  },
})

export const sidechainDetector = test<Act, undefined, typeof hosts>({
  id: "automation-sidechain-detector",
  maxSteps: 1,
  hosts,
  choices: () => scenario("sidechain-detector"),
  act(w, a) { w.hosts.scenarios.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    assert(r.ok, "sidechain-renders", `render failed: ${r.error}`)
    const p = r.sidechainProof!
    assert(p.finite, "sidechain-finite", "non-finite detector output")
    assert(p.keyPeak === 0, "sidechain-detector-key-hidden", `key peak ${p.keyPeak}`)
    assert(p.duckDiff > 0.1, "sidechain-detector-ducks", `duckDiff ${p.duckDiff}`)
    assert(p.thresholdDiff > 0.01, "sidechain-threshold-automation-changes-sound", `thresholdDiff ${p.thresholdDiff}`)
  },
})
