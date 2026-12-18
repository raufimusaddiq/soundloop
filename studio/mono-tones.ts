// A full-song RMS or centroid can hide one piercing note. Keep the strongest
// persistent narrow peak in each register, without retaining a tap's audio.
import { magnitudes } from "./perception.ts"
import { judge, RULES } from "./rules.ts"

const edges = [400, 900, 1600, 4000, 6000]
// ±50 cents is the tracking tolerance; always allow at least one FFT bin.
const pitchTolerance = 2 ** (50 / 1200) - 1
// A local peak must clear both an absolute floor (numeric FFT leakage) and
// sit no more than 60 dB below the strongest bin in the same window.
const leakageFloorDb = -100
const relativeLeakageFloor = 1e-6
const rule = RULES["translation.monoTone"]
const prominenceRatio = 10 ** (rule.minimumProminenceDb! / 10)
const round = (x: number) => +x.toFixed(2)

interface PeakState {
  power: number
  bin: number
  start: number
  prominenceDb: number
  loHz: number
  hiHz: number
  binLo: number
  binHi: number
  bins: number[]
}

export const MONO_TONE_METHOD =
  "Strongest persistent local FFT peak per register, minimum three-bin RMS across half-overlapped Hann windows covering at least 120 ms between first and last centers, tracked across windows within ±50 cents (rounded up to bins, 100 cents maximum total drift rounded up, 65 cents maximum net movement using interpolated peaks), with a leakage floor and minimum prominence over equal bandwidth in the surrounding ±1/3 octave. A loud single window or a loud peak below the prominence gate without a sustained warning is inconclusive. A listening cue, not a speaker distortion or safety prediction."

export class MonoToneMeter {
  private readonly samples: Float32Array
  private readonly powers: Float64Array[]
  private readonly bands: PeakState[]
  private single = { power: 0, bin: 0, start: 0, prominent: false }
  private readonly path: number[]
  private readonly pitch: Float64Array[]
  private readonly contrast: Float64Array[]
  private readonly cumulative: Float64Array
  private used = 0
  private frames = 0
  private energy = 0
  private count = 0

  constructor(private sr: number, private origin = 0) {
    if (!Number.isFinite(sr) || sr < 8000 || sr > 192000) throw Error("Mono tone analysis requires 8–192 kHz")
    // Power-of-two window: 64 ms at 8/16/32 kHz, 85.3 ms at 48 kHz,
    // 92.9 ms at 44.1 kHz (targets ~85 ms at 48 kHz).
    const n = 2 ** Math.round(Math.log2(sr * 4096 / 48000))
    // Four 64 ms windows have centers only 96 ms apart, so all four can
    // land inside one note of a fast run. Keep a time-based minimum.
    const history = 1 + Math.ceil(.120 * sr / (n / 2))
    this.path = new Array<number>(history)
    this.samples = new Float32Array(n)
    this.powers = Array.from({ length: history }, () => new Float64Array(n / 2 + 1))
    this.pitch = this.powers.map(row => new Float64Array(row.length))
    this.contrast = this.powers.map(row => new Float64Array(row.length))
    this.cumulative = new Float64Array(n / 2 + 2)
    this.bands = []
    for (let i = 1; i < edges.length && edges[i - 1] < sr / 2; i++) {
      const loHz = edges[i - 1], hiHz = Math.min(edges[i], sr / 2)
      const binLo = Math.ceil(loHz * n / sr)
      const binHi = Math.min(n / 2 - 1, Math.ceil(hiHz * n / sr))
      const base = { power: 0, bin: 0, start: 0, prominenceDb: 0, loHz, hiHz, binLo, binHi, bins: [] as number[] }
      this.bands.push(base)
    }
  }

  private powerToDb(power: number): number {
    const n = this.samples.length
    // Positive frequencies only; sum of squared symmetric Hann = 3(n-1)/8.
    return 10 * Math.log10(2 * power / (n * (3 * (n - 1) / 8)))
  }

  private floorPower(): number {
    const n = this.samples.length
    return 10 ** (leakageFloorDb / 10) * n * (3 * (n - 1) / 8) / 2
  }

  // Compare the peak with equal bandwidth in its local neighbourhood.
  // Exclude its three bins. Prefix sums avoid per-peak sorting and allocations.
  private contrastRatio(k: number, power: number) {
    const third = 2 ** (1 / 3)
    const lo = Math.floor(k / third)
    const hi = Math.min(this.cumulative.length - 1, Math.ceil(k * third) + 1)
    const background = this.cumulative[hi] - this.cumulative[lo] - power
    return background <= 0 ? 1e12 : Math.min(1e12, power * (hi - lo - 3) / (3 * background))
  }

