import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import {
  kWeightingCoefficients, lufsOf, truePeakAmplitude, type KWeightingCoefficients, type KWeightingStage,
} from "./perception.ts"

// ITU-R BS.1770-4/-5 and EBU Tech 3341/3342 signal-level conformance vectors.
// Synthesised in memory; no external assets. LRA (Tech 3342) is not measured by
// perception.ts/reference.ts, so no LRA conformance check is applicable here.

const DB = (x: number): number => 20 * Math.log10(x)
const ampFor = (dbfs: number): number => 10 ** (dbfs / 20)

function sine(sr: number, hz: number, amp: number, seconds: number, phase = 0): Float32Array {
  const n = Math.round(sr * seconds)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = Math.fround(amp * Math.sin((2 * Math.PI * hz * i) / sr + phase))
  return x
}

/** Sine with Hann-tapered ends so truncation ringing cannot exceed the continuous peak. */
function taperedSine(sr: number, hz: number, amp: number, seconds: number, phase: number, edge = 400): Float32Array {
  const n = Math.round(sr * seconds)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const e = Math.min(i, n - 1 - i)
    const taper = e >= edge ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * e) / edge)
    x[i] = Math.fround(amp * taper * Math.sin((2 * Math.PI * hz * i) / sr + phase))
  }
  return x
}

function measuredLufs(channels: Float32Array[], sr: number): number {
  const m = lufsOf(channels, sr)
  expect(m.kind).toBe("measured")
  expect(typeof m.value).toBe("number")
  return m.value!
}

// BS.1770 amplitude calibration: mono 1 kHz at 0 dBFS peak reads about -3.01
// LUFS; summing an identical second channel adds +3.0103 dB (10 log10 2).
const STEREO_SUM_DB = 10 * Math.log10(2)

/** Two identical channels with 1 kHz tone at `levelDbfs` peak amplitude. */
function stereo1000(sr: number, levelDbfs: number, seconds: number): Float32Array[] {
  const x = sine(sr, 1000, ampFor(levelDbfs), seconds)
  return [x, x.slice()]
}

/** Piecewise sequence of 1 kHz stereo tones (or silence when level <= -200). */
function stereoSequence(sr: number, parts: Array<[number, number]>): Float32Array[] {
  const total = parts.reduce((s, [, sec]) => s + Math.round(sr * sec), 0)
  const l = new Float32Array(total)
  let at = 0
  for (const [levelDbfs, seconds] of parts) {
    const n = Math.round(sr * seconds)
    if (levelDbfs > -200) {
      const amp = ampFor(levelDbfs)
      for (let i = 0; i < n; i++) l[at + i] = Math.fround(amp * Math.sin((2 * Math.PI * 1000 * (at + i)) / sr))
    }
    at += n
  }
  return [l, l.slice()]
}

// Published BS.1770-5 Annex 1 48 kHz K-weighting coefficients, independent of
// the implementation table under test.
const BS1770_K48: KWeightingCoefficients = {
  shelf: { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281075203, a1: -1.69065929318241, a2: 0.73248077421585 },
  hp: { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: 0.99007225036621 },
}

function stageGainDb(stage: KWeightingStage, hz: number, sr: number): number {
  const w = (2 * Math.PI * hz) / sr
  const c = Math.cos(w), s = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w)
  const nr = stage.b0 + stage.b1 * c + stage.b2 * c2
  const ni = -(stage.b1 * s + stage.b2 * s2)
  const dr = 1 + stage.a1 * c + stage.a2 * c2
  const di = -(stage.a1 * s + stage.a2 * s2)
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di))
}

function kGainDb(k: KWeightingCoefficients, hz: number, sr: number): number {
  return stageGainDb(k.shelf, hz, sr) + stageGainDb(k.hp, hz, sr)
}

function impulsePair(n = 1024): Float32Array {
  const x = new Float32Array(n)
  x[n >> 1] = 1
  x[(n >> 1) + 1] = 1
  return x
}

