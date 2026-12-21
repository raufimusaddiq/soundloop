import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { MONO_TONE_METHOD, MonoToneMeter, monoTones } from "./mono-tones.ts"
import { RULES, type RuleEvidence } from "./rules.ts"

const sr = 48000
const rmsAmp = (dbfs: number) => Math.sqrt(2) * 10 ** (dbfs / 20)
const sine = (hz: number, amp = rmsAmp(-15), dur = 1) =>
  Float32Array.from({ length: Math.round(sr * dur) }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / sr))
const vibrato = (hz: number, cents: number, amp = rmsAmp(-15), fm = 5.5, dur = 1) => {
  const dev = hz * (2 ** (cents / 1200) - 1)
  return Float32Array.from({ length: Math.round(sr * dur) }, (_, i) => {
    const t = i / sr
    return amp * Math.sin(2 * Math.PI * hz * t - (dev / fm) * Math.cos(2 * Math.PI * fm * t) + dev / fm)
  })
}
const noise = (seed: number, amp: number, dur = 1) => {
  let s = seed >>> 0
  return Float32Array.from({ length: Math.round(sr * dur) }, () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return amp * (s / 2 ** 32 * 2 - 1)
  })
}

exampleTest("realistic vibrato is tracked across windows instead of reporting leakage", () => {
  for (const hz of [1200, 2500])
    for (const cents of [15, 30, 50]) {
      const report = monoTones([vibrato(hz, cents)], sr)
      expect(report.evidence.status).toBe("warn")
      expect(report.peaks.length).toBeGreaterThan(0)
      const p = report.peaks[0]
      expect(Math.abs(p.hz - hz)).toBeLessThan(hz * (2 ** (55 / 1200) - 1))
      expect(p.prominenceDb).toBeGreaterThan(RULES["translation.monoTone"].minimumProminenceDb!)
    }
})

exampleTest("leakage floor keeps numeric FFT residue out of peaks", () => {
  const report = monoTones([sine(1250.7)], sr)
  expect(report.peaks.length).toBeGreaterThan(0)
  for (const p of report.peaks) {
    expect(p.rmsDbfs).toBeGreaterThan(-90)
    expect(p.prominenceDb).toBeGreaterThan(12)
  }
  const quiet = monoTones([sine(1500, 1e-8)], sr)
  expect(quiet.peaks).toEqual([])
  expect(quiet.evidence.status).toBe("unknown")
})

exampleTest("intermittent and repeated short notes return unknown, not pass", () => {
  const single = new Float32Array(sr)
  const note = sine(2200, rmsAmp(-15), .1)
  single.set(note, 10000)
  const a = monoTones([single], sr)
  expect(a.evidence.status).toBe("unknown")
  expect(a.evidence.note).toContain("Intermittent")

  const repeated = new Float32Array(sr)
  const stab = sine(2200, rmsAmp(-15), .065)
  for (let at = 10000; at + stab.length <= sr; at += Math.round(sr * .125)) repeated.set(stab, at)
  const b = monoTones([repeated], sr)
  expect(b.evidence.status).toBe("unknown")
  expect(b.evidence.note).toContain("Intermittent")
})

exampleTest("dense noise and dense chords do not trigger the warning", () => {
  const n = noise(7, Math.sqrt(3) * 10 ** (-15 / 20))
  const nr = monoTones([n], sr)
  expect(nr.evidence.status).not.toBe("warn")

  const chord = new Float32Array(sr)
  for (let k = 0; k < 24; k++) {
    const f = 600 * 2 ** (k / 24), amp = rmsAmp(-27)
    for (let i = 0; i < sr; i++) chord[i] += amp * Math.sin(2 * Math.PI * f * i / sr)
  }
  const cr = monoTones([chord], sr)
  expect(cr.evidence.status).not.toBe("warn")
  for (const p of cr.peaks) expect(typeof p.prominenceDb).toBe("number")
})

