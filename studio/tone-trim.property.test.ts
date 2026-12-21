import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { analyzeTapMetrics, bounceDetailed, TapMetricsAccumulator } from "./bounce.ts"
import { monoTones } from "./mono-tones.ts"
import { tapMetrics } from "./perception.ts"
import { BandMeter } from "./spectral.ts"
import type { Score } from "./types.ts"

const SR = 48000

const toneScore = (): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 3840, notes: [{ id: "n", pitch: 60, velocity: 80, at: 0, duration: 3000 }] }],
  tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  devices: [
    { id: "tone", type: "dsl", params: {}, source:
      "const state={i:0}; function process(l,r,p,s,d,ctx){s.i=s.i+1;const x=0.4*Math.sin(s.i*0.15708);return [x,x]}" },
    { id: "lim", type: "stock.limiter", params: { inputGainDb: 6, ceilingDbtp: -3, lookaheadMs: 4, releaseMs: 100 } },
  ],
  chains: [
    { id: "lead-chain", owner: "lead", order: ["tone"] },
    { id: "mc", owner: "master", order: ["lim"] },
  ],
})

exampleTest("TapMetricsAccumulator exposes a nonzero retained-window trim", () => {
  const acc = new TapMetricsAccumulator(SR)
  const x = Float32Array.from({ length: SR }, (_, i) => 0.9 * Math.sin(2 * Math.PI * 1200 * i / SR))
  acc.push([x, x])
  expect(acc.trimGainDb).toBe(0)
  acc.finish(-3)
  expect(acc.trimGainDb).toBeLessThan(-0.5)
  const plain = new TapMetricsAccumulator(SR)
  plain.push([x, x])
  plain.finish()
  expect(plain.trimGainDb).toBe(0)
  expect(plain.finish()).toEqual(plain.finish())
})

exampleTest("streamed partial-render tones and bands track the locally trimmed bounce", async () => {
  const score = toneScore()
  const options = { fromFrame: 12003, untilFrame: 36011 }
  const bounced = await bounceDetailed(score, options, ["master"])
  const channels = bounced.taps.get("master")!
  const directTone = monoTones(channels, SR, options.fromFrame)
  const directMeter = new BandMeter(SR)
  directMeter.push(channels)
  const directBands = directMeter.finish()
  expect(directTone.peaks[0]!.rmsDbfs).toBeLessThan(-6.0)

  const streamed = await analyzeTapMetrics(score, options, ["master"], true)
  const streamedTone = streamed.monoTones!.get("master")!
  const streamedBands = streamed.spectra.get("master")!
  // Exact parity: headline taps, spectra and monoTones all measure the same
  // locally-trimmed window bounceDetailed delivered.
  expect(streamed.taps.master.rmsDbfs.value).toBeCloseTo(tapMetrics(channels, SR).rmsDbfs.value!, 1)
  expect(streamedTone.peaks[0]!.rmsDbfs).toBeCloseTo(directTone.peaks[0]!.rmsDbfs!, 1)
  for (let i = 0; i < directBands.length; i++) {
    expect(streamedBands[i]!.share).toBeCloseTo(directBands[i]!.share!, 4)
    expect(streamedBands[i]!.rmsDbfs).toBeCloseTo(directBands[i]!.rmsDbfs!, 1)
  }
})

exampleTest("untrimmed band meters keep their default scaling", () => {
  const x = Float32Array.from({ length: SR }, (_, i) => 0.25 * Math.sin(2 * Math.PI * 1200 * i / SR))
  const a = new BandMeter(SR)
  a.push([x])
  const plain = a.finish()
  const b = new BandMeter(SR)
  b.push([x])
  expect(b.finish(0)).toEqual(plain)
  const c = new BandMeter(SR)
  c.push([x])
  expect(c.finish(6)).toEqual(plain.map((band) => ({
    ...band,
    rmsDbfs: band.rmsDbfs === null ? null : +(band.rmsDbfs + 6).toFixed(2),
  })))
})