describe("EBU Tech 3341 / BS.1770 integrated loudness calibration", () => {
  exampleTest("stereo and mono 1 kHz reference tones at -23, -36 and -18 dBFS", () => {
    for (const sr of [48000, 44100]) {
      for (const level of [-23, -36, -18]) {
        const amp = ampFor(level)
        const mono = sine(sr, 1000, amp, 2)
        const stereo = [mono.slice(), mono.slice()]
        const monoLufs = measuredLufs([mono], sr)
        const stereoLufs = measuredLufs(stereo, sr)
        // Published calibration: stereo -X dBFS peak 1 kHz reads -X LUFS
        // (K-weighting +0.691 dB cancels the BS.1770 -0.691 offset).
        expect(Math.abs(stereoLufs - level)).toBeLessThanOrEqual(0.1)
        // Mono is 10 log10(2) = 3.0103 LU lower than a dual-mono pair.
        expect(Math.abs(monoLufs - (level - STEREO_SUM_DB))).toBeLessThanOrEqual(0.1)
        expect(Math.abs((stereoLufs - monoLufs) - STEREO_SUM_DB)).toBeLessThanOrEqual(0.05)
      }
    }
  })

  exampleTest("K-weighting frequency response matches the BS.1770-5 Annex 1 curve", () => {
    // Expected gains (dB) evaluated from the published 48 kHz table:
    // 100 Hz and 1 kHz RLB/shelf shape, 4 kHz and 10 kHz high-shelf plateau.
    const expected: Array<[number, number]> = [
      [100, -1.133],
      [1000, 0.698],
      [4000, 3.968],
      [10000, 4.042],
    ]
    for (const sr of [48000, 44100]) {
      const k = kWeightingCoefficients(sr)!
      for (const [hz, want] of expected) {
        const coeffGain = kGainDb(k, hz, sr)
        expect(Math.abs(coeffGain - want)).toBeLessThanOrEqual(0.15)
        // Signal-level check through the full lufsOf K-weighting pipeline.
        const amp = 0.1
        const meas = measuredLufs([sine(sr, hz, amp, 4)], sr)
        const unweighted = -0.691 + 10 * Math.log10((amp * amp) / 2)
        const impliedGain = meas - unweighted
        expect(Math.abs(impliedGain - want)).toBeLessThanOrEqual(0.15)
      }
    }
    // 48 kHz uses the normative table bit-exactly.
    for (const [hz] of expected) {
      expect(kGainDb(kWeightingCoefficients(48000)!, hz, 48000))
        .toBeCloseTo(kGainDb(BS1770_K48, hz, 48000), 10)
    }
  })

  exampleTest("absolute gate -70 LUFS rejects quiet material and keeps -36 LUFS", () => {
    const loud = stereoSequence(48000, [[-72, 20], [-36, 20]])
    expect(Math.abs(measuredLufs(loud, 48000) - -36)).toBeLessThanOrEqual(0.1)
    // A signal entirely below the -70 LUFS absolute gate has no gated blocks.
    const below = lufsOf(stereo1000(48000, -75, 4), 48000)
    expect(below.kind).toBe("unknown")
    expect(below.reason).toBe("below_gate")
  })

  exampleTest("relative gate -10 LU excludes the quieter segment in alternating -20/-36 LUFS", () => {
    // -36 LUFS is 16 LU under -20, below the relative gate (~-33 LUFS after
    // the ungated mean), so the gated result stays at -20 LUFS.
    const sig = stereoSequence(48000, [[-20, 20], [-36, 20], [-20, 20], [-36, 20]])
    expect(Math.abs(measuredLufs(sig, 48000) - -20)).toBeLessThanOrEqual(0.1)
  })

  exampleTest("relative gate -10 LU keeps both segments in alternating -20/-26 LUFS", () => {
    // -26 LUFS is 6 LU under -20, inside the -10 LU relative gate, so the
    // gated result is the energy mean of both segments (~-22.8 LUFS).
    const sig = stereoSequence(48000, [[-20, 20], [-26, 20], [-20, 20], [-26, 20]])
    const expected = 10 * Math.log10((10 ** (-20 / 10) + 10 ** (-26 / 10)) / 2)
    expect(Math.abs(measuredLufs(sig, 48000) - expected)).toBeLessThanOrEqual(0.2)
  })

  exampleTest("gating ignores digital silence between -23 LUFS segments", () => {
    const sig = stereoSequence(48000, [[-23, 20], [-200, 20], [-23, 20], [-200, 20]])
    expect(Math.abs(measuredLufs(sig, 48000) - -23)).toBeLessThanOrEqual(0.1)
  })
})

