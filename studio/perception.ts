// Model-free perception (PLAN.md §5): pure DSP measurements over Float32Array
// channels. No audio I/O, no models, no generation. ponytail: single fixed
// analysis grid; upgrade path is per-signal window settings when needed.

export interface Options { sampleRate?: number }

export interface Measure<T> {
  kind: "measured" | "estimate" | "unknown"
  value?: T
  unit?: string
  method?: string
  evidence?: number
  reason?: string
  score?: number // relative candidate score, never a probability
  candidates?: { value: number; score: number }[]
}

export interface Report {
  analyzer: "dsp-v2"
  sampleRate: number
  channels: number
  durationMs: number
  levels: { lufs: Measure<number>; truePeakDbtp: Measure<number>; rmsDbfs: Measure<number>; crestDb: Measure<number> }
  stereo: { correlation: Measure<number>; midSideDb: Measure<number> }
  tone: { centroidHz: Measure<number>; bandFractions: Measure<number>[] }
  timing: { onsetsMs: number[]; onsetCount: number }
  tempo: Measure<number>
  chroma: { profile: number[]; key: Measure<string> }
  structure: { sectionsMs: [number, number][] }
  uncertainty: { onsetMs: number; tempoBpm: number; sectionMs: number }
}

export const TONE_WIN = 4096, TONE_HOP = 1024, ON_WIN = 1024, ON_HOP = 128, BLOCK_MS = 1000
export const BAND_EDGES_HZ = [60, 250, 2000, 6000]
const NAMES = ["A", "A#", "B", "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#"] // pitch-class index 0 = A0 = 27.5 Hz
const MAJOR = [6.35, 5.72, 3.55, 5.4, 3.88, 4.1, 5.5, 4.73, 5.0, 4.06, 4.47, 3.72]
const MINOR = [6.33, 5.38, 4.09, 4.61, 4.79, 3.52, 4.06, 5.72, 4.82, 3.23, 4.49, 4.5]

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

function prep(channels: Float32Array[]): Float32Array[] {
  return channels.map((c, ci) => {
    if (!(c instanceof Float32Array)) throw new TypeError(`channels[${ci}] must be a Float32Array`)
    for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) throw new TypeError(`channels[${ci}][${i}] must be finite`)
    return c
  })
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k++) {
        const ang = (-2 * Math.PI * k) / size
        const wr = Math.cos(ang), wi = Math.sin(ang)
        const ur = re[i + k], ui = im[i + k]
        const xr = re[i + k + half] * wr - im[i + k + half] * wi
        const xi = re[i + k + half] * wi + im[i + k + half] * wr
        re[i + k] = ur + xr; im[i + k] = ui + xi
        re[i + k + half] = ur - xr; im[i + k + half] = ui - xi
      }
    }
  }
}

// Hann-windowed magnitude spectrum; channel powers summed before sqrt.
function magnitudes(ch: Float32Array[], start: number, win: number): Float64Array {
  const half = win >> 1
  const out = new Float64Array(half + 1)
  const re = new Float64Array(win), im = new Float64Array(win)
  for (const c of ch) {
    re.fill(0); im.fill(0)
    for (let i = 0; i < win; i++) re[i] = (c[start + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1)))
    fft(re, im)
    for (let k = 0; k <= half; k++) out[k] += re[k] * re[k] + im[k] * im[k]
  }
  return Float64Array.from(out, (p) => Math.sqrt(p))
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

