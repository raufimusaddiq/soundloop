import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce, bouncePlan } from "./bounce.ts"
import { compileGraph } from "./mixer.ts"
import type { AutomationLane, Device, Params, Score } from "./types.ts"

const SR = 48000
const SYNTH_TAIL_MS = 300

function scoreWith(devices: Device[], order: string[], extra: Partial<Score> = {}): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices, chains: [{ id: "c", owner: "t", order }],
    ...extra,
  }
}

function deviceScore(type: string, params: Params, automation: AutomationLane[] = []): Score {
  return scoreWith([{ id: "d", type, params }], ["d"], { automation })
}

function tailOf(type: string, params: Params, automation: AutomationLane[] = [], extra: Partial<Score> = {}): number {
  const score = deviceScore(type, params, automation)
  score.bpm = extra.bpm ?? score.bpm
  if (extra.tempoMap !== undefined) score.tempoMap = extra.tempoMap
  return compileGraph(score).nodes.find((n) => n.id === "t")!.inserts[0]!.tailMs
}

const lane = (parameter: string, unit: string, values: number[]): AutomationLane => ({
  id: `a-${parameter}`, device: "d", parameter, unit, curve: "linear",
  points: values.map((value, i) => ({ tick: i * 960, value })),
})

exampleTest("feedback tails cover flanger, phaser, chorus and tape residual", () => {
  expect(tailOf("stock.flanger", { feedback: 0.95, delayMs: 20, depthMs: 3 })).toBeCloseTo(135 * 23, 9)
  expect(tailOf("stock.flanger", { feedback: 0.5, delayMs: 10, depthMs: 5 })).toBeGreaterThan(0)
  expect(tailOf("stock.chorus", { depthMs: 20 })).toBeCloseTo(42, 9)
  expect(tailOf("stock.phaser", { feedback: 0.95, centerHz: 800, depth: 0.5, stages: "4" })).toBeGreaterThan(250)
  expect(tailOf("stock.phaser", { feedback: 0.95, centerHz: 20, depth: 1, stages: "8" })).toBeGreaterThan(10000)
  expect(tailOf("stock.tape", { wowDepthMs: 10, flutterDepthMs: 3 })).toBeCloseTo(13, 9)
  expect(tailOf("stock.tape", {})).toBe(0)
})

exampleTest("automation maxima size reverb and convolver tails", () => {
  const reverb = tailOf("stock.reverb", { decayS: 0.5, preDelayMs: 20 }, [
    lane("decayS", "s", [0.5, 8]), lane("preDelayMs", "ms", [100, 500]),
  ])
  expect(reverb).toBeCloseTo(8500, 9)
  const normalized = tailOf("stock.reverb", { decayS: 0.5 }, [lane("decayS", "normalized", [0.5])])
  expect(normalized).toBeCloseTo(15_045, 9)
  const convolver = tailOf("stock.convolver", { preset: "concert_hall", decayTrimS: 1, preDelayMs: 0 }, [
    lane("decayTrimS", "x", [1, 2]), lane("preDelayMs", "ms", [10, 250]),
  ])
  expect(convolver).toBeCloseTo(250 + 3800 * 2, 9)
})

exampleTest("automation maxima size delay time and feedback", () => {
  const tail = tailOf("stock.delay", { time: 100, feedback: 0.1 }, [
    lane("time", "ms", [100, 800]), lane("feedback", "x", [0.1, 0.9]),
  ])
  const echoes = Math.ceil(Math.log(0.001) / Math.log(0.9))
  expect(tail).toBeCloseTo(800 * echoes, 9)
  const automated = tailOf("stock.delay", { time: 250, feedback: 0.3 }, [
    lane("time", "normalized", [1]),
  ])
  expect(automated).toBeCloseTo(2000 * Math.ceil(Math.log(0.001) / Math.log(0.3)), 9)
})

exampleTest("tempo-synced delay tail uses the slowest tempo in the map", () => {
  const score = scoreWith([{ id: "d", type: "stock.delay", params: { time: "1/4", feedback: 0.3 } }], ["d"], {
    bpm: 120, tempoMap: [{ atTick: 0, bpm: 180 }, { atTick: 480, bpm: 60 }],
  })
  const plan = bouncePlan(score, { sampleRate: SR })
  const echoes = Math.ceil(Math.log(0.001) / Math.log(0.3))
  expect(plan.tapTailMs).toBeCloseTo(SYNTH_TAIL_MS + 1000 * echoes, 9)
  expect(plan.tailFrames).toBe(Math.round(((SYNTH_TAIL_MS + 1000 * echoes) * SR) / 1000))
})

exampleTest("explicit render windows are not extended by tails", () => {
  const score = scoreWith([
    { id: "d", type: "stock.flanger", params: { feedback: 0.95, delayMs: 20, depthMs: 3 } },
  ], ["d"])
  const auto = bouncePlan(score, { sampleRate: SR })
  expect(auto.untilFrame).toBeGreaterThan(auto.scoreEndFrame + 3000 * SR / 1000)
  const fixed = bouncePlan(score, { sampleRate: SR, untilFrame: 12345 })
  expect(fixed.untilFrame).toBe(12345)
  expect(fixed.frames).toBe(12345)
})

exampleTest("flanger feedback tail is rendered past the dry release", async () => {
  const score = scoreWith([
    { id: "syn", type: "stock.synth", params: {} },
    { id: "fl", type: "stock.flanger", params: { feedback: 0.95, delayMs: 20, depthMs: 3, mix: 0.5 } },
  ], ["syn", "fl"])
  const sr = 8000
  const plan = bouncePlan(score, { sampleRate: sr })
  expect(plan.tailFrames).toBeGreaterThan(3000 * sr / 1000)
  const [l] = await bounce(score, { sampleRate: sr })
  const dryEnd = plan.scoreEndFrame + Math.round(SYNTH_TAIL_MS * sr / 1000)
  let peak = 0
  for (let i = dryEnd + 200; i < Math.min(l.length, dryEnd + 2000); i++) peak = Math.max(peak, Math.abs(l[i]!))
  expect(peak).toBeGreaterThan(1e-4)
})

exampleTest("automated drum decay and custom IR determine default end frames", async () => {
  const drum = deviceScore("stock.drum", { bodyDecayMs: 80 }, [lane("bodyDecayMs", "ms", [2000])])
  expect(bouncePlan(drum).tailFrames).toBe(6 * SR)
  const sr = 8000
  const ir = new Float32Array(sr * 6)
  ir[ir.length - 1] = 1
  const score = scoreWith([
    { id: "v", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age<0.002?0.3*v.gate:0}" },
    { id: "conv", type: "stock.convolver", params: { preDelayMs: 0, mix: 1 } },
  ], ["v", "conv"])
  const options = { sampleRate: sr, irAssets: new Map<string, [Float32Array, Float32Array]>([["conv", [ir, ir]]]) }
  const plan = bouncePlan(score, options)
  expect(plan.tailFrames).toBe(ir.length)
  expect(plan.untilFrame).toBe(plan.scoreEndFrame + ir.length)
  const [out] = await bounce(score, options)
  expect(out.length).toBe(plan.untilFrame)
  // The compensated tail ends with the IR's last sample (no extra PART silence).
  expect(Math.max(...out.slice(ir.length - 16, ir.length + 16).map(Math.abs))).toBeGreaterThan(.01)
  expect(bouncePlan(score, { ...options, untilFrame: 1400 }).untilFrame).toBe(1400)
})