  push(ch: Float32Array[]) {
    const n = this.samples.length, history = this.path.length
    const [l, r = l] = ch
    this.count += l.length
    for (let i = 0; i < l.length; i++) {
      const x = (l[i] + r[i]) / 2
      this.energy += x * x
      this.samples[this.used++] = x
      if (this.used < n) continue
      const mag = magnitudes([this.samples], 0, n)
      let windowMax = 0
      for (let k = 1; k < mag.length; k++) {
        const p = mag[k] * mag[k]
        this.cumulative[k + 1] = this.cumulative[k] + p
        if (p > windowMax) windowMax = p
      }
      const minFloor = Math.max(this.floorPower(), windowMax * relativeLeakageFloor)
      const row = this.powers[this.frames % history]
      const contrasts = this.contrast[this.frames % history]
      for (const band of this.bands) {
        const single = this.single
        const end = Math.min(mag.length - 2, band.binHi)
        for (let k = band.binLo; k < end; k++) {
          // Only local maxima qualify: a loud broadband click isn't a note.
          if (!(mag[k] > mag[k - 1] && mag[k] >= mag[k + 1])) {
            row[k] = 0
            continue
          }
          const power = mag[k - 1] ** 2 + mag[k] ** 2 + mag[k + 1] ** 2
          const ratio = power > minFloor ? this.contrastRatio(k, power) : 0
          // Keep loud rejected candidates too: a neighbouring note can
          // raise the local background enough to hide both peaks.
          if (power > minFloor && power > single.power) {
            single.power = power
            single.bin = k
            single.start = this.origin + this.frames * n / 2
            single.prominent = ratio >= prominenceRatio
          }
          if (ratio < prominenceRatio) {
            row[k] = 0
            continue
          }
          // Three-bin Hann interpolation resolves semitone steps even when
          // integer-bin rounding makes them look like vibrato.
          const pitch = k + 2 * (mag[k + 1] - mag[k - 1]) / (mag[k - 1] + 2 * mag[k] + mag[k + 1])
          this.pitch[this.frames % history][k] = pitch
          row[k] = power
          contrasts[k] = ratio
          if (power <= band.power) continue
          // Follow the peak back through the window history. Each hop may
          // drift by ±50 cents (minimum one bin), so real vibrato is tracked.
          let floor = power, minRatio = ratio
          this.path[history - 1] = k
          let prev = k, lowest = k, highest = k
          let persisted = true
          for (let w = 1; w < history; w++) {
            if (this.frames < w) {
              persisted = false
              break
            }
            const previous = this.powers[(this.frames - w) % history]
            const tol = Math.max(1, Math.ceil(prev * pitchTolerance))
            const lo = Math.max(this.bands[0].binLo, prev - tol)
            const hi = Math.min(this.bands[this.bands.length - 1].binHi - 1, prev + tol)
            let bestBin = -1
            let bestPower = 0
            for (let b = lo; b <= hi; b++) {
              if (previous[b] > bestPower) {
                bestPower = previous[b]
                bestBin = b
              }
            }
            if (bestBin < 0) {
              persisted = false
              break
            }
            lowest = Math.min(lowest, bestBin)
            highest = Math.max(highest, bestBin)
            // Avoid chaining a chromatic run into one persistent note.
            if (highest - lowest > Math.ceil(lowest * (2 ** (100 / 1200) - 1))) {
              persisted = false
              break
            }
            floor = Math.min(floor, bestPower)
            minRatio = Math.min(minRatio, this.contrast[(this.frames - w) % history][bestBin])
            this.path[history - w - 1] = bestBin
            prev = bestBin
          }
          if (!persisted || !(floor > band.power)) continue
          // A run carries pitch in one direction. A sustained note may
          // oscillate widely but returns near its starting pitch.
          const first = this.pitch[(this.frames + 1) % history][this.path[0]]
          if (Math.abs(Math.log2(pitch / first)) * 1200 > 65) continue
          band.power = floor
          band.bin = k
          band.bins = this.path.slice()
          band.start = this.origin + (this.frames + 1 - history) * n / 2
          band.prominenceDb = 10 * Math.log10(minRatio)
        }
      }
      this.frames++
      this.samples.copyWithin(0, n / 2)
      this.used = n / 2
    }
  }

  report(input = "Mono average", gainDb = 0) {
    const n = this.samples.length
    const span = n + (this.path.length - 1) * n / 2
    const gain = Number.isFinite(gainDb) ? gainDb : 0
    const programme = this.energy > 0 ? 10 * Math.log10(this.energy / this.count) : null
    const peaks = this.bands.filter(b => b.power > 0).map(b => ({
      fromFrame: b.start, untilFrame: b.start + span, atMs: round(b.start * 1000 / this.sr),
      loHz: b.loHz, hiHz: b.hiHz, hz: round(b.bin * this.sr / n),
      rmsDbfs: round(this.powerToDb(b.power) + gain),
      relativeToRmsDb: programme === null ? null : round(this.powerToDb(b.power) - programme),
      prominenceDb: round(b.prominenceDb), bins: b.bins.slice(),
    })).sort((a, b) => b.rmsDbfs - a.rmsDbfs)
    let evidence = judge("translation.monoTone", peaks[0]?.rmsDbfs)
    // Never let a quieter sustained part hide a loud short note, even when
    // both land in one register. A sustained warning still takes priority.
    const single = this.single
    const uncertain = evidence.status !== "warn" && single.power > 0 &&
      this.powerToDb(single.power) + gain >= rule.threshold
    const candidate = {
      fromFrame: single.start, untilFrame: single.start + n, hz: round(single.bin * this.sr / n),
      atMs: round(single.start * 1000 / this.sr),
      rmsDbfs: single.power ? round(this.powerToDb(single.power) + gain) : null,
    }
    if (uncertain) {
      const reason = single.prominent ? "Intermittent narrow peak" : "Loud peak below the local prominence threshold"
      evidence = { ...judge("translation.monoTone", null),
        note: reason + " near " + candidate.hz + " Hz at " + candidate.atMs + " ms." }
    }
    return {
      peaks, evidence,
      ...(uncertain && single.prominent ? { intermittent: candidate } : {}),
      ...(uncertain && !single.prominent ? { maskedPeak: candidate } : {}),
      windowFrames: n, spanFrames: span, sampleRate: this.sr, windows: this.frames,
      input,
    }
  }
}

export function monoTones(ch: Float32Array[], sr: number, origin = 0) {
  const meter = new MonoToneMeter(sr, origin)
  meter.push(ch)
  return meter.report()
}
