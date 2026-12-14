// Timbre fingerprinting and palette comparison (PLAN §2e): pure DSP over
// Float32Array channels. Features are independent of absolute level; MFCC
// c0 is kept for reference but excluded from timbreDistance.
import { magnitudes } from "./perception.ts"

export interface TimbreOptions {
  /** STFT window in samples (default 2048). */
  frameSize?: number
  /** STFT hop in samples (default frameSize / 4). */
  hopSize?: number
  /** Frames below this fraction of the loudest frame power are ignored (default 1e-4). */
  silentFloor?: number
}

export interface TimbreFingerprint {
  /** 13 MFCC means (k=0..12) across non-silent frames. */
  mfcc: { mean: number[]; std: number[] }
  /** Estimated fundamental frequency (used to make spectral features pitch-relative). */
  fundamentalHz: number
  centroidHz: number
  /** 85 % spectral rolloff frequency. */
  rolloffHz: number
  /** 0 (tonal) .. 1 (white noise) spectral flatness. */
  flatness: number
  /** Time from 10 % of peak envelope to peak, ms. */
  attackMs: number
  /** Time from peak envelope down to 10 % of peak (or end of active region), ms. */
  decayMs: number
  /** 0..1 peak normalized waveform autocorrelation (tonal/harmonic vs noisy). */
  harmonicity: number
  /** 0..1 share of spectral energy above 2 kHz. */
  brightness: number
  /** Peak-to-trough dB of active RMS envelope (tremolo / pumping / transient). */
  modulationDepth: number
}

export interface PaletteTrack { id: string; fingerprint: TimbreFingerprint }
export interface PaletteOptions { threshold?: number }
export interface PalettePair { a: string; b: string; distance: number; flag: "too similar" | null }
export interface PaletteReport { threshold: number; pairs: PalettePair[]; flagged: number }

const srOf = (sr: number): number => {
  if (typeof sr !== "number" || !Number.isFinite(sr) || sr <= 0)
    throw new TypeError(`sampleRate must be a finite number > 0, got ${String(sr)}`)
  return sr
}
const r3 = (x: number): number => +x.toFixed(3)

function prep(channels: Float32Array[]): Float32Array[] {
  return channels.map((c, ci) => {
    if (!(c instanceof Float32Array)) throw new TypeError(`channels[${ci}] must be a Float32Array`)
    for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) throw new TypeError(`channels[${ci}][${i}] must be finite`)
    return c
  })
}

const mel = (f: number): number => 2595 * Math.log10(1 + f / 700)
const melInv = (m: number): number => 700 * (10 ** (m / 2595) - 1)

// Harmonic-relative MFCC-like cepstrum: 26 log-energy bands centred at the
// first 26 harmonics of the estimated fundamental. Pitch shifting a harmonic
// instrument keeps harmonics on the same band indices, so the cepstrum is
// nearly pitch-invariant.
function mfcc13(power: Float64Array, f0: number, sr: number, win: number): number[] {
  const count = 26
  const binHz = sr / win
  const halfWidth = Math.max(0.3 * f0, 2.5 * binHz)
  const halfBins = power.length - 1
  const energies = new Float64Array(count)
  let maxE = 0
  for (let h = 1; h <= count; h++) {
    const center = h * f0
    const lo = Math.max(1, Math.floor((center - halfWidth) / binHz))
    const hi = Math.min(halfBins, Math.ceil((center + halfWidth) / binHz))
    let e = 0
    for (let k = lo; k <= hi; k++) e += power[k] ?? 0
    energies[h - 1] = e
    if (e > maxE) maxE = e
  }
  // Clamp bands below -60 dB of the strongest harmonic so empty upper
  // harmonics/pitch-relative leakage do not shift the cepstrum.
  const floor = Math.max(maxE * 1e-6, 1e-12)
  const logE = new Float64Array(count)
  for (let h = 0; h < count; h++) logE[h] = Math.log(Math.max(energies[h], floor))
  const out = new Array<number>(13)
  for (let k = 0; k < 13; k++) {
    let s = 0
    for (let m = 0; m < count; m++) s += logE[m] * Math.cos((Math.PI * (m + 0.5) * k) / count)
    out[k] = s * Math.sqrt(2 / count) * (k === 0 ? Math.SQRT1_2 : 1)
  }
  return out
}

function envelopeMs(ch: Float32Array[], sr: number, hopMs = 5, winMs = 10): { tMs: number; db: number; rms: number }[] {
  const hop = Math.max(1, Math.round((hopMs * sr) / 1000))
  const win = Math.max(1, Math.round((winMs * sr) / 1000))
  const n = ch.length ? Math.min(...ch.map((c) => c.length)) : 0
  if (n === 0) return []
  // Prefix sums of squared samples per channel (typed arrays, O(n)).
  const prefix: Float64Array[] = ch.map((c) => {
    const p = new Float64Array(n + 1)
    for (let i = 0; i < n; i++) p[i + 1] = p[i] + c[i] * c[i]
    return p
  })
  const frames: { tMs: number; db: number; rms: number }[] = []
  for (let s = 0; s < n; s += hop) {
    const e = Math.min(n, s + win)
    if (e <= s) break
    let acc = 0
    for (const p of prefix) acc += (p[e] - p[s]) / (e - s)
    acc /= ch.length
    const rms = Math.sqrt(acc)
    frames.push({ tMs: ((s + (e - s) / 2) / sr) * 1000, db: rms > 0 ? 20 * Math.log10(rms) : -120, rms })
  }
  return frames
}

function estimateHarmonicity(mono: Float32Array, starts: number[], win: number, sr: number, n: number): number {
  const minLag = Math.max(1, Math.floor(sr / 1000))
  const maxLag = Math.min(Math.floor(win / 2), Math.floor(sr / 55))
  if (n <= maxLag + 8) return 0
  const prefix = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + mono[i] * mono[i]
  const reps = starts.length <= 6
    ? starts
    : Array.from({ length: 6 }, (_, i) => starts[Math.floor((i * (starts.length - 1)) / 5)])
  let harmSum = 0, harmCount = 0
  for (const start of reps) {
    const len = Math.min(win, n - start)
    if (len <= maxLag + 8) continue
    let bestR = 0
    const span = Math.min(len - maxLag, 1024)
    const e0 = prefix[start + span] - prefix[start]
    for (let lag = minLag; lag <= maxLag; lag++) {
      let dot = 0
      for (let i = 0; i < span; i++) dot += mono[start + i] * mono[start + i + lag]
      const e1 = prefix[start + span + lag] - prefix[start + lag]
      const r = e0 > 0 && e1 > 0 ? dot / Math.sqrt(e0 * e1) : 0
      if (r > bestR) bestR = r
    }
    harmSum += Math.max(0, Math.min(1, bestR)); harmCount++
  }
  return harmCount ? harmSum / harmCount : 0
}

export function timbreFingerprint(channels: Float32Array[], sampleRate: number, options: TimbreOptions = {}): TimbreFingerprint {
  const sr = srOf(sampleRate)
  const ch = prep(channels)
  const n = ch.length ? Math.min(...ch.map((c) => c.length)) : 0
  const win = Math.max(64, Math.min(4096, options.frameSize ?? 2048))
  const hop = Math.max(1, options.hopSize ?? Math.floor(win / 4))
  const silentFloor = options.silentFloor ?? 1e-4
  const empty: TimbreFingerprint = {
    mfcc: { mean: new Array(13).fill(0), std: new Array(13).fill(0) },
    fundamentalHz: 0,
    centroidHz: 0, rolloffHz: 0, flatness: 0, attackMs: 0, decayMs: 0,
    harmonicity: 0, brightness: 0, modulationDepth: 0,
  }
  if (n === 0) return empty

  const starts: number[] = []
  if (n >= win) {
    for (let s = 0; s + win <= n; s += hop) starts.push(s)
  } else starts.push(0)

  interface FrameInfo { start: number; power: Float64Array; powerSum: number }
  const frameInfos: FrameInfo[] = []
  let maxFramePower = 0
  for (const s of starts) {
    const mags = magnitudes(ch, s, win)
    const power = new Float64Array(mags.length)
    let ps = 0
    for (let k = 0; k < mags.length; k++) { const p = mags[k] * mags[k]; power[k] = p; ps += p }
    maxFramePower = Math.max(maxFramePower, ps)
    frameInfos.push({ start: s, power, powerSum: ps })
  }
  const active = frameInfos.filter((f) => f.powerSum > 0 && f.powerSum >= maxFramePower * silentFloor)
  if (!active.length) return empty

  const mono = new Float32Array(n)
  for (const c of ch) for (let i = 0; i < n; i++) mono[i] += c[i] / ch.length
  const harmonicity = estimateHarmonicity(mono, active.map((f) => f.start), win, sr, n)
  // Fundamental estimate: dominant spectral peak (30 Hz..4 kHz), pitch-neutral for noisy sounds.
  const halfBins = win >> 1
  const avgPower = new Float64Array(halfBins + 1)
  for (const f of active) for (let k = 0; k <= halfBins; k++) avgPower[k] += f.power[k]
  let f0 = 200
  if (harmonicity >= 0.15) {
    let pk = -1, pp = 0
    for (let k = 1; k < halfBins; k++) {
      const fr = (k * sr) / win
      if (fr < 30 || fr > Math.min(sr / 2, 4000)) continue
      if (avgPower[k] > pp) { pp = avgPower[k]; pk = k }
    }
    if (pk > 1 && pk < halfBins) {
      const a = Math.log(Math.max(avgPower[pk - 1], 1e-30)), b = Math.log(pp), c = Math.log(Math.max(avgPower[pk + 1], 1e-30))
      const den = a - 2 * b + c
      let delta = den !== 0 ? (0.5 * (a - c)) / den : 0
      if (!Number.isFinite(delta) || Math.abs(delta) > 0.5) delta = 0
      f0 = ((pk + delta) * sr) / win
    }
  }

  // Pitch-relative MFCC statistics over active frames.
  const sums = new Array(13).fill(0), sums2 = new Array(13).fill(0)
  for (const f of active) {
    const c = mfcc13(f.power, f0, sr, win)
    for (let k = 0; k < 13; k++) { sums[k] += c[k]; sums2[k] += c[k] * c[k] }
  }
  const mean = sums.map((v) => v / active.length)
  const std = sums2.map((v, k) => Math.sqrt(Math.max(0, v / active.length - mean[k] * mean[k])))

  // Average spectral descriptors over active frames.
  const half = win >> 1
  let centroidSum = 0, rolloffSum = 0, flatSum = 0, brightSum = 0
  const brightHz = 4 * f0
  for (const f of active) {
    const p = f.power
    let total = 0, cnum = 0
    for (let k = 1; k <= half; k++) {
      const v = p[k]
      if (v <= 0) continue
      const fr = (k * sr) / win
      total += v; cnum += fr * v
    }
    if (total <= 0) continue
    centroidSum += cnum / total
    let cum = 0, roll = sr / 2
    for (let k = 1; k <= half; k++) {
      cum += p[k]
      if (cum >= 0.85 * total) { roll = (k * sr) / win; break }
    }
    rolloffSum += roll
    let logSum = 0, arith = 0
    const eps = total * 1e-12
    for (let k = 1; k <= half; k++) { const v = p[k] + eps; logSum += Math.log(v); arith += v }
    const geo = Math.exp(logSum / half)
    flatSum += arith > 0 ? Math.min(1, Math.max(0, geo / (arith / half))) : 0
    let high = 0
    for (let k = 1; k <= half; k++) if ((k * sr) / win >= brightHz) high += p[k]
    brightSum += high / total
  }
  const frameCount = active.length
  const centroidHz = centroidSum / frameCount
  const rolloffHz = rolloffSum / frameCount
  const flatness = flatSum / frameCount
  const brightness = brightSum / frameCount

  // Time envelope: attack, decay, modulation depth.
  const env = envelopeMs(ch, sr)
  let peakIdx = 0, maxRms = 0
  for (let i = 0; i < env.length; i++) if (env[i].rms > maxRms) { maxRms = env[i].rms; peakIdx = i }
  let attackMs = 0, decayMs = 0, modulationDepth = 0
  if (maxRms > 0) {
    let first10 = -1
    for (let i = 0; i < env.length; i++) {
      if (env[i].rms >= 0.1 * maxRms) { first10 = i; break }
    }
    let first90 = -1
    for (let i = 0; i < env.length; i++) {
      if (env[i].rms >= 0.9 * maxRms) { first90 = i; break }
    }
    if (first10 >= 0 && first90 >= first10) attackMs = env[first90].tMs - env[first10].tMs
    // Search decay after the first attack peak (first90 or earlier local peak).
    let startPeak = first90 >= 0 ? first90 : peakIdx
    let decayIdx = -1
    for (let i = startPeak + 1; i < env.length; i++) {
      if (env[i].rms < 0.1 * maxRms) { decayIdx = i; break }
    }
    if (decayIdx >= 0) decayMs = env[decayIdx].tMs - env[startPeak].tMs
    const activeDb = env.filter((e) => e.rms >= 0.05 * maxRms).map((e) => e.db).sort((a, b) => a - b)
    if (activeDb.length >= 2) {
      const p05 = activeDb[Math.floor(0.05 * (activeDb.length - 1))]
      const p95 = activeDb[Math.floor(0.95 * (activeDb.length - 1))]
      modulationDepth = Math.max(0, p95 - p05)
    }
  }

  return {
    mfcc: { mean: mean.map(r3), std: std.map(r3) },
    fundamentalHz: r3(f0),
    centroidHz: r3(centroidHz),
    rolloffHz: r3(rolloffHz),
    flatness: r3(flatness),
    attackMs: r3(attackMs),
    decayMs: r3(decayMs),
    harmonicity: r3(harmonicity),
    brightness: r3(brightness),
    modulationDepth: r3(modulationDepth),
  }
}

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x))

