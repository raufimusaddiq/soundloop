// Advisory mastering evidence: premaster vs master from one render. Nothing
// here rejects a master or prescribes loudness; rules are disclosed with the
// measured values so a client can disagree.
import { magnitudes } from "./perception.ts"
import { monoTones, MONO_TONE_METHOD } from "./mono-tones.ts"
import type { DeviceTelemetry } from "./bounce.ts"
import { disclose, judge, RULES, rulesFor, warningText, type RuleEvidence } from "./rules.ts"

type Stereo = Float32Array[]
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d
const toDb = (x: number) => 20 * Math.log10(x)

function mono(ch: Stereo, i: number) {
  let s = 0
  for (const c of ch) s += c[i]!
  return s / ch.length
}

/** Estimate the master lag against premaster near the loudest premaster peak.
 *  Taps are latency-compensated by the renderer, so 0 is expected; the check
 *  proves it rather than assuming it. Bounded: 100 ms window, ±12 ms lags. */
export function alignment(pre: Stereo, post: Stereo, sr: number) {
  const n = Math.min(pre[0]!.length, post[0]!.length)
  let peakAt = -1, peak = 0
  for (let i = 0; i < n; i++) {
    const v = Math.abs(mono(pre, i))
    if (v > peak) { peak = v; peakAt = i }
  }
  const maxLag = Math.round(0.012 * sr)
  const half = Math.round(0.05 * sr)
  if (peakAt < 0 || peak < 1e-5) return { lagFrames: null, correlation: null, zeroLagCorrelation: null, maxLagFrames: maxLag,
    method: "normalized cross-correlation of the mono sums, 100 ms around the loudest premaster sample", aligned: null }
  const lo = Math.max(maxLag, peakAt - half), hi = Math.min(n - maxLag, peakAt + half)
  const corr = (lag: number) => {
    let xy = 0, xx = 0, yy = 0
    for (let i = lo; i < hi; i++) {
      const x = mono(pre, i), y = mono(post, i + lag)
      xy += x * y; xx += x * x; yy += y * y
    }
    return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0
  }
  let best = 0, bestC = -Infinity
  if (hi > lo) for (let lag = -maxLag; lag <= maxLag; lag++) {
    const c = corr(lag)
    // Strictly greater keeps the smallest |lag| on ties via the scan order below.
    if (c > bestC + 1e-12 || (Math.abs(c - bestC) <= 1e-12 && Math.abs(lag) < Math.abs(best))) { bestC = c; best = lag }
  }
  const zero = hi > lo ? corr(0) : null
  return { lagFrames: hi > lo ? best : null, correlation: hi > lo ? round(bestC, 4) : null,
    zeroLagCorrelation: zero === null ? null : round(zero, 4), maxLagFrames: maxLag,
    method: "normalized cross-correlation of the mono sums, 100 ms around the loudest premaster sample",
    aligned: hi > lo ? best === 0 : null }
}

function windowStats(ch: Stereo, start: number, len: number) {
  let peak = 0, power = 0
  for (const c of ch) for (let i = start; i < start + len; i++) {
    const v = c[i] ?? 0
    const a = Math.abs(v)
    if (a > peak) peak = a
    power += v * v
  }
  const rms = Math.sqrt(power / (len * ch.length))
  return { peak, rms }
}

function crestDb(ch: Stereo) {
  let peak = 0, power = 0, count = 0
  for (const c of ch) for (const v of c) { const a = Math.abs(v); if (a > peak) peak = a; power += v * v; count++ }
  const rms = Math.sqrt(power / Math.max(1, count))
  return peak > 0 && rms > 0 ? round(toDb(peak / rms)) : null
}

