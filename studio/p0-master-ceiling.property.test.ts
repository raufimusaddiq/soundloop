// studio/p0-master-ceiling.property.test.ts — the retained-window ceiling trim
// is localized: a ~5 ms raised-cosine dip around each offending true-peak
// window instead of one whole-file scalar. Pins (a) decoded-PCM compliance for
// pcm24/float32 exports, (b) an isolated overshoot that keeps integrated LUFS
// and adds no steps, (c) adjacent offender windows merging into one dip.
import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { localCeilingTrim, masterFinish } from "./bounce.ts"
import { lufsOf, truePeakAmplitude } from "./perception.ts"
import { decodeWav, encodeWav } from "./wav.ts"

const SR = 48000
const CEILING = -1
const dB = (x: number) => 20 * Math.log10(x)
const db = (d: number) => 10 ** (d / 20)
/** Trim ramp half-width in frames, mirroring TRIM_RAMP_MS in bounce.ts. */
const RAMP = Math.round((5 * SR) / 1000)

function rng(seed: number): () => number {
  let s = (seed >>> 0) || 1
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 }
}

/** Noise low-passed by a one-pole cascade, scaled so the sample peak is `peak`. */
function noise(seed: number, n: number, smooth: number, peak: number): Float32Array {
  const r = rng(seed)
  const x = new Float64Array(n)
  let a = 0, b = 0
  let m = 0
  for (let i = 0; i < n; i++) {
    a += smooth * ((r() * 2 - 1) - a)
    b += smooth * (a - b)
    x[i] = b
    if (Math.abs(b) > m) m = Math.abs(b)
  }
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.fround((x[i]! / (m || 1)) * peak)
  return out
}

/** Noise bed (sample peak `bedPeak`) plus isolated parabolic bursts at
 *  `burstAt`, ±48 frames, both channels. The bed stays under the ceiling, so
 *  the bursts are the only true-peak offenders. */
function bedWithBursts(seed: number, n: number, smoothTenths: number, bedPeak: number, burstAt: number[], burstAmp: number): [Float32Array, Float32Array] {
  const l = noise(seed, n, smoothTenths / 10, bedPeak)
  const r = noise(seed + 7, n, smoothTenths / 10, bedPeak)
  const W = 48
  for (const at of burstAt) {
    for (let i = Math.max(0, at - W); i < Math.min(n, at + W); i++) {
      const t = (i - at) / W
      const env = 1 - t * t
      l[i] = Math.fround(l[i]! + burstAmp * env * Math.cos(2 * Math.PI * 6 * t))
      r[i] = Math.fround(r[i]! + burstAmp * env * Math.cos(2 * Math.PI * 6 * t + 0.7))
    }
  }
  return [l, r]
}

const lufs = (ch: [Float32Array, Float32Array]): number => {
  const m = lufsOf(ch, SR)
  expect(m.kind).toBe("measured")
  return m.value ?? NaN
}

propTest("decoded-pcm-true-peak-obeys-the-ceiling", { maxRuns: 24 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 9 }), gen.int({ min: 0, max: 8 }), gen.int({ min: 1, max: 10 }),
  gen.constantFrom("pcm24", "float32"),
  (seed, smoothTenths, gainDb, lookaheadMs, format) => {
    const n = 24000
    const [l, r] = bedWithBursts(seed, n, smoothTenths, 0.45, [n >> 1], 1)
    const fin = masterFinish([l, r], SR, { gainDb, ceilingDbtp: CEILING, lookaheadMs, releaseMs: 100 })
    // Hot programmes mastered to -1 dBTP survive the WAV round trip: the
    // measured true peak of the decoded samples never violates the ceiling.
    const decoded = decodeWav(encodeWav(fin.channels, SR, format)).channels
    expect(dB(truePeakAmplitude(decoded))).toBeLessThanOrEqual(CEILING)
  }))

