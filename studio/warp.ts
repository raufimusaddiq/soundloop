// studio/warp.ts — deterministic time-stretch / pitch-shift for AudioClip warp.
// Self-contained pure TypeScript (no native helper, no network, no new dependency); results are
// bit-identical across runs and platforms. This is NOT Signalsmith Stretch: upstream headers were
// not vendored. Modes follow the Signalsmith-style contract, with a pluggable backend hook
// (setWarpBackend) so a native Signalsmith build can replace the kernels without touching callers.
//   none     passthrough
//   repitch  varispeed (windowed-sinc resample): duration and pitch move together
//   beats    onset-segmented WSOLA with unstretched attacks (transient preserving), pitch via resample
//   vocal    phase vocoder with identity phase locking; pitch shifts keep the spectral envelope
//            (cepstral envelope correction) unless formantPreserve is false
//   poly     like vocal, but all channels share one phase rotation per bin (stereo coherent)
// shortcut: whole-clip offline processing, ratio limited to 0.1..10; upgrade to streaming if clips grow huge.
import { resample } from "./sfz.ts"
import type { WarpMode } from "./types.ts"

export interface WarpRequest {
  mode: WarpMode
  /** Exact output length in frames. */
  outFrames: number
  /** Semitones (pitch change at constant duration, except repitch where duration follows). */
  pitchSt: number
  formantPreserve: boolean
}
export interface WarpBackend {
  id: string
  /** Return undefined to fall back to the built-in engine. */
  warp(pcm: Float32Array[], sampleRate: number, req: WarpRequest): Float32Array[] | undefined
}
let backend: WarpBackend | undefined
export function setWarpBackend(next: WarpBackend | undefined): void { backend = next }

export const MIN_WARP_RATIO = 0.1
export const MAX_WARP_RATIO = 10

// ---- FFT ----------------------------------------------------------------------------------

interface FftPlan { cos: Float64Array; sin: Float64Array; rev: Uint32Array }
const plans = new Map<number, FftPlan>()
function fftPlan(n: number): FftPlan {
  let p = plans.get(n)
  if (p) return p
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n)
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n) }
  const bits = Math.log2(n)
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r }
  p = { cos, sin, rev }
  plans.set(n, p)
  return p
}
/** In-place radix-2 FFT; inverse is scaled by 1/n. */
function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length, { cos, sin, rev } = fftPlan(n)
  for (let i = 0; i < n; i++) {
    const j = rev[i]!
    if (j > i) { const a = re[i]!; re[i] = re[j]!; re[j] = a; const b = im[i]!; im[i] = im[j]!; im[j] = b }
  }
  const sgn = inverse ? 1 : -1
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len
    for (let i = 0; i < n; i += len)
      for (let j = 0; j < half; j++) {
        const wr = cos[j * step]!, wi = sgn * sin[j * step]!
        const a = i + j, b = a + half
        const xr = re[b]! * wr - im[b]! * wi, xi = re[b]! * wi + im[b]! * wr
        re[b] = re[a]! - xr; im[b] = im[a]! - xi
        re[a] = re[a]! + xr; im[a] = im[a]! + xi
      }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] = re[i]! / n; im[i] = im[i]! / n }
}
const hann = (n: number): Float64Array => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n))
const TWO_PI = 2 * Math.PI
const wrap = (x: number): number => x - TWO_PI * Math.round(x / TWO_PI)

function fit(x: Float32Array, n: number): Float32Array {
  if (x.length === n) return x
  const out = new Float32Array(n)
  out.set(x.subarray(0, Math.min(n, x.length)))
  return out
}
/** Read the source at `factor` times normal speed (pitch × factor), exactly `n` frames out. */
const varispeed = (x: Float32Array, factor: number, n: number): Float32Array => fit(factor === 1 ? x : resample(x, factor, 1), n)

// ---- phase vocoder (vocal / poly) -------------------------------------------------------------

const PV_N = 4096, PV_HS = PV_N / 4