/** Local crest loss in the most transient premaster windows (100 ms grid, top 8). */
export function transientLoss(pre: Stereo, post: Stereo, sr: number, lag = 0, windowMs = 100, count = 8) {
  const len = Math.max(1, Math.round(windowMs * sr / 1000))
  const n = Math.min(pre[0]!.length, post[0]!.length)
  const candidates: { at: number; crest: number; peak: number; rms: number }[] = []
  for (let at = Math.max(0, -lag); at + len <= n && at + lag + len <= n; at += len) {
    const s = windowStats(pre, at, len)
    // Active windows only: -50 dBFS RMS floor keeps tails and silence out.
    if (s.rms < 10 ** (-50 / 20) || s.peak <= 0) continue
    candidates.push({ at, crest: toDb(s.peak / s.rms), peak: s.peak, rms: s.rms })
  }
  candidates.sort((a, b) => b.crest - a.crest || a.at - b.at)
  const windows = candidates.slice(0, count).map(c => {
    const m = windowStats(post, c.at + lag, len)
    const postCrest = m.peak > 0 && m.rms > 0 ? toDb(m.peak / m.rms) : null
    return { atMs: round(c.at * 1000 / sr, 1), premasterCrestDb: round(c.crest),
      masterCrestDb: postCrest === null ? null : round(postCrest),
      lossDb: postCrest === null ? null : round(c.crest - postCrest),
      gainDb: m.rms > 0 ? round(toDb(m.rms / c.rms)) : null }
  }).sort((a, b) => a.atMs - b.atMs)
  const losses = windows.map(w => w.lossDb).filter((x): x is number => x !== null).sort((a, b) => a - b)
  const median = losses.length ? round((losses[Math.floor((losses.length - 1) / 2)]! + losses[Math.floor(losses.length / 2)]!) / 2) : null
  return { windowMs, candidates: candidates.length, windows, medianLossDb: median,
    maxLossDb: losses.length ? losses[losses.length - 1]! : null,
    method: "Peak-to-RMS in 100 ms windows. Picks the 8 most transient active premaster windows (RMS >= -50 dBFS) and measures the same aligned windows in the master." }
}

function programmeRmsDb(ch: Stereo) {
  let power = 0, count = 0
  for (const c of ch) for (const v of c) { power += v * v; count++ }
  return count > 0 && power > 0 ? 10 * Math.log10(power / count) : null
}

// Follow the master's bin path rather than projecting a vibrato note
// onto one fixed frequency. Use the same bins in the aligned premaster.
function toneLevelAt(ch: Stereo, start: number, bins: number[], n: number) {
  const span = n + (bins.length - 1) * n / 2
  if (start < 0 || ch.some(c => start + span > c.length)) return null
  const x = Float32Array.from({ length: span }, (_, i) => mono(ch, start + i))
  let power = Infinity
  for (const [i, k] of bins.entries()) {
    const m = magnitudes([x], i * n / 2, n)
    power = Math.min(power, m[k - 1] ** 2 + m[k] ** 2 + m[k + 1] ** 2)
  }
  const rms = Math.sqrt(2 * power / (n * (3 * (n - 1) / 8)))
  return rms > 1e-5 ? toDb(rms) : null
}

function matchedTone(pre: Stereo, post: Stereo, lag: number | null, report: ReturnType<typeof monoTones>) {
  const peak = report.peaks[0]
  if (!peak || lag === null) return null
  const preDb = toneLevelAt(pre, peak.fromFrame - lag, peak.bins, report.windowFrames)
  const postDb = peak.rmsDbfs
  const preProgramme = programmeRmsDb(pre), postProgramme = programmeRmsDb(post)
  if (preDb === null || preProgramme === null || postProgramme === null) return null
  const programmeGainDb = postProgramme - preProgramme
  const rawDeltaDb = postDb - preDb
  return {
    hz: peak.hz, atMs: peak.atMs, premasterDbfs: round(preDb), masterDbfs: round(postDb),
    programmeGainDb: round(programmeGainDb), toneDeltaDb: round(rawDeltaDb),
    matchedDeltaDb: round(rawDeltaDb - programmeGainDb),
    method: "Same frequency and time window in both taps, normalized by whole-signal programme RMS (programme gain), so a uniform level change cancels.",
  }
}

export interface MasterChainDevice { id: string; type: string }