propTest("isolated-overshoot-trim-keeps-lufs-and-adds-no-steps", { maxRuns: 10 }, property(
  gen.int({ min: 0, max: 47 }), gen.int({ min: 1, max: 10 }),
  (phaseSamples, lookaheadMs) => {
    const n = 30000
    // A near-Nyquist sine window cut mid-cycle: the delivery meter zero-pads
    // the finished window, so the step off the last hot sample is the isolated
    // true-peak offender (the F1 scenario). The continuation keeps the limiter
    // clamped hot at the cut, exactly like the host master flow.
    const sine = (from: number, len: number): [Float32Array, Float32Array] => {
      const l = new Float32Array(len), r = new Float32Array(len)
      for (let i = 0; i < len; i++) {
        l[i] = Math.fround(0.8 * Math.sin((2 * Math.PI * 12800 * (from + i + phaseSamples)) / SR))
        r[i] = Math.fround(0.8 * Math.sin((2 * Math.PI * 12800 * (from + i + phaseSamples + 0.25)) / SR))
      }
      return [l, r]
    }
    const [l, r] = sine(0, n)
    const [cl, cr] = sine(n, 768)
    const opts = { gainDb: 6, ceilingDbtp: CEILING, lookaheadMs, releaseMs: 100, continuation: [cl, cr] as [Float32Array, Float32Array] }
    const local = masterFinish([l, r], SR, opts)
    const plain = masterFinish([l, r], SR, { ...opts, retainedTrim: false })
    expect(dB(truePeakAmplitude(local.channels))).toBeLessThanOrEqual(CEILING)

    // Localized enforcement shifts integrated LUFS < 0.05 LU ...
    const lPlain = lufs(plain.channels), lLocal = lufs(local.channels)
    expect(Math.abs(lLocal - lPlain)).toBeLessThan(0.05)
    // ... while the old whole-file scalar trim drags the entire track down by
    // the overshoot, so the localized result stays at least as loud and is
    // strictly closer to the untrimmed master.
    const g = db(CEILING - 0.001) / truePeakAmplitude(plain.channels)
    const whole: [Float32Array, Float32Array] = [plain.channels[0].map(v => v * g), plain.channels[1].map(v => v * g)]
    const lWhole = lufs(whole)
    expect(lWhole).toBeLessThan(lPlain)
    expect(lLocal).toBeGreaterThanOrEqual(lWhole - 1e-3)
    expect(Math.abs(lLocal - lPlain)).toBeLessThan(Math.abs(lWhole - lPlain) + 1e-6)

    // The envelope: one dip around the offender, C1 ramps (no steps), unity
    // samples bit-identical to the untrimmed master, and masterFinish's trim
    // is exactly this envelope applied to its own buffer.
    const copy: [Float32Array, Float32Array] = [Float32Array.from(plain.channels[0]), Float32Array.from(plain.channels[1])]
    const { gain, trimGain } = localCeilingTrim(copy, SR, CEILING)
    expect(trimGain).toBeLessThan(1) // the fixture exercises the trim
    let maxSlope = 0, unityDiff = 0, wiringDiff = 0, stepPlain = 0, stepLocal = 0, dipped = 0
    let peak = 0, firstDip = -1, lastDip = -1
    for (let ch = 0; ch < 2; ch++) {
      for (let i = 0; i < n; i++) {
        const v = Math.abs(copy[ch]![i]!)
        if (v > peak) peak = v
        if (gain[i]! < 1) { dipped++; if (firstDip < 0) firstDip = i; lastDip = i }
        if (i + 1 < n) {
          const ds = Math.abs(gain[i + 1]! - gain[i]!)
          if (ds > maxSlope) maxSlope = ds
          const dp = Math.abs(plain.channels[ch]![i + 1]! - plain.channels[ch]![i]!)
          if (dp > stepPlain) stepPlain = dp
          const dl = Math.abs(local.channels[ch]![i + 1]! - local.channels[ch]![i]!)
          if (dl > stepLocal) stepLocal = dl
        }
        const wd = Math.abs(local.channels[ch]![i]! - copy[ch]![i]!)
        if (wd > wiringDiff) wiringDiff = wd
        if (gain[i] === 1) {
          const ud = Math.abs(copy[ch]![i]! - plain.channels[ch]![i]!)
          if (ud > unityDiff) unityDiff = ud
        }
      }
    }
    expect(maxSlope).toBeLessThanOrEqual((1 - trimGain) * Math.PI / (2 * RAMP) + 1e-6)
    expect(unityDiff).toBe(0) // ramps end exactly at unity; untouched samples are bit-identical
    expect(wiringDiff).toBeLessThan(1e-6)
    expect(stepLocal).toBeLessThanOrEqual(stepPlain + peak * (1 - trimGain) * Math.PI / (2 * RAMP) + 1e-6)
    // Locality: one contiguous dip at the window tail; the song stays unity.
    expect(firstDip).toBeGreaterThan(n - 1500)
    expect(lastDip).toBe(n - 1)
    expect(dipped).toBeLessThan(n / 8)
    for (let i = firstDip; i <= lastDip; i++) expect(gain[i]!).toBeLessThan(1)
  }))

