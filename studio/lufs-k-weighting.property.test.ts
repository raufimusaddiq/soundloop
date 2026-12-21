import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { TapMetricsAccumulator } from "./bounce.ts"
import { INSPECT_VERSION } from "./host.ts"
import {
  K_WEIGHTING_MIN_RATE, K_WEIGHTING_VERSION, kWeightingCoefficients, lufsOf, TRUE_PEAK_VERSION,
} from "./perception.ts"

const tone = (sr: number, hz: number, amp: number, seconds: number): Float32Array => {
  const n = Math.round(sr * seconds)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = Math.fround(amp * Math.sin((2 * Math.PI * hz * i) / sr))
  return x
}

const multiTone = (sr: number, seconds = 4): Float32Array => {
  const n = Math.round(sr * seconds)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    x[i] = Math.fround(
      (0.12 * Math.sin(2 * Math.PI * 60 * t)) +
      (0.1 * Math.sin((2 * Math.PI * 997 * t) + 0.7)) +
      (0.06 * Math.sin((2 * Math.PI * 4000 * t) + 1.1)),
    )
  }
  return x
}

const streamLufs = (channels: Float32Array[], sr: number): ReturnType<typeof lufsOf> => {
  const acc = new TapMetricsAccumulator(sr)
  const n = channels[0]!.length
  for (let start = 0, seed = 1; start < n;) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const frames = Math.min(n - start, 64 + (seed % 701))
    acc.push(channels.map((c) => c.subarray(start, start + frames)))
    start += frames
  }
  return acc.finish().lufs
}

describe("sample-rate K-weighting", () => {
  exampleTest("48 kHz keeps the BS.1770-5 Annex 1 table bit-exact", () => {
    expect(kWeightingCoefficients(48000)).toEqual({
      shelf: { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281075203, a1: -1.69065929318241, a2: 0.73248077421585 },
      hp: { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: 0.99007225036621 },
    })
  })

  exampleTest("44.1 and 96 kHz match the redesigned prototype reference", () => {
    const ref441 = {
      shelf: { b0: 1.5308412300503478, b1: -2.6509799951547297, b2: 1.169079079921587, a1: -1.6636551132560204, a2: 0.7125954280732254 },
      hp: { b0: 1, b1: -2, b2: 1, a1: -1.989169673629796, a2: 0.9891990357870393 },
    }
    const ref96 = {
      shelf: { b0: 1.5597142289757966, b1: -2.9267415782510824, b2: 1.3782612023158187, a1: -1.8446094698901085, a2: 0.8558433229306412 },
      hp: { b0: 1, b1: -2, b2: 1, a1: -1.9950175447247156, a2: 0.9950237590409233 },
    }
    const check = (got: ReturnType<typeof kWeightingCoefficients>, want: typeof ref441) => {
      expect(got).not.toBeNull()
      for (const stage of ["shelf", "hp"] as const) {
        for (const key of ["b0", "b1", "b2", "a1", "a2"] as const) {
          expect(got![stage][key]).toBeCloseTo(want[stage][key], 9)
        }
      }
    }
    check(kWeightingCoefficients(44100), ref441)
    check(kWeightingCoefficients(96000), ref96)
  })

  exampleTest("derived filters are stable across supported rates", () => {
    for (const sr of [8000, 11025, 22050, 32000, 44100, 48000, 88200, 96000, 176400, 192000, 384000]) {
      const k = kWeightingCoefficients(sr)!
      expect(k).not.toBeNull()
      for (const s of [k.shelf, k.hp]) {
        expect([s.b0, s.b1, s.b2, s.a1, s.a2].every(Number.isFinite)).toBe(true)
        expect(Math.abs(s.a2)).toBeLessThan(1)
        expect(Math.abs(s.a1)).toBeLessThan(1 + s.a2)
      }
    }
  })

  exampleTest("1 kHz calibration agrees across rates", () => {
    // Mono 1 kHz sine: BS.1770 K-weighting gives about -3.01 LUFS at 0 dBFS.
    const expected = -3.01 + 20 * Math.log10(0.5)
    for (const sr of [44100, 48000, 96000, 192000]) {
      const m = lufsOf([tone(sr, 1000, 0.5, 2)], sr)
      expect(m.kind).toBe("measured")
      expect(Math.abs(m.value! - expected)).toBeLessThan(0.05)
    }
  })

  exampleTest("multi-tone LUFS agrees across rates, including 60 Hz at 96 kHz", () => {
    const baseline = lufsOf([multiTone(48000)], 48000).value!
    for (const sr of [44100, 96000, 192000]) {
      const v = lufsOf([multiTone(sr)], sr).value!
      expect(Math.abs(v - baseline)).toBeLessThan(0.05)
    }
    const low48 = lufsOf([tone(48000, 60, 0.25, 4)], 48000).value!
    const low96 = lufsOf([tone(96000, 60, 0.25, 4)], 96000).value!
    expect(Math.abs(low96 - low48)).toBeLessThan(0.08)
    expect(Math.abs(low48 - -18.645)).toBeLessThan(0.1)
  })

  exampleTest("streamed and offline LUFS agree at every supported rate", () => {
    for (const sr of [8000, 44100, 48000, 96000, 192000]) {
      const channels = [multiTone(sr), tone(sr, 220, 0.08, 4)]
      const offline = lufsOf(channels, sr)
      const streamed = streamLufs(channels, sr)
      expect(offline.kind).toBe("measured")
      expect(streamed.kind).toBe("measured")
      expect(Math.abs(streamed.value! - offline.value!)).toBeLessThanOrEqual(0.002)
    }
  })

  exampleTest("low rates return unknown safely", () => {
    for (const sr of [1, 100, 1000, K_WEIGHTING_MIN_RATE - 1]) {
      const x = tone(sr, Math.min(100, sr / 8), 0.5, 2)
      const m = lufsOf([x], sr)
      expect(m).toEqual({ kind: "unknown", reason: "sample_rate_too_low" })
      const acc = new TapMetricsAccumulator(sr)
      acc.push([x])
      const streamed = acc.finish()
      expect(streamed.lufs).toEqual({ kind: "unknown", reason: "sample_rate_too_low" })
      expect(Number.isFinite(streamed.truePeakDbtp.value ?? 0)).toBe(true)
    }
    const atMin = lufsOf([multiTone(K_WEIGHTING_MIN_RATE)], K_WEIGHTING_MIN_RATE)
    expect(atMin.kind).toBe("measured")
    expect(Number.isFinite(atMin.value!)).toBe(true)
  })

  exampleTest("cached inspect/compare reports are version-bumped", () => {
    expect(K_WEIGHTING_VERSION).toBeGreaterThanOrEqual(2)
    expect(INSPECT_VERSION).toBe(1 + TRUE_PEAK_VERSION + K_WEIGHTING_VERSION)
    expect(INSPECT_VERSION).toBeGreaterThan(1 + TRUE_PEAK_VERSION)
  })
})
