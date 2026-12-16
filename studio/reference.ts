// Reference-track matching: tonal balance (28 ISO 1/3-octave bands, level
// normalized), PLR/LRA, per-band stereo width and loudness arc. Reuses the
// shared FFT (`magnitudes`), BS.1770 loudness (`lufsOf`), BandMeter and ERB
// `hearing`; adds only the band integration. Relative cues, not a target curve.
import { hearing } from "./hearing.ts"
import { referenceFindings, type Finding } from "./findings.ts"
import { inspect, lufsOf, magnitudes } from "./perception.ts"
import { disclose, RULES, rulesFor, triggers } from "./rules.ts"
import { BandMeter } from "./spectral.ts"

const r2 = (x: number) => +x.toFixed(2)
const db = (p: number, floor = -120) => p > 0 ? Math.max(floor, 10 * Math.log10(p)) : floor

/** 28 ISO 1/3-octave centers: 31.5 Hz .. 16 kHz (exact base-2: 1 kHz * 2^(n/3)). */
const THIRDS = Array.from({ length: 28 }, (_, i) => {
  const hz = 1000 * 2 ** ((i - 15) / 3)
  return { centerHz: r2(hz), loHz: hz * 2 ** (-1 / 6), hiHz: hz * 2 ** (1 / 6) }
})
export const STEREO_ZONES = [
  { name: "sub", loHz: 20, hiHz: 120 }, { name: "lowMid", loHz: 120, hiHz: 500 },
  { name: "presence", loHz: 500, hiHz: 4000 }, { name: "air", loHz: 4000, hiHz: 16000 },
] as const

export interface ReferenceOptions {
  sampleRate: number
  /** Mix sections (fingerprint) used to label the loudest/quietest arc positions. */
  sections?: { fromMs: number; toMs: number; lufs: number | null; role?: string }[]
  summaryOnly?: boolean
}

const stereo = (ch: Float32Array[]) => ch.length === 1 ? [ch[0], ch[0]] : ch.slice(0, 2)
const frameStarts = (n: number, win: number, max: number) => {
  const count = Math.max(1, Math.min(max, Math.ceil(n / (win / 2))))
  return Array.from({ length: count }, (_, i) => count === 1 ? Math.min(0, n - win) : Math.round(i * (n - win) / (count - 1)))
}

// Long-term average power per 1/3-octave band. Bins are split fractionally
// across band edges so 2-bin low bands stay smooth. Returns dB relative to total.
function thirdOctaves(ch: Float32Array[], sr: number): (number | null)[] {
  const win = sr >= 32000 ? 16384 : 8192, bin = sr / win
  const avg = new Float64Array(win / 2 + 1)
  for (const start of frameStarts(ch[0].length, win, 240)) {
    const m = magnitudes(ch, start, win)
    for (let k = 0; k < m.length; k++) avg[k] += m[k] * m[k]
  }
  const power = THIRDS.map(({ loHz, hiHz }) => {
    if (hiHz > sr / 2) return 0
    let sum = 0
    for (let k = Math.max(1, Math.floor(loHz / bin)); k <= Math.ceil(hiHz / bin) && k < avg.length; k++)
      sum += avg[k] * Math.max(0, Math.min(hiHz, (k + 0.5) * bin) - Math.max(loHz, (k - 0.5) * bin)) / bin
    return sum
  })
  const total = power.reduce((a, b) => a + b, 0)
  return power.map(p => p > total * 1e-9 ? r2(db(p / total)) : null)
}

