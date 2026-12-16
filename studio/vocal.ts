// Deterministic CPU-only vocal analysis: YIN pitch contour, sibilance index and
// vocal-to-bed intelligibility (ERB directional masking). Relative cues on a
// supplied vocal stem; not a singer model and not calibrated perceived clarity.
import { EarBank, Masker } from "./hearing.ts"
import { vocalFindings, type Finding } from "./findings.ts"
import { magnitudes } from "./perception.ts"
import { disclose, RULES, rulesFor, triggers } from "./rules.ts"

const r1 = (x: number) => +x.toFixed(1)
const r2 = (x: number) => +x.toFixed(2)
const db = (p: number, floor = -120) => p > 0 ? Math.max(floor, 10 * Math.log10(p)) : floor
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN }
const mono = (ch: Float32Array[]) => {
  const n = Math.min(...ch.map(c => c.length)), out = new Float32Array(n)
  for (const c of ch) for (let i = 0; i < n; i++) out[i] += c[i] / ch.length
  return out
}
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
const cents = (hz: number) => 1200 * Math.log2(hz / 440)

export interface VocalOptions {
  /** Sibilance frames above this 4-10 kHz / voiced-body index (dB) are events. Default: rule vocal.sibilance (-6). */
  sibilanceThresholdDb?: number
}

// YIN (de Cheveigne & Kawahara 2002) on a decimated mono signal. Returns null when unvoiced.
function yin(x: Float32Array, at: number, win: number, tauMin: number, tauMax: number) {
  const d = new Float64Array(tauMax + 2)
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let s = 0
    for (let j = 0; j < win; j++) { const e = x[at + j] - x[at + j + tau]; s += e * e }
    d[tau] = s
  }
  const c = new Float64Array(tauMax + 2)
  let run = 0
  c[0] = 1
  for (let tau = 1; tau <= tauMax + 1; tau++) { run += d[tau]; c[tau] = run > 0 ? d[tau] * tau / run : 1 }
  let tau = -1
  for (let t = tauMin; t <= tauMax; t++) if (c[t] < 0.15) { while (t + 1 <= tauMax && c[t + 1] < c[t]) t++; tau = t; break }
  if (tau < 0) {
    tau = tauMin
    for (let t = tauMin; t <= tauMax; t++) if (c[t] < c[tau]) tau = t
    if (c[tau] > 0.2) return null
  }
  const a = c[tau - 1], b = c[tau], e = c[tau + 1]
  const shift = tau > 1 ? (a - e) / (2 * (a - 2 * b + e) || Infinity) : 0
  return { tau: tau + (Number.isFinite(shift) ? shift : 0), clarity: 1 - b }
}

function pitch(sig: Float32Array, sr: number) {
  const f = Math.max(1, Math.floor(sr / 16000)), n = Math.floor(sig.length / f), rate = sr / f
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < f; k++) s += sig[i * f + k]; x[i] = s / f }
  const tauMin = Math.floor(rate / 1100), tauMax = Math.ceil(rate / 75), win = Math.round(rate * 0.04)
  const hop = Math.max(Math.round(rate * 0.01), Math.ceil((n - win - tauMax) / 4000))
  const frames: { f0: number | null; active: boolean }[] = []
  for (let at = 0; at + win + tauMax + 1 < n; at += hop) {
    let e = 0
    for (let j = 0; j < win; j++) e += x[at + j] ** 2
    const active = Math.sqrt(e / win) > 0.0018 // -55 dBFS
    const y = active ? yin(x, at, win, tauMin, tauMax) : null
    frames.push({ f0: y ? rate / y.tau : null, active })
  }
  return { frames, hopMs: hop * 1000 / rate }
}

/** Boxcar moving average with edge truncation. */
const smooth = (v: number[], len: number) => v.map((_, i) => {
  const lo = Math.max(0, i - (len >> 1)), hi = Math.min(v.length, i + (len >> 1) + 1)
  let s = 0
  for (let k = lo; k < hi; k++) s += v[k]
  return s / (hi - lo)
})

function pitchReport(sig: Float32Array, sr: number) {
  const { frames, hopMs } = pitch(sig, sr)
  const active = frames.filter(f => f.active).length, voiced = frames.filter(f => f.f0 !== null)
  const perSec = 1000 / hopMs
  // Voiced runs of >= 0.3 s (a single unvoiced frame bridges a run).
  const runs: number[][] = []
  let cur: number[] = [], gap = 0
  for (const f of frames) {
    if (f.f0 !== null) { cur.push(cents(f.f0)); gap = 0 }
    else if (cur.length && ++gap > 1) { if (cur.length >= 0.3 * perSec) runs.push(cur); cur = []; gap = 0 }
  }
  if (cur.length >= 0.3 * perSec) runs.push(cur)
  const win = Math.round(0.5 * perSec) | 1
  const stability: number[] = [], drift: number[] = [], vib: { rate: number; depth: number }[] = [], off: number[] = []
  for (const run of runs) {
    const base = smooth(run, win), mean = base.reduce((a, b) => a + b, 0) / base.length
    stability.push(Math.sqrt(base.reduce((a, b) => a + (b - mean) ** 2, 0) / base.length))
    const t = base.map((_, i) => i / perSec), mt = t.reduce((a, b) => a + b, 0) / t.length
    const stt = t.reduce((a, b) => a + (b - mt) ** 2, 0)
    drift.push(Math.abs(stt ? t.reduce((a, b, i) => a + (b - mt) * (base[i] - mean), 0) / stt : 0))
    for (const c of base) off.push(Math.abs((((c % 100) + 100) % 100 + 50) % 100 - 50))
    const trim = Math.round(0.1 * perSec), core = run.slice(trim, run.length - trim).map((c, i) => c - base[i + trim])
    if (core.length < 0.5 * perSec) continue
    const energy = core.reduce((a, b) => a + b * b, 0)
    const lo = Math.max(2, Math.floor(perSec / 9)), hi = Math.min(core.length - 2, Math.ceil(perSec / 3))
    const r = (lag: number) => core.reduce((a, b, i) => i + lag < core.length ? a + b * core[i + lag] : a, 0) / energy
    let best = lo
    for (let lag = lo; lag <= hi; lag++) if (r(lag) > r(best)) best = lag
    const rb = r(best), a = r(best - 1), c = r(best + 1)
    const shift = best > lo && best < hi ? (a - c) / (2 * (a - 2 * rb + c) || Infinity) : 0
    const depth = Math.SQRT2 * Math.sqrt(energy / core.length)
    if (rb >= 0.5 && depth >= 15) vib.push({ rate: perSec / (best + (Number.isFinite(shift) ? shift : 0)), depth })
  }
  const hz = voiced.map(f => f.f0!)
  const med = median(hz), midi = 69 + 12 * Math.log2(med / 440)
  return { voicedRatio: active ? r2(voiced.length / active) : null, activeFrames: active, voicedFrames: voiced.length,
    frameMs: r1(hopMs),
    medianF0Hz: hz.length ? r2(med) : null,
    medianNote: hz.length ? { midi: Math.round(midi), name: `${NAMES[((Math.round(midi) % 12) + 12) % 12]}${Math.floor(Math.round(midi) / 12) - 1}`,
      centsFromGrid: Math.round((midi - Math.round(midi)) * 100) } : null,
    rangeHz: hz.length ? [r1(median(hz.filter(h => h <= med))), r1(median(hz.filter(h => h >= med)))] : null,
    stabilityCents: stability.length ? r1(median(stability)) : null,
    driftCentsPerSecond: drift.length ? r1(median(drift)) : null,
    intonationOffsetCents: off.length ? r1(off.reduce((a, b) => a + b, 0) / off.length) : null,
    vibrato: { detected: vib.length > 0, runs: vib.length, rateHz: vib.length ? r2(median(vib.map(v => v.rate))) : null,
      depthCents: vib.length ? r1(median(vib.map(v => v.depth))) : null } }
}

function sibilance(sig: Float32Array, sr: number, thresholdDb: number) {
  const win = 2048, hop = 512, bin = sr / win
  const band = (lo: number, hi: number) => [Math.max(1, Math.ceil(lo / bin)), Math.min(win / 2, Math.floor(Math.min(hi, sr / 2) / bin))]
  const [b0, b1] = band(200, 2000), [s0, s1] = band(4000, 10000)
  const rows: { atMs: number; body: number; sib: number; centroid: number; peakHz: number; sibDbfs: number }[] = []
  for (let start = 0; start + win <= sig.length; start += hop) {
    const m = magnitudes([sig], start, win)
    let rms = 0
    for (let i = 0; i < win; i++) rms += sig[start + i] ** 2
    if (Math.sqrt(rms / win) < 0.001) continue // below -60 dBFS
    let body = 0, sib = 0, wf = 0, peak = s0
    for (let k = b0; k <= b1; k++) body += m[k] ** 2
    for (let k = s0; k <= s1; k++) { sib += m[k] ** 2; wf += m[k] ** 2 * k; if (m[k] > m[peak]) peak = k }
    rows.push({ atMs: Math.round((start + win / 2) * 1000 / sr), body, sib, centroid: sib ? wf / sib * bin : 0,
      peakHz: peak * bin, sibDbfs: db(2 * sib / (0.375 * win * win)) })
  }
  // Voiced body reference: median body power of frames carrying real body energy.
  const bodies = rows.map(r => r.body).filter(b => b > 0)
  const refBody = median(bodies.filter(b => b >= median(bodies) * 0.1))
  const index = rows.map(r => refBody > 0 && r.sib > 0 ? r2(db(r.sib / refBody)) : -100)
  const events: { atMs: number; durationMs: number; indexDb: number; peakHz: number; bandDbfs: number; centroidHz: number }[] = []
  let open: (typeof events)[number] | null = null
  rows.forEach((r, i) => {
    if (index[i] > thresholdDb) {
      if (open && r.atMs - open.atMs - open.durationMs <= 2 * hop * 1000 / sr) {
        open.durationMs = r.atMs - open.atMs + Math.round(hop * 1000 / sr)
        if (index[i] > open.indexDb) Object.assign(open, { indexDb: index[i], peakHz: Math.round(r.peakHz), bandDbfs: r1(r.sibDbfs), centroidHz: Math.round(r.centroid) })
      } else events.push(open = { atMs: r.atMs, durationMs: Math.round(hop * 1000 / sr), indexDb: index[i], peakHz: Math.round(r.peakHz),
        bandDbfs: r1(r.sibDbfs), centroidHz: Math.round(r.centroid) })
    }
  })
  events.sort((a, b) => b.indexDb - a.indexDb)
  const peak = events[0]
  return { thresholdDb, peakIndexDb: index.length ? Math.max(...index) : null, p95IndexDb: index.length ? [...index].sort((a, b) => a - b)[Math.floor(index.length * 0.95)] : null,
    eventCount: events.length, events: events.slice(0, 8),
    suggestion: peak ? { device: "stock.deesser", params: { mode: "split", freqHz: Math.max(3000, Math.min(12000, Math.round(peak.centroidHz / 100) * 100)),
      bandwidthQ: 2, thresholdDb: Math.round(peak.bandDbfs - 6), ratio: 4,
      maxReductionDb: Math.max(3, Math.min(18, Math.round(peak.indexDb + 8))) },
      note: "Starting point: the harshest event's 4-10 kHz level minus 6 dB; reduction brings its index to about -8 dB. Check with listen mode." } : null,
    method: "Per-frame 4-10 kHz power over the median power of voiced 200-2000 Hz body frames (Hann 2048, hop 512). Events: consecutive frames above the threshold." }
}

