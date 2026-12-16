import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import {
  denoiseAudio, diagnoseAudio, RESTORATION_THRESHOLDS as T,
  type RestorationEvidence,
} from "./restoration.ts"

const rng = (seed: number) => {
  let s = (seed >>> 0) || 1
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
}
const rmsDb = (channels: Float32Array[]) => {
  let sum = 0, count = 0
  for (const ch of channels) for (const v of ch) { sum += v * v; count++ }
  return 10 * Math.log10(sum / Math.max(1, count) + 1e-30)
}
const tone = (n: number, sr: number, hz: number, amp: number) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / sr))
const noise = (n: number, seed: number, amp: number) => {
  const rnd = rng(seed)
  return Float32Array.from({ length: n }, () => (rnd() * 2 - 1) * amp)
}
const correl = (a: Float32Array, b: Float32Array) => {
  let ab = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i] }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0
}
const triggers = (e: RestorationEvidence): boolean => {
  if (e.value === null) return false
  switch (e.comparison) {
    case "<": return e.value < e.threshold
    case "<=": return e.value <= e.threshold
    case ">": return e.value > e.threshold
    case ">=": return e.value >= e.threshold
    case "|x|<": return Math.abs(e.value) < e.threshold
    case "|x|>=": return Math.abs(e.value) >= e.threshold
    default: throw Error(`unknown comparison ${e.comparison}`)
  }
}
const bytes = (a: Float32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
const finiteDeep = (value: unknown): boolean => {
  if (typeof value === "number") return Number.isFinite(value)
  if (value === null || typeof value !== "object") return true
  if (ArrayBuffer.isView(value)) return true
  if (Array.isArray(value)) return value.every(finiteDeep)
  return Object.values(value as Record<string, unknown>).every(finiteDeep)
}

propTest("denoise-strength-zero-is-an-exact-copy-and-leaves-input-untouched", { maxRuns: 30 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 0, max: 1 }), gen.int({ min: 0, max: 3000 }),
  (seed, chIndex, len) => {
    const rnd = rng(seed)
    const channels = Array.from({ length: chIndex + 1 }, () =>
      Float32Array.from({ length: len }, () => (rnd() * 2 - 1) * 0.5))
    const before = channels.map(bytes)
    const result = denoiseAudio(channels, 16000, { strength: 0 })
    expect(result.channels.length).toBe(channels.length)
    expect(result.channels).not.toBe(channels)
    for (let c = 0; c < channels.length; c++) {
      expect(result.channels[c] === channels[c]).toBe(false)
      expect(result.channels[c].length).toBe(len)
      expect(result.channels[c]).toEqual(channels[c])
      expect(bytes(channels[c])).toEqual(before[c])
    }
    expect(result.processing.bypassed).toBe(true)
    expect(result.processing.reason).toBe("strength-zero")
    expect(result.processing.strength).toBe(0)
    expect(result.thresholds).toEqual({ ...T, humFrequenciesHz: [...T.humFrequenciesHz] })
  }))

propTest("denoise-preserves-channel-count-length-finiteness-and-bypasses-silence-exactly", { maxRuns: 18 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 0, max: 1 }), gen.constantFrom(0.25, 0.5, 0.75, 1),
  gen.constantFrom(-12, -24, -48), (seed, chIndex, strength, floorDb) => {
    const sr = 16000, n = 6000
    const rnd = rng(seed)
    const channels = Array.from({ length: chIndex + 1 }, (_, c) =>
      Float32Array.from({ length: n }, (_, i) =>
        (0.25 * Math.sin((2 * Math.PI * (220 + 110 * c) * i) / sr)) + (rnd() * 2 - 1) * 0.01))
    const before = channels.map(ch => ch.slice())
    const result = denoiseAudio(channels, sr, { strength, floorDb })
    expect(result.channels.length).toBe(channels.length)
    for (let c = 0; c < channels.length; c++) {
      expect(result.channels[c] === channels[c]).toBe(false)
      expect(result.channels[c].length).toBe(n)
      for (let i = 0; i < n; i++) expect(Number.isFinite(result.channels[c][i])).toBe(true)
      expect(channels[c]).toEqual(before[c])
    }
    expect(result.processing.bypassed).toBe(false)
    expect(result.processing.reason).toBeNull()
    expect(result.processing.strength).toBe(strength)
    expect(result.processing.floorDb).toBe(floorDb)

    const silent = Array.from({ length: chIndex + 1 }, () => new Float32Array(3000))
    const bypass = denoiseAudio(silent, sr, { strength, floorDb })
    expect(bypass.processing.bypassed).toBe(true)
    expect(bypass.processing.reason).toBe("silence")
    for (let c = 0; c < silent.length; c++) {
      expect(bypass.channels[c].length).toBe(3000)
      expect(bypass.channels[c].every(v => v === 0)).toBe(true)
    }
  }))

