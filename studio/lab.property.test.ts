import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createDslDevice } from "./dsp/device.ts"
import { contribution, integrity } from "./lab.ts"
import { modulate, players } from "./music.ts"
import { layers } from "./listening.ts"
import { validateScore } from "./score.ts"
import type { Score } from "./types.ts"

const sr = 48000
const model = `const delays={body:3,guide:512};
const params={hz:{min:100,max:5000,default:440}};
function process(l,r,p,s,d,ctx){
  return [resonate(d.body,l,p.hz,0.12),waveguide(d.guide,r,p.hz,-0.75,0)]
}`

propTest("model-impulse-period-decay-and-signed-round-trip", property(
  gen.int({ min: 12, max: 470 }), gen.int({ min: 1, max: 255 }), (period, split) => {
    const dev = createDslDevice({ source: model, params: { hz: sr / period } }, sr)
    const a = new Float32Array(3 * period + 2)
    a[0] = 1
    const b = a.slice()
    dev.process(a.subarray(0, split), b.subarray(0, split))
    if (split < a.length) dev.process(a.subarray(split), b.subarray(split))
    for (let lap = 1; lap <= 3; lap++) {
      const i = lap * period
      expect(b[i]).toBeCloseTo((-0.75) ** lap, 5)
      expect(b[i - 1]).toBeCloseTo(0, 5)
      expect(a[i + 1]).toBeCloseTo(Math.sin(2 * Math.PI / period) * 0.001 ** ((i + 1) / (sr * 0.12)), 5)
    }
  }))

propTest("reflections-use-distance-and-conserve-pan-power", property(
  gen.int({ min: 145, max: 800 }), gen.int({ min: -100, max: 100 }), (frames, pan) => {
    const meters = 343 * frames / sr
    const source = `const delays={path:810};
    function process(l,r,p,s,d,ctx){
      const x=reflect(d.path,${meters},0.8)
      writeDelay(d.path,l)
      return [x*panL(${pan / 100}),x*panR(${pan / 100})]
    }`
    const dev = createDslDevice({ source }, sr)
    const l = new Float32Array(820), r = l.slice()
    l[0] = 1
    dev.process(l, r)
    expect(Math.hypot(l[frames], r[frames])).toBeCloseTo(0.8 / meters, 6)
    expect(l.findIndex((x, i) => Math.hypot(x, r[i]) > 1e-6)).toBe(frames)
  }))

propTest("note-release-and-detuning-survive-block-boundaries", property(
  gen.int({ min: 30, max: 500 }), durationFrames => {
    const source = `function voice(v,p,s,d){
      if(v.gate) return tune(v.freq,1200)/1000
      return v.duration + v.releaseAge
    }`
    const dev = createDslDevice({ source }, sr)
    const l = new Float32Array(768)
    dev.process(l, l.slice(), { events: [{ offset: 13, pitch: 69, velocity: 90, durationFrames }] })
    expect(l[12]).toBe(0)
    expect(l[13]).toBeCloseTo(0.88)
    expect(l[13 + durationFrames + 1]).toBeCloseTo((durationFrames + 1) / sr, 6)
    expect(l[700]).toBeCloseTo(687 / sr, 6)
  }))

propTest("players-preserve-dense-written-parts-and-replay", property(
  gen.int({ min: 0, max: 99999 }), gen.int({ min: 1, max: 64 }), (seed, step) => {
    const part = { id: "p", length: step * 20, notes: Array.from({ length: 20 }, (_, i) =>
      ({ id: `n${i}`, at: i * step, duration: step, velocity: 100, pitch: 62 })) }
    const opts = { count: 3, atTicks: 70, durationTicks: 70, cents: 8, width: 0.7, velocity: 40 }
    const section = players(part, seed, opts)
    expect(players(part, seed, opts)).toEqual(section)
    const score = validateScore({ version: 1, bpm: 100, patterns: section.map(p => p.pattern),
      tracks: section.map(({ pattern, pan }) => ({ id: pattern.id, name: "part", pan,
        clips: [{ at: 0, repeats: 1, transpose: 0, pattern: pattern.id }] })) })
    expect(layers(score).active).toBe(3)
    for (const { pattern } of section) expect(pattern.notes.map(n => n.id)).toEqual(part.notes.map(n => n.id))
  }))

propTest("modulation-combines-at-independent-breakpoints", property(gen.int({ min: 1, max: 959 }), tick => {
  const points = modulate(0.5, [
    { depth: 0.3, points: [{ tick: 0, value: 0 }, { tick: 960, value: 1 }] },
    { depth: -0.1, points: [{ tick, value: 1 }, { tick: 960, value: 0 }] },
  ])
  expect(points[1].tick).toBe(tick)
  expect(points[1].value).toBeCloseTo(0.4 + 0.3 * tick / 960, 8)
  expect(points[2].value).toBeCloseTo(0.8)
}))

propTest("master-difference-measures-real-gain-insert", { maxRuns: 5 }, property(
  gen.int({ min: 2, max: 18 }), async attenuation => {
    const score: Score = { version: 1, bpm: 240, patterns: [{ id: "p", length: 960,
      notes: [{ id: "n", at: 0, duration: 480, velocity: 96, pitch: 60 }] }],
      tracks: [{ id: "t", name: "Part", clips: [{ at: 0, pattern: "p", transpose: 0, repeats: 1 }] }],
      devices: [{ id: "fx", type: "stock.gain", params: { trimDb: -attenuation } }],
      chains: [{ id: "c", owner: "master", order: ["fx"] }] }
    const result = await contribution(score, {}, 1, 2, undefined, "fx")
    const { fullRmsDbfs, withoutRmsDbfs } = result.metadata
    expect(withoutRmsDbfs! - fullRmsDbfs!).toBeCloseTo(attenuation, 1)
    expect((await contribution(score, {}, 1, 2, "t")).metadata.withoutRmsDbfs).toBeNull()
    expect(score.chains![0].order).toEqual(["fx"])
  }))

propTest("distinguish-dc-rails-from-music-and-silence", property(gen.int({ min: 20, max: 900 }), level => {
  const tone = Float32Array.from({ length: sr }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / sr))
  const stuck = new Float32Array(sr)
  stuck.fill(-level / 1000, 9600, 24000)
  expect(integrity([tone, stuck], sr).rails).toEqual([{ channel: 1, fromFrame: 9600, untilFrame: 24000 }])
}))
