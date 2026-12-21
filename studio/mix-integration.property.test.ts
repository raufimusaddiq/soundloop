import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounceDetailed } from "./bounce.ts"
import { renderTempo, scoreTickToFrame } from "./score.ts"
import { slowestBpm } from "./mixer.ts"
import { StemCache } from "./cache.ts"
import type { Score } from "./types.ts"

function echo(bpm: number): Score {
  return {
    version: 1, bpm: 120,
    tempoMap: [{ atTick: 0, bpm, curve: "step" }],
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 96, velocity: 100, pitch: 64 }] }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [
      { id: "click", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age<0.004?0.25*v.gate:0}" },
      { id: "tape", type: "stock.tape", params: { driveDb: 2 } },
      { id: "delay", type: "stock.delay", params: { time: "1/4", feedback: 0, mix: 1, pingPong: true } },
    ],
    automation: [{ id: "fb", device: "delay", parameter: "feedback", curve: "step", unit: "x", points: [{ tick: 0, value: .5 }] }],
    chains: [{ id: "fx", owner: "lead", order: ["click", "tape", "delay"] }],
  }
}

exampleTest("tempo, ping-pong, tape and automated feedback agree on timing across cached renders", async () => {
  const cache = new StemCache()
  await bounceDetailed(echo(120), { untilFrame: 110000, cache })
  const s = echo(60)
  const full = await bounceDetailed(s, { cache })
  const sample = (c: number, at: number) => Math.max(...full.channels[c].slice(at, at + 256).map(Math.abs))
  expect(full.plan.tailFrames).toBeGreaterThanOrEqual(48000 * 9)
  expect(sample(0, 24000)).toBe(0)
  expect(sample(0, 48000)).toBeGreaterThan(.01)
  expect(sample(1, 48000)).toBeLessThan(.001)
  expect(sample(1, 96000)).toBeGreaterThan(.01)
  expect(sample(0, 96000)).toBeLessThan(.001)
  const cut = await bounceDetailed(s, { untilFrame: 110000, cache })
  const warm = await bounceDetailed(s, { untilFrame: 110000, cache })
  for (let c = 0; c < 2; c++) {
    expect(cut.channels[c]).toEqual(full.channels[c].subarray(0, 110000))
    expect(warm.channels[c]).toEqual(cut.channels[c])
  }
})

exampleTest("automated tape stays aligned before, during and after a drive change", async () => {
  for (const rate of [44100, 48000]) {
    const s = echo(120)
    s.devices = s.devices!.slice(0, 2)
    s.devices[1].params = {}
    s.chains![0].order = ["click", "tape"]
    s.tracks[0].clips[0].repeats = 3
    s.automation = [{ id: "drive", device: "tape", parameter: "driveDb", unit: "dB", curve: "step",
      points: [{ tick: 0, value: 0 }, { tick: 480, value: 3 }, { tick: 1440, value: 0 }] }]
    const render = await bounceDetailed(s, { sampleRate: rate })
    expect(render.plan.latencyFrames).toBe(Math.round(rate * .002))
    const x = render.channels[0]
    for (const i of [0, rate / 2, rate]) {
      expect(Math.abs(x[i])).toBeGreaterThan(.1)
      if (i) expect(Math.abs(x[i - 1])).toBeLessThan(1e-5)
    }
  }
})

exampleTest("the tempo step is not rounded to an earlier tick and tick zero replaces the base BPM", () => {
  const s = echo(180)
  s.bpm = 30
  expect(slowestBpm(s)).toBe(180)
  s.tempoMap!.push({ atTick: 960, bpm: 90 })
  const tempo = renderTempo(s, 48000)
  expect(tempo(15999)).toBe(180)
  expect(tempo(16000)).toBe(90)
  expect(tempo(0)).toBe(180)
  s.tempoMap![0].curve = "linear"
  const ramp = renderTempo(s, 48000)
  expect(ramp(scoreTickToFrame(480, s, 48000))).toBeCloseTo(135, 2)
})
