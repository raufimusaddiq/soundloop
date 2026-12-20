import { normalizeSectionBars, sectionBarsOf, sectionStarts } from "./score.ts"
import type { ScoreSection } from "./types.ts"

// Model-free perception (PLAN.md §5): pure DSP measurements over Float32Array
// channels. No audio I/O, no models, no generation. ponytail: single fixed
// analysis grid; upgrade path is per-signal window settings when needed.

export interface Options {
  sampleRate?: number
  /** Prior BPM used to resolve half/double tempo ambiguity (and optional bar grid in fingerprint). */
  bpmHint?: number
}

export interface Measure<T> {
  kind: "measured" | "estimate" | "unknown"
  value?: T
  unit?: string
  method?: string
  evidence?: number
  reason?: string
  score?: number // relative candidate score, never a probability
  confidence?: number
  candidates?: { value: number; score: number }[]
}

export interface BandFraction {
  loHz: number
  hiHz: number
  /** Energy share in this band; null when the signal is silent. */
  fraction: number | null
}

export interface Report {
  analyzer: "dsp-v2"
  sampleRate: number
  channels: number
  durationMs: number
  levels: { lufs: Measure<number>; truePeakDbtp: Measure<number>; rmsDbfs: Measure<number>; crestDb: Measure<number> }
  stereo: { correlation: Measure<number>; midSideDb: Measure<number> }
  tone: { centroidHz: Measure<number>; bandFractions: Measure<number>[]; bands: BandFraction[] }
  timing: { onsetsMs: number[]; onsetCount: number }
  tempo: Measure<number>
  chroma: { profile: number[]; key: Measure<string> }
  structure: { sectionsMs: [number, number][] }
  uncertainty: { onsetMs: number; tempoBpm: number; sectionMs: number }
}

export const TONE_WIN = 4096, TONE_HOP = 1024, ON_WIN = 1024, ON_HOP = 128, BLOCK_MS = 1000
export const BAND_EDGES_HZ = [60, 250, 2000, 6000]
const NAMES = ["A", "A#", "B", "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#"] // pitch-class index 0 = A
// Krumhansl-Kessler key profiles, index 0 = tonic, chromatic ascending.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 3.66, 5.19, 2.39, 3.66, 2.29, 2.88]
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

const r3 = (x: number): number => +x.toFixed(3)
const unk = <T,>(reason: string): Measure<T> => ({ kind: "unknown", reason })
const len = (ch: Float32Array[]): number => (ch.length ? Math.min(...ch.map((c) => c.length)) : 0)

// Trust-boundary validation: options and samples are checked once, here.
// Ragged channels are not an error; everything downstream truncates to len().
function sampleRateOf(options: Options): number {
  const sr = options?.sampleRate ?? 48000
  if (typeof sr !== "number" || !Number.isFinite(sr) || sr <= 0)
    throw new TypeError(`sampleRate must be a finite number > 0, got ${String(sr)}`)
  return sr
}

function bpmHintOf(options: Options): number | undefined {
  const h = options?.bpmHint
  if (h === undefined) return undefined
  if (typeof h !== "number" || !Number.isFinite(h) || h <= 0)
    throw new TypeError(`bpmHint must be a finite number > 0, got ${String(h)}`)
  return h
}

function prep(channels: Float32Array[]): Float32Array[] {
  return channels.map((c, ci) => {
    if (!(c instanceof Float32Array)) throw new TypeError(`channels[${ci}] must be a Float32Array`)
    for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) throw new TypeError(`channels[${ci}][${i}] must be finite`)
    return c
  })
}

// ---- FFT (precomputed twiddles + bit reversal; real-input half-size) ------
interface FftPlan { rev: Uint32Array; cos: Float64Array; sin: Float64Array }
const fftPlans = new Map<number, FftPlan>()
function fftPlan(n: number): FftPlan {
  let p = fftPlans.get(n)
  if (p) return p
  const rev = new Uint32Array(n)
  const bits = Math.round(Math.log2(n))
  for (let i = 0; i < n; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1)
    rev[i] = r
  }
  const half = n >> 1
  const cos = new Float64Array(half), sin = new Float64Array(half)
  for (let k = 0; k < half; k++) {
    const ang = (-2 * Math.PI * k) / n
    cos[k] = Math.cos(ang); sin[k] = Math.sin(ang)
  }
  p = { rev, cos, sin }
  fftPlans.set(n, p)
  return p
}

function fftInPlace(re: Float64Array, im: Float64Array, p: FftPlan): void {
  const n = re.length
  const rev = p.rev
  for (let i = 0; i < n; i++) {
    const j = rev[i]
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  const cos = p.cos, sin = p.sin
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size
    for (let i = 0; i < n; i += size) {
      for (let k = 0, tw = 0; k < half; k++, tw += step) {
        const wr = cos[tw], wi = sin[tw]
        const a = i + k, b = a + half
        const xr = re[b] * wr - im[b] * wi
        const xi = re[b] * wi + im[b] * wr
        const ur = re[a], ui = im[a]
        re[a] = ur + xr; im[a] = ui + xi
        re[b] = ur - xr; im[b] = ui - xi
      }
    }
  }
}

// Bin -> chroma/band lookup tables per (win, sr): avoids per-bin log2/findIndex
// in hot STFT loops. Keyed by win|sr, bounded by distinct analysis grids.
const binLutCache = new Map<string, { chroma: Int8Array; band: Int8Array }>()
function binLut(win: number, sr: number): { chroma: Int8Array; band: Int8Array } {
  const key = `${win}|${sr}`
  let lut = binLutCache.get(key)
  if (lut) return lut
  const half = win >> 1
  const chroma = new Int8Array(half + 1).fill(-1)
  const band = new Int8Array(half + 1).fill(-1)
  for (let k = 0; k <= half; k++) {
    const fr = (k * sr) / win
    if (fr >= 20) chroma[k] = ((Math.round(12 * Math.log2(fr / 27.5)) % 12) + 12) % 12
    let b = BAND_EDGES_HZ.length
    for (let i = 0; i < BAND_EDGES_HZ.length; i++) if (fr < BAND_EDGES_HZ[i]!) { b = i; break }
    band[k] = b
  }
  lut = { chroma, band }
  binLutCache.set(key, lut)
  return lut
}

const hannCache = new Map<number, Float64Array>()
function hann(win: number): Float64Array {
  let w = hannCache.get(win)
  if (!w) {
    w = new Float64Array(win)
    for (let i = 0; i < win; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1))
    hannCache.set(win, w)
  }
  return w
}

const scratchCache = new Map<number, { re: Float64Array; im: Float64Array }>()
function scratchFor(n: number): { re: Float64Array; im: Float64Array } {
  let s = scratchCache.get(n)
  if (!s) { s = { re: new Float64Array(n), im: new Float64Array(n) }; scratchCache.set(n, s) }
  return s
}

// Accumulate the summed power spectrum over channels at `start` into `out`
// (length win/2 + 1). Real input is packed into one half-size complex FFT.
function powerSpectrum(ch: Float32Array[], start: number, win: number, out: Float64Array): void {
  out.fill(0)
  if (ch.length === 0 || win < 8) return
  const M = win >> 1
  const planM = fftPlan(M), planN = fftPlan(win)
  const w = hann(win)
  const { re, im } = scratchFor(M)
  const cosN = planN.cos, sinN = planN.sin
  for (const c of ch) {
    const full = start >= 0 && start + win <= c.length
    if (full) {
      for (let j = 0; j < M; j++) {
        const i = start + 2 * j
        re[j] = c[i] * w[2 * j]; im[j] = c[i + 1] * w[2 * j + 1]
      }
    } else {
      for (let j = 0; j < M; j++) {
        const i0 = start + 2 * j, i1 = i0 + 1
        re[j] = (i0 >= 0 && i0 < c.length ? c[i0] : 0) * w[2 * j]
        im[j] = (i1 >= 0 && i1 < c.length ? c[i1] : 0) * w[2 * j + 1]
      }
    }
    fftInPlace(re, im, planM)
    const dc = re[0] + im[0], nyq = re[0] - im[0]
    out[0] += dc * dc
    out[M] += nyq * nyq
    for (let k = 1; k < M; k++) {
      const k2 = M - k
      const ar = re[k], ai = im[k], br = re[k2], bi = im[k2]
      const er = 0.5 * (ar + br), ei = 0.5 * (ai - bi)
      const or = 0.5 * (ai + bi), oi = -0.5 * (ar - br)
      const wr = cosN[k], wi = sinN[k]
      const xr = er + (or * wr - oi * wi)
      const xi = ei + (or * wi + oi * wr)
      out[k] += xr * xr + xi * xi
    }
  }
}

export function magnitudes(ch: Float32Array[], start: number, win: number): Float64Array {
  const half = win >> 1
  const out = new Float64Array(half + 1)
  powerSpectrum(ch, start, win, out)
  for (let k = 0; k <= half; k++) out[k] = Math.sqrt(out[k])
  return out
}

function biquad(x: ArrayLike<number>, b0: number, b1: number, b2: number, a1: number, a2: number): Float64Array {
  const y = new Float64Array(x.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    y[i] = v; x2 = x1; x1 = x[i]; y2 = y1; y1 = v
  }
  return y
}

const toL = (z: number): number => -0.691 + 10 * Math.log10(Math.max(z, 1e-30))

/** Biquad stage coefficients in the BS.1770 sign convention (a0 = 1). */
export interface KWeightingStage { b0: number; b1: number; b2: number; a1: number; a2: number }
export interface KWeightingCoefficients { shelf: KWeightingStage; hp: KWeightingStage }

/** Bump when per-rate K-weighting results can change; cached reports fold it in. */
export const K_WEIGHTING_VERSION = 2
/** Below this rate the bilinear design is ill-conditioned; LUFS reports unknown. */
export const K_WEIGHTING_MIN_RATE = 8000

// BS.1770-5 Annex 1 table, kept bit-exact at 48 kHz.
const K48: KWeightingCoefficients = {
  shelf: { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281075203, a1: -1.69065929318241, a2: 0.73248077421585 },
  hp: { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: 0.99007225036621 },
}