propTest("stereo-linked-gain-preserves-the-inter-channel-ratio", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: -90, max: 90 }), (seed, rawK) => {
    const k = rawK === 0 ? 0.5 : rawK / 100
    const n = 8000, sr = 16000
    const rnd = rng(seed)
    const l = Float32Array.from({ length: n }, (_, i) =>
      0.2 * Math.sin((2 * Math.PI * 330 * i) / sr) + (rnd() * 2 - 1) * 0.02)
    const r = Float32Array.from(l, v => v * k)
    const out = denoiseAudio([l, r], sr, { strength: 1 })
    let maxOut = 0, maxErr = 0
    for (let i = 0; i < n; i++) {
      maxOut = Math.max(maxOut, Math.abs(out.channels[0][i]))
      maxErr = Math.max(maxErr, Math.abs(out.channels[1][i] - k * out.channels[0][i]))
    }
    expect(maxOut).toBeGreaterThan(0.05)
    expect(maxErr).toBeLessThanOrEqual(1e-4 * Math.max(1, maxOut))
  }))

propTest("denoise-guards-tonal-material-and-keeps-its-level", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 180, max: 1800 }), (seed, hz) => {
    const sr = 16000, n = sr
    const x = tone(n, sr, hz, 0.25)
    const out = denoiseAudio([x], sr, { strength: 1, floorDb: -24 })
    const lossDb = rmsDb([x]) - rmsDb(out.channels)
    expect(lossDb).toBeLessThan(0.3)
    expect(lossDb).toBeGreaterThan(-0.3)
    expect(correl(x, out.channels[0])).toBeGreaterThan(0.999)
    expect(out.processing.tonalProtectedBins).toBeGreaterThan(0)
  }))

propTest("denoise-reduces-stationary-noise-more-with-stronger-settings", { maxRuns: 8 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.constantFrom(8000, 16000), (seed, sr) => {
    const n = sr
    const x = noise(n, seed, 0.02)
    const half = denoiseAudio([x], sr, { strength: 0.5, floorDb: -24 })
    const full = denoiseAudio([x], sr, { strength: 1, floorDb: -12 })
    const deep = denoiseAudio([x], sr, { strength: 1, floorDb: -36 })
    const input = rmsDb([x])
    const redHalf = input - rmsDb(half.channels)
    const redFull = input - rmsDb(full.channels)
    const redDeep = input - rmsDb(deep.channels)
    expect(redHalf).toBeGreaterThan(3)
    expect(redFull).toBeGreaterThan(8)
    expect(redDeep).toBeGreaterThan(redFull)
    expect(redFull).toBeGreaterThan(redHalf)
    expect(redDeep).toBeLessThan(60)
  }))

propTest("denoise-guards-onset-peak-and-timing-in-noise", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 0.35 * 1000, max: 0.7 * 1000 }),
  gen.constantFrom(0.3, 0.5, 0.8), (seed, posPermille, amp) => {
    const sr = 16000, n = sr
    const x = noise(n, seed, 0.01)
    const at = Math.floor((n * posPermille) / 1000)
    x[at] += amp
    const out = denoiseAudio([x], sr, { strength: 1, floorDb: -24 })
    let inPeak = 0, outPeak = 0, inAt = 0, outAt = 0
    for (let i = 0; i < n; i++) {
      if (Math.abs(x[i]) > inPeak) { inPeak = Math.abs(x[i]); inAt = i }
      if (Math.abs(out.channels[0][i]) > outPeak) { outPeak = Math.abs(out.channels[0][i]); outAt = i }
    }
    expect(Math.abs(outAt - inAt)).toBeLessThanOrEqual(2)
    expect(outPeak).toBeGreaterThanOrEqual(inPeak * 0.95)
    const before = Float32Array.from(x.subarray(0, Math.max(1, at - 2000)))
    const after = Float32Array.from(out.channels[0].subarray(0, Math.max(1, at - 2000)))
    expect(rmsDb([before]) - rmsDb([after])).toBeGreaterThan(5)
  }))