interface PhaseState { prevIn: Float64Array; out: Float64Array }
/** Laroche–Dolson identity phase locking; returns per-bin rotation (output phase − input phase) of one reference spectrum. */
function phaseRotation(re: Float64Array, im: Float64Array, st: PhaseState, ha: number, first: boolean, theta: Float64Array): void {
  const bins = PV_N / 2 + 1
  const mag = new Float64Array(bins), ph = new Float64Array(bins)
  for (let b = 0; b < bins; b++) { mag[b] = Math.hypot(re[b]!, im[b]!); ph[b] = Math.atan2(im[b]!, re[b]!) }
  if (first) {
    for (let b = 0; b < bins; b++) { st.out[b] = ph[b]!; theta[b] = 0; st.prevIn[b] = ph[b]! }
    return
  }
  const prop = new Float64Array(bins)
  for (let b = 0; b < bins; b++) {
    const omega = (TWO_PI * b) / PV_N
    const inst = omega + wrap(ph[b]! - st.prevIn[b]! - omega * ha) / ha
    prop[b] = st.out[b]! + inst * PV_HS
  }
  const peaks: number[] = []
  for (let b = 0; b < bins; b++) {
    const m = mag[b]!
    if (m <= 1e-12) continue
    let top = true
    for (let d = -2; d <= 2 && top; d++) { const o = b + d; if (d !== 0 && o >= 0 && o < bins && mag[o]! > m) top = false }
    if (top) peaks.push(b)
  }
  if (!peaks.length) st.out.set(prop)
  else {
    let lo = 0
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i]!, hi = i + 1 < peaks.length ? (p + peaks[i + 1]!) >> 1 : bins - 1
      for (let b = lo; b <= hi; b++) st.out[b] = prop[p]! + (ph[b]! - ph[p]!)
      lo = hi + 1
    }
  }
  for (let b = 0; b < bins; b++) { theta[b] = st.out[b]! - ph[b]!; st.prevIn[b] = ph[b]! }
}

/** Time-stretch to exactly `outLen` frames at constant pitch. `coherent` shares one phase rotation across channels. */
function pvStretch(chs: Float32Array[], outLen: number, coherent: boolean): Float32Array[] {
  const inLen = chs[0]!.length, nc = chs.length, bins = PV_N / 2 + 1
  const ratio = outLen / inLen
  const w = hann(PV_N)
  const frames = Math.ceil(outLen / PV_HS) + 2
  const acc = chs.map(() => new Float64Array(outLen + PV_N))
  const norm = new Float64Array(outLen + PV_N)
  const groups = coherent ? 1 : nc
  const states: PhaseState[] = Array.from({ length: groups }, () => ({ prevIn: new Float64Array(bins), out: new Float64Array(bins) }))
  const re = chs.map(() => new Float64Array(PV_N)), im = chs.map(() => new Float64Array(PV_N))
  const mre = new Float64Array(PV_N), mim = new Float64Array(PV_N)
  const theta = Array.from({ length: groups }, () => new Float64Array(bins))
  let prevCenter = 0
  for (let k = 0; k < frames; k++) {
    const center = Math.round(k / ratio * PV_HS), start = center - PV_N / 2
    const ha = Math.max(1, center - prevCenter)
    for (let c = 0; c < nc; c++) {
      const x = chs[c]!, r = re[c]!, m = im[c]!
      for (let i = 0; i < PV_N; i++) { const s = start + i; r[i] = s >= 0 && s < inLen ? x[s]! * w[i]! : 0; m[i] = 0 }
      fft(r, m)
    }
    for (let g = 0; g < groups; g++) {
      if (coherent) { mre.fill(0); mim.fill(0); for (let c = 0; c < nc; c++) for (let b = 0; b < bins; b++) { mre[b] += re[c]![b]!; mim[b] += im[c]![b]! } }
      phaseRotation(coherent ? mre : re[g]!, coherent ? mim : im[g]!, states[g]!, ha, k === 0, theta[g]!)
    }
    for (let c = 0; c < nc; c++) {
      const r = re[c]!, m = im[c]!, th = theta[coherent ? 0 : c]!
      for (let b = 0; b < bins; b++) {
        const cs = Math.cos(th[b]!), sn = Math.sin(th[b]!)
        const a = r[b]! * cs - m[b]! * sn, d = r[b]! * sn + m[b]! * cs
        r[b] = a; m[b] = d
        if (b > 0 && b < PV_N / 2) { r[PV_N - b] = a; m[PV_N - b] = -d }
      }
      m[0] = 0; m[PV_N / 2] = 0
      fft(r, m, true)
      const o = acc[c]!, base = k * PV_HS
      for (let i = 0; i < PV_N; i++) if (base + i < o.length) o[base + i] += r[i]! * w[i]!
    }
    for (let i = 0; i < PV_N; i++) if (k * PV_HS + i < norm.length) norm[k * PV_HS + i] += w[i]! * w[i]!
    prevCenter = center
  }
  return acc.map((o) => {
    const out = new Float32Array(outLen)
    for (let j = 0; j < outLen; j++) out[j] = o[j + PV_N / 2]! / Math.max(norm[j + PV_N / 2]!, 1e-3)
    return out
  })
}