function intelligibility(vocal: Float32Array, bed: Float32Array, sr: number) {
  const win = 2048, hop = win / 2, n = Math.min(vocal.length, bed.length)
  const bank = new EarBank(sr, win), masker = new Masker(bank, hop * 1000 / sr)
  const zone = bank.centers.map((c, i) => c >= 1000 && c <= 5000 ? i : -1).filter(i => i >= 0)
  const acc = zone.map(() => ({ vocal: 0, bed: 0, masked: 0 }))
  const power = (x: Float32Array, start: number) => {
    const m = magnitudes([x], start, win)
    let total = 0
    for (let k = 0; k < m.length; k++) { m[k] *= m[k]; total += m[k] }
    return total > 1e-6 * win * win * 0.375 / 4 ? m : null // vocal/bed tails below ~ -66 dBFS are skipped
  }
  for (let start = -hop; start < n; start += hop) {
    const b = power(bed, start), v = power(vocal, start)
    const heard = masker.advance(b)
    if (!v) continue
    const target = bank.excitation(v), bedExc = heard.target
    zone.forEach((band, z) => {
      acc[z].vocal += target[band]; acc[z].bed += bedExc?.[band] ?? 0
      if (target[band] <= heard.threshold[band]) acc[z].masked += target[band]
    })
  }
  const vocalTotal = acc.reduce((a, b) => a + b.vocal, 0), bedTotal = acc.reduce((a, b) => a + b.bed, 0)
  const maskedTotal = acc.reduce((a, b) => a + b.masked, 0)
  const flagged = zone.map((band, z) => ({ band, z, share: acc[z].vocal ? acc[z].masked / acc[z].vocal : 0 }))
    .filter(x => triggers(RULES["vocal.maskedBand"], x.share) && acc[x.z].vocal >= vocalTotal * 0.03)
  const clusters: { fromHz: number; toHz: number; centerHz: number; maskedShare: number; bedMinusVocalDb: number; suggestedBedCutDb: number }[] = []
  let lastBand = -9
  for (const x of flagged) {
    const last = clusters.at(-1), hz = bank.centers[x.band]
    const bandAcc = acc[x.z]
    const adjacent = x.band - lastBand <= 1
    lastBand = x.band
    if (last && adjacent) {
      last.toHz = Math.round(hz); last.maskedShare = r2(Math.max(last.maskedShare, x.share))
      last.bedMinusVocalDb = r1(Math.max(last.bedMinusVocalDb, db(bandAcc.bed / bandAcc.vocal)))
    } else clusters.push({ fromHz: Math.round(hz), toHz: Math.round(hz), centerHz: 0, maskedShare: r2(x.share),
      bedMinusVocalDb: r1(db(bandAcc.bed / bandAcc.vocal)), suggestedBedCutDb: 0 })
  }
  for (const c of clusters) {
    c.centerHz = Math.round(Math.sqrt(c.fromHz * c.toHz))
    c.suggestedBedCutDb = -Math.max(2, Math.min(8, Math.round((c.bedMinusVocalDb + 3) * 2) / 2))
  }
  return { zoneHz: [1000, 5000], vocalToBedDb: vocalTotal && bedTotal ? r1(db(vocalTotal / bedTotal)) : null,
    maskedShare: vocalTotal ? r2(maskedTotal / vocalTotal) : null,
    maskedBands: clusters.sort((a, b) => b.maskedShare - a.maskedShare),
    carve: clusters.map(c => ({ target: "bed", type: "dynamic-eq bell", centerHz: c.centerHz, fromHz: c.fromHz, toHz: c.toHz,
      gainDb: c.suggestedBedCutDb, keyedBy: "vocal" })),
    method: "Vocal power below the ERB-band masking threshold of the bed (-6 dB at the masker, -10 dB/ERB upward, -20 downward, 12 dB/50 ms trace) inside 1-5 kHz. Same model as masking; relative estimate, not measured intelligibility." }
}

function measureVocal(vocal: Float32Array[], bed: Float32Array[] | undefined, sr: number, opts: VocalOptions) {
  if (!vocal.length || !vocal[0].length || !(sr > 0)) throw Error("Expected nonempty vocal audio")
  const v = mono(vocal)
  const result = { kind: "estimate" as const, sampleRate: sr, durationMs: Math.round(v.length * 1000 / sr),
    pitch: pitchReport(v, sr), sibilance: sibilance(v, sr, opts.sibilanceThresholdDb ?? RULES["vocal.sibilance"].threshold),
    intelligibility: bed?.length && bed[0].length ? intelligibility(v, mono(bed), sr) : null }
  return result
}

export type VocalAnalysis = ReturnType<typeof measureVocal>

export function analyzeVocal(vocal: Float32Array[], bed: Float32Array[] | undefined, sr: number, opts: VocalOptions = {}):
  VocalAnalysis & { findings: Finding[]; rules: ReturnType<typeof disclose> } {
  const result = measureVocal(vocal, bed, sr, opts)
  return { ...result, findings: vocalFindings(result), rules: disclose(rulesFor("vocal")) }
}