exampleTest("local prominence gate requires a peak over its surrounding spectrum", () => {
  const gate = RULES["translation.monoTone"].minimumProminenceDb!
  expect(gate).toBeGreaterThan(0)
  const dense = new Float32Array(sr)
  for (let bin = 80; bin <= 129; bin += 3) {
    const tone = sine(bin * sr / 4096, rmsAmp(-19))
    for (let i = 0; i < sr; i++) dense[i] += tone[i]
  }
  expect(monoTones([dense], sr).evidence.status).not.toBe("warn")
  // A loud crowded register must not suppress a quieter, exposed tone.
  const exposed = sine(2600, rmsAmp(-19.5))
  const result = monoTones([dense.map((x, i) => x + exposed[i])], sr)
  expect(result.evidence.status).toBe("warn")
  expect(Math.abs(result.peaks[0].hz - 2600)).toBeLessThan(12)
})

exampleTest("report input label, shared method, trim gain and evidence shape", () => {
  const meter = new MonoToneMeter(sr)
  meter.push([sine(1200)])
  const base = meter.report()
  expect(base.input).toBe("Mono average")
  expect("method" in base).toBe(false)
  expect(MONO_TONE_METHOD).toContain("±50 cents")
  expect({ ...base.peaks[0] }).toMatchObject({
    fromFrame: expect.any(Number), untilFrame: expect.any(Number), atMs: expect.any(Number),
    loHz: 900, hiHz: 1600, hz: expect.any(Number), rmsDbfs: expect.any(Number), prominenceDb: expect.any(Number),
  })
  expect(base.evidence as RuleEvidence).toMatchObject({
    rule: "translation.monoTone", metric: RULES["translation.monoTone"].metric,
    unit: RULES["translation.monoTone"].unit, status: "warn",
  })
  const trimmed = meter.report("after limiter", -6)
  expect(trimmed.input).toBe("after limiter")
  expect("method" in trimmed).toBe(false)
  expect(trimmed.peaks[0].rmsDbfs).toBeCloseTo(base.peaks[0].rmsDbfs - 6, 1)
  expect(trimmed.evidence.value).toBe(trimmed.peaks[0].rmsDbfs)
  expect(trimmed.evidence.status).toBe("pass")
  expect(trimmed.peaks[0].prominenceDb).toBe(base.peaks[0].prominenceDb)
})

exampleTest("a quiet sustained note cannot hide an intermittent note", () => {
  const x = sine(1200, rmsAmp(-21))
  const stab = sine(2200, rmsAmp(-18), .1)
  for (let i = 0; i < stab.length; i++) x[10000 + i] += stab[i]
  expect(monoTones([x], sr).evidence.status).toBe("unknown")
})

exampleTest("neighbouring loud notes cannot be hidden by an unrelated quiet peak", () => {
  for (const rate of [8000, 16000, 44100, 48000, 96000]) {
    const x = Float32Array.from({ length: rate }, (_, i) => {
      const t = i * 2 * Math.PI / rate
      return rmsAmp(-12) * (Math.sin(t * 600) + Math.sin(t * 714)) + rmsAmp(-30) * Math.sin(t * 2500)
    })
    const r = monoTones([x], rate)
    expect(r.evidence.status).not.toBe("pass")
    if (r.evidence.status === "unknown") {
      expect(r.maskedPeak?.hz).toBeGreaterThan(570)
      expect(r.evidence.note).toContain("prominence")
    }
  }
})

exampleTest("short ascending and descending semitone runs are not one sustained pitch", () => {
  for (const rate of [8000, 16000, 44100, 48000, 96000]) {
    for (const base of [420, 500, 600, 1200]) {
      for (const ms of [45, 60, 80, 90, 100]) {
        for (const descending of [false, true]) {
          const samples = new Float32Array(rate)
          let phase = 0
          for (let i = 0; i < rate; i++) {
            const step = Math.floor(i * 1000 / (rate * ms)) % 12
            const hz = base * 2 ** ((descending ? 11 - step : step) / 12)
            phase += 2 * Math.PI * hz / rate
            samples[i] = .355 * Math.sin(phase)
          }
          const report = monoTones([samples], rate)
          expect(report.evidence.status).toBe("unknown")
          expect(report.intermittent ?? report.maskedPeak).toBeDefined()
        }
      }
    }
  }
})