// ---- formant (spectral envelope) correction -----------------------------------------------------

const FC_N = 2048, FC_H = FC_N / 4
/** Cepstrally smoothed magnitude envelope of a magnitude spectrum (bins 0..N/2), lifter in samples. */
function envelope(mag: Float64Array, lifter: number, re: Float64Array, im: Float64Array, out: Float64Array): void {
  const n = FC_N, half = n / 2
  let peak = 0
  for (let b = 0; b <= half; b++) peak = Math.max(peak, mag[b]!)
  const floor = peak * 1e-5 + 1e-12
  for (let b = 0; b <= half; b++) { re[b] = Math.log(mag[b]! + floor); im[b] = 0 }
  for (let b = 1; b < half; b++) { re[n - b] = re[b]!; im[n - b] = 0 }
  fft(re, im, true)
  for (let i = lifter + 1; i <= n - lifter - 1; i++) { re[i] = 0; im[i] = 0 }
  fft(re, im)
  for (let b = 0; b <= half; b++) out[b] = Math.exp(re[b]!)
}
function spectrumMag(chs: Float32Array[], start: number, w: Float64Array, coherent: boolean, sink: Float64Array[]): void {
  const half = FC_N / 2
  const re = new Float64Array(FC_N), im = new Float64Array(FC_N)
  for (let c = 0; c < chs.length; c++) {
    const x = chs[c]!
    for (let i = 0; i < FC_N; i++) { const s = start + i; re[i] = s >= 0 && s < x.length ? x[s]! * w[i]! : 0; im[i] = 0 }
    fft(re, im)
    const m = sink[coherent ? 0 : c]!
    for (let b = 0; b <= half; b++) {
      const p = re[b]! * re[b]! + im[b]! * im[b]!
      m[b] = coherent ? (c === 0 ? p : m[b]! + p) : Math.sqrt(p)
    }
  }
  if (coherent) for (let b = 0; b <= half; b++) sink[0]![b] = Math.sqrt(sink[0]![b]! / chs.length)
}
/** Re-impose the pre-shift spectral envelope `ref` (time axis scaled by `f`) on the pitch-shifted `shifted`. */
function formantCorrect(shifted: Float32Array[], ref: Float32Array[], f: number, sr: number, coherent: boolean): Float32Array[] {
  const n = shifted[0]!.length, nc = shifted.length, half = FC_N / 2
  const w = hann(FC_N), lifter = Math.max(8, Math.round(sr / 1000))
  const acc = shifted.map(() => new Float64Array(n + FC_N))
  const norm = new Float64Array(n + FC_N)
  const groups = coherent ? 1 : nc
  const magY = Array.from({ length: groups }, () => new Float64Array(half + 1))
  const magS = Array.from({ length: groups }, () => new Float64Array(half + 1))
  const envY = new Float64Array(half + 1), envS = new Float64Array(half + 1)
  const gain = Array.from({ length: groups }, () => new Float64Array(half + 1))
  const re = new Float64Array(FC_N), im = new Float64Array(FC_N), er = new Float64Array(FC_N), ei = new Float64Array(FC_N)
  const frames = Math.ceil(n / FC_H) + 2
  for (let k = 0; k < frames; k++) {
    const center = k * FC_H, start = center - FC_N / 2
    spectrumMag(shifted, start, w, coherent, magY)
    spectrumMag(ref, Math.round(center * f) - FC_N / 2, w, coherent, magS)
    for (let g = 0; g < groups; g++) {
      let loud = 0
      for (let b = 0; b <= half; b++) loud = Math.max(loud, magY[g]![b]!)
      if (loud < 1e-9) { gain[g]!.fill(1); continue }
      envelope(magY[g]!, lifter, er, ei, envY)
      envelope(magS[g]!, lifter, er, ei, envS)
      let before = 0, after = 0
      for (let b = 0; b <= half; b++) {
        const gb = Math.min(8, Math.max(1 / 8, envS[b]! / envY[b]!))
        gain[g]![b] = gb
        before += magY[g]![b]! ** 2; after += (gb * magY[g]![b]!) ** 2
      }
      // keep the frame level: reshaping the envelope must not turn a peaky (e.g. sinusoidal) frame loud or quiet
      const level = after > 0 ? Math.sqrt(before / after) : 1
      for (let b = 0; b <= half; b++) gain[g]![b] = gain[g]![b]! * level
    }
    for (let c = 0; c < nc; c++) {
      const x = shifted[c]!, gn = gain[coherent ? 0 : c]!
      for (let i = 0; i < FC_N; i++) { const s = start + i; re[i] = s >= 0 && s < n ? x[s]! * w[i]! : 0; im[i] = 0 }
      fft(re, im)
      for (let b = 0; b <= half; b++) {
        re[b] = re[b]! * gn[b]!; im[b] = im[b]! * gn[b]!
        if (b > 0 && b < half) { re[FC_N - b] = re[b]!; im[FC_N - b] = -im[b]! }
      }
      im[0] = 0; im[half] = 0
      fft(re, im, true)
      const o = acc[c]! // buffers are offset by FC_N/2: output sample start+i lives at index center+i
      for (let i = 0; i < FC_N; i++) if (center + i < o.length) o[center + i] += re[i]! * w[i]!
    }
    for (let i = 0; i < FC_N; i++) if (center + i < norm.length) norm[center + i] += w[i]! * w[i]!
  }
  return acc.map((o) => {
    const out = new Float32Array(n)
    for (let j = 0; j < n; j++) out[j] = o[j + FC_N / 2]! / Math.max(norm[j + FC_N / 2]!, 1e-3)
    return out
  })
}

