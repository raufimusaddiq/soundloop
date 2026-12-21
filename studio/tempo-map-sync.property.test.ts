// Focused tempoMap regression tests: block tempo for synced stock devices,
// slowest-tempo delay allocation bounds and deterministic stem-cache reuse.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounce, planRenderMemory } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import { divisionFrames } from "./devices.ts"
import { scoreTickToFrame } from "./score.ts"
import type { Score } from "./types.ts"

const SR = 8000

type Extra = Partial<Pick<Score, "bpm" | "tempoMap">>

function impulseDelayScore(extra: Extra, noteTick = 0, chain: Score["devices"] = []): Score {
  return {
    version: 1,
    bpm: 120,
    ...extra,
    patterns: [{
      id: "p", length: 3840,
      notes: [{ id: "n", at: noteTick, duration: 120, pitch: 60, velocity: 100 }],
    }],
    tracks: [{
      id: "lead", name: "Lead",
      clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
    }],
    devices: [
      { id: "sampler", type: "stock.sampler", params: { attackMs: 0, releaseMs: 0 } },
      ...chain,
      { id: "delay", type: "stock.delay", params: { time: "1/4", feedback: 0, mix: 1, hpHz: 20, lpHz: 20000 } },
    ],
    chains: [{ id: "c", owner: "lead", order: ["sampler", ...chain.map((d) => d.id!), "delay"] }],
  }
}

const impulseSamples = (): Map<string, [Float32Array, Float32Array]> =>
  new Map([["lead", [new Float32Array([1]), new Float32Array([1])]]])

function firstNonZero(left: Float32Array, threshold = 1e-6): number {
  for (let i = 0; i < left.length; i++) if (Math.abs(left[i]!) > threshold) return i
  return -1
}

function synthLfoScore(extra: Extra): Score {
  return {
    version: 1,
    bpm: 120,
    ...extra,
    patterns: [{
      id: "p", length: 3840,
      notes: [{ id: "n", at: 0, duration: 3840, pitch: 60, velocity: 100 }],
    }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [{
      id: "synth", type: "stock.synth",
      params: { waveform: "sine", lfoDest: "amp", lfoShape: "sine", lfoAmount: 1200, lfoRate: "1/4", releaseS: 0.1 },
    }],
    chains: [{ id: "c", owner: "lead", order: ["synth"] }],
  }
}

function delayPlanScore(extra: Extra): Score {
  return {
    version: 1,
    bpm: 120,
    ...extra,
    patterns: [{ id: "p", length: 480, notes: [] }],
    tracks: [{ id: "lead", name: "Lead", clips: [] }],
    devices: [{ id: "delay", type: "stock.delay", params: { time: "1/4" } }],
    chains: [{ id: "c", owner: "lead", order: ["delay"] }],
  }
}

describe("tempoMap drives render-block sync", () => {
  exampleTest("delay division uses the tempoMap at the block, not score.bpm", async () => {
    const score = impulseDelayScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm: 60 }] })
    const frames = divisionFrames("1/4", 60, SR)
    const until = scoreTickToFrame(960, score, SR) + 200
    const [left] = await bounce(score, { sampleRate: SR, untilFrame: Math.max(frames + 16, until), samples: impulseSamples() })
    expect(firstNonZero(left)).toBe(frames)
  })

  exampleTest("delay follows a mid-render tempo step at the device's musical time", async () => {
    const score = impulseDelayScore({
      bpm: 120,
      tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: 480, bpm: 60 }],
    }, 960)
    const noteFrame = scoreTickToFrame(960, score, SR)
    const echo = noteFrame + divisionFrames("1/4", 60, SR)
    const [left] = await bounce(score, { sampleRate: SR, untilFrame: echo + 256, samples: impulseSamples() })
    expect(firstNonZero(left)).toBe(echo)
  })

  exampleTest("synth LFO division matches a constant score at the tempoMap value", async () => {
    const mapped = synthLfoScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm: 60 }] })
    const slow = synthLfoScore({ bpm: 60 })
    const [ml, mr] = await bounce(mapped, { sampleRate: SR, untilFrame: 6000 })
    const [sl, sr] = await bounce(slow, { sampleRate: SR, untilFrame: 6000 })
    expect(ml.length).toBe(sl.length)
    for (let i = 0; i < ml.length; i++) {
      expect(ml[i]).toBe(sl[i]!)
      expect(mr[i]).toBe(sr[i]!)
    }
  })

  exampleTest("a warm stem cache matches cold renders and misses on tempoMap change", async () => {
    const cache = new StemCache()
    const slowMap = synthLfoScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm: 60 }] })
    const fastMap = synthLfoScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm: 120 }] })
    const opts = { sampleRate: SR, untilFrame: 3000 }
    const coldSlow = await bounce(slowMap, opts)
    const warmSlow = await bounce(slowMap, { ...opts, cache })
    const coldFast = await bounce(fastMap, opts)
    const warmFast = await bounce(fastMap, { ...opts, cache })
    expect(warmSlow[0]).toEqual(coldSlow[0])
    expect(warmSlow[1]).toEqual(coldSlow[1])
    expect(warmFast[0]).toEqual(coldFast[0])
    expect(warmFast[1]).toEqual(coldFast[1])
    expect(warmFast[0]).not.toEqual(coldSlow[0])
  })
})

describe("delay allocation bounds use the slowest tempoMap tempo", () => {
  exampleTest("step and linear tempo maps reserve for the slowest end of the map", () => {
    const step = ((bpm: number) => planRenderMemory(
      delayPlanScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm, curve: "step" }] }),
      { sampleRate: SR, untilFrame: 1000 },
    ).effectBytes)
    const linear = ((bpm: number) => planRenderMemory(
      delayPlanScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm: 120, curve: "linear" }, { atTick: 1920, bpm }] }),
      { sampleRate: SR, untilFrame: 1000 },
    ).effectBytes)
    const expected = 2 * (divisionFrames("1/4", 60, SR) + 1) * 4
    expect(step(60)).toBe(expected)
    expect(linear(60)).toBe(expected)
    expect(step(120)).toBe(2 * (divisionFrames("1/4", 120, SR) + 1) * 4)
  })

  propTest("echo timing and allocated delay bytes track a random mapped tempo", { maxRuns: 8 }, property(
    gen.int({ min: 45, max: 180 }), async (bpm) => {
      const score = impulseDelayScore({ bpm: 120, tempoMap: [{ atTick: 0, bpm }] })
      const delay = divisionFrames("1/4", bpm, SR)
      const plan = planRenderMemory(score, { sampleRate: SR, untilFrame: delay + 64 })
      const staticPlan = planRenderMemory(delayPlanScore({ bpm }), { sampleRate: SR, untilFrame: delay + 64 })
      expect(plan.effectBytes).toBe(2 * (delay + 1) * 4)
      expect(staticPlan.effectBytes).toBe(plan.effectBytes)
      const [left] = await bounce(score, { sampleRate: SR, untilFrame: delay + 64, samples: impulseSamples() })
      expect(firstNonZero(left)).toBe(delay)
    }))
})