/** BS.1770 K-weighting analog prototypes (high shelf + RLB high-pass) bilinearly redesigned for `sr`. */
export function kWeightingCoefficients(sr: number): KWeightingCoefficients | null {
  if (!Number.isFinite(sr) || sr < K_WEIGHTING_MIN_RATE) return null
  if (sr === 48000) return K48
  const shelfK = Math.tan((Math.PI * 1681.974450955533) / sr)
  const G = 3.999843853973347, Qs = 0.7071752369554196
  const Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416
  const shelfA0 = 1 + shelfK / Qs + shelfK * shelfK
  const shelf: KWeightingStage = {
    b0: (Vh + (Vb * shelfK) / Qs + shelfK * shelfK) / shelfA0,
    b1: (2 * (shelfK * shelfK - Vh)) / shelfA0,
    b2: (Vh - (Vb * shelfK) / Qs + shelfK * shelfK) / shelfA0,
    a1: (2 * (shelfK * shelfK - 1)) / shelfA0,
    a2: (1 - shelfK / Qs + shelfK * shelfK) / shelfA0,
  }
  const hpK = Math.tan((Math.PI * 38.13547087602444) / sr)
  const Qh = 0.5003270373238773
  const hpA0 = 1 + hpK / Qh + hpK * hpK
  const hp: KWeightingStage = {
    b0: 1, b1: -2, b2: 1,
    a1: (2 * (hpK * hpK - 1)) / hpA0,
    a2: (1 - hpK / Qh + hpK * hpK) / hpA0,
  }
  return { shelf, hp }
}

function kWeightedChannel(c: Float32Array, k: KWeightingCoefficients): Float64Array {
  const { shelf, hp } = k
  return biquad(biquad(c, shelf.b0, shelf.b1, shelf.b2, shelf.a1, shelf.a2), hp.b0, hp.b1, hp.b2, hp.a1, hp.a2)
}

/** K-weighted mean powers (summed channels, BS.1770 scale) for full windows of
 *  `block` frames every `hop` frames; null when the layout/rate is unmeasurable.
 *  Prefix sums give each block power in O(1) instead of re-summing. */
function kBlockPowers(ch: Float32Array[], sr: number, block: number, hop: number): number[] | null {
  if (ch.length > 2) return null
  const n = len(ch)
  if (n === 0) return null
  const kw = kWeightingCoefficients(sr)
  if (!kw) return null
  const filtered = ch.map((c) => kWeightedChannel(c, kw))
  const prefixes = filtered.map((y) => {
    const p = new Float64Array(n + 1)
    for (let i = 0; i < n; i++) p[i + 1] = p[i] + y[i] * y[i]
    return p
  })
  const powers: number[] = []
  for (let s = 0; s + block <= n; s += hop) {
    let p = 0
    for (const pre of prefixes) p += (pre[s + block]! - pre[s]!) / block
    powers.push(p)
  }
  return powers
}

export function lufsOf(ch: Float32Array[], sr: number): Measure<number> {
  if (ch.length > 2) return unk("channel_layout_required")
  const n = len(ch)
  if (n === 0) return unk("no_samples")
  if (!kWeightingCoefficients(sr)) return unk("sample_rate_too_low")
  // BS.1770-4: fixed 400 ms blocks at 75 % overlap (100 ms hop at 48 kHz). No
  // partial tail blocks: a clip shorter than one block measures unknown.
  const block = Math.max(1, Math.floor(0.4 * sr)), hop = Math.max(1, Math.floor(block / 4))
  const powers = kBlockPowers(ch, sr, block, hop)
  if (!powers?.length) return unk("too_short")
  const zAbs = 10 ** ((-70 + 0.691) / 10)
  const kept = powers.filter((p) => p >= zAbs)
  if (!kept.length) return unk("below_gate")
  const mean = kept.reduce((a, b) => a + b, 0) / kept.length
  const zRel = 10 ** ((toL(mean) - 10 + 0.691) / 10)
  const gated = kept.filter((p) => p >= zRel) // relative gate re-checks absolute-gate survivors only
  const value = toL(gated.reduce((a, b) => a + b, 0) / gated.length)
  if (!Number.isFinite(value)) return unk("filter_unstable")
  return { kind: "measured", value: r3(value), unit: "LUFS", method: "BS.1770-4 gated", evidence: gated.length }
}

/** EBU Tech 3342 LRA from 3 s short-term loudness powers (BS.1770 scale): absolute
 *  gate -70 LUFS, then relative gate -20 LU below the energy mean of the
 *  short-term average, then p95 - p10. 0 when fewer than two gated windows
 *  survive (signals shorter than 3 s, silence, unmeasurable rates). */
export function lraFromPowers(powers: readonly number[]): number {
  const zAbs = 10 ** ((-70 + 0.691) / 10)
  const abs = powers.filter((p) => Number.isFinite(p) && p >= zAbs)
  if (abs.length < 2) return 0
  const mean = abs.reduce((a, b) => a + b, 0) / abs.length
  const relDb = toL(mean) - 20
  const gated = abs.filter((p) => toL(p) >= relDb).map(toL).sort((a, b) => a - b)
  if (gated.length < 2) return 0
  const at = (q: number): number => gated[Math.min(gated.length - 1, Math.floor(q * gated.length))]!
  const v = at(0.95) - at(0.1)
  return v > 0 && Number.isFinite(v) ? r3(v) : 0
}

/** EBU Tech 3342 Loudness Range: p95 - p10 of gated 3 s short-term loudness
 *  (100 ms hop); 0 for signals shorter than 3 s or silent. */
export function lraOf(ch: Float32Array[], sr: number): number {
  const block = Math.max(1, Math.round(3 * sr)), hop = Math.max(1, Math.round(0.1 * sr))
  return lraFromPowers(kBlockPowers(ch, sr, block, hop) ?? [])
}

/** Nullable LRA: null when unmeasurable (fewer than two gated windows), else the exact
 *  value — including a genuine 0.000 LU for steady material. */
export function lraOfOrNull(ch: Float32Array[], sr: number): number | null {
  const block = Math.max(1, Math.round(3 * sr)), hop = Math.max(1, Math.round(0.1 * sr))
  const powers = kBlockPowers(ch, sr, block, hop) ?? []
  const zAbs = 10 ** ((-70 + 0.691) / 10)
  const abs = powers.filter((p) => Number.isFinite(p) && p >= zAbs)
  if (abs.length < 2) return null
  const mean = abs.reduce((a, b) => a + b, 0) / abs.length
  const gated = abs.filter((p) => toL(p) >= toL(mean) - 20)
  return gated.length < 2 ? null : lraFromPowers(powers)
}

// ---- True peak: 4x oversampling (ITU-R BS.1770-5 Annex 2 structure) ---------
// Phase 0 is the exact identity at integer samples; phases 1..3 interpolate the
// quarter-sample points i-1/4, i-1/2, i-3/4 of the segment ending at meter
// centre i from the 32 samples i-16..i+15. Kaiser(beta=8)-windowed sinc, 32 taps
// per phase (128-tap prototype), unity DC gain per phase. The previous 12-tap
// design rolled off near Nyquist and could under-read by >1 dB. See
// truepeak.property.test.ts for reference and FFmpeg calibration checks.
// Every consumer (inspect, verify, streaming tap meter, limiter detector and
// the final bounce correction) shares these kernels and TruePeakMeter, so they
// cannot disagree about inter-sample peaks. Bump TRUE_PEAK_VERSION whenever the
// numbers can change: cached reports are keyed on it.
export const TRUE_PEAK_VERSION = 2
export const TRUE_PEAK_TAPS = 32
export const TRUE_PEAK_BEHIND = TRUE_PEAK_TAPS >> 1 // samples behind a meter centre (16)
export const TRUE_PEAK_AHEAD = TRUE_PEAK_BEHIND - 1 // samples ahead of a meter centre (15)
export const TRUE_PEAK_METHOD =
  "ITU-R BS.1770 4x oversampling, 128-tap polyphase FIR (32 taps/phase, Kaiser-windowed sinc beta 8), end padded with silence"
export const TRUE_PEAK_PHASES: readonly Float64Array[] = (() => {
  const besselI0 = (x: number): number => {
    let s = 1, t = 1
    for (let k = 1; k < 60; k++) { t *= (x * x) / (4 * k * k); s += t }
    return s
  }
  const beta = 8, half = TRUE_PEAK_TAPS / 2, i0b = besselI0(beta)
  return Array.from({ length: 4 }, (_, p) => {
    const h = new Float64Array(TRUE_PEAK_TAPS)
    let sum = 0
    for (let j = 0; j < TRUE_PEAK_TAPS; j++) {
      const d = -p / 4 - (j - TRUE_PEAK_BEHIND) // distance from the interpolated point, samples
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)
      const r = d / half
      h[j] = sinc * (Math.abs(r) <= 1 ? besselI0(beta * Math.sqrt(1 - r * r)) / i0b : 0)
      sum += h[j]
    }
    for (let j = 0; j < TRUE_PEAK_TAPS; j++) h[j] /= sum
    return h
  })
})()
/** |interpolated| <= bound * max|window|: windows whose peak cannot beat the running maximum are skipped exactly. */
export const TRUE_PEAK_GAIN_BOUND: number = 1e-9 + Math.max(
  ...TRUE_PEAK_PHASES.map((h) => h.reduce((s, v) => s + Math.abs(v), 0)))

// For smooth audio, bound each interpolated sample by a convex combination
// of its two adjacent samples plus a remainder. Subtract the line with the
// kernel's DC gain and first moment. The residual's two vanishing moments
// allow two summations by parts: |error| <= ||prefix²(residual)||₁ max|Δ²x|.
// Fall back to the general bound if a future kernel extrapolates.
const curvatureBound = Math.max(...TRUE_PEAK_PHASES.slice(1).map(h => {
  const left = h.reduce((sum, v, i) => sum + v * (TRUE_PEAK_BEHIND - i), 0)
  if (left < 0 || left > 1) return Infinity
  let first = 0, second = 0, bound = 0
  for (let i = 0; i < h.length - 2; i++) {
    first += h[i] - (i === TRUE_PEAK_BEHIND - 1 ? left : i === TRUE_PEAK_BEHIND ? 1 - left : 0)
    second += first
    bound += Math.abs(second)
  }
  return bound
}))

// Shared scratch: push() is synchronous, so one buffer serves every meter.
let tpScratch = new Float64Array(0)

/** Streaming true-peak meter for one channel. Chunk-size invariant (bit-identical
 *  to one big push), retains only TRUE_PEAK_TAPS-1 samples, and zero-pads the
 *  signal end like a decoder would see it. */
export class TruePeakMeter {
  /** Largest sample or interpolated magnitude so far (linear). */
  peak = 0
  private count = 0
  private next = 0 // next meter centre to evaluate
  private readonly hist = new Float32Array(TRUE_PEAK_TAPS - 1)
  private done = false

  get frames(): number { return this.count }

  push(x: Float32Array): void {
    if (this.done) throw new Error("true peak meter already finished")
    if (x.length) this.run(x, true)
  }

  /** Flush the trailing support with silence and return the linear true peak. */
  finish(): number {
    if (!this.done) {
      if (this.count > 0) this.run(new Float32Array(TRUE_PEAK_AHEAD + 1), false)
      this.done = true
    }
    return this.peak
  }