// ---- WSOLA with onset segmentation (beats) ------------------------------------------------------

const WS_N = 1024, WS_HS = WS_N / 2, WS_TOL = 256, WS_D = 4

/** WSOLA stretch of one segment to exactly `outLen`; the first Hs frames are copied unmodified (attack kept). */
function wsola(chs: Float32Array[], outLen: number): Float32Array[] {
  const inLen = chs[0]!.length, nc = chs.length, ratio = outLen / inLen
  const guide = new Float32Array(inLen)
  for (const x of chs) for (let i = 0; i < inLen; i++) guide[i]! += x[i]! / nc
  const dec = new Float32Array(Math.ceil(inLen / WS_D))
  for (let i = 0; i < dec.length; i++) { let s = 0; for (let d = 0; d < WS_D; d++) s += guide[i * WS_D + d] ?? 0; dec[i] = s / WS_D }
  const w = hann(WS_N), first = Float64Array.from(w, (v, i) => (i < WS_HS ? 1 : v))
  const acc = chs.map(() => new Float64Array(outLen + WS_N)), norm = new Float64Array(outLen + WS_N)
  const corr = (a: number, b: number, len: number, stride: number, src: Float32Array): number => {
    let ab = 0, aa = 0, bb = 0
    for (let i = 0; i < len; i += stride) { const x = src[a + i] ?? 0, y = src[b + i] ?? 0; ab += x * y; aa += x * x; bb += y * y }
    return ab / Math.sqrt(aa * bb + 1e-12)
  }
  let prev = 0
  for (let k = 0; k * WS_HS < outLen; k++) {
    let q = 0
    if (k > 0) {
      const nominal = Math.round(k * WS_HS / ratio), target = prev + WS_HS
      const lo = Math.max(0, nominal - WS_TOL), hi = Math.min(inLen - 1, nominal + WS_TOL)
      if (lo >= hi) q = Math.min(Math.max(0, nominal), Math.max(0, inLen - 1))
      else {
        let best = -Infinity, bq = lo
        for (let c = Math.ceil(lo / WS_D); c * WS_D <= hi; c++) {
          const s = corr(c, Math.floor(target / WS_D), WS_N / WS_D, 1, dec)
          if (s > best) { best = s; bq = c * WS_D }
        }
        best = -Infinity
        for (let c = Math.max(lo, bq - WS_D + 1); c <= Math.min(hi, bq + WS_D - 1); c++) {
          const s = corr(c, target, WS_N, 2, guide)
          if (s > best) { best = s; q = c }
        }
      }
    }
    const win = k === 0 ? first : w, base = k * WS_HS
    for (let c = 0; c < nc; c++) {
      const x = chs[c]!, o = acc[c]!
      for (let i = 0; i < WS_N && base + i < o.length; i++) o[base + i] += (x[q + i] ?? 0) * win[i]!
    }
    for (let i = 0; i < WS_N && base + i < norm.length; i++) norm[base + i] += win[i]!
    prev = q
  }
  return acc.map((o) => Float32Array.from({ length: outLen }, (_, j) => (norm[j]! > 1e-9 ? o[j]! / norm[j]! : 0)))
}