describe("EBU Tech 3341 / BS.1770-4 true-peak conformance", () => {
  exampleTest("fs/4 sine at pi/4 phase has sample peak 0.7071 and true peak +3.01 dBTP", () => {
    for (const sr of [48000, 44100]) {
      const x = taperedSine(sr, sr / 4, 1, 0.1, Math.PI / 4)
      let samplePeak = 0
      for (const v of x) samplePeak = Math.max(samplePeak, Math.abs(v))
      expect(samplePeak).toBeCloseTo(Math.SQRT1_2, 5)
      const tpDb = DB(truePeakAmplitude([x]))
      expect(Math.abs(tpDb - 0)).toBeLessThanOrEqual(0.15)
      expect(Math.abs(tpDb - DB(samplePeak) - 3.0103)).toBeLessThanOrEqual(0.15)
    }
  })

  exampleTest("fs/8 sine at pi/8 phase recovers the continuous peak", () => {
    for (const sr of [48000, 44100]) {
      const x = taperedSine(sr, sr / 8, 1, 0.1, Math.PI / 8)
      let samplePeak = 0
      for (const v of x) samplePeak = Math.max(samplePeak, Math.abs(v))
      expect(samplePeak).toBeCloseTo(Math.cos(Math.PI / 8), 5)
      const tpDb = DB(truePeakAmplitude([x]))
      expect(Math.abs(tpDb - 0)).toBeLessThanOrEqual(0.15)
    }
  })

  exampleTest("adjacent impulse pair hits the 4/pi inter-sample worst case", () => {
    const x = impulsePair()
    // Continuous band-limited reconstruction of two adjacent unit impulses
    // peaks at the midpoint: 2 * sinc(1/2) = 4/pi = 1.27324 (+2.10 dBTP).
    const expectedDb = DB(4 / Math.PI)
    expect(Math.abs(DB(truePeakAmplitude([x])) - expectedDb)).toBeLessThanOrEqual(0.15)
  })
})

describe("cross-sample-rate conformance", () => {
  exampleTest("44.1 kHz and 48 kHz integrated LUFS agree within 0.15 LU", () => {
    const base = (sr: number): Float32Array[] => [
      sine(sr, 1000, ampFor(-23), 4),
      sine(sr, 1000, ampFor(-23), 4),
    ]
    const a = measuredLufs(base(48000), 48000)
    const b = measuredLufs(base(44100), 44100)
    expect(Math.abs(a - b)).toBeLessThanOrEqual(0.15)

    // Multi-tone with energy near the low shelf and high shelf edges.
    const mixed = (sr: number): Float32Array[] => {
      const n = Math.round(sr * 4)
      const l = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        const t = i / sr
        l[i] = Math.fround(
          0.08 * Math.sin(2 * Math.PI * 100 * t) +
          0.1 * Math.sin(2 * Math.PI * 1000 * t + 0.4) +
          0.06 * Math.sin(2 * Math.PI * 4000 * t + 1.1),
        )
      }
      return [l, l.slice()]
    }
    expect(Math.abs(measuredLufs(mixed(48000), 48000) - measuredLufs(mixed(44100), 44100)))
      .toBeLessThanOrEqual(0.15)
  })
})