propTest("diagnostics-evidence-discloses-threshold-value-and-status-consistently", { maxRuns: 20 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 0, max: 1 }), gen.int({ min: 0, max: 2500 }),
  gen.constantFrom(8000, 16000, 48000), (seed, chIndex, len, sr) => {
    const rnd = rng(seed)
    const channels = Array.from({ length: chIndex + 1 }, () =>
      Float32Array.from({ length: len }, () => (rnd() * 2 - 1) * (rnd() < 0.02 ? 1.5 : 0.3)))
    const report = diagnoseAudio(channels, sr)
    expect(report.frames).toBe(len)
    expect(report.channelCount).toBe(channels.length)
    expect(report.advisory).toBe(true)
    expect(report.analyzer).toBe("restoration-v1")
    expect(report.thresholds).toEqual({ ...T, humFrequenciesHz: [...T.humFrequenciesHz] })
    expect(report.evidence.map(e => e.id)).toEqual([
      "restoration.dcOffset", "restoration.clipping", "restoration.noiseFloor", "restoration.hum",
    ])
    for (const e of report.evidence) {
      expect(e.advisory).toBe(true)
      expect(Number.isFinite(e.threshold)).toBe(true)
      expect(e.status).toBe(e.value === null ? "unknown" : triggers(e) ? "warn" : "pass")
    }
    expect(report.clipping.clippedSamples).toBe(report.clipping.perChannel.reduce((s, c) => s + c.clippedSamples, 0))
    expect(report.welch.psdDbfs.length).toBe(report.welch.windowSize / 2 + 1)
    expect(finiteDeep(report)).toBe(true)
    expect(() => JSON.stringify(report)).not.toThrow()
  }))

propTest("diagnostics-hum-detects-50-60-hz-harmonic-families-not-single-musical-tones", { maxRuns: 8 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.constantFrom(50, 60), gen.constantFrom(8000, 16000, 48000),
  (seed, base, sr) => {
    const n = sr
    const phase = rng(seed)() * 2 * Math.PI
    const hum = Float32Array.from({ length: n }, (_, i) =>
      0.03 * Math.sin((2 * Math.PI * base * i) / sr + phase)
      + 0.012 * Math.sin((2 * Math.PI * 2 * base * i) / sr)
      + 0.006 * Math.sin((2 * Math.PI * 3 * base * i) / sr))
    const report = diagnoseAudio([hum], sr)
    expect(report.hum.detected).toBe(true)
    expect(report.hum.frequencyHz).toBe(base)
    expect(report.hum.harmonics.length).toBeGreaterThanOrEqual(3)
    expect(report.hum.harmonics[0].detected).toBe(true)
    expect(report.hum.harmonics[0].prominenceDb).toBeGreaterThanOrEqual(T.humProminenceDb)
    expect(report.evidence.find(e => e.id === "restoration.hum")!.status).toBe("warn")
    const musical = diagnoseAudio([tone(n, sr, 440, 0.2)], sr)
    expect(musical.hum.detected).toBe(false)
    expect(musical.hum.frequencyHz).toBeNull()
    expect(musical.evidence.find(e => e.id === "restoration.hum")!.status).toBe("pass")
    const harmonicOnly = diagnoseAudio([tone(n, sr, 2 * base, 0.1)], sr)
    expect(harmonicOnly.hum.detected).toBe(false)
  }))

propTest("diagnostics-dc-clipping-and-noise-floor-match-synthetic-evidence", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 1, max: 20 }), gen.constantFrom(-62, -38),
  (seed, runLength, noiseRmsDb) => {
    const sr = 8000, n = sr
    const rnd = rng(seed)
    const amp = Math.sqrt(3) * 10 ** (noiseRmsDb / 20)
    const x = Float32Array.from({ length: n }, () => (rnd() * 2 - 1) * amp)
    let sum = 0, sq = 0
    for (const v of x) { sum += v; sq += v * v }
    const noiseRms = Math.sqrt(sq / n)
    const dc = (rnd() < 0.5 ? -1 : 1) * (0.008 + rnd() * 0.01)
    for (let i = 0; i < n; i++) x[i] += dc
    const clipAt = Math.floor(rnd() * (n - runLength - 1))
    for (let i = 0; i < runLength; i++) x[clipAt + i] = 1.25
    const report = diagnoseAudio([x], sr)
    expect(report.clipping.clippedSamples).toBe(runLength)
    expect(report.clipping.maxRun).toBe(runLength)
    expect(report.evidence.find(e => e.id === "restoration.clipping")!.status).toBe("warn")
    expect(Math.abs(report.dc.perChannel[0] - dc)).toBeLessThan(0.005)
    expect(report.evidence.find(e => e.id === "restoration.dcOffset")!.status).toBe("warn")
    const expectedFloor = 20 * Math.log10(noiseRms)
    expect(Math.abs((report.noiseFloor.dbfs ?? -999) - expectedFloor)).toBeLessThanOrEqual(3)
    const floorEvidence = report.evidence.find(e => e.id === "restoration.noiseFloor")!
    expect(floorEvidence.status).toBe(report.noiseFloor.dbfs! > T.noiseFloorWarnDbfs ? "warn" : "pass")
  }))