function lufsOf(ch: Float32Array[], sr: number): Measure<number> {
  if (ch.length > 2) return unk("channel_layout_required")
  const n = len(ch)
  if (n === 0) return unk("no_samples")
  const filtered = ch.map((c) => biquad(biquad(c, 1.53512485958697, -2.69169618940638, 1.19839281075203, -1.69065929318241, 0.73248077421585), 1, -2, 1, -1.99004745483398, 0.99007225036621))
  // BS.1770-4: fixed 400 ms blocks at 75 % overlap (100 ms hop at 48 kHz). No
  // partial tail blocks: a clip shorter than one block measures unknown.
  const block = Math.max(1, Math.floor(0.4 * sr)), hop = Math.max(1, Math.floor(block / 4))
  const powers: number[] = []
  for (let s = 0; s + block <= n; s += hop) {
    let p = 0
    for (const y of filtered) {
      let acc = 0
      for (let i = s; i < s + block; i++) acc += y[i] * y[i]
      p += acc / block // channel weight 1.0 each (BS.1770 L/R/C)
    }
    powers.push(p)
  }
  if (!powers.length) return unk("too_short")
  const zAbs = 10 ** ((-70 + 0.691) / 10)
  const kept = powers.filter((p) => p >= zAbs)
  if (!kept.length) return unk("below_gate")
  const mean = kept.reduce((a, b) => a + b, 0) / kept.length
  const zRel = 10 ** ((toL(mean) - 10 + 0.691) / 10)
  const gated = kept.filter((p) => p >= zRel) // relative gate re-checks absolute-gate survivors only
  const value = toL(gated.reduce((a, b) => a + b, 0) / gated.length)
  if (!Number.isFinite(value)) return unk("filter_unstable")
  // The K-weighting coefficient table (BS.1770-5 Annex 1) is specified at
  // 48 kHz; other rates reuse it, so off-48 kHz loudness is an estimate.
  return sr === 48000
    ? { kind: "measured", value: r3(value), unit: "LUFS", method: "BS.1770-4 gated", evidence: gated.length }
    : { kind: "estimate", value: r3(value), unit: "LUFS", method: "BS.1770-4 gated", evidence: gated.length, reason: "k_weighting_fixed_48k" }
}