/** Onset frames (ascending, excluding 0) from a first-difference energy flux; deterministic. */
export function detectOnsets(chs: Float32Array[], sr: number): number[] {
  const hop = 256, len = chs[0]!.length, blocks = Math.floor(len / hop)
  const e = new Float64Array(blocks)
  for (let b = 0; b < blocks; b++) {
    let s = 0
    for (const x of chs) for (let i = b * hop; i < (b + 1) * hop; i++) { const d = x[i]! - (i > 0 ? x[i - 1]! : 0); s += d * d }
    e[b] = s / (hop * chs.length)
  }
  const out: number[] = []
  const minGap = Math.round(0.08 * sr)
  for (let b = 8; b < blocks; b++) {
    let mean = 0
    for (let i = b - 8; i < b; i++) mean += e[i]! / 8
    if (e[b]! > 4 * mean + 1e-7 && e[b]! > e[b - 1]! && (out.length === 0 || b * hop - out[out.length - 1]! >= minGap)) out.push(b * hop)
  }
  return out
}

function beatsStretch(chs: Float32Array[], outLen: number, sr: number): Float32Array[] {
  const inLen = chs[0]!.length, ratio = outLen / inLen
  const cuts = [0, ...detectOnsets(chs, sr).filter((o) => inLen - o >= 2 * WS_N), inLen]
  const out = chs.map(() => new Float32Array(outLen))
  const ramp = 24
  for (let s = 0; s + 1 < cuts.length; s++) {
    const a = cuts[s]!, b = cuts[s + 1]!, oa = s === 0 ? 0 : Math.round(a * ratio), ob = s + 2 === cuts.length ? outLen : Math.round(b * ratio)
    const need = ob - oa
    if (need <= 0) continue
    const seg = chs.map((x) => x.subarray(a, b))
    const done = b - a >= 2 * WS_N && need >= 2 * WS_N ? wsola(seg, need)
      : seg.map((x) => fit(resample(x, (b - a) / need, 1), need).slice()) // short pieces: plain varispeed
    done.forEach((d, c) => {
      if (s > 0) for (let i = 0; i < Math.min(ramp, need); i++) d[i] = d[i]! * (i / ramp)
      if (s + 2 < cuts.length) for (let i = 0; i < Math.min(ramp, need); i++) d[need - 1 - i] = d[need - 1 - i]! * (i / ramp)
      out[c]!.set(d, oa)
    })
  }
  return out
}