export function masteringEvidence(pre: Stereo, post: Stereo, sr: number, limiterId: string,
  telemetry: Record<string, DeviceTelemetry>, chain: MasterChainDevice[], centroidRatio: number | null) {
  const align = alignment(pre, post, sr)
  const lag = align.lagFrames ?? 0
  const crest = { premasterDb: crestDb(pre), masterDb: crestDb(post), lossDb: null as number | null }
  if (crest.premasterDb !== null && crest.masterDb !== null) crest.lossDb = round(crest.premasterDb - crest.masterDb)
  const transients = transientLoss(pre, post, sr, lag)
  const evidence: (RuleEvidence & { device?: string })[] = []
  const lim = telemetry[limiterId]
  evidence.push({ ...judge("master.peakGainReduction", lim?.max.gainReductionDb ?? null), device: limiterId })
  const meanGr = lim?.mean.gainReductionDb ?? null
  const sustained = (device: string, rule: "master.sustainedLimiting" | "master.sustainedCompression") => {
    const t = telemetry[device]
    const e = judge(rule, t?.activeShare)
    const mean = t?.mean.gainReductionDb
    const minimum = RULES[rule].minimumMeanDb!
    if (mean === undefined || !t.blocks) e.status = "unknown"
    else if (mean < minimum) e.status = "pass"
    evidence.push({ ...e, device, note: `mean gain reduction ${mean ?? "unknown"} dB; requires >= ${minimum} dB` })
  }
  sustained(limiterId, "master.sustainedLimiting")
  for (const d of chain) {
    if (d.id === limiterId || d.type !== "stock.compressor") continue
    sustained(d.id, "master.sustainedCompression")
  }
  evidence.push(judge("master.crestLoss", crest.lossDb))
  evidence.push(judge("master.transientLoss", transients.medianLossDb))
  evidence.push(judge("master.tonalShift", centroidRatio === null ? null : round(centroidRatio - 1, 4)))
  const tones = { premaster: monoTones(pre, sr), master: monoTones(post, sr) }
  const tonePeak = tones.master.peaks[0]
  const toneMatch = matchedTone(pre, post, align.lagFrames, tones.master)
  const toneEvidence = { ...tones.master.evidence }
  if (toneMatch) {
    const context = "Advisory context: " + toneMatch.hz + " Hz at " + toneMatch.atMs +
      " ms; matched tone change " + toneMatch.matchedDeltaDb + " dB relative to programme RMS."
    toneEvidence.note = [toneEvidence.note, context].filter(Boolean).join(" ")
  }
  evidence.push(toneEvidence)
  const warnings = evidence.filter(e => e.status === "warn")
    .map(e => {
      if (e.rule === "translation.monoTone" && tonePeak) {
        const match = toneMatch
          ? ` Matched same-frequency/time change ${toneMatch.matchedDeltaDb} dB relative to programme RMS (tone ${toneMatch.premasterDbfs} -> ${toneMatch.masterDbfs} dBFS, programme gain ${toneMatch.programmeGainDb} dB).`
          : " Matched same-frequency/time premaster comparison unavailable."
        return `[context] Advisory: ${e.device ? `[${e.device}] ` : ""}${warningText(e)} Near ${tonePeak.hz} Hz at ${tonePeak.atMs} ms.${match}`
      }
      return `${e.device ? `[${e.device}] ` : ""}${warningText(e)}`
    })
  if (align.aligned === false)
    warnings.push(`Premaster and master differ by ${align.lagFrames} frames at the loudest peak; transient windows were compared at that lag.`)
  return {
    advisory: true,
    alignment: align,
    crest, transients, monoTones: { ...tones, matched: toneMatch, method: MONO_TONE_METHOD },
    gainReduction: lim ? { maxDb: lim.max.gainReductionDb ?? null, meanDb: meanGr, activeShare: lim.activeShare,
      blocks: lim.blocks, activeRule: "block counts as active above 0.1 dB of reduction" } : null,
    evidence, warnings,
    rules: disclose(rulesFor("master")),
    interpretation: "Advisory measurements of what mastering changed. Warnings ask for a listen; they do not reject the master or imply a loudness target.",
  }
}