  private run(x: Float32Array, real: boolean): void {
    const H = this.hist.length, n = x.length, T = TRUE_PEAK_TAPS
    if (tpScratch.length < H + n) tpScratch = new Float64Array(Math.max(H + n, 2 * tpScratch.length))
    const w = tpScratch
    for (let j = 0; j < H; j++) w[j] = this.hist[j]!
    let peak = this.peak
    for (let j = 0; j < n; j++) {
      const v = x[j]!
      w[H + j] = v
      if (real) { const a = v < 0 ? -v : v; if (a > peak) peak = a }
    }
    const base = this.count - H // absolute index of w[0]
    const after = this.count + n
    const p1 = TRUE_PEAK_PHASES[1]!, p2 = TRUE_PEAK_PHASES[2]!, p3 = TRUE_PEAK_PHASES[3]!
    const bound = TRUE_PEAK_GAIN_BOUND
    let wmax = -1
    const stop = after - TRUE_PEAK_AHEAD
    // Reuse one conservative curvature maximum across a block. The margin
    // covers roundoff in the bound; all possible winners use the exact FIR.
    let error = Infinity
    for (let c = this.next; c < stop; c++) {
      const o = c - TRUE_PEAK_BEHIND - base
      if (n >= 256) {
        if ((c - this.next) % 64 === 0) {
          let max = 0
          const end = o + Math.min(64, stop - c) + T - 1
          for (let j = o + 2; j < end; j++)
            max = Math.max(max, Math.abs(w[j] - 2 * w[j - 1] + w[j - 2]))
          error = max * curvatureBound + peak * 1e-9
        }
        const i = o + TRUE_PEAK_BEHIND
        if (Math.max(Math.abs(w[i - 1]), Math.abs(w[i])) + error <= peak) continue
      } else {
        if (wmax < 0 || Math.abs(w[o - 1]!) >= wmax) {
          wmax = 0
          for (let j = 0; j < T; j++) wmax = Math.max(wmax, Math.abs(w[o + j]!))
        } else wmax = Math.max(wmax, Math.abs(w[o + T - 1]!))
        if (wmax * bound <= peak) continue
      }
      let y1 = 0, y2 = 0, y3 = 0
      for (let j = 0; j < T; j++) {
        const v = w[o + j]!
        y1 += p1[j]! * v; y2 += p2[j]! * v; y3 += p3[j]! * v
      }
      const a1 = y1 < 0 ? -y1 : y1, a2 = y2 < 0 ? -y2 : y2, a3 = y3 < 0 ? -y3 : y3
      if (a1 > peak) peak = a1
      if (a2 > peak) peak = a2
      if (a3 > peak) peak = a3
    }
    this.next = Math.max(this.next, after - TRUE_PEAK_AHEAD)
    this.peak = peak
    if (real) this.count = after
    for (let j = 0; j < H; j++) this.hist[j] = w[n + j]!
  }
}

export function truePeakAmplitude(ch: Float32Array[]): number {
  const n = len(ch)
  let peak = 0
  const CHUNK = 8192
  for (const c of ch) {
    const m = new TruePeakMeter()
    for (let start = 0; start < n; start += CHUNK) m.push(c.subarray(start, Math.min(n, start + CHUNK)))
    const p = m.finish()
    if (p > peak) peak = p
  }
  return peak
}

function truePeakOf(ch: Float32Array[]): Measure<number> {
  if (len(ch) === 0) return unk("no_samples")
  const peak = truePeakAmplitude(ch)
  return peak > 0
    ? { kind: "measured", value: r3(20 * Math.log10(peak)), unit: "dBTP", method: TRUE_PEAK_METHOD }
    : unk("silence")
}

function levelsOf(ch: Float32Array[], sr: number): Report["levels"] {
  const n = len(ch)
  let acc = 0, cnt = 0, peak = 0
  for (const c of ch) for (let i = 0; i < n; i++) { acc += c[i] * c[i]; cnt++; peak = Math.max(peak, Math.abs(c[i])) }
  const rmsDbfs = cnt && acc > 0 ? r3(10 * Math.log10(acc / cnt)) : undefined
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : undefined
  return {
    lufs: lufsOf(ch, sr),
    truePeakDbtp: truePeakOf(ch),
    rmsDbfs: rmsDbfs === undefined ? unk("silence") : { kind: "measured", value: rmsDbfs, unit: "dBFS", method: "whole-signal RMS" },
    crestDb: rmsDbfs !== undefined && peakDb !== undefined ? { kind: "measured", value: r3(peakDb - rmsDbfs), unit: "dB", method: "sample peak minus RMS" } : unk("silence"),
  }
}

/** Lightweight mix-tap measurements: no onset/tempo/structure work. */
export interface TapMetrics {
  lufs: Measure<number>
  truePeakDbtp: Measure<number>
  rmsDbfs: Measure<number>
  crestDb: Measure<number>
  /** EBU Tech 3342 Loudness Range in LU (0 when unmeasurable). */
  lraLu: number
  samplePeakDbfs: number | null
  clip: boolean
  clipCount: number
}
export function tapMetrics(channels: Float32Array[], sampleRate = 48000): TapMetrics {
  const sr = sampleRateOf({ sampleRate })
  const ch = prep(channels)
  const n = len(ch)
  const levels = levelsOf(ch, sr)
  let peak = 0, clipCount = 0
  for (const c of ch) for (let i = 0; i < n; i++) {
    const a = Math.abs(c[i])
    if (a > peak) peak = a
    if (a > 1) clipCount++
  }
  return {
    ...levels,
    lraLu: lraOf(ch, sr),
    samplePeakDbfs: peak > 0 ? r3(20 * Math.log10(peak)) : null,
    clip: clipCount > 0,
    clipCount,
  }
}

/** Hann-4096/1024 power-weighted spectral centroid in Hz, or null on silence. */
export function spectralCentroidHz(channels: Float32Array[], sampleRate = 48000): number | null {
  const sr = sampleRateOf({ sampleRate })
  return spectralMeasures(prep(channels), sr).centroidHz
}

function stereoOf(ch: Float32Array[]): Report["stereo"] {
  if (ch.length < 2) return { correlation: unk(ch.length ? "mono" : "no_channels"), midSideDb: unk(ch.length ? "mono" : "no_channels") }
  const [L, R] = ch
  const n = L.length
  if (n === 0) return { correlation: unk("no_samples"), midSideDb: unk("no_samples") }
  let ml = 0, mr = 0
  for (let i = 0; i < n; i++) { ml += L[i]; mr += R[i] }
  ml /= n; mr /= n
  let cov = 0, vl = 0, vr = 0, me = 0, se = 0
  for (let i = 0; i < n; i++) {
    const l = L[i] - ml, r = R[i] - mr
    cov += l * r; vl += l * l; vr += r * r
    me += ((L[i] + R[i]) / 2) ** 2; se += ((L[i] - R[i]) / 2) ** 2
  }
  const den = Math.sqrt(vl * vr)
  const correlation: Measure<number> = den > 0 ? { kind: "measured", value: r3(cov / den), method: "Pearson L/R" } : unk("constant")
  const midSideDb: Measure<number> = me > 0 && se > 0 ? { kind: "measured", value: r3(10 * Math.log10(me / se)), unit: "dB", method: "mid/side energy" } : unk(se === 0 ? "no_side_energy" : "no_mid_energy")
  return { correlation, midSideDb }
}

// ---- Chroma (spectral peaks, triangular pitch-class proximity) -----------
// Per-frame spectral peaks above 60 Hz are mapped to pitch classes by
// triangular weights over cents (<=100 cents from the nearest semitone),
// weighted by a normalized log-ish magnitude so quiet notes count too.
function addFrameChroma(power: Float64Array, sr: number, win: number, out: number[], noticeBass: (pc: number) => void, bassOut?: number[]): void {
  const half = power.length - 1
  const maxP = power.reduce((m, p) => (p > m ? p : m), 0)
  if (maxP <= 0) return
  const maxMag = Math.sqrt(maxP)
  let lowestFreq = Infinity, lowestPc = -1
  for (let k = 1; k < half; k++) {
    const p = power[k]
    if (p <= 0 || p < maxP * 0.002 || p < power[k - 1] || p < power[k + 1]) continue
    const fr0 = (k * sr) / win
    if (fr0 <= 30) continue
    const a = Math.log(Math.max(power[k - 1], 1e-30)), b = Math.log(p), cc = Math.log(Math.max(power[k + 1], 1e-30))
    const den = a - 2 * b + cc
    let delta = den !== 0 ? (0.5 * (a - cc)) / den : 0
    if (!Number.isFinite(delta) || Math.abs(delta) > 0.5) delta = 0
    const fr = ((k + delta) * sr) / win
    const w = Math.log1p((100 * Math.sqrt(p)) / maxMag)
    let pos = 12 * Math.log2(fr / 440)
    pos = ((pos % 12) + 12) % 12
    const lo = Math.floor(pos), frac = pos - lo, hi = (lo + 1) % 12
    if (fr > 60) {
      out[lo] += w * (1 - frac)
      out[hi] += w * frac
      if (fr < lowestFreq) { lowestFreq = fr; lowestPc = Math.round(pos) % 12 }
    }
    if (bassOut && fr > 30 && fr < 320) {
      const bw = w
      bassOut[lo] += bw * (1 - frac)
      bassOut[hi] += bw * frac
    }
  }
  if (lowestPc >= 0) noticeBass(lowestPc)
}

// Mean power spectrum + per-BLOCK_MS feature vectors (12 chroma + 5 band energies) for structure.
function analyze(ch: Float32Array[], sr: number): {
  power: Float64Array; blocks: Float64Array[]; framesPerBlock: number; chroma: number[]; bassPc: number | null; bassChroma: number[]
} {
  const half = TONE_WIN >> 1
  const power = new Float64Array(half + 1)
  const framesPerBlock = Math.max(1, Math.round((BLOCK_MS * sr) / (1000 * TONE_HOP)))
  const blocks: Float64Array[] = []
  const n = len(ch)
  const chroma = new Array(12).fill(0)
  const bassChroma = new Array(12).fill(0)
  let bassPc: number | null = null
  if (n >= TONE_WIN) {
    let cur = new Float64Array(17), filled = 0
    const frames = Math.floor((n - TONE_WIN) / TONE_HOP) + 1
    const framePower = new Float64Array(half + 1)
    const lut = binLut(TONE_WIN, sr)
    for (let f = 0; f < frames; f++) {
      powerSpectrum(ch, f * TONE_HOP, TONE_WIN, framePower)
      const feat = new Float64Array(17)
      for (let k = 0; k <= half; k++) {
        const p = framePower[k]
        power[k] += p
        const pc = lut.chroma[k]!
        if (pc < 0) continue
        feat[pc] += p
        feat[12 + lut.band[k]!] += p
      }
      addFrameChroma(framePower, sr, TONE_WIN, chroma, (pc) => { if (bassPc === null) bassPc = pc }, bassChroma)
      for (let i = 0; i < 17; i++) cur[i] += feat[i]
      if (++filled === framesPerBlock) { blocks.push(cur); cur = new Float64Array(17); filled = 0 }
    }
    if (filled > 0) blocks.push(cur)
  }
  return { power, blocks, framesPerBlock, chroma, bassPc, bassChroma }
}