// True peak: 4x zero-stuff plus Hann-windowed sinc interpolation. BS.1770-5
// Annex 2 prescribes a 48-tap 4-phase interpolator (or "similar or superior");
// this 7-tap kernel is a close but approximate reconstruction (images not
// fully removed), so the result is an estimate and verify() never passes on it.
function truePeakOf(ch: Float32Array[]): Measure<number> {
  const kernel: number[] = []
  for (let m = -3; m <= 3; m++) {
    const t = m / 4
    kernel.push((t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 - 0.5 * Math.cos((Math.PI * (m + 3)) / 3)))
  }
  let peak = 0
  for (const c of ch) {
    const y = new Float64Array(4 * c.length)
    for (let k = 0; k < c.length; k++)
      for (let m = -3; m <= 3; m++) {
        const j = 4 * k + m
        if (j >= 0 && j < y.length) y[j] += c[k] * kernel[m + 3]
      }
    for (const v of y) peak = Math.max(peak, Math.abs(v))
  }
  return peak > 0
    ? { kind: "estimate", value: r3(20 * Math.log10(peak)), unit: "dBTP", method: "BS.1770 4x 7-tap hann-sinc (approx)" }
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

// Mean power spectrum + per-BLOCK_MS feature vectors (12 chroma + 5 band energies) for structure.
function analyze(ch: Float32Array[], sr: number): { power: Float64Array; blocks: Float64Array[]; framesPerBlock: number } {
  const half = TONE_WIN >> 1
  const power = new Float64Array(half + 1)
  const framesPerBlock = Math.max(1, Math.round((BLOCK_MS * sr) / (1000 * TONE_HOP)))
  const blocks: Float64Array[] = []
  const n = len(ch)
  if (n >= TONE_WIN) {
    let cur = new Float64Array(17), filled = 0
    const frames = Math.floor((n - TONE_WIN) / TONE_HOP) + 1
    for (let f = 0; f < frames; f++) {
      const mag = magnitudes(ch, f * TONE_HOP, TONE_WIN)
      const feat = new Float64Array(17)
      for (let k = 0; k <= half; k++) {
        const p = mag[k] * mag[k]
        power[k] += p
        const fr = (k * sr) / TONE_WIN
        if (fr < 20) continue
        feat[(((Math.round(12 * Math.log2(fr / 27.5)) % 12) + 12) % 12)] += p
        const b = BAND_EDGES_HZ.findIndex((e) => fr < e)
        feat[12 + (b < 0 ? 4 : b)] += p
      }
      for (let i = 0; i < 17; i++) cur[i] += feat[i]
      if (++filled === framesPerBlock) { blocks.push(cur); cur = new Float64Array(17); filled = 0 }
    }
    if (filled > 0) blocks.push(cur)
  }
  return { power, blocks, framesPerBlock }
}

function chromaOf(power: Float64Array, sr: number): number[] {
  const c = new Array(12).fill(0)
  for (let k = 0; k < power.length; k++) {
    const fr = (k * sr) / TONE_WIN
    if (fr < 27.5 || power[k] <= 0) continue
    c[(((Math.round(12 * Math.log2(fr / 27.5)) % 12) + 12) % 12)] += power[k]
  }
  const max = Math.max(...c)
  return max > 0 ? c.map((v) => r3(v / max)) : c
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

function keyOf(profile: number[]): Measure<string> {
  if (Math.max(...profile) === 0) return unk("silence")
  let best = { name: "", score: -2 }
  for (const [mode, tpl] of [["major", MAJOR], ["minor", MINOR]] as const)
    for (let shift = 0; shift < 12; shift++) {
      const expected = tpl.map((_, i) => tpl[(i - shift + 12) % 12])
      const score = pearson(profile, expected)
      if (score > best.score) best = { name: `${NAMES[shift]} ${mode}`, score }
    }
  const base = { method: "krumhansl-template", evidence: 24, score: r3(best.score) }
  return best.score < 0.3
    ? { kind: "estimate", value: best.name, ...base, reason: "weak_match" }
    : { kind: "estimate", value: best.name, ...base }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[(s.length - 1) >> 1]
}

function timingOf(ch: Float32Array[], sr: number): { onsetsMs: number[]; onsetCount: number; tempo: Measure<number>; tempoUncBpm: number } {
  const n = len(ch)
  if (n < ON_WIN) return { onsetsMs: [], onsetCount: 0, tempo: unk("too_short"), tempoUncBpm: 0 }
  const frames = Math.floor((n - ON_WIN) / ON_HOP) + 1
  const flux: number[] = []
  let prev: Float64Array | null = null
  for (let f = 0; f < frames; f++) {
    const mag = magnitudes(ch, f * ON_HOP, ON_WIN)
    if (prev) {
      let s = 0
      for (let k = 0; k < mag.length; k++) s += Math.max(0, mag[k] - prev[k])
      flux.push(s)
    }
    prev = mag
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
  // Octave ambiguity: a spike train correlates ~as well at double lag.
  // Prefer the faster grid when the half-lag is within 10% of the best.
  const half = bestLag >> 1
  if (half >= minLag && ac(half) >= 0.9 * bestR) bestLag = half
  if (onsetsMs.length < 4) return { onsetsMs, onsetCount: onsetsMs.length, tempo: unk("insufficient_onsets"), tempoUncBpm: 0 }
  if (bestLag < 0 || bestR < 0.1) return { onsetsMs, onsetCount: onsetsMs.length, tempo: unk("ambiguous_evidence"), tempoUncBpm: 0 }
  const bpmAt = (lag: number): number => (60 * sr) / (ON_HOP * lag)
  const bpm = bpmAt(bestLag)
  const candidates: { value: number; score: number }[] = []
  for (const mult of [2, 1, 0.5]) {
    const lag = Math.round(bestLag * mult)
    if (lag >= minLag && lag <= maxLag) candidates.push({ value: r3(bpmAt(lag)), score: r3(ac(lag)) })
  }
  candidates.sort((a, b) => b.score - a.score)
  const tempoUncBpm = r3((bpm * bpm * ON_HOP) / (60 * sr)) // ±1 lag-frame quantisation
  return { onsetsMs, onsetCount: onsetsMs.length, tempo: { kind: "estimate", value: r3(bpm), unit: "BPM", method: "flux-autocorrelation", evidence: onsetsMs.length, score: r3(bestR), candidates }, tempoUncBpm }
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

export function inspect(channels: Float32Array[], options: Options = {}): Report {
  const sr = sampleRateOf(options)
  const ch = prep(channels)
  const n = len(ch)
  const sig = ch.map((c) => c.subarray(0, n))
  const durationMs = (n / sr) * 1000
  const { power, blocks, framesPerBlock } = analyze(sig, sr)
  const profile = chromaOf(power, sr)
  const timing = timingOf(sig, sr)
  let num = 0, den = 0
  for (let k = 0; k < power.length; k++) { const p = power[k]; num += ((k * sr) / TONE_WIN) * p; den += p }
  const centroid: Measure<number> = den > 0 ? { kind: "measured", value: r3(num / den), unit: "Hz", method: "hann-4096/1024 power centroid" } : unk("silence")
  const bandFractions: Measure<number>[] = []
  for (let b = 0; b <= BAND_EDGES_HZ.length; b++) {
    const lo = b === 0 ? 0 : BAND_EDGES_HZ[b - 1]
    const hi = b === BAND_EDGES_HZ.length ? sr / 2 : BAND_EDGES_HZ[b]
    let s = 0
    for (let k = 0; k < power.length; k++) { const fr = (k * sr) / TONE_WIN; if (fr >= lo && fr < hi) s += power[k] }
    bandFractions.push(den > 0 ? { kind: "measured", value: r3(s / den), unit: "fraction", method: "band energy share" } : unk("silence"))
  }
  return {
    analyzer: "dsp-v2",
    sampleRate: sr,
    channels: sig.length,
    durationMs: r3(durationMs),
    levels: levelsOf(sig, sr),
    stereo: stereoOf(sig),
    tone: { centroidHz: centroid, bandFractions },
    timing: { onsetsMs: timing.onsetsMs, onsetCount: timing.onsetCount },
    tempo: timing.tempo,
    chroma: { profile, key: keyOf(profile) },
    structure: { sectionsMs: sectionsOf(blocks, framesPerBlock, sr, durationMs) },
    uncertainty: {
      onsetMs: r3((ON_HOP * 1000) / sr),
      tempoBpm: timing.tempoUncBpm,
      sectionMs: r3((framesPerBlock * TONE_HOP * 1000) / sr),
    },
  }
}

/** Small windows for a contact sheet. Keep the number of columns independent of duration. */
export function spectrumColumns(channels: Float32Array[]) {
  const ch = prep(channels)
  const count = Math.max(1, Math.min(160, Math.ceil(len(ch) / 1024)))
  return Array.from({ length: count }, (_, i) => {
    const start = Math.round(i * Math.max(0, len(ch) - 1024) / Math.max(1, count - 1))
    const bins = magnitudes(ch, start, 1024)
    return Array.from({ length: 64 }, (_, j) => Math.log1p(Math.max(...bins.subarray(j * 8, j * 8 + 8))))
  })
}

export interface FingerprintSection { fromMs: number; toMs: number; rmsDbfs: number | null; centroidHz: number | null; energyShare: number }

export function fingerprint(channels: Float32Array[], options: Options = {}): FingerprintSection[] {
  const sr = sampleRateOf(options)
  const ch = prep(channels)
  const n = len(ch)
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
    }
  })
}

export interface DiffOptions extends Options {
  /** "integrated-loudness" scales b to a's integrated loudness (RMS fallback)
   *  before deltas; raw levels are still reported. PLAN §5: match. */
  match?: "none" | "integrated-loudness"
  /** Explicit alignment marker: shifts b by this many ms (positive = b starts later). */
  alignMs?: number
}

export interface Diff {
  durationMs: [number, number]
  raw: { lufs: [number | null, number | null]; truePeakDbtp: [number | null, number | null]; rmsDbfs: [number | null, number | null]; centroidHz: [number | null, number | null] }
  /** Deltas of the matched (aligned + gain-adjusted) b against a over their
   *  shared overlapping span; raw values stay whole-signal. */
  delta: { lufs?: number; truePeakDbtp?: number; rmsDbfs?: number; centroidHz?: number; bandFractions?: number[] }
  onsetCount: [number, number]
  /** What was applied to b before delta; gainDb null = match requested but not applied. */
  applied: { gainDb: number | null; alignMs: number }
  unknown: string[]
}

export function diff(a: Float32Array[], b: Float32Array[], options: DiffOptions = {}): Diff {
  const sr = sampleRateOf(options)
  const match = options.match ?? "none"
  if (match !== "none" && match !== "integrated-loudness") throw new TypeError(`match must be "none" or "integrated-loudness", got ${String(options.match)}`)
  const alignMs = options.alignMs ?? 0
  if (!Number.isFinite(alignMs)) throw new TypeError(`alignMs must be a finite number, got ${String(options.alignMs)}`)
  const A = prep(a), B0 = prep(b)
  const ra = inspect(A, { sampleRate: sr })
  const rbRaw = inspect(B0, { sampleRate: sr })
  // Alignment: shift b by alignMs (integer samples), zero-filling the vacated edge.
  let B = B0
  const off = Math.round((alignMs * sr) / 1000)
  if (off !== 0) {
    const n = len(B)
    B = B.map((c) => {
      const out = new Float32Array(n)
      for (let i = 0; i < n; i++) { const j = i - off; if (j >= 0 && j < c.length) out[i] = c[j] }
      return out
    })
  }
  // Deltas compare on the shared span only: a occupies [0, lenA), aligned b
  // occupies [off, off + lenB); outside that overlap one side has no counterpart.
  const lo = Math.max(0, off), hi = Math.min(len(A), off + len(B))
  const AO = A.map((c) => c.subarray(lo, hi))
  let BO = B.map((c) => c.subarray(lo, hi))
  const oa = inspect(AO, { sampleRate: sr })
  let rb = inspect(BO, { sampleRate: sr })
  // Level matching: one global gain on b over the shared span (integrated
  // loudness first, RMS fallback).
  let gainDb: number | null = null
  if (match === "integrated-loudness") {
    const la = oa.levels.lufs.value, lb = rb.levels.lufs.value
    const ua = oa.levels.rmsDbfs.value, ub = rb.levels.rmsDbfs.value
    const dB = la !== undefined && lb !== undefined ? la - lb : ua !== undefined && ub !== undefined ? ua - ub : undefined
    if (dB !== undefined) {
      gainDb = r3(dB)
      BO = BO.map((c) => Float32Array.from(c, (v) => v * 10 ** (dB / 20)))
      rb = inspect(BO, { sampleRate: sr })
    }
  }
  // Estimates compare in diff too; verify() stays the measured-only gate.
  const raw = (m: Measure<number>): number | null => m.value ?? null
  const dl = (x: number | null, y: number | null): number | undefined => (x !== null && y !== null ? r3(y - x) : undefined)
  const unknown: string[] = []
  const note = (name: string, ok: boolean): void => { if (!ok) unknown.push(name) }
  const has = (m: Measure<number>): boolean => m.value !== undefined
  note("lufs", has(oa.levels.lufs) && has(rb.levels.lufs))
  note("truePeakDbtp", has(oa.levels.truePeakDbtp) && has(rb.levels.truePeakDbtp))
  note("rmsDbfs", has(oa.levels.rmsDbfs) && has(rb.levels.rmsDbfs))
  note("centroidHz", has(oa.tone.centroidHz) && has(rb.tone.centroidHz))
  const bandDelta = oa.tone.bandFractions.every(has) && rb.tone.bandFractions.every(has)
    ? rb.tone.bandFractions.map((m, i) => r3((m.value ?? 0) - (oa.tone.bandFractions[i].value ?? 0)))
    : undefined
  if (!bandDelta) unknown.push("bandFractions")
  if (match === "integrated-loudness" && gainDb === null) unknown.push("match")
  return {
    durationMs: [ra.durationMs, rbRaw.durationMs],
    raw: {
      lufs: [raw(ra.levels.lufs), raw(rbRaw.levels.lufs)],
      truePeakDbtp: [raw(ra.levels.truePeakDbtp), raw(rbRaw.levels.truePeakDbtp)],
      rmsDbfs: [raw(ra.levels.rmsDbfs), raw(rbRaw.levels.rmsDbfs)],
      centroidHz: [raw(ra.tone.centroidHz), raw(rbRaw.tone.centroidHz)],
    },
    delta: {
      lufs: dl(raw(oa.levels.lufs), raw(rb.levels.lufs)),
      truePeakDbtp: dl(raw(oa.levels.truePeakDbtp), raw(rb.levels.truePeakDbtp)),
      rmsDbfs: dl(raw(oa.levels.rmsDbfs), raw(rb.levels.rmsDbfs)),
      centroidHz: dl(raw(oa.tone.centroidHz), raw(rb.tone.centroidHz)),
      bandFractions: bandDelta,
    },
    onsetCount: [ra.timing.onsetCount, rbRaw.timing.onsetCount],
    applied: { gainDb, alignMs },
    unknown,
  }
}

export interface Limits { maxLufs?: number; minLufs?: number; maxTruePeakDbtp?: number; minDurationMs?: number }
export interface Verdict { check: string; status: "pass" | "fail" | "unknown"; value?: number; limit?: number }

export function verify(channels: Float32Array[], limits: Limits, options: Options = {}): Verdict[] {
  const sr = sampleRateOf(options)
  for (const [name, v] of Object.entries(limits)) {
    if (v !== undefined && !Number.isFinite(v)) throw new TypeError(`limits.${name} must be a finite number, got ${String(v)}`)
  }
  const r = inspect(channels, { sampleRate: sr })
  const out: Verdict[] = []
  const check = (name: string, m: Measure<number>, limit: number | undefined, ok: (v: number) => boolean): void => {
    if (limit === undefined) return
    out.push({ check: name, status: m.kind === "measured" && m.value !== undefined ? (ok(m.value) ? "pass" : "fail") : "unknown", value: m.value, limit })
  }
  check("lufs", r.levels.lufs, limits.maxLufs, (v) => v <= limits.maxLufs!)
  check("lufs", r.levels.lufs, limits.minLufs, (v) => v >= limits.minLufs!)
  check("truePeakDbtp", r.levels.truePeakDbtp, limits.maxTruePeakDbtp, (v) => v <= limits.maxTruePeakDbtp!)
  check("durationMs", { kind: "measured", value: r.durationMs }, limits.minDurationMs, (v) => v >= limits.minDurationMs!)
  return out
}

// Limitations: the K-weighting coefficient table is fixed at 48 kHz (BS.1770-5
// fixes it there), so off-48 kHz LUFS is labelled an estimate; at 48 kHz the
// gate follows BS.1770-4 (400 ms blocks, 75 % overlap, relative gate applied
// to absolute-gate survivors only), but clips shorter than one full block
// report unknown instead of a partial-block value; true peak is a 7-tap
// hann-sinc approximation of the Annex 2 48-tap interpolator, so it is an
// estimate and verify() never passes on it; onset peak-picking uses a fixed
// median window and 50 ms refractory period, misses onsets inside the first
// 1024 samples and can false-positive on window fill-up ramps; structure
// boundaries are heuristic novelty peaks (no beat sync yet); diff aligns by a
// single explicit offset (no beat or passage search), measures deltas only on
// the shared overlapping span of the two signals, and level-matches by one
// global gain (no per-passage matching); ragged channels truncate to the
// shortest; no PCM-digest cache yet.
