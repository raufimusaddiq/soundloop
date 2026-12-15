// G-H2: exported boundaries must be zero-padded consistently by the meter and
// the limiter detector. Regression cases use the real bounce render path
// (latency-trimmed) and a direct device path that replicates bounce's 256-frame
// blocks and latency trimming exactly.
import { expect, test } from "bun:test"
import { bounceDetailed } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { tapMetrics, TRUE_PEAK_PHASES, TRUE_PEAK_TAPS } from "./perception.ts"
import type { Score } from "./types.ts"

const SR = 48000
const CEIL = -1
const LIMIT = CEIL + 0.05

const sineScore = (sample: [Float32Array, Float32Array], durationTicks: number, look: number, drive: number): Score => ({
  version: 1,
  bpm: 120,
  patterns: [{ id: "p", length: 9600, notes: [{ id: "n", at: 0, duration: durationTicks, pitch: 60, velocity: 127 }] }],
  tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  devices: [
    { id: "s", type: "stock.sampler", params: { attackMs: 0, releaseMs: 0 } },
    { id: "lim", type: "stock.limiter", params: { lookaheadMs: look, ceilingDbtp: CEIL, inputGainDb: drive, releaseMs: 100 } },
  ],
  chains: [
    { id: "ct", owner: "t", order: ["s"] },
    { id: "cm", owner: "master", order: ["lim"] },
  ],
})

const bounceSine = async (freq: number, look: number, drive: number, phase: number, n = 1600) => {
  const lookFrames = Math.round((look * SR) / 1000)
  const sample = new Float32Array(n + lookFrames + 512)
  for (let i = 0; i < sample.length; i++) sample[i] = 0.9 * Math.sin((2 * Math.PI * freq * i) / SR + phase)
  const score = sineScore([sample, sample], Math.round(n / 50), look, drive)
  const res = await bounceDetailed(score, { untilFrame: n, samples: new Map([["t", [sample, sample]]]) })
  return res
}

// Render through the limiter with bounce's block size and latency trim. The
// signal is zero after frame n (matching a note/sample that ends at the export
// boundary); lookahead extra frames are rendered then trimmed exactly as in bounce.
const renderTrimmed = (sig: Float32Array, n: number, look: number, drive: number): Float32Array => {
  const lookFrames = Math.round((look * SR) / 1000)
  const total = n + lookFrames
  const l = new Float32Array(total)
  const r = new Float32Array(total)
  for (let i = 0; i < n; i++) { l[i] = sig[i]!; r[i] = sig[i]! }
  const d = createDevice("stock.limiter",
    { lookaheadMs: look, ceilingDbtp: CEIL, inputGainDb: drive, releaseMs: 100 }, SR)
  for (let off = 0; off < total; off += 256) {
    const len = Math.min(256, total - off)
    d.process(l.subarray(off, off + len), r.subarray(off, off + len))
  }
  return l.slice(lookFrames, lookFrames + n)
}

const sine = (freq: number, phase: number, n: number, gated: boolean): Float32Array => {
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    if (gated && i % 128 >= 64) continue
    x[i] = 0.9 * Math.sin((2 * Math.PI * freq * i) / SR + phase)
  }
  return x
}

test("G-H2 real bounce output stays under the true-peak ceiling at export boundaries", async () => {
  // Old edge-extending meter values on these same latency-trimmed renders:
  // +0.742 dBTP @ 23.8 kHz / 1 ms, -0.388 @ 12.8 kHz / 4 ms, -0.412 @ 12.6 kHz / 10 ms.
  const cases: [number, number, number][] = [
    [23800, 1, 1.047],
    [12800, 4, 4.712],
    [12600, 10, 4.712],
  ]
  for (const [freq, look, phase] of cases) {
    const res = await bounceSine(freq, look, 6, phase)
    expect(res.plan.latencyFrames).toBe(Math.round((look * SR) / 1000))
    expect(res.channels[0].length).toBe(1600)
    const tp = tapMetrics(res.channels, SR).truePeakDbtp.value!
    expect(tp, `freq=${freq} look=${look}`).toBeLessThanOrEqual(LIMIT)
  }
  // Render determinism with latency trimming.
  const a = await bounceSine(23800, 1, 6, 1.047)
  const b = await bounceSine(23800, 1, 6, 1.047)
  expect(Array.from(a.channels[0])).toEqual(Array.from(b.channels[0]))
  expect(Array.from(a.channels[1])).toEqual(Array.from(b.channels[1]))
})

test("G-H2 latency-trimmed limiter sweep holds ceiling for continuous and gated boundaries", () => {
  const n = 512
  const freqs: number[] = []
  for (let i = 0; i <= 11; i++) freqs.push(1 * (23900 / 1) ** (i / 11))
  freqs.push(22000, 23000, 23400, 23600, 23800, 23900, 23950, 12000, 12400, 12600, 12800, 13000)
  const phases = [0, 1.047, 3.731]
  for (const gated of [false, true]) for (const freq of freqs) for (const phase of phases) {
    const sig = sine(freq, phase, n, gated)
    for (const look of [1, 4, 10]) for (const drive of [0, 6, 12]) {
      const out = renderTrimmed(sig, n, look, drive)
      const tp = tapMetrics([out, out], SR).truePeakDbtp.value ?? -Infinity
      expect(tp, `gated=${gated} f=${freq.toFixed(1)} ph=${phase} look=${look} dr=${drive}`)
        .toBeLessThanOrEqual(LIMIT)
    }
  }
})

test("G-H2 0 ms limiter remains a documented sample-peak-only mode", () => {
  for (const freq of [100, 1000, 12000, 23800]) for (const drive of [0, 6, 12]) {
    const out = renderTrimmed(sine(freq, 1.047, 512, false), 512, 0, drive)
    const samplePeak = tapMetrics([out, out], SR).samplePeakDbfs!
    expect(samplePeak, `f=${freq} dr=${drive}`).toBeLessThanOrEqual(LIMIT)
  }
})

test("G-H2 perception true peak zero-pads outside the exported buffer", () => {
  const x = new Float32Array(64)
  for (let i = 0; i < x.length; i++) x[i] = 0.9 * Math.sin((2 * Math.PI * 23800 * i) / SR + 1.047)
  let peak = 0
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]!))
  for (let i = 0; i < x.length; i++) for (let ph = 1; ph < 4; ph++) {
    const ker = TRUE_PEAK_PHASES[ph]!
    let y = 0
    for (let j = 0; j < TRUE_PEAK_TAPS; j++) {
      const idx = i + j - (TRUE_PEAK_TAPS >> 1)
      if (idx >= 0 && idx < x.length) y += ker[j]! * x[idx]!
    }
    peak = Math.max(peak, Math.abs(y))
  }
  const reported = tapMetrics([x], SR).truePeakDbtp.value!
  expect(reported).toBeCloseTo(+((20 * Math.log10(peak)).toFixed(3)), 3)
})