// Band correlation = Re(L·R*) / sqrt(PL·PR) with Re(L·R*) = PM - PS; width = S/M dB.
function stereoZones(ch: Float32Array[], sr: number) {
  const [l, r] = stereo(ch)
  const mid = l.map((x, i) => (x + r[i]) / 2), side = l.map((x, i) => (x - r[i]) / 2)
  const win = sr >= 32000 ? 8192 : 4096, bin = sr / win
  const acc = STEREO_ZONES.map(() => ({ m: 0, s: 0, l: 0, r: 0 }))
  for (const start of frameStarts(l.length, win, 96)) {
    const [pm, ps, pl, pr] = [mid, side, l, r].map(c => magnitudes([c], start, win))
    STEREO_ZONES.forEach(({ loHz, hiHz }, z) => {
      for (let k = Math.max(1, Math.ceil(loHz / bin)); k * bin < hiHz && k < pm.length; k++) {
        acc[z].m += pm[k] ** 2; acc[z].s += ps[k] ** 2; acc[z].l += pl[k] ** 2; acc[z].r += pr[k] ** 2
      }
    })
  }
  return STEREO_ZONES.map(({ name, loHz, hiHz }, z) => {
    const a = acc[z], energy = a.l + a.r
    return { name, loHz, hiHz,
      correlation: energy > 0 ? r2(Math.max(-1, Math.min(1, (a.m - a.s) / Math.sqrt(a.l * a.r || 1)))) : null,
      sideToMidDb: energy > 0 ? r2(db(a.s / a.m, -100)) : null }
  })
}

/** Short-term (3 s) gated loudness series and EBU R128-style range (p95 - p10). */
function loudnessSeries(ch: Float32Array[], sr: number) {
  const n = ch[0].length, win = Math.min(3 * sr, n >> 2), hop = Math.max(1, Math.floor(win / 3))
  const shortTerm: { atMs: number; lufs: number }[] = []
  if (win >= 0.4 * sr) for (let s = 0; s + win <= n; s += hop) {
    const v = lufsOf(ch.map(c => c.subarray(s, s + win)), sr).value
    if (v !== undefined) shortTerm.push({ atMs: Math.round((s + win / 2) * 1000 / sr), lufs: v })
  }
  const abs = shortTerm.filter(x => x.lufs > -70)
  const meanDb = abs.length ? db(abs.reduce((a, x) => a + 10 ** (x.lufs / 10), 0) / abs.length) : 0
  const gated = abs.filter(x => x.lufs >= meanDb - 20).map(x => x.lufs).sort((a, b) => a - b)
  const at = (q: number) => gated[Math.min(gated.length - 1, Math.floor(q * gated.length))]
  return { shortTerm, lraLu: gated.length >= 2 ? r2(at(0.95) - at(0.1)) : null }
}

const POINTS = 16
const resample = (s: { atMs: number; lufs: number }[], ms: number) => s.length < 2 ? null :
  Array.from({ length: POINTS }, (_, i) => {
    const t = (i + 0.5) * ms / POINTS
    const j = s.findIndex(x => x.atMs >= t)
    if (j < 0) return s[s.length - 1].lufs
    if (j === 0) return s[0].lufs
    const a = s[j - 1], b = s[j]
    return r2(a.lufs + (b.lufs - a.lufs) * (t - a.atMs) / Math.max(1, b.atMs - a.atMs))
  })
const pearson = (a: number[], b: number[]) => {
  const ma = a.reduce((x, y) => x + y, 0) / a.length, mb = b.reduce((x, y) => x + y, 0) / b.length
  let xy = 0, xx = 0, yy = 0
  a.forEach((v, i) => { xy += (v - ma) * (b[i] - mb); xx += (v - ma) ** 2; yy += (b[i] - mb) ** 2 })
  if (xx < 1e-9 || yy < 1e-9) return xx < 1e-9 && yy < 1e-9 ? 1 : null
  return r2(xy / Math.sqrt(xx * yy))
}

function eqHints(bands: { centerHz: number; loHz: number; hiHz: number; smoothedDeltaDb: number | null }[]) {
  const hints: Record<string, unknown>[] = []
  const band = RULES["reference.toneBand"]
  for (let i = 0; i < bands.length;) {
    const d = bands[i].smoothedDeltaDb
    if (d === null || !triggers(band, d)) { i++; continue }
    let j = i
    while (j + 1 < bands.length && bands[j + 1].smoothedDeltaDb !== null &&
      Math.sign(bands[j + 1].smoothedDeltaDb!) === Math.sign(d) && triggers(band, bands[j + 1].smoothedDeltaDb!)) j++
    const run = bands.slice(i, j + 1).map(b => b.smoothedDeltaDb!)
    const mean = run.reduce((a, b) => a + b, 0) / run.length
    const fromHz = Math.round(bands[i].loHz), toHz = Math.round(bands[j].hiHz)
    const shape = i === 0 ? "low-shelf" : j === bands.length - 1 ? "high-shelf" : "bell"
    hints.push({ shape, fromHz, toHz, centerHz: Math.round(Math.sqrt(fromHz * toHz)),
      q: shape === "bell" ? r2(Math.min(8, Math.max(0.4, Math.sqrt(fromHz * toHz) / (toHz - fromHz)))) : undefined,
      measuredDeltaDb: r2(mean), suggestedGainDb: Math.max(-6, Math.min(6, Math.round(-mean * 0.75 * 2) / 2)),
      note: "Gain applies to the mix: positive delta means the mix has more energy than the reference here." })
    i = j + 1
  }
  return hints
}