function normalizeChroma(raw: number[]): number[] {
  const max = Math.max(...raw)
  return max > 0 ? raw.map((v) => v / max) : raw.map(() => 0)
}

const pearson = (a: number[], b: number[]): number => {
  const n = a.length
  let ma = 0, mb = 0
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i] }
  ma /= n; mb /= n
  let num = 0, va = 0, vb = 0
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; va += x * x; vb += y * y }
  return va > 0 && vb > 0 ? num / Math.sqrt(va * vb) : 0
}

function keyOf(profile: number[], bassChroma: number[] | null, bassPc: number | null = null): Measure<string> {
  if (Math.max(...profile) === 0) return unk("silence")
  const bassMax = bassChroma ? Math.max(...bassChroma) : 0
  const bassNorm = bassChroma && bassMax > 0 ? bassChroma.map((v) => v / bassMax) : null
  let bestAdjusted = -Infinity, bestRaw = -2, bestName = "", rawBest = -2
  for (const [mode, tpl] of [["major", MAJOR], ["minor", MINOR]] as const) {
    for (let shift = 0; shift < 12; shift++) {
      const expected = tpl.map((_, i) => tpl[(i - shift + 12) % 12])
      const raw = pearson(profile, expected)
      if (raw > rawBest) rawBest = raw
      // Tonic priors resolve the relative major/minor ambiguity on loop-based
      // progressions: the opening low spectral peak and the low-register bass
      // chroma (peaks below ~320 Hz) both favour the actual tonic over its
      // relative major/minor.
      const openPrior = bassPc !== null && shift === bassPc ? 0.12 : 0
      const bassPrior = bassNorm ? 0.1 * bassNorm[shift]! : 0
      const adjusted = raw + openPrior + bassPrior
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted; bestRaw = raw; bestName = `${NAMES[shift]} ${mode}`
      }
    }
  }
  const base = {
    kind: "estimate" as const, method: "krumhansl-kk-profile+framewise-peaks",
    evidence: 24, score: r3(bestRaw), confidence: r3(bestRaw),
  }
  if (rawBest < 0.4) {
    return {
      kind: "unknown", reason: "low_confidence",
      method: base.method, evidence: 24, score: r3(rawBest), confidence: r3(rawBest),
    }
  }
  return { ...base, value: bestName }
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[(s.length - 1) >> 1]
}

function timingOf(ch: Float32Array[], sr: number, bpmHint?: number): { onsetsMs: number[]; onsetCount: number; tempo: Measure<number>; tempoUncBpm: number } {
  const n = len(ch)
  if (n < ON_WIN) return { onsetsMs: [], onsetCount: 0, tempo: unk("too_short"), tempoUncBpm: 0 }
  const frames = Math.floor((n - ON_WIN) / ON_HOP) + 1
  const flux: number[] = []
  const half = ON_WIN >> 1
  const curPow = new Float64Array(half + 1)
  const curMag = new Float64Array(half + 1)
  let prev: Float64Array | null = null
  for (let f = 0; f < frames; f++) {
    powerSpectrum(ch, f * ON_HOP, ON_WIN, curPow)
    for (let k = 0; k <= half; k++) curMag[k] = Math.sqrt(curPow[k])
    if (prev) {
      let s = 0
      for (let k = 0; k <= half; k++) s += Math.max(0, curMag[k] - prev[k])
      flux.push(s)
    }
    if (!prev) prev = new Float64Array(half + 1)
    prev.set(curMag)
  }
  if (flux.length < 2) return { onsetsMs: [], onsetCount: 0, tempo: unk("insufficient_onsets"), tempoUncBpm: 0 }
  const minGap = Math.max(1, Math.round((0.05 * sr) / ON_HOP))
  const onsetsMs: number[] = []
  let last = -1e9
  for (let i = 1; i < flux.length - 1; i++) {
    if (!(flux[i] > flux[i - 1] && flux[i] >= flux[i + 1])) continue
    const lo = Math.max(0, i - 15), hi = Math.min(flux.length - 1, i + 15)
    if (flux[i] <= median(flux.slice(lo, hi + 1)) * 4 + 1e-3) continue // 4× local median: leakage ripple stays under
    if (i - last < minGap) continue
    last = i
    onsetsMs.push(r3((((i + 1) * ON_HOP + (ON_WIN >> 1)) * 1000) / sr)) // window-centre corrected
  }
  // Tempo: autocorrelation of the flux envelope, 60–180 BPM, with half/double candidates.
  const minLag = Math.floor(((60 / 180) * sr) / ON_HOP), maxLag = Math.floor(((60 / 60) * sr) / ON_HOP)
  const ac = (lag: number): number => {
    const m = flux.length - lag
    if (m < 20) return 0
    let sxy = 0, sxx = 0, syy = 0
    for (let i = 0; i < m; i++) { sxy += flux[i] * flux[i + lag]; sxx += flux[i] * flux[i]; syy += flux[i + lag] * flux[i + lag] }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0
  }
  let bestLag = -1, bestR = 0
  for (let lag = minLag; lag <= maxLag; lag++) {
    const r = ac(lag)
    if (r > bestR) { bestR = r; bestLag = lag }
  }
  const bpmAt = (lag: number): number => (60 * sr) / (ON_HOP * lag)
  const addAround = (map: Map<number, number>, lag: number): void => {
    if (lag < minLag || lag > maxLag) return
    let b = lag, bs = ac(lag)
    for (const d of [-1, 1]) {
      if (lag + d >= minLag && lag + d <= maxLag) {
        const s = ac(lag + d)
        if (s > bs) { bs = s; b = lag + d }
      }
    }
    map.set(b, bs)
  }
  const found = new Map<number, number>()
  addAround(found, bestLag)
  addAround(found, bestLag >> 1)
  addAround(found, bestLag * 2)
  if (bpmHint !== undefined) {
    for (const mult of [0.5, 1, 2]) addAround(found, Math.round((60 * sr) / (ON_HOP * bpmHint * mult)))
  } else {
    // Octave ambiguity: a spike train correlates ~as well at double lag.
    // Prefer the faster grid when the half-lag is within 10% of the best.
    const half = bestLag >> 1
    if (half >= minLag && ac(half) >= 0.9 * bestR) bestLag = half
  }
  if (onsetsMs.length < 4) return { onsetsMs, onsetCount: onsetsMs.length, tempo: unk("insufficient_onsets"), tempoUncBpm: 0 }
  if (bestLag < 0 || bestR < 0.1) return { onsetsMs, onsetCount: onsetsMs.length, tempo: unk("ambiguous_evidence"), tempoUncBpm: 0 }
  let chosenLag = bestLag
  if (bpmHint !== undefined) {
    const opts = [...found.entries()].map(([lag, score]) => ({ lag, score, bpm: bpmAt(lag) }))
    const maxScore = Math.max(...opts.map((o) => o.score))
    const viable = opts.filter((o) => o.score >= Math.max(0.5 * maxScore, 0.45))
    const ranked = (viable.length ? viable : opts).sort((a, b) =>
      Math.abs(Math.log2(a.bpm / bpmHint)) - Math.abs(Math.log2(b.bpm / bpmHint)) || b.score - a.score)
    if (ranked.length) chosenLag = ranked[0].lag
  } else {
    chosenLag = bestLag
  }
  const bpm = bpmAt(chosenLag)
  const candidates: { value: number; score: number }[] = []
  for (const mult of [2, 1, 0.5]) {
    const lag = Math.round(chosenLag * mult)
    if (lag >= minLag && lag <= maxLag) candidates.push({ value: r3(bpmAt(lag)), score: r3(ac(lag)) })
  }
  candidates.sort((a, b) => b.score - a.score)
  const tempoUncBpm = r3((bpm * bpm * ON_HOP) / (60 * sr)) // ±1 lag-frame quantisation
  return {
    onsetsMs, onsetCount: onsetsMs.length,
    tempo: {
      kind: "estimate", value: r3(bpm), unit: "BPM",
      method: bpmHint !== undefined ? "flux-autocorrelation with bpmHint prior" : "flux-autocorrelation",
      evidence: onsetsMs.length, score: r3(bestR), candidates,
    },
    tempoUncBpm,
  }
}

function sectionsOf(blocks: Float64Array[], framesPerBlock: number, sr: number, durationMs: number): [number, number][] {
  if (blocks.length < 2) return [[0, durationMs]]
  const cos = (a: Float64Array, b: Float64Array): number => {
    let dot = 0, na = 0, nb = 0
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
    if (na === 0 && nb === 0) return 1 // two silent blocks are identical
    return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0
  }
  const nov = blocks.map((b, i) => {
    let s = 0
    for (let j = 0; j < blocks.length; j++) if (j !== i) s += 1 - cos(b, blocks[j])
    return s / (blocks.length - 1)
  })
  const bounds: number[] = []
  for (const [, i] of nov.map((v, i) => [v, i] as const).sort((x, y) => y[0] - x[0])) {
    if (nov[i] < 0.2) break
    if (i === 0 || bounds.some((b) => Math.abs(b - i) < 3)) continue
    bounds.push(i)
    if (bounds.length === 7) break
  }
  bounds.sort((a, b) => a - b)
  const ts = [0, ...bounds.map((b) => (b * framesPerBlock * TONE_HOP * 1000) / sr), durationMs]
  return ts.slice(0, -1).map((t, i) => [t, ts[i + 1]] as [number, number])
}

// Spectral measures without onset/tempo/structure work (used by inspect and diff).
function spectralMeasures(ch: Float32Array[], sr: number): {
  power: Float64Array; centroidHz: number | null; bandFracs: (number | null)[]
} {
  const half = TONE_WIN >> 1
  const power = new Float64Array(half + 1)
  const n = len(ch)
  if (n >= TONE_WIN) {
    const frames = Math.floor((n - TONE_WIN) / TONE_HOP) + 1
    const fp = new Float64Array(half + 1)
    for (let f = 0; f < frames; f++) {
      powerSpectrum(ch, f * TONE_HOP, TONE_WIN, fp)
      for (let k = 0; k <= half; k++) power[k] += fp[k]
    }
  }
  let num = 0, den = 0
  const bandSums = new Float64Array(BAND_EDGES_HZ.length + 1)
  for (let k = 0; k <= half; k++) {
    const p = power[k]
    if (p <= 0) continue
    const fr = (k * sr) / TONE_WIN
    num += fr * p; den += p
    const b = BAND_EDGES_HZ.findIndex((e) => fr < e)
    bandSums[b < 0 ? BAND_EDGES_HZ.length : b] += p
  }
  const centroidHz = den > 0 ? r3(num / den) : null
  const bandFracs = den > 0 ? Array.from(bandSums, (s) => r3(s / den)) : Array.from(bandSums, () => null)
  return { power, centroidHz, bandFracs }
}

function bandMeasures(sr: number, bandFracs: (number | null)[]): Measure<number>[] {
  return bandFracs.map((f) => f === null
    ? unk<number>("silence")
    : { kind: "measured" as const, value: f, unit: "fraction", method: "band energy share" })
}

function bandLabels(sr: number, bandFracs: (number | null)[]): BandFraction[] {
  return bandFracs.map((fraction, b) => ({
    loHz: b === 0 ? 0 : BAND_EDGES_HZ[b - 1],
    hiHz: b === BAND_EDGES_HZ.length ? sr / 2 : BAND_EDGES_HZ[b],
    fraction,
  }))
}

export function inspect(channels: Float32Array[], options: Options = {}): Report {
  const sr = sampleRateOf(options)
  const bpmHint = bpmHintOf(options)
  const ch = prep(channels)
  const n = len(ch)
  const sig = ch.map((c) => c.subarray(0, n))
  const durationMs = (n / sr) * 1000
  const { power, blocks, framesPerBlock, chroma, bassChroma, bassPc } = analyze(sig, sr)
  const profile = normalizeChroma(chroma).map(r3)
  const timing = timingOf(sig, sr, bpmHint)
  let num = 0, den = 0
  for (let k = 0; k < power.length; k++) { const p = power[k]; num += ((k * sr) / TONE_WIN) * p; den += p }
  const centroid: Measure<number> = den > 0 ? { kind: "measured", value: r3(num / den), unit: "Hz", method: "hann-4096/1024 power centroid" } : unk("silence")
  const bandFracs: (number | null)[] = []
  const bandSums = new Float64Array(BAND_EDGES_HZ.length + 1)
  for (let k = 0; k < power.length; k++) {
    if (power[k] <= 0) continue
    const fr = (k * sr) / TONE_WIN
    const b = BAND_EDGES_HZ.findIndex((e) => fr < e)
    bandSums[b < 0 ? BAND_EDGES_HZ.length : b] += power[k]
  }
  for (const s of bandSums) bandFracs.push(den > 0 ? r3(s / den) : null)
  const bandFractions = bandMeasures(sr, bandFracs)
  const bands = bandLabels(sr, bandFracs)
  return {
    analyzer: "dsp-v2",
    sampleRate: sr,
    channels: sig.length,
    durationMs: r3(durationMs),
    levels: levelsOf(sig, sr),
    stereo: stereoOf(sig),
    tone: { centroidHz: centroid, bandFractions, bands },
    timing: { onsetsMs: timing.onsetsMs, onsetCount: timing.onsetCount },
    tempo: timing.tempo,
    chroma: { profile, key: keyOf(profile, bassChroma, bassPc) },
    structure: { sectionsMs: sectionsOf(blocks, framesPerBlock, sr, durationMs) },
    uncertainty: {
      onsetMs: r3((ON_HOP * 1000) / sr),
      tempoBpm: timing.tempoUncBpm,
      sectionMs: r3((framesPerBlock * TONE_HOP * 1000) / sr),
    },
  }
}

/** Pool overlapping FFTs across the entire timeline, not just a few
 * isolated slices. Display dB relative to the strongest visible bin. */
export function logSpectrum(channels: Float32Array[], sr: number) {
  const ch = prep(channels), n = len(ch)
  if (!n || !Number.isFinite(sr) || sr <= 0) throw Error("Expected nonempty audio and positive sample rate")
  const win = sr >= 32000 ? 8192 : 4096, hop = win / 4
  const count = Math.min(256, Math.ceil(n / hop)), rows = 112
  const highHz = Math.min(sr / 2, 20000), lowHz = Math.min(20, highHz / 10)
  const edges = Array.from({ length: rows + 1 }, (_, i) =>
    Math.max(1, Math.round(lowHz * (highHz / lowHz) ** (i / rows) * win / sr)))
  const columns = Array.from({ length: count }, () => Array<number>(rows).fill(0))
  const bins = new Float64Array(win / 2 + 1)
  let max = 0
  for (let center = 0; center < n + hop / 2; center += hop) {
    powerSpectrum(ch, center - win / 2, win, bins)
    const column = columns[Math.min(count - 1, Math.floor(center * count / n))]
    for (let j = 0; j < rows; j++) {
      const last = Math.min(bins.length, Math.max(edges[j] + 1, edges[j + 1]))
      for (let k = edges[j]; k < last; k++) if (bins[k] > column[j]) column[j] = bins[k]
      max = Math.max(max, column[j])
    }
  }
  const floorDb = -80
  for (const column of columns) for (let j = 0; j < rows; j++)
    column[j] = column[j] > 0 ? Math.max(floorDb, Math.round(10 * Math.log10(column[j] / max))) : floorDb
  // A compact numeric projection of the same cells for text-only clients.
  const bands = [lowHz, ...BAND_EDGES_HZ.filter(hz => lowHz < hz && hz < highHz), highHz]
  const slices = Math.min(count, 16)
  const timeline = Array.from({ length: slices }, (_, index) => {
    const start = Math.floor(index * count / slices), end = Math.floor((index + 1) * count / slices)
    const peakDb = bands.slice(1).map(() => floorDb)
    for (let row = 0; row < rows; row++) {
      const hz = lowHz * (highHz / lowHz) ** ((row + 0.5) / rows)
      const band = bands.findIndex(edge => edge > hz) - 1
      for (let i = start; i < end; i++) peakDb[band] = Math.max(peakDb[band], columns[i][row])
    }
    return { fromMs: r3(start * n * 1000 / (sr * count)), toMs: r3(end * n * 1000 / (sr * count)), peakDb }
  })
  return { columns, axis: { lowHz, highHz, floorDb, rows, columns: count, binHz: r3(sr / win),
    bandEdgesHz: bands, timeline, silent: max === 0,
    durationMs: r3(n * 1000 / sr), method: "Log frequency, peak Hann power per cell, dB relative to peak visible bin. Not loudness." } }
}

export function spectrumColumns(channels: Float32Array[], sr = 48000) {
  const { columns, axis } = logSpectrum(channels, sr)
  return columns.map(col => col.map(db => 1 - db / axis.floorDb))
}

// ---- Fingerprint / bar-grid structure ------------------------------------
export interface FingerprintOptions extends Options {
  sectionBars?: Array<number | { bar: number; role?: string }>
  /** Authored score sections (role/energyTarget) propagated into section analysis. */
  sections?: ScoreSection[]
  /** Score meterMap entry at the start (numerator beats of `denominator`). */
  meter?: { numerator: number; denominator: number }
  /** Tempo in BPM. If omitted, estimated from onsets (fallback: non-bar sections). */
  bpm?: number
  beatsPerBar?: number
  /** Minimum bars between detected section boundaries (default 4). */
  barsPerSection?: number
  /** Explicit bar-start frames (ascending, [0]=0) from the score's tempoMap + meterMap;
   *  replaces the constant-bpm grid so sections land on the real audio timeline. */
  barStartFrames?: number[]
}

export interface FingerprintSection {
  fromMs: number
  toMs: number
  rmsDbfs: number | null
  centroidHz: number | null
  energyShare: number
  /** Integrated BS.1770 gated loudness over the section, or null if unavailable. */
  lufs: number | null
  /** Band energy shares (Hz-labelled) for the section. */
  bands?: BandFraction[]
  /** 1-based bar range when bar-grid analysis ran. */
  fromBar?: number
  toBar?: number
  /** Authored role from sectionBars or `sections` (e.g. "breakdown", "outro"). */
  role?: string
  name?: string
  id?: string
  energyTarget?: number
}

export interface BarFeature {
  bar: number // 1-based
  fromMs: number
  toMs: number
  rmsDbfs: number | null
  /** Per-bar K-weighted loudness (ungated, BS.1770 scale; "LUFS-ish"). */
  lufs: number | null
  centroidHz: number | null
  energyShare: number
  bands: BandFraction[]
}

export interface BarGridFingerprint {
  bpm: number | null
  beatsPerBar: number
  barMs: number
  bars: BarFeature[]
  sections: FingerprintSection[]
}

function sectionLufs(ch: Float32Array[], from: number, to: number, sr: number): number | null {
  const slice = ch.map((c) => c.subarray(from, to))
  const m = lufsOf(slice, sr)
  return m.value ?? null
}

function fallbackFingerprint(ch: Float32Array[], sr: number, n: number): FingerprintSection[] {
  const r = inspect(ch, { sampleRate: sr })
  let total = 0
  for (const c of ch) for (let i = 0; i < n; i++) total += c[i] * c[i]
  return r.structure.sectionsMs.map(([fromMs, toMs]) => {
    const from = Math.max(0, Math.floor((fromMs * sr) / 1000))
    const to = Math.min(n, Math.ceil((toMs * sr) / 1000))
    let acc = 0, cnt = 0, num = 0, den = 0
    for (const c of ch) for (let i = from; i < to; i++) { acc += c[i] * c[i]; cnt++ }
    for (let s = from; s + TONE_WIN <= to; s += TONE_HOP) {
      const mag = magnitudes(ch, s, TONE_WIN)
      for (let k = 0; k < mag.length; k++) { const p = mag[k] * mag[k]; num += ((k * sr) / TONE_WIN) * p; den += p }
    }
    return {
      fromMs, toMs,
      rmsDbfs: cnt && acc > 0 ? r3(10 * Math.log10(acc / cnt)) : null,
      centroidHz: den > 0 ? r3(num / den) : null,
      energyShare: total > 0 ? r3(acc / total) : 0,
      lufs: sectionLufs(ch, from, to, sr),
    }
  })
}

/** Bar-grid analysis: per-bar RMS / K-weighted loudness / centroid / band shares,
 *  with section boundaries from novelty on bar features. */
export function fingerprintBars(channels: Float32Array[], options: FingerprintOptions = {}): BarGridFingerprint {
  const sr = sampleRateOf(options)
  const bpmHint = bpmHintOf(options)
  const beatsPerBar = options.beatsPerBar ?? (options.meter ? (options.meter.numerator * 4) / options.meter.denominator : 4)
  if (typeof beatsPerBar !== "number" || !Number.isFinite(beatsPerBar) || beatsPerBar <= 0)
    throw new TypeError(`beatsPerBar must be a finite number > 0, got ${String(beatsPerBar)}`)
  const barsPerSection = options.barsPerSection ?? 4
  if (!Number.isInteger(barsPerSection) || barsPerSection < 1)
    throw new TypeError(`barsPerSection must be an integer >= 1, got ${String(options.barsPerSection)}`)
  const ch = prep(channels)
  const n = len(ch)
  if (options.bpm !== undefined && (typeof options.bpm !== "number" || !Number.isFinite(options.bpm) || options.bpm <= 0))
    throw new TypeError(`bpm must be a finite number > 0, got ${String(options.bpm)}`)
  let bpm = options.bpm
  if (bpm === undefined) {
    const t = timingOf(ch, sr, bpmHint)
    if (t.tempo.kind !== "unknown" && t.tempo.value !== undefined) bpm = t.tempo.value
  }
  // Fallback without a tempo estimate: old structure-based sections, no bars.
  if (bpm === undefined) {
    const sections = fallbackFingerprint(ch, sr, n)
    return { bpm: null, beatsPerBar, barMs: 0, bars: [], sections }
  }
  const barMs = (60000 / bpm) * beatsPerBar
  const barSamples = Math.max(1, Math.round((barMs * sr) / 1000))
  const grid = options.barStartFrames
  if (grid && (!grid.length || grid[0] !== 0 || grid.some((f, i) => !Number.isFinite(f) || (i > 0 && f <= grid[i - 1]!))))
    throw new TypeError("barStartFrames must be strictly ascending finite frames starting at 0")
  // start sample of 0-based bar b (grid may end early: bars past it repeat the last bar length)
  const startAt = (b: number): number => {
    if (!grid) return b * barSamples
    if (b < grid.length) return grid[b]!
    const last = grid.length > 1 ? grid[grid.length - 1]! - grid[grid.length - 2]! : barSamples
    return grid[grid.length - 1]! + (b - grid.length + 1) * last
  }
  const startMsAt = (b: number): number => grid ? (startAt(b) * 1000) / sr : b * barMs
  let barCount = Math.max(1, Math.ceil(n / barSamples))
  if (grid) { barCount = 1; while (startAt(barCount) < n) barCount++ }
  const durationMs = (n / sr) * 1000

  // K-weighted channels once for per-bar loudness-ish and per-section LUFS slices.
  const kwCoefficients = ch.length <= 2 ? kWeightingCoefficients(sr) : null
  const kWeighted = kwCoefficients ? ch.map((c) => kWeightedChannel(c, kwCoefficients)) : null

  const barEnergy = new Float64Array(barCount)
  const barSamplesN = new Float64Array(barCount)
  const barKEnergy = kWeighted ? new Float64Array(barCount) : null
  const barPower = new Float64Array(barCount) // total spectral power
  const barCentNum = new Float64Array(barCount)
  const barBandPower = Array.from({ length: barCount }, () => new Float64Array(BAND_EDGES_HZ.length + 1))
  const barChroma = Array.from({ length: barCount }, () => new Array(12).fill(0))

  for (let ci = 0; ci < ch.length; ci++) {
    const c = ch[ci]
    const kw = kWeighted?.[ci]
    for (let b = 0; b < barCount; b++) {
      const from = startAt(b), to = Math.min(n, startAt(b + 1))
      if (from >= n) break
      let acc = 0, kacc = 0
      for (let i = from; i < to; i++) {
        const v = c[i]
        acc += v * v
        if (kw) kacc += kw[i] * kw[i]
      }
      barEnergy[b] += acc
      barSamplesN[b] += to - from
      if (barKEnergy) barKEnergy[b] += kacc
    }
  }
  let totalEnergy = 0
  for (let b = 0; b < barCount; b++) totalEnergy += barEnergy[b]

  // STFT frames contribute spectral features to the bar containing their centre.
  const half = TONE_WIN >> 1
  if (n >= TONE_WIN) {
    const frames = Math.floor((n - TONE_WIN) / TONE_HOP) + 1
    const fp = new Float64Array(half + 1)
    const lut = binLut(TONE_WIN, sr)
    for (let f = 0; f < frames; f++) {
      const s = f * TONE_HOP
      const center = s + (TONE_WIN >> 1)
      let b = grid ? 0 : Math.min(barCount - 1, Math.floor(center / barSamples))
      if (grid) while (b + 1 < barCount && startAt(b + 1) <= center) b++
      powerSpectrum(ch, s, TONE_WIN, fp)
      const bandP = barBandPower[b]
      for (let k = 0; k <= half; k++) {
        const p = fp[k]
        if (p <= 0) continue
        const fr = (k * sr) / TONE_WIN
        barPower[b] += p
        barCentNum[b] += fr * p
        bandP[lut.band[k]!] += p
      }
      addFrameChroma(fp, sr, TONE_WIN, barChroma[b], () => {})
    }
  }

  const bars: BarFeature[] = []
  let lufsOffset = 0
  if (kWeighted) {
    const zAbs = 10 ** ((-70 + 0.691) / 10) // per-bar loudness uses the BS.1770 absolute floor
    lufsOffset = zAbs
  }
  for (let b = 0; b < barCount; b++) {
    const fromMs = startMsAt(b)
    const toMs = Math.min(durationMs, startMsAt(b + 1))
    const cnt = barSamplesN[b]
    const rmsDbfs = cnt > 0 && barEnergy[b] > 0 ? r3(10 * Math.log10(barEnergy[b] / cnt)) : null
    let lufs: number | null = null
    if (barKEnergy && cnt > 0) {
      const meanP = barKEnergy[b] / cnt
      if (meanP > 0 && meanP >= lufsOffset) lufs = r3(toL(meanP))
    }
    const centroidHz = barPower[b] > 0 ? r3(barCentNum[b] / barPower[b]) : null
    const bandSums = barBandPower[b]
    let bs = 0
    for (let i = 0; i < bandSums.length; i++) bs += bandSums[i]
    const bands: BandFraction[] = Array.from(bandSums, (s, i) => ({
      loHz: i === 0 ? 0 : BAND_EDGES_HZ[i - 1],
      hiHz: i === BAND_EDGES_HZ.length ? sr / 2 : BAND_EDGES_HZ[i],
      fraction: bs > 0 ? r3(s / bs) : null,
    }))
    bars.push({
      bar: b + 1,
      fromMs: r3(fromMs),
      toMs: r3(toMs),
      rmsDbfs,
      lufs,
      centroidHz,
      energyShare: totalEnergy > 0 ? r3(barEnergy[b] / totalEnergy) : 0,
      bands,
    })
  }

  // Novelty on bar features: weighted band shares + chroma + loudness.
  const feats: number[][] = bars.map((bar, b) => {
    const bands = bar.bands.map((x) => (x.fraction ?? 0) * 2)
    const chv = normalizeChroma(barChroma[b]).map((v) => v * 0.5)
    const loud = bar.rmsDbfs === null ? 0 : Math.max(0, Math.min(1, (bar.rmsDbfs + 60) / 60)) * 0.5
    return [...bands, ...chv, loud]
  })
  const novelty = new Array(barCount).fill(0)
  for (let i = 1; i < barCount; i++) {
    let d = 0
    for (let j = 0; j < feats[i].length; j++) { const x = feats[i][j] - feats[i - 1][j]; d += x * x }
    novelty[i] = Math.sqrt(d)
  }
  const nz = novelty.slice(1)
  const meanNz = nz.reduce((a, b) => a + b, 0) / Math.max(1, nz.length)
  const varNz = nz.reduce((a, b) => a + (b - meanNz) ** 2, 0) / Math.max(1, nz.length)
  const threshold = Math.max(0.25, meanNz + 1.5 * Math.sqrt(varNz))
  const bounds: number[] = [] // 0-based bar starts
  for (let i = 1; i < barCount; i++) {
    if (novelty[i] < threshold) continue
    if (bounds.length && i - bounds[bounds.length - 1] < barsPerSection) continue
    // keep only strongest in a local peak if two adjacent bars jump
    if (i + 1 < barCount && novelty[i + 1] > novelty[i]) continue
    bounds.push(i)
  }
  // Merge boundaries closer than barsPerSection to the end (prefer earlier boundary).
  const sectionRoles = options.sectionBars?.length ? normalizeSectionBars(options.sectionBars, barCount) : undefined
  const authoredBars = options.sectionBars ?? sectionBarsOf({ sections: options.sections })
  const starts = sectionRoles ? sectionRoles.map(s => s.bar - 1)
    : authoredBars.length ? sectionStarts(authoredBars, barCount).map(b => b - 1)
    : [0, ...bounds]
  const sections: FingerprintSection[] = []
  for (let s = 0; s < starts.length; s++) {
    const barFrom = starts[s]
    const barTo = s + 1 < starts.length ? starts[s + 1] : barCount // exclusive
    const fromMs = startMsAt(barFrom)
    const toMs = Math.min(durationMs, startMsAt(barTo))
    const fromS = Math.max(0, Math.floor((fromMs * sr) / 1000))
    const toS = Math.min(n, Math.ceil((toMs * sr) / 1000))
    let acc = 0, cnt = 0, p = 0, cn = 0
    const bandAcc = new Float64Array(BAND_EDGES_HZ.length + 1)
    for (let b = barFrom; b < barTo; b++) {
      acc += barEnergy[b]
      cnt += barSamplesN[b]
      p += barPower[b]
      cn += barCentNum[b]
      for (let j = 0; j < bandAcc.length; j++) bandAcc[j] += barBandPower[b][j]
    }
    let bs = 0
    for (let i = 0; i < bandAcc.length; i++) bs += bandAcc[i]
    const sec = options.sections?.find(x => x.startBar === barFrom + 1)
    sections.push({
      fromMs: r3(fromMs),
      toMs: r3(toMs),
      rmsDbfs: cnt > 0 && acc > 0 ? r3(10 * Math.log10(acc / cnt)) : null,
      centroidHz: p > 0 ? r3(cn / p) : null,
      energyShare: totalEnergy > 0 ? r3(acc / totalEnergy) : 0,
      lufs: sectionLufs(ch, fromS, toS, sr),
      bands: Array.from(bandAcc, (v, i) => ({
        loHz: i === 0 ? 0 : BAND_EDGES_HZ[i - 1],
        hiHz: i === BAND_EDGES_HZ.length ? sr / 2 : BAND_EDGES_HZ[i],
        fraction: bs > 0 ? r3(v / bs) : null,
      })),
      fromBar: barFrom + 1,
      toBar: barTo,
      ...(sec ? { role: sec.role, ...(sec.name ? { name: sec.name } : {}), ...(sec.id ? { id: sec.id } : {}),
        ...(sec.energyTarget !== undefined ? { energyTarget: sec.energyTarget } : {}) }
        : sectionRoles?.[s]?.role ? { role: sectionRoles[s]!.role } : {}),
    })
  }
  return { bpm: r3(bpm), beatsPerBar, barMs: r3(barMs), bars, sections }
}

export type FingerprintSections = FingerprintSection[] & {
  /** Per-bar features when a bar grid was available; also on the array for convenience. */
  bars?: BarFeature[]
  bpm?: number | null
  beatsPerBar?: number
  barMs?: number
}

export function fingerprint(channels: Float32Array[], options: FingerprintOptions = {}): FingerprintSections {
  const grid = fingerprintBars(channels, options)
  const out = grid.sections as FingerprintSections
  if (grid.bars.length) {
    out.bars = grid.bars
    out.bpm = grid.bpm
    out.beatsPerBar = grid.beatsPerBar
    out.barMs = grid.barMs
  }
  return out
}

// ---- Diff / compare ------------------------------------------------------
export interface DiffOptions extends Options {
  /** "integrated-loudness" scales b to a's integrated loudness (RMS fallback)
   *  before deltas; raw levels are still reported. PLAN §5: match. */
  match?: "none" | "integrated-loudness"
  /** Explicit alignment marker: shifts b by this many ms (positive = b starts later). */
  alignMs?: number
  /** Optional tempo for the pumping metric (periodic gain modulation at the beat rate). */
  bpm?: number
  /** Envelope RMS window in ms (default 50). */
  envelopeWindowMs?: number
}

export interface EnvelopeFrame {
  fromMs: number
  toMs: number
  aDbfs: number | null
  bDbfs: number | null
  /** b - a in dB over the frame, null when either frame is silent. */
  diffDb: number | null
}

export interface EnvelopeDiff {
  windowMs: number
  frames: EnvelopeFrame[]
  /** Largest absolute per-frame dB difference where both sides are non-silent. */
  maxAbsDiffDb: number | null
  /** Pearson correlation of linear frame RMS between matched a and b. */
  correlation: number | null
}

export interface PumpingMetric {
  bpm: number
  beatPeriodMs: number
  /** Peak-to-trough depth in dB of the envelope at the beat-rate sinusoid; null if unavailable. */
  depthDb: number | null
  method: string
  reason?: string
}

export interface Diff {
  durationMs: [number, number]
  raw: { lufs: [number | null, number | null]; truePeakDbtp: [number | null, number | null]; rmsDbfs: [number | null, number | null]; centroidHz: [number | null, number | null] }
  /** Deltas of the matched (aligned + gain-adjusted) b against a over their
   *  shared overlapping span; raw values stay whole-signal. With
   *  match:"integrated-loudness", delta.lufs is ~0 by construction (like all
   *  level deltas); use envelope/pumping to judge dynamics/sidechain. */
  delta: { lufs?: number; truePeakDbtp?: number; rmsDbfs?: number; centroidHz?: number; bandFractions?: number[] }
  /** true: delta refers to the aligned/matched pair over the overlap, not raw whole files. */
  matched: true
  /** Time-resolved RMS envelope diff (default 50 ms frames) over the matched overlap. */
  envelope: EnvelopeDiff
  /** Beat-rate gain-modulation depth of matched b (only when options.bpm is given). */
  pumping: PumpingMetric | null
  onsetCount: [number, number]
  /** What was applied to b before delta; gainDb null = match requested but not applied. */
  applied: { gainDb: number | null; alignMs: number }
  unknown: string[]
}

interface CoreMeasures {
  lufs: Measure<number>
  truePeakDbtp: Measure<number>
  rmsDbfs: Measure<number>
  centroidHz: Measure<number>
  bandFracs: (number | null)[]
  onsetCount: number
}

function coreMeasures(ch: Float32Array[], sr: number, withOnsets: boolean): CoreMeasures {
  const n = len(ch)
  let acc = 0, cnt = 0
  for (const c of ch) for (let i = 0; i < n; i++) { const v = c[i]; acc += v * v; cnt++ }
  let peak = 0
  for (const c of ch) for (let i = 0; i < n; i++) { const v = Math.abs(c[i]); if (v > peak) peak = v }
  const rmsDbfs: Measure<number> = cnt && acc > 0
    ? { kind: "measured", value: r3(10 * Math.log10(acc / cnt)), unit: "dBFS", method: "whole-signal RMS" }
    : unk("silence")
  const spec = spectralMeasures(ch, sr)
  const centroidHz: Measure<number> = spec.centroidHz !== null
    ? { kind: "measured", value: spec.centroidHz, unit: "Hz", method: "hann-4096/1024 power centroid" }
    : unk("silence")
  let onsetCount = 0
  if (withOnsets) onsetCount = timingOf(ch, sr).onsetCount
  void peak
  return {
    lufs: lufsOf(ch, sr),
    truePeakDbtp: truePeakOf(ch),
    rmsDbfs,
    centroidHz,
    bandFracs: spec.bandFracs,
    onsetCount,
  }
}

function envelopeOf(a: Float32Array[], b: Float32Array[], sr: number, windowMs: number, gainFactor: number, span: number): EnvelopeDiff {
  const winS = Math.max(1, Math.round((windowMs * sr) / 1000))
  const frames: EnvelopeFrame[] = []
  const aRms: number[] = [], bRms: number[] = []
  const g2 = gainFactor * gainFactor
  const n = span
  for (let s = 0; s < n; s += winS) {
    const e = Math.min(n, s + winS)
    let sa = 0, sb = 0, cnt = 0
    for (let ci = 0; ci < a.length; ci++) {
      const ca = a[ci], cb = b[ci]
      for (let i = s; i < e; i++) {
        const va = ca[i], vb = cb[i]
        sa += va * va; sb += vb * vb; cnt++
      }
    }
    const ma = cnt ? sa / cnt : 0, mb = cnt ? (sb / cnt) * g2 : 0
    const aDbfs = ma > 0 ? 10 * Math.log10(ma) : null
    const bDbfs = mb > 0 ? 10 * Math.log10(mb) : null
    frames.push({
      fromMs: r3((s * 1000) / sr),
      toMs: r3((e * 1000) / sr),
      aDbfs: aDbfs === null ? null : r3(aDbfs),
      bDbfs: bDbfs === null ? null : r3(bDbfs),
      diffDb: aDbfs !== null && bDbfs !== null ? r3(bDbfs - aDbfs) : null,
    })
    if (ma > 0 && mb > 0) { aRms.push(Math.sqrt(ma)); bRms.push(Math.sqrt(mb)) }
  }
  let maxAbs = 0, any = false
  for (const f of frames) if (f.diffDb !== null) { any = true; maxAbs = Math.max(maxAbs, Math.abs(f.diffDb)) }
  let correlation: number | null = null
  if (aRms.length >= 2) {
    const mean = (xs: number[]): number => xs.reduce((x, y) => x + y, 0) / xs.length
    const ma = mean(aRms), mb = mean(bRms)
    let num = 0, va = 0, vb = 0
    for (let i = 0; i < aRms.length; i++) {
      const x = aRms[i] - ma, y = bRms[i] - mb
      num += x * y; va += x * x; vb += y * y
    }
    if (va > 0 && vb > 0) correlation = r3(num / Math.sqrt(va * vb))
    else if (va === 0 && vb === 0) correlation = 1
  }
  return { windowMs, frames, maxAbsDiffDb: any ? r3(maxAbs) : null, correlation }
}

function pumpingOf(frames: EnvelopeFrame[], bpm: number): PumpingMetric {
  const beatPeriodMs = 60000 / bpm
  const pts: { t: number; y: number }[] = []
  let tSum = 0
  for (const f of frames) {
    if (f.bDbfs === null) continue
    const t = ((f.fromMs + f.toMs) / 2) / 1000
    pts.push({ t, y: f.bDbfs })
  }
  if (pts.length < 4) return { bpm, beatPeriodMs: r3(beatPeriodMs), depthDb: null, method: "envelope beat-rate sinusoid fit", reason: "insufficient_envelope" }
  const w = (2 * Math.PI * bpm) / 60
  const meanY = pts.reduce((a, p) => a + p.y, 0) / pts.length
  let c = 0, s = 0
  for (const p of pts) {
    c += (p.y - meanY) * Math.cos(w * p.t)
    s += (p.y - meanY) * Math.sin(w * p.t)
  }
  c = (2 * c) / pts.length
  s = (2 * s) / pts.length
  const amp = Math.hypot(c, s)
  return { bpm, beatPeriodMs: r3(beatPeriodMs), depthDb: r3(2 * amp), method: "envelope beat-rate sinusoid fit (peak-to-trough dB)" }
}

export function diff(a: Float32Array[], b: Float32Array[], options: DiffOptions = {}): Diff {
  const sr = sampleRateOf(options)
  const match = options.match ?? "none"
  if (match !== "none" && match !== "integrated-loudness") throw new TypeError(`match must be "none" or "integrated-loudness", got ${String(options.match)}`)
  const alignMs = options.alignMs ?? 0
  if (!Number.isFinite(alignMs)) throw new TypeError(`alignMs must be a finite number, got ${String(options.alignMs)}`)
  const bpm = options.bpm
  if (bpm !== undefined && (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0))
    throw new TypeError(`bpm must be a finite number > 0, got ${String(bpm)}`)
  const windowMs = options.envelopeWindowMs ?? 50
  if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0)
    throw new TypeError(`envelopeWindowMs must be a finite number > 0, got ${String(options.envelopeWindowMs)}`)
  const A = prep(a), B0 = prep(b)
  const lenA = len(A), lenB = len(B0)
  const durA = (lenA / sr) * 1000, durB = (lenB / sr) * 1000
  const rawA = coreMeasures(A, sr, true)
  const rawB = coreMeasures(B0, sr, true)

  // Aligned b lives at sample i = B0[i - off]; overlap clamped to both arrays.
  const off = Math.round((alignMs * sr) / 1000)
  const lo = Math.max(0, off), hi = Math.min(lenA, off + lenB)
  const span = Math.max(0, hi - lo)

  let oa: CoreMeasures | null = null, ob: CoreMeasures | null = null
  let AO: Float32Array[] | null = null, BO: Float32Array[] | null = null
  let gainDb: number | null = null
  if (span > 0) {
    AO = A.map((c) => c.subarray(lo, hi))
    BO = B0.map((c) => c.subarray(lo - off, hi - off))
    const aWhole = lo === 0 && hi === lenA && span === lenA
    const bWhole = lo === off && hi === off + lenB && span === lenB
    oa = aWhole ? rawA : coreMeasures(AO, sr, false)
    ob = bWhole ? rawB : coreMeasures(BO, sr, false)
    if (match === "integrated-loudness") {
      const la = oa.lufs.value, lb = ob.lufs.value
      const ua = oa.rmsDbfs.value, ub = ob.rmsDbfs.value
      const dB = la !== undefined && lb !== undefined ? la - lb : ua !== undefined && ub !== undefined ? ua - ub : undefined
      if (dB !== undefined) gainDb = r3(dB)
    }
  }
  const gainFactor = gainDb !== null ? 10 ** (gainDb / 20) : 1
  const raw = (m: Measure<number>): number | null => m.value ?? null
  const dl = (x: number | null, y: number | null, addDb = 0): number | undefined =>
    x !== null && y !== null ? r3(y + addDb - x) : undefined
  const unknown: string[] = []
  const note = (name: string, ok: boolean): void => { if (!ok) unknown.push(name) }
  const has = (m: Measure<number>): boolean => m.value !== undefined
  let delta: Diff["delta"] = {}
  let envelope: EnvelopeDiff = { windowMs, frames: [], maxAbsDiffDb: null, correlation: null }
  let pumping: PumpingMetric | null = null
  if (oa && ob && AO && BO) {
    note("lufs", has(oa.lufs) && has(ob.lufs))
    note("truePeakDbtp", has(oa.truePeakDbtp) && has(ob.truePeakDbtp))
    note("rmsDbfs", has(oa.rmsDbfs) && has(ob.rmsDbfs))
    note("centroidHz", has(oa.centroidHz) && has(ob.centroidHz))
    const bandDelta = oa.bandFracs.every((x) => x !== null) && ob.bandFracs.every((x) => x !== null)
      ? ob.bandFracs.map((m, i) => r3(((m ?? 0) + 0) - (oa!.bandFracs[i] ?? 0)))
      : undefined
    if (!bandDelta) unknown.push("bandFractions")
    delta = {
      lufs: dl(raw(oa.lufs), raw(ob.lufs), gainDb ?? 0),
      truePeakDbtp: dl(raw(oa.truePeakDbtp), raw(ob.truePeakDbtp), gainDb ?? 0),
      rmsDbfs: dl(raw(oa.rmsDbfs), raw(ob.rmsDbfs), gainDb ?? 0),
      centroidHz: dl(raw(oa.centroidHz), raw(ob.centroidHz)),
      bandFractions: bandDelta,
    }
    envelope = envelopeOf(AO, BO, sr, windowMs, gainFactor, span)
    if (bpm !== undefined) pumping = pumpingOf(envelope.frames, bpm)
  } else {
    for (const k of ["lufs", "truePeakDbtp", "rmsDbfs", "centroidHz", "bandFractions"]) unknown.push(k)
    if (bpm !== undefined) pumping = pumpingOf([], bpm)
  }
  if (match === "integrated-loudness" && gainDb === null) unknown.push("match")
  return {
    durationMs: [r3(durA), r3(durB)],
    raw: {
      lufs: [raw(rawA.lufs), raw(rawB.lufs)],
      truePeakDbtp: [raw(rawA.truePeakDbtp), raw(rawB.truePeakDbtp)],
      rmsDbfs: [raw(rawA.rmsDbfs), raw(rawB.rmsDbfs)],
      centroidHz: [raw(rawA.centroidHz), raw(rawB.centroidHz)],
    },
    delta,
    matched: true,
    envelope,
    pumping,
    onsetCount: [rawA.onsetCount, rawB.onsetCount],
    applied: { gainDb, alignMs },
    unknown,
  }
}

// ---- Verify --------------------------------------------------------------
export interface Limits {
  maxLufs?: number
  minLufs?: number
  maxTruePeakDbtp?: number
  maxSamplePeakDbfs?: number
  minDurationMs?: number
  maxDurationMs?: number
  maxTailMs?: number
  maxTrailingSilenceMs?: number
  maxEndPeakDbfs?: number
  /** Tolerance in LU applied to minLufs/maxLufs (default 0). */
  lufsTolerance?: number
}
export interface Verdict { check: string; status: "pass" | "fail" | "unknown"; value?: number; limit?: number; unit?: string; reason?: string }

const LIMIT_KEYS = ["minLufs", "maxLufs", "maxTruePeakDbtp", "maxSamplePeakDbfs", "minDurationMs", "maxDurationMs", "maxTailMs", "maxTrailingSilenceMs", "maxEndPeakDbfs", "lufsTolerance"] as const
const TAIL_THRESHOLD = 10 ** (-60 / 20) // -60 dBFS

export function verify(channels: Float32Array[], limits: Limits, options: Options = {}): Verdict[] {
  const sr = sampleRateOf(options)
  if (!limits || typeof limits !== "object" || Array.isArray(limits))
    throw new TypeError(`limits must be an object with keys: ${LIMIT_KEYS.join(", ")}`)
  for (const key of Object.keys(limits)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key))
      throw new TypeError(`Unknown limit key "${key}". Valid keys: ${LIMIT_KEYS.join(", ")}`)
  }
  for (const [name, v] of Object.entries(limits)) {
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v)))
      throw new TypeError(`limits.${name} must be a finite number, got ${String(v)}`)
  }
  if (limits.lufsTolerance !== undefined && limits.lufsTolerance < 0)
    throw new TypeError(`limits.lufsTolerance must be >= 0, got ${String(limits.lufsTolerance)}`)
  const tol = limits.lufsTolerance ?? 0
  const ch = prep(channels)
  if (limits.maxTailMs !== undefined && limits.maxTrailingSilenceMs !== undefined)
    throw Error("Use only maxTrailingSilenceMs or its alias maxTailMs")
  const levels = levelsOf(ch, sr)
  const n = len(ch)
  const durationMs = r3((n / sr) * 1000)

  // Sample peak (dBFS) and trailing silence below -60 dBFS.
  let peak = 0, lastAbove = -1, endPeak = 0
  const endStart = n - Math.max(1, Math.round(sr * 0.02))
  for (const c of ch) {
    for (let i = 0; i < n; i++) {
      const a = Math.abs(c[i])
      if (a > peak) peak = a
      if (a > TAIL_THRESHOLD && i > lastAbove) lastAbove = i
      if (i >= endStart && a > endPeak) endPeak = a
    }
  }
  const samplePeak: Measure<number> = peak > 0
    ? { kind: "measured", value: r3(20 * Math.log10(peak)), unit: "dBFS", method: "max abs sample" }
    : unk("silence")
  const tailMs = r3((lastAbove < 0 ? n : n - (lastAbove + 1)) / sr * 1000)

  const out: Verdict[] = []
  const add = (check: string, m: Measure<number>, limit: number, ok: (v: number) => boolean, unit?: string): void => {
    const status: Verdict["status"] = m.value !== undefined ? (ok(m.value) ? "pass" : "fail") : "unknown"
    out.push({
      check, status, value: m.value, limit,
      ...(unit ? { unit } : {}),
      ...(m.value === undefined ? { reason: m.reason } : {}),
    })
  }
  if (limits.minLufs !== undefined) add("lufsMin", levels.lufs, limits.minLufs, (v) => v >= limits.minLufs! - tol, "LUFS")
  if (limits.maxLufs !== undefined) add("lufsMax", levels.lufs, limits.maxLufs, (v) => v <= limits.maxLufs! + tol, "LUFS")
  if (limits.maxTruePeakDbtp !== undefined) add("truePeakDbtp", levels.truePeakDbtp, limits.maxTruePeakDbtp, (v) => v <= limits.maxTruePeakDbtp!, "dBTP")
  if (limits.maxSamplePeakDbfs !== undefined) add("samplePeakDbfs", samplePeak, limits.maxSamplePeakDbfs, (v) => v <= limits.maxSamplePeakDbfs!, "dBFS")
  const duration: Measure<number> = { kind: "measured", value: durationMs, unit: "ms", method: "samples / sampleRate" }
  if (limits.minDurationMs !== undefined) add("durationMin", duration, limits.minDurationMs, (v) => v >= limits.minDurationMs!, "ms")
  if (limits.maxDurationMs !== undefined) add("durationMax", duration, limits.maxDurationMs, (v) => v <= limits.maxDurationMs!, "ms")
  const maxSilence = limits.maxTrailingSilenceMs ?? limits.maxTailMs
  if (maxSilence !== undefined) {
    if (maxSilence < 0) throw Error("Maximum trailing silence must be non-negative")
    out.push({ check: limits.maxTailMs !== undefined ? "tail" : "trailingSilenceMs",
      status: tailMs <= maxSilence ? "pass" : "fail", value: tailMs, limit: maxSilence, unit: "ms",
      reason: "Consecutive trailing time at or below -60 dBFS on all channels; zero limit forbids silence" })
  }
  if (limits.maxEndPeakDbfs !== undefined) {
    const limit = limits.maxEndPeakDbfs
    out.push({ check: "endPeakDbfs", unit: "dBFS", limit,
      value: endPeak ? r3(20 * Math.log10(endPeak)) : undefined,
      status: !n ? "unknown" : endPeak <= 10 ** (limit / 20) ? "pass" : "fail",
      reason: !n ? "no_samples" : endPeak ? "Peak over final 20 ms" : "Final 20 ms are digitally silent" })
  }
  return out
}

// Limitations: K-weighting uses the exact BS.1770-5 48 kHz table there and
// the same analog prototypes bilinearly redesigned at other rates >= 8 kHz
// (below that LUFS reports unknown); the gate follows BS.1770-4 (400 ms
// blocks, 75 % overlap, relative gate applied to absolute-gate survivors
// only), but clips shorter than one full block report unknown instead of a
// partial-block value. True peak uses a
// 128-tap 4-phase Kaiser-windowed-sinc interpolator (see TRUE_PEAK_PHASES;
// calibrated against FFmpeg ebur128 and a 16x reference). Chroma maps spectral peaks above 60 Hz with triangular cent
// weights and picks keys by Krumhansl-Kessler correlation plus opening-bass
// and low-register (<320 Hz) bass-chroma tonic priors to break relative
// major/minor ties; very low notes below ~2 FFT bins of the 4096 window can
// still merge. Onset peak-picking uses a fixed median window and 50 ms
// refractory period, misses onsets inside the first 1024 samples and can
// false-positive on window fill-up ramps; structure boundaries in inspect are
// heuristic novelty peaks (fingerprintBars adds a beat-synced bar grid); diff
// aligns by a single explicit offset (no beat or passage search), measures
// deltas only on the shared overlapping span of the two signals, and
// level-matches by one global gain (no per-passage matching); ragged channels
// truncate to the shortest; no PCM-digest cache yet.