propTest("near-frame-zero-offender-keeps-c1-slope", { maxRuns: 4 }, property(
  gen.int({ min: 1, max: 47 }), gen.int({ min: 1, max: 10 }),
  (off, lookaheadMs) => {
    const n = 12000
    // Offender at frame 50: dip attack start a=34 < ramp=240, so the raised
    // cosine must anchor to a-ramp (unclipped) or gain[33]->gain[34] steps.
    const [l0, r0] = bedWithBursts(7, n, 4, 0.45, [50], 1)
    const l = Float32Array.from(l0), r = Float32Array.from(r0)
    l[50 + off] = Math.fround(l[50 + off]! + 1.8)
    r[50 + off] = Math.fround(r[50 + off]! + 1.8)
    const copy: [Float32Array, Float32Array] = [Float32Array.from(l), Float32Array.from(r)]
    const { gain, trimGain } = localCeilingTrim(copy, SR, CEILING)
    expect(trimGain).toBeLessThan(1)
    expect(dB(truePeakAmplitude(copy))).toBeLessThanOrEqual(CEILING)
    let maxSlope = 0
    for (let i = 0; i < n - 1; i++) maxSlope = Math.max(maxSlope, Math.abs(gain[i + 1]! - gain[i]!))
    expect(maxSlope).toBeLessThanOrEqual((1 - trimGain) * Math.PI / (2 * RAMP) + 1e-6)
    expect(gain[0]).toBeLessThan(1) // attack already in progress at frame 0
    void lookaheadMs
  }))

propTest("adjacent-offender-windows-merge-into-one-dip", { maxRuns: 8 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.constantFrom("near", "far"),
  (seed, kind) => {
    const n = 24000
    // "near": bursts 400 frames apart merge into a single dip. "far": far
    // enough apart to keep a unity island between two dips.
    const [l, r] = bedWithBursts(seed, n, 4, 0.45, kind === "near" ? [8000, 8400] : [6000, 12000], 1)
    const copy: [Float32Array, Float32Array] = [Float32Array.from(l), Float32Array.from(r)]
    const { gain, trimGain } = localCeilingTrim(copy, SR, CEILING)
    expect(trimGain).toBeLessThan(1)
    expect(dB(truePeakAmplitude(copy))).toBeLessThanOrEqual(CEILING)
    let first = -1, last = -1, regions = 0, inRegion = false
    for (let i = 0; i < n; i++) {
      const dipped = gain[i]! < 1
      if (dipped) { if (first < 0) first = i; last = i }
      if (dipped && !inRegion) { regions++; inRegion = true }
      if (!dipped) inRegion = false
    }
    expect(first).toBeGreaterThan(0)
    if (kind === "near") {
      expect(regions).toBe(1)
      for (let i = first; i <= last; i++) expect(gain[i]!).toBeLessThan(1) // no unity island between the bursts
    } else {
      expect(regions).toBe(2)
      expect(gain[9000]!).toBe(1)
    }
  }))