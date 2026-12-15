// Relative auditory cues, not a calibrated SPL, loudness or distance model.
// The same ERB-rate bank feeds both timbre analysis and masking estimates.
import { magnitudes } from "./perception.ts"

const round = (x: number) => +x.toFixed(4)
const erb = (hz: number) => 21.4 * Math.log10(1 + 0.00437 * hz)
const hz = (rate: number) => (10 ** (rate / 21.4) - 1) / 0.00437
const ratioDb = (a: number, b: number) => a > 0 && b > 0 ? round(10 * Math.log10(a / b)) : null

export class EarBank {
  readonly centers: number[]
  private readonly bins: { index: number; fraction: number }[]
  constructor(sr: number, win: number) {
    const max = Math.min(20000, sr / 2)
    this.centers = Array.from({ length: Math.ceil(erb(max)) + 1 }, (_, i) => Math.min(max, hz(i)))
    this.bins = Array.from({ length: win / 2 + 1 }, (_, i) => {
      const f = i * sr / win
      const x = erb(f)
      return { index: f < 20 || f > max ? -1 : Math.floor(x), fraction: x - Math.floor(x) }
    })
  }

  // Triangular weights one ERB apart. Input is summed channel power.
  excitation(power: Float64Array) {
    const out = new Float64Array(this.centers.length)
    for (let k = 0; k < power.length; k++) {
      const { index, fraction } = this.bins[k]
      if (index < 0) continue
      const high = power[k] * fraction
      out[index] += power[k] - high
      if (high) out[index + 1] += high
    }
    return out
  }
}

// Model simultaneous masking and the decaying trace left by a preceding
// masker. Spread is asymmetric: low frequencies mask upwards more readily.
export class Masker {
  private readonly previous: Float64Array
  private readonly release: number
  constructor(private bank: EarBank, hopMs: number) {
    this.previous = new Float64Array(bank.centers.length)
    this.release = 10 ** (-12 * hopMs / 500)
  }

  advance(power: Float64Array | null) {
    const target = power && this.bank.excitation(power)
    const threshold = target ? target.slice() : new Float64Array(this.previous.length)
    const upward = 0.1, downward = 0.01
    for (let i = 1; i < threshold.length; i++) threshold[i] = Math.max(threshold[i], upward * threshold[i - 1])
    for (let i = threshold.length - 2; i >= 0; i--) threshold[i] = Math.max(threshold[i], downward * threshold[i + 1])
    const simultaneous = threshold.map(x => x * 10 ** -0.6)
    for (let i = 0; i < threshold.length; i++) {
      threshold[i] = Math.max(simultaneous[i], this.previous[i] * this.release)
      this.previous[i] = threshold[i]
    }
    return { target, threshold, simultaneous }
  }
}

export class MaskingEvidence {
  private total = 0
  private simultaneous = 0
  private forward = 0
  private strongest = 0
  private peak: { atMs: number; nearHz: number; marginDb: number | null } | null = null

  add(target: Float64Array | null, masker: ReturnType<Masker["advance"]>, bank: EarBank, atMs: number) {
    if (!target) return
    for (let i = 0; i < target.length; i++) {
      const power = target[i]
      this.total += power
      if (!power || power > masker.threshold[i]) continue
      if (power <= masker.simultaneous[i]) this.simultaneous += power
      else this.forward += power
      if (power > this.strongest) {
        this.strongest = power
        this.peak = { atMs: round(atMs), nearHz: round(bank.centers[i]), marginDb: ratioDb(power, masker.threshold[i]) }
      }
    }
  }

  report() {
    const share = (p: number) => this.total > 0 ? round(p / this.total) : null
    const atRiskShare = share(this.simultaneous + this.forward)
    return { atRiskShare, simultaneousShare: share(this.simultaneous),
      forwardOnlyShare: share(this.forward), strongest: atRiskShare ? this.peak : null }
  }
}

// Signed normalized correlation at the strongest absolute lag in ±1 ms.
// On a mix this measures interchannel similarity, not binaural IACC.
function spatialFrames(ch: Float32Array[], sr: number) {
  if (ch.length !== 2) return null
  const [left, right] = ch
  const width = Math.min(left.length, Math.round(sr * 0.08))
  const lag = Math.min(Math.round(sr * 0.001), Math.floor(width / 8))
  if (!lag || width < 16) return null
  const frames = Math.min(32, Math.max(1, Math.floor(left.length / width)))
  let coherence = 0, weight = 0, lagTotal = 0, inverse = 0, used = 0
  for (let f = 0; f < frames; f++) {
    const start = Math.round(f * (left.length - width) / Math.max(1, frames - 1))
    let best = 0, bestLag = 0, energy = 0
    for (let k = -lag; k <= lag; k++) {
      let xy = 0, xx = 0, yy = 0
      for (let i = start + lag; i < start + width - lag; i++) {
        const x = left[i], y = right[i + k]
        xy += x * y; xx += x * x; yy += y * y
      }
      if (!k && xx && yy) energy = xx + yy
      const r = xx && yy ? xy / Math.sqrt(xx * yy) : 0
      if (Math.abs(r) > Math.abs(best) + 1e-9 ||
        (Math.abs(Math.abs(r) - Math.abs(best)) <= 1e-9 && Math.abs(k) < Math.abs(bestLag))) {
        best = r; bestLag = k
      }
    }
    if (energy <= width * 1e-9) continue
    used++
    weight += energy; coherence += Math.abs(best) * energy
    lagTotal += Math.abs(bestLag) * energy
    if (best < 0) inverse += energy
  }
  return weight ? { coherence: round(coherence / weight), meanAbsoluteLagMs: round(lagTotal * 1000 / (weight * sr)),
    invertedShare: round(inverse / weight), windows: used } : null
}

/** Only use arrival-relative clarity and decay on known impulse experiments.
 * Skip the decay extrapolation when the sampled tail is truncated or too short. */
export function impulseResponse(ch: Float32Array[], sr: number) {
  const energy = new Float64Array(ch[0].length)
  let peak = 0
  for (const c of ch) for (let i = 0; i < c.length; i++) {
    energy[i] += c[i] ** 2
    peak = Math.max(peak, energy[i])
  }
  if (!peak) return null
  const onset = energy.findIndex(e => e >= peak * 1e-4)
  const earlyEnd = onset + Math.round(sr * 0.08)
  let sum = 0, moment = 0, early = 0, first50 = 0
  for (let i = energy.length - 1; i >= onset; i--) {
    const e = energy[i]
    sum += e
    moment += (i - onset) * e
    if (i < earlyEnd) early += e
    if (i - onset < sr * 0.05) first50 += e
    energy[i] = sum
  }
  const crosses = (db: number) => {
    const limit = sum * 10 ** (db / 10)
    for (let i = onset; i < energy.length; i++) if (energy[i] <= limit) return i
    return -1
  }
  const a = crosses(-5), b = crosses(-25)
  const tail = energy[Math.max(onset, energy.length - Math.round(sr * 0.01))]
  // Fit the entire decay segment. A stepped echo train or late second
  // arrival need not have a meaningful exponential reverberation time.
  let fit: number | null = null, t60: number | null = null
  if (a >= 0 && b - a >= sr * 0.01 && tail < sum * 1e-4) {
    let xx = 0, yy = 0, xy = 0, ySum = 0
    const mean = (a + b - 1) / 2
    for (let i = a; i < b; i++) {
      const x = (i - mean) / sr, y = 10 * Math.log10(energy[i] / sum)
      xx += x * x; yy += y * y; xy += x * y; ySum += y
    }
    const variance = yy - ySum * ySum / (b - a)
    if (xx > 0 && variance > 1e-8 && xy < 0) {
      fit = round(Math.min(1, xy * xy / (xx * variance)))
      if (fit >= 0.95) t60 = round(-60 * xx / xy)
    }
  }
  return { firstArrivalMs: round(onset * 1000 / sr), centerTimeMs: round(moment * 1000 / (sum * sr)),
    clarityC80Db: earlyEnd < energy.length ? ratioDb(early, sum - early) : null,
    definitionD50: energy.length - onset >= sr * 0.05 ? round(first50 / sum) : null,
    estimatedT60Seconds: t60, decayFitR2: fit,
    method: "Impulse only. Onset -40 dB from peak. C80 early/late energy; D50 first 50 ms fraction. T60 fitted to -5..-25 dB integrated decay (R² ≥ 0.95). Wet-only paths exclude the direct source. Null for insufficient decay evidence." }
}

export function hearing(ch: Float32Array[], sr: number) {
  const win = 2048, hop = win / 2
  const bank = new EarBank(sr, win)
  const n = ch[0].length
  let center = 0, spread = 0, high = 0, movement = 0, transitions = 0, frames = 0
  let previous: Float64Array | undefined
  for (let at = 0; at < n; at += hop) {
    const mag = magnitudes(ch, at - hop, win)
    const bands = bank.excitation(mag.map(v => v * v))
    const energy = bands.reduce((a, b) => a + b, 0)
    if (energy < 1e-8 * win * win * 0.1875 * ch.length) { previous = undefined; continue }
    // Compress power within each auditory band, then remove level before
    // comparing successive excitation shapes.
    let sum = 0, mean = 0
    for (let i = 0; i < bands.length; i++) {
      bands[i] = bands[i] < energy * 1e-6 ? 0 : bands[i] ** 0.23
      sum += bands[i]; mean += i * bands[i]
    }
    mean /= sum
    let variance = 0
    for (let i = 0; i < bands.length; i++) {
      bands[i] /= sum
      variance += bands[i] * (i - mean) ** 2
      if (bank.centers[i] >= 3000) high += bands[i]
      if (previous) movement += Math.abs(bands[i] - previous[i]) / 2
    }
    if (previous) transitions++
    previous = bands
    center += mean; spread += Math.sqrt(variance); frames++
  }
  return { kind: "estimate", activeFrames: frames,
    timbre: frames ? { centerErb: round(center / frames), spreadErb: round(spread / frames),
      upperExcitationShare: round(high / frames), motion: transitions ? round(movement / transitions) : null } : null,
    spatial: spatialFrames(ch, sr),
    method: "ERB-rate bands, power^0.23, 3 kHz upper boundary. Motion = mean normalized shape change (0..1). Coherence = peak absolute interchannel correlation within ±1 ms in sampled windows. Relative cues only; not calibrated loudness, distance or listening." }
}