function measureReference(mix: Float32Array[], ref: Float32Array[], opts: ReferenceOptions) {
  const sr = opts.sampleRate
  if (!mix[0]?.length || !ref[0]?.length || !(sr > 0)) throw Error("Expected nonempty mix and reference audio")
  const mixDb = thirdOctaves(mix, sr), refDb = thirdOctaves(ref, sr)
  const raw = THIRDS.map((_, i) => mixDb[i] !== null && refDb[i] !== null ? r2(mixDb[i]! - refDb[i]!) : null)
  const smooth = raw.map((d, i) => {
    if (d === null) return null
    let sum = 0, w = 0
    for (const [o, k] of [[-1, 0.25], [0, 0.5], [1, 0.25]] as const) if (raw[i + o] != null) { sum += raw[i + o]! * k; w += k }
    return r2(sum / w)
  })
  const bands = THIRDS.map((b, i) => ({ centerHz: b.centerHz, loHz: r2(b.loHz), hiHz: r2(b.hiHz), mixDb: mixDb[i], refDb: refDb[i],
    deltaDb: raw[i], smoothedDeltaDb: smooth[i] }))
  const valid = bands.filter(b => b.smoothedDeltaDb !== null)
  const ranked = [...valid].sort((a, b) => b.smoothedDeltaDb! - a.smoothedDeltaDb!)
  const pick = (list: typeof valid, sign: 1 | -1) => list.filter(b => sign * b.smoothedDeltaDb! >= 1.5).slice(0, 3)
    .map(b => ({ centerHz: b.centerHz, deltaDb: b.smoothedDeltaDb }))
  // Least-squares slope of delta vs log2(f): + means the mix is brighter than the reference.
  const xs = valid.map(b => Math.log2(b.centerHz)), ys = valid.map(b => b.deltaDb!)
  const mx = xs.reduce((a, b) => a + b, 0) / (xs.length || 1), my = ys.reduce((a, b) => a + b, 0) / (ys.length || 1)
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0)
  const tilt = sxx ? r2(xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx) : null
  const coarse = (() => {
    const meter = (c: Float32Array[]) => { const m = new BandMeter(sr); m.push(stereo(c)); return m.finish() }
    const a = meter(mix), b = meter(ref)
    return a.map((x, i) => ({ loHz: x.loHz, hiHz: x.hiHz, mixRmsDbfs: x.rmsDbfs, refRmsDbfs: b[i].rmsDbfs,
      deltaDb: x.share && b[i].share ? r2(10 * Math.log10(x.share / b[i].share)) : null }))
  })()

  const mi = inspect(mix, { sampleRate: sr }), ri = inspect(ref, { sampleRate: sr })
  const ml = mi.levels, rl = ri.levels
  const plr = (l: typeof ml) => l.truePeakDbtp.value !== undefined && l.lufs.value !== undefined ? r2(l.truePeakDbtp.value - l.lufs.value) : null
  const diffOf = (a: number | null | undefined, b: number | null | undefined) => a != null && b != null ? r2(a - b) : null
  const mixLoud = loudnessSeries(mix, sr), refLoud = loudnessSeries(ref, sr)
  const dynamics = { mixLufs: ml.lufs.value ?? null, refLufs: rl.lufs.value ?? null,
    loudnessOffsetDb: diffOf(ml.lufs.value, rl.lufs.value),
    mixTruePeakDbtp: ml.truePeakDbtp.value ?? null, refTruePeakDbtp: rl.truePeakDbtp.value ?? null,
    mixPlrDb: plr(ml), refPlrDb: plr(rl), deltaPlrDb: diffOf(plr(ml), plr(rl)),
    mixLraLu: mixLoud.lraLu, refLraLu: refLoud.lraLu, deltaLraLu: diffOf(mixLoud.lraLu, refLoud.lraLu),
    mixCrestDb: ml.crestDb.value ?? null, refCrestDb: rl.crestDb.value ?? null, deltaCrestDb: diffOf(ml.crestDb.value, rl.crestDb.value) }

  const zonesA = stereoZones(mix, sr), zonesB = stereoZones(ref, sr)
  const zones = zonesA.map((z, i) => ({ ...z, refCorrelation: zonesB[i].correlation, refSideToMidDb: zonesB[i].sideToMidDb,
    deltaCorrelation: diffOf(z.correlation, zonesB[i].correlation), deltaSideToMidDb: diffOf(z.sideToMidDb, zonesB[i].sideToMidDb) }))

  const mixEnv = resample(mixLoud.shortTerm, mix[0].length * 1000 / sr), refEnv = resample(refLoud.shortTerm, ref[0].length * 1000 / sr)
  const spread = (e: number[] | null) => e ? r2(Math.max(...e) - Math.min(...e)) : null
  const secs = (opts.sections ?? []).filter(s => s.lufs !== null)
  const loud = secs.reduce((a, s) => s.lufs! > (a?.lufs ?? -Infinity) ? s : a, undefined as (typeof secs)[number] | undefined)
  const quiet = secs.reduce((a, s) => s.lufs! < (a?.lufs ?? Infinity) ? s : a, undefined as (typeof secs)[number] | undefined)
  const arc = { points: POINTS, mixContrastDb: spread(mixEnv), refContrastDb: spread(refEnv),
    deltaContrastDb: diffOf(spread(mixEnv), spread(refEnv)),
    envelopeCorrelation: mixEnv && refEnv ? pearson(mixEnv, refEnv) : null,
    ...(loud && quiet ? { mixSections: { loudest: { role: loud.role ?? null, fromMs: loud.fromMs, lufs: loud.lufs },
      quietest: { role: quiet.role ?? null, fromMs: quiet.fromMs, lufs: quiet.lufs }, deltaDb: r2(loud.lufs! - quiet.lufs!) } } : {}),
    ...(opts.summaryOnly ? {} : { mixLufs: mixEnv, refLufs: refEnv }) }

  const tm = hearing(mix, sr).timbre?.centerErb, tr = hearing(ref, sr).timbre?.centerErb
  const result = { kind: "estimate" as const, sampleRate: sr,
    durationMs: { mix: Math.round(mix[0].length * 1000 / sr), reference: Math.round(ref[0].length * 1000 / sr) },
    tone: { tiltDeltaDbPerOctave: tilt, overRepresented: pick(ranked, 1), underRepresented: pick([...ranked].reverse(), -1),
      eqHints: eqHints(bands), coarseBands: coarse, ...(opts.summaryOnly ? {} : { bands }) },
    dynamics, stereo: { zones, subMono: { mixCorrelation: zones[0].correlation, refCorrelation: zones[0].refCorrelation } },
    arc, timbre: { mixCenterErb: tm ?? null, refCenterErb: tr ?? null, deltaErb: diffOf(tm, tr) },
    method: "Mix minus reference. Tone: long-term Hann power in 28 ISO 1/3-octave bands (31.5 Hz-16 kHz), each spectrum normalized to its own total power (loudness-independent), 3-tap smoothed for hints. PLR = true peak - integrated LUFS. LRA = p95-p10 of gated 3 s loudness. Stereo: per-zone correlation Re(LR*)/sqrt(PL*PR) and side/mid dB. Arc: 16-point normalized-time short-term loudness. Relative cues only; a reference is a comparison, not a target." }
  return result
}

export type ReferenceComparison = ReturnType<typeof measureReference>

export function compareReference(mix: Float32Array[], ref: Float32Array[], opts: ReferenceOptions):
  ReferenceComparison & { findings: Finding[]; rules: ReturnType<typeof disclose> } {
  const result = measureReference(mix, ref, opts)
  return { ...result, findings: referenceFindings(result), rules: disclose(rulesFor("reference")) }
}
