import { expect, test } from "bun:test"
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

test("TapMetricsAccumulator exposes a nonzero retained-window trim", () => {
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

test("streamed partial-render tones and bands track the locally trimmed bounce", async () => {
  const score = toneScore()
  const options = { fromFrame: 12003, untilFrame: 36011 }
  const bounced = await bounceDetailed(score, options, ["master"])
  const channels = bounced.taps.get("master")!
  const directTone = monoTones(channels, SR, options.fromFrame)
  const directMeter = new BandMeter(SR)
  directMeter.push(channels)
  const directBands = directMeter.finish()
  // The retained trim is localized: the delivered tone keeps its level (the old
  // whole-file scalar trim dragged it ~1 dB down for an edge-only overshoot),
  // while the streaming metrics path still reports the whole-window scalar
  // approximation. Pin both facts; share parity survives because the dip is
  // spectrally neutral.
  expect(directTone.peaks[0]!.rmsDbfs).toBeLessThan(-6.0)

  const streamed = await analyzeTapMetrics(score, options, ["master"], true)
  const streamedTone = streamed.monoTones!.get("master")!
  const streamedBands = streamed.spectra.get("master")!
  // The accumulator keeps the trimmed window, so its headline metrics equal
  // the delivered PCM's (exact parity with bounceDetailed).
  expect(streamed.taps.master.rmsDbfs.value).toBeCloseTo(tapMetrics(channels, SR).rmsDbfs.value!, 1)
  expect(directTone.peaks[0]!.rmsDbfs).toBeGreaterThan(streamedTone.peaks[0]!.rmsDbfs! + 0.5)
  for (let i = 0; i < directBands.length; i++) {
    expect(streamedBands[i]!.share).toBeCloseTo(directBands[i]!.share!, 4)
    // The scalar approximation drags every band at least as far as the local
    // dip does: streamed level never exceeds the authoritative PCM's.
    expect(streamedBands[i]!.rmsDbfs).toBeLessThan(directBands[i]!.rmsDbfs! + 0.01)
  }
})

test("untrimmed band meters keep their default scaling", () => {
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
