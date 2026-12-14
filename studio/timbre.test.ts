import { expect, test } from "bun:test"
import { paletteReport, timbreDistance, timbreFingerprint, type TimbreFingerprint } from "./timbre.ts"

const SR = 48000
const sine = (hz: number, amp = 0.5, dur = 0.5): Float32Array => {
  const x = new Float32Array(Math.round(SR * dur))
  for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR)
  return x
}
const saw = (hz: number, dur = 0.5): Float32Array => {
  const x = new Float32Array(Math.round(SR * dur))
  for (let i = 0; i < x.length; i++) {
    let s = 0
    for (let h = 1; h <= 8; h++) s += Math.sin((2 * Math.PI * hz * h * i) / SR) / h
    x[i] = s * 0.3
  }
  return x
}
const noise = (dur = 0.5): Float32Array => {
  const x = new Float32Array(Math.round(SR * dur))
  let seed = 7
  for (let i = 0; i < x.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    x[i] = (seed / 0x7fffffff - 0.5) * 0.5
  }
  return x
}
const kick = (dur = 0.5): Float32Array => {
  const x = new Float32Array(Math.round(SR * dur))
  for (let i = 0; i < x.length; i++) {
    const t = i / SR
    const env = Math.exp(-t / 0.05)
    const f = 50 + 120 * Math.exp(-t / 0.03)
    x[i] = 0.8 * env * Math.sin((2 * Math.PI * f * t) / SR)
  }
  return x
}

test("timbre fingerprint exposes the documented shape and valid ranges", () => {
  const fp = timbreFingerprint([sine(440)], SR)
  expect(fp.mfcc.mean.length).toBe(13)
  expect(fp.mfcc.std.length).toBe(13)
  expect(fp.fundamentalHz).toBeCloseTo(440, 0)
  expect(fp.centroidHz).toBeGreaterThan(350)
  expect(fp.centroidHz).toBeLessThan(520)
  expect(fp.rolloffHz).toBeGreaterThan(350)
  expect(fp.flatness).toBeGreaterThanOrEqual(0)
  expect(fp.flatness).toBeLessThanOrEqual(1)
  expect(fp.harmonicity).toBeGreaterThan(0.8)
  expect(fp.brightness).toBeGreaterThanOrEqual(0)
  expect(fp.brightness).toBeLessThanOrEqual(1)
  expect(fp.attackMs).toBeGreaterThanOrEqual(0)
  expect(fp.decayMs).toBeGreaterThanOrEqual(0)
  expect(fp.modulationDepth).toBeGreaterThanOrEqual(0)
  expect(() => timbreFingerprint([Float32Array.of(NaN)], SR)).toThrow("finite")
  expect(() => timbreFingerprint([sine(440)], 0)).toThrow("sampleRate")
})

test("timbre distance separates sine, saw, noise and kick", () => {
  const sineFp = timbreFingerprint([sine(440)], SR)
  const sawFp = timbreFingerprint([saw(220)], SR)
  const noiseFp = timbreFingerprint([noise()], SR)
  const kickFp = timbreFingerprint([kick()], SR)
  const all = [sineFp, sawFp, noiseFp, kickFp]
  for (let i = 0; i < all.length; i++) {
    expect(timbreDistance(all[i], all[i])).toBe(0)
    for (let j = i + 1; j < all.length; j++) {
      const d = timbreDistance(all[i], all[j])
      expect(d).toBeGreaterThan(0.3)
      expect(d).toBeLessThanOrEqual(1)
    }
  }
  // noise is clearly noisier and less harmonic than the sine
  expect(noiseFp.flatness).toBeGreaterThan(sineFp.flatness + 0.2)
  expect(noiseFp.harmonicity).toBeLessThan(sineFp.harmonicity - 0.4)
  // kick decays, sine sustains
  expect(kickFp.decayMs).toBeGreaterThan(30)
  expect(kickFp.modulationDepth).toBeGreaterThan(sineFp.modulationDepth)
})

test("same sound at different level or pitch stays close", () => {
  const base = timbreFingerprint([sine(440, 0.5)], SR)
  const quiet = timbreFingerprint([sine(440, 0.05)], SR)
  const octave = timbreFingerprint([sine(880, 0.5)], SR)
  const fifth = timbreFingerprint([sine(660, 0.5)], SR)
  expect(timbreDistance(base, quiet)).toBeLessThan(0.1)
  expect(timbreDistance(base, octave)).toBeLessThan(0.2)
  expect(timbreDistance(base, fifth)).toBeLessThan(0.2)
  const sawLow = timbreFingerprint([saw(110)], SR)
  const sawHigh = timbreFingerprint([saw(220)], SR)
  expect(timbreDistance(sawLow, sawHigh)).toBeLessThan(0.2)
})

test("palette report sorts closest pairs and flags too-similar tracks", () => {
  const tracks: { id: string; fingerprint: TimbreFingerprint }[] = [
    { id: "lead", fingerprint: timbreFingerprint([sine(440)], SR) },
    { id: "pad", fingerprint: timbreFingerprint([sine(440, 0.1)], SR) },
    { id: "noise", fingerprint: timbreFingerprint([noise()], SR) },
    { id: "kick", fingerprint: timbreFingerprint([kick()], SR) },
  ]
  const rep = paletteReport(tracks, { threshold: 0.2 })
  expect(rep.pairs.length).toBe(6)
  expect(rep.threshold).toBe(0.2)
  for (let i = 1; i < rep.pairs.length; i++) expect(rep.pairs[i].distance).toBeGreaterThanOrEqual(rep.pairs[i - 1].distance)
  expect(rep.pairs[0].a).toBe("lead")
  expect(rep.pairs[0].b).toBe("pad")
  expect(rep.pairs[0].flag).toBe("too similar")
  expect(rep.flagged).toBe(1)
  expect(rep.pairs.slice(1).every((p) => p.flag === null)).toBe(true)
  expect(() => paletteReport(tracks, { threshold: -1 })).toThrow("threshold")
})