/** Normalized timbre distance 0..1 (0 = identical fingerprints). Level and
 *  mild pitch shifts stay close; spectral/tonal/transient changes separate. */
export function timbreDistance(a: TimbreFingerprint, b: TimbreFingerprint): number {
  const diffs: { d: number; w: number }[] = []
  let mfccMean = 0, mfccStd = 0
  for (let k = 1; k < 13; k++) {
    const dm = (a.mfcc.mean[k] ?? 0) - (b.mfcc.mean[k] ?? 0)
    const ds = (a.mfcc.std[k] ?? 0) - (b.mfcc.std[k] ?? 0)
    mfccMean += dm * dm; mfccStd += ds * ds
  }
  diffs.push({ d: clamp01(Math.sqrt(mfccMean / 12) / 6), w: 0.35 })
  diffs.push({ d: clamp01(Math.sqrt(mfccStd / 12) / 6), w: 0.08 })
  const fa = a.fundamentalHz > 0 ? a.fundamentalHz : 1
  const fb = b.fundamentalHz > 0 ? b.fundamentalHz : 1
  const cRatioA = (a.centroidHz + 1) / fa, cRatioB = (b.centroidHz + 1) / fb
  const rRatioA = (a.rolloffHz + 1) / fa, rRatioB = (b.rolloffHz + 1) / fb
  diffs.push({ d: clamp01(Math.abs(Math.log2(cRatioA / cRatioB)) / 3), w: 0.10 })
  diffs.push({ d: clamp01(Math.abs(Math.log2(rRatioA / rRatioB)) / 3), w: 0.06 })
  diffs.push({ d: clamp01(Math.abs(a.flatness - b.flatness)), w: 0.13 })
  diffs.push({ d: clamp01(Math.abs(a.harmonicity - b.harmonicity)), w: 0.13 })
  diffs.push({ d: clamp01(Math.abs(a.brightness - b.brightness)), w: 0.06 })
  diffs.push({ d: clamp01(Math.abs(Math.log((a.attackMs + 10) / (b.attackMs + 10))) / 3), w: 0.03 })
  diffs.push({ d: clamp01(Math.abs(Math.log((a.decayMs + 10) / (b.decayMs + 10))) / 4), w: 0.03 })
  diffs.push({ d: clamp01(Math.abs(a.modulationDepth - b.modulationDepth) / 30), w: 0.03 })
  let wsum = 0, acc = 0
  for (const { d, w } of diffs) { acc += w * d * d; wsum += w }
  return r3(clamp01(Math.sqrt(acc / wsum)))
}

/** Compare every pair of tracks; closest pairs first; flag pairs below threshold. */
export function paletteReport(tracks: PaletteTrack[], options: PaletteOptions = {}): PaletteReport {
  const threshold = options.threshold ?? 0.25
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0)
    throw new TypeError(`threshold must be a finite number >= 0, got ${String(options.threshold)}`)
  const pairs: PalettePair[] = []
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const distance = timbreDistance(tracks[i].fingerprint, tracks[j].fingerprint)
      pairs.push({
        a: tracks[i].id, b: tracks[j].id, distance,
        flag: distance < threshold ? "too similar" : null,
      })
    }
  }
  pairs.sort((x, y) => x.distance - y.distance || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  return { threshold, pairs, flagged: pairs.filter((p) => p.flag !== null).length }
}