// ---- entry points -----------------------------------------------------------------------------------

/** Warp interleaved-free planar PCM to exactly `req.outFrames` frames. Inputs are never mutated. */
export function warp(pcm: Float32Array[], sr: number, req: WarpRequest): Float32Array[] {
  const inLen = pcm[0]!.length, { mode, outFrames, pitchSt } = req
  if (!Number.isInteger(outFrames) || outFrames < 0) throw Error(`warp outFrames must be a non-negative integer, got ${String(outFrames)}`)
  if (outFrames === 0 || inLen === 0) return pcm.map(() => new Float32Array(outFrames))
  const ratio = outFrames / inLen
  if (mode !== "none" && (ratio < MIN_WARP_RATIO || ratio > MAX_WARP_RATIO))
    throw Error(`warp ratio ${ratio.toFixed(3)} outside ${MIN_WARP_RATIO}..${MAX_WARP_RATIO}`)
  const hooked = backend?.warp(pcm, sr, req)
  if (hooked) return hooked
  if (mode === "none") return pcm.map((x) => fit(x.slice(0, outFrames), outFrames))
  if (mode === "repitch") return pcm.map((x) => varispeed(x, inLen / outFrames, outFrames))
  const f = 2 ** (pitchSt / 12)
  if (f === 1 && outFrames === inLen) return pcm.map((x) => x.slice())
  const mid = Math.round(outFrames * f)
  const stretched = mode === "beats" ? beatsStretch(pcm, mid, sr) : pvStretch(pcm, mid, mode === "poly")
  if (f === 1) return stretched
  const shifted = stretched.map((x) => varispeed(x, f, outFrames))
  return mode !== "beats" && req.formantPreserve ? formantCorrect(shifted, stretched, f, sr, mode === "poly") : shifted
}

// Immutable content-addressed cache: callers must treat returned arrays as read-only.
const CACHE_BYTES = 256 * 1024 * 1024
const cache = new Map<string, Float32Array[]>()
let cacheBytes = 0
export const warpCache = {
  get size(): number { return cache.size },
  get bytes(): number { return cacheBytes },
  clear(): void { cache.clear(); cacheBytes = 0 },
}
/** Cache key: (assetDigest, mode, ratio, pitchSt, formantPreserve, sampleRate) plus the trimmed source range and backend id. */
export function warpKey(digest: string, range: readonly [number, number], sr: number, req: WarpRequest): string {
  const formant = req.mode === "vocal" || req.mode === "poly" ? req.formantPreserve && req.pitchSt !== 0 : false
  const pitch = req.mode === "none" ? 0 : req.pitchSt
  return JSON.stringify([digest, req.mode, `${req.outFrames}/${range[1] - range[0]}`, pitch, formant, sr, range, backend?.id ?? "builtin"])
}
export function warpCached(digest: string, range: readonly [number, number], pcm: Float32Array[], sr: number, req: WarpRequest): Float32Array[] {
  const key = warpKey(digest, range, sr, req)
  const hit = cache.get(key)
  if (hit) { cache.delete(key); cache.set(key, hit); return hit }
  const out = warp(pcm, sr, req)
  const size = out.reduce((n, x) => n + x.byteLength, 0)
  if (size <= CACHE_BYTES) {
    for (const [old, v] of cache) { if (cacheBytes + size <= CACHE_BYTES) break; cache.delete(old); cacheBytes -= v.reduce((n, x) => n + x.byteLength, 0) }
    cache.set(key, out); cacheBytes += size
  }
  return out
}
