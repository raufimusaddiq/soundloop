// Bar-aligned production checks. Score positions are facts; levels are
// measurements. Coincident notes and spectral overlap do not prove audibility.
import { MONO_TONE_METHOD, MonoToneMeter } from "./mono-tones.ts"
import { magnitudes, TruePeakMeter } from "./perception.ts"
import { EarBank, Masker, MaskingEvidence } from "./hearing.ts"
import { barAtTick, barStartTick, bpmAtTick, expandScore, isQuietSection, MAX_TRACKS, PPQ, scoreFrameToTick, scoreTickToFrame, sectionAtBar, tickToFrame } from "./score.ts"
import { clipSpan } from "./audioclip.ts"
import { dslSourceOf } from "./mixer.ts"
import { isNoteRamp, type Score } from "./types.ts"
import { closest, recoverable } from "./errors.ts"
import { disclose, INTENT_HELP, judge, parseIntent, RULES, rulesFor, warningText, type Intent, type RuleEvidence, type RuleId } from "./rules.ts"

const BAR = 4 * PPQ
const round = (x: number) => Math.round(x * 100) / 100
type Level = number | null
const delta = (a: Level, b: Level) => a === null || b === null ? null : round(b - a)
const db = (power: number): Level => power > 0 ? round(10 * Math.log10(power)) : null
type TempoScore = Pick<Score, "bpm" | "tempoMap" | "meterMap" | "sections">

/** Resolve the (bpm | Score) form used by bar helpers. A bare number means
 *  constant tempo in 4/4 (legacy behaviour); a Score carries tempoMap/meterMap. */
function asScore(bpm: number | TempoScore): TempoScore {
  return typeof bpm === "number" ? { bpm } : bpm
}

export function barRange(bpm: number | TempoScore, sr: number, fromBar: number, untilBar: number, origin = 0) {
  if (!Number.isSafeInteger(fromBar) || !Number.isSafeInteger(untilBar) || fromBar < 1 || untilBar <= fromBar)
    throw recoverable("BAD_BAR_RANGE", "Use 1-based bars with untilBar > fromBar (exclusive)", {
      entity: { kind: "bars", fromBar, untilBar }, expected: "integers with 1 <= fromBar < untilBar",
      suggestions: [Number.isSafeInteger(fromBar) && fromBar >= 1 ? `For one bar use fromBar ${fromBar}, untilBar ${fromBar + 1}.` : "Bars start at 1."] })
  const s = asScore(bpm)
  const frame = (bar: number) => scoreTickToFrame(barStartTick(bar, s), s, sr) - origin
  if (frame(fromBar) < 0) throw recoverable("BAD_BAR_RANGE", "Requested bars precede the start of the WAV", {
    entity: { kind: "bars", fromBar, untilBar }, suggestions: ["Check audioStartBar: it names the bar at frame 0 of this WAV."] })
  return { fromFrame: frame(fromBar), untilFrame: frame(untilBar) }
}

export { barStartTick, barAtTick, sectionAtBar }

function rms(ch: Float32Array[], start = 0, end = ch[0].length): Level {
  if (start < 0 || end > ch[0].length || end <= start) return null
  let power = 0
  for (const c of ch) for (let i = start; i < end; i++) power += c[i] * c[i]
  return db(power / ((end - start) * ch.length))
}

// Two-pole Butterworth crossover; process the lead-in too, so a cut at a
// downbeat doesn't start the filter from silence in the middle of a bass note.
function filter(c: Float32Array, sr: number, hz: number, high: boolean) {
  const w = 2 * Math.PI * hz / sr
  const cos = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2
  const b = (1 + (high ? cos : -cos)) / (2 * (1 + alpha))
  const a1 = -2 * cos / (1 + alpha), a2 = (1 - alpha) / (1 + alpha)
  const out = new Float32Array(c.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < c.length; i++) {
    const y = b * (c[i] + (high ? -2 : 2) * x1 + x2) - a1 * y1 - a2 * y2
    x2 = x1; x1 = c[i]; y2 = y1; y1 = y
    out[i] = y
  }
  return out
}

// Stateful block of the same two-pole low-pass, for bounded streaming measurements.
function lowpassStep(sr: number, hz: number, q: number) {
  const w = 2 * Math.PI * hz / sr
  const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q)
  const b = (1 - cos) / (2 * (1 + alpha))
  const a1 = -2 * cos / (1 + alpha), a2 = (1 - alpha) / (1 + alpha)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  return (x: number) => {
    const y = b * (x + 2 * x1 + x2) - a1 * y1 - a2 * y2
    x2 = x1; x1 = x; y2 = y1; y1 = y
    return y
  }
}

export const profiles = {
  original: { mono: false, highPassHz: 0, lowPassHz: 0 },
  mono: { mono: true, highPassHz: 0, lowPassHz: 0 },
  phone: { mono: true, highPassHz: 250, lowPassHz: 8000 },
  laptop: { mono: false, highPassHz: 150, lowPassHz: 12000 },
  bassLight: { mono: false, highPassHz: 100, lowPassHz: 0 },
}
type Profile = keyof typeof profiles

export function listenWindow(ch: Float32Array[], sr: number, fromFrame: number, untilFrame: number, profile: string) {
  if (!Object.hasOwn(profiles, profile)) {
    const hint = closest(String(profile), Object.keys(profiles))
    throw recoverable("BAD_PROFILE", `Expected profile: ${Object.keys(profiles).join(", ")}`, {
      entity: { kind: "argument", id: "profile" }, expected: Object.keys(profiles), actual: profile,
      suggestions: [hint ? `Use profile ${hint}.` : "Omit profile for original."] })
  }
  if (ch.length < 1 || ch.length > 2 || sr < 8000 || sr > 192000)
    throw Error("Listening checks require mono or stereo at 8–192 kHz")
  if (fromFrame < 0 || untilFrame <= fromFrame || untilFrame > ch[0].length)
    throw recoverable("BAD_BAR_RANGE", "Requested bars must fit the WAV; use a full, timeline-aligned bounce", {
      expected: { untilFrame: `<= ${ch[0].length}` }, actual: { fromFrame, untilFrame },
      suggestions: ["Choose earlier bars, set audioStartBar for an excerpt, or bounce the full master."] })
  if (untilFrame - fromFrame > sr * 32) throw Error("Select at most 32 seconds per check")
  const start = Math.max(0, fromFrame - Math.round(sr / 5))
  let signal = ch.map(c => c.subarray(start, untilFrame))
  const { mono, highPassHz, lowPassHz } = profiles[profile as Profile]
  if (mono && ch.length === 2) {
    const [l, r] = signal
    const sum = new Float32Array(l.length)
    for (let i = 0; i < sum.length; i++) sum[i] = (l[i] + r[i]) / 2
    signal = [sum]
  }
  if (highPassHz) signal = signal.map(c => filter(c, sr, highPassHz, true))
  if (lowPassHz && lowPassHz < sr / 2) signal = signal.map(c => filter(c, sr, lowPassHz, false))
  return { signal, offset: fromFrame - start, start }
}

function bands(ch: Float32Array[], sr: number) {
  return {
    full: ch,
    low: ch.map(c => filter(c, sr, 120, false)),
    mid: ch.map(c => filter(filter(c, sr, 120, true), sr, 2500, false)),
    high: ch.map(c => filter(c, sr, 2500, true)),
  }
}
type Bands = ReturnType<typeof bands>
const bandNames = ["full", "low", "mid", "high"] as const
const bandInfo = { unit: "RMS dBFS", crossoverHz: [120, 2500], beforeMs: 55, attackMs: 30 }

function compareWindows(ch: Bands, from: number, split: number, until: number) {
  return Object.fromEntries(bandNames.map(name => {
    const before = rms(ch[name], from, split), after = rms(ch[name], split, until)
    return [name, { before, after, deltaDb: delta(before, after) }]
  })) as Record<keyof Bands, { before: Level; after: Level; deltaDb: Level }>
}

function attack(ch: Bands, sr: number, at: number) {
  return compareWindows(ch, at - Math.round(0.055 * sr), at, at + Math.round(0.030 * sr))
}

// Quiet runs at the end of a build can inflate the apparent attack by tens
// of dB. Report them separately; don't remove ordinary rests inside phrases.
function gapStart(ch: Float32Array[], sr: number, lo: number, end: number, threshold: number) {
  const step = Math.max(1, Math.round(sr * 0.005))
  let i = end
  while (i > lo) {
    const prev = Math.max(lo, i - step)
    if ((rms(ch, prev, i) ?? -Infinity) >= threshold) break
    i = prev
  }
  return end - i >= sr * 0.05 ? i : end
}

/** Legacy impact warnings (no intent). Text is stable; evidence comes from rules.ts. */
const LEGACY_IMPACT: { rule: RuleId; text: (gapMs: number) => string; nullTriggers?: boolean }[] = [
  { rule: "impact.gap", text: gapMs => `Downbeat follows a ${gapMs} ms gap. Judge sustained lift using baseline, not the raw downbeat delta.` },
  { rule: "impact.noBaseline", text: () => "No active baseline. Include more build bars.", nullTriggers: true },
  { rule: "impact.silentDestination", text: () => "Silent destination bar", nullTriggers: true },
  { rule: "impact.noBarLift", text: () => "Destination bar is no louder than the preceding bar" },
  { rule: "impact.noAttackLift", text: () => "No full-band attack lift at the downbeat" },
  { rule: "impact.noBassAttackLift", text: () => "No bass attack lift; check the buildup and tails" },
]
/** Which rules each intent evaluates. Rules outside the list are reported as suppressed. */
const INTENT_RULES: Record<Intent, RuleId[]> = {
  lift: ["impact.gap", "impact.noBaseline", "impact.silentDestination", "impact.liftExpected", "impact.liftAttackExpected", "impact.noBassAttackLift"],
  contrast: ["impact.gap", "impact.noBaseline", "impact.contrastExpected"],
  reduction: ["impact.noBaseline", "impact.reductionExpected"],
  sustain: ["impact.gap", "impact.noBaseline", "impact.silentDestination", "impact.sustainExpected"],
  release: ["impact.noBaseline", "impact.releaseExpected"],
}

export function impact(ch: Float32Array[], sr: number, bpm: number | TempoScore, bar: number, profile = "original", origin = 0, baselineBars = 1,
  intent?: string, quietSection = false) {
  const resolved = intent === undefined ? undefined : parseIntent(intent)
  if (bar < 2) throw Error("impact requires bar >= 2 for a preceding bar")
  if (!Number.isSafeInteger(baselineBars) || baselineBars < 1) throw Error("baselineBars must be positive")
  const s = asScore(bpm)
  const { fromFrame, untilFrame } = barRange(s, sr, bar - baselineBars, bar + 1, origin)
  const boundary = scoreTickToFrame(barStartTick(bar, s), s, sr)
  const { signal, start, offset } = listenWindow(ch, sr, fromFrame, untilFrame, profile)
  const split = boundary - origin - start
  const filtered = bands(signal, sr)
  const previous = scoreTickToFrame(barStartTick(bar - 1, s), s, sr) - origin - start
  const section = sectionAtBar(s, bar)
  const bars = compareWindows(filtered, previous, split, untilFrame - start)
  const downbeat = attack(filtered, sr, split)
  const threshold = Math.max(-60, (rms(signal, offset, split) ?? -Infinity) - 20)
  const activeEnd = gapStart(signal, sr, offset, split, threshold)
  const gapMs = round((split - activeEnd) * 1000 / sr)
  const baseline = Object.fromEntries(bandNames.map(name => {
    const before = rms(filtered[name], offset, activeEnd)
    return [name, { before, barLiftDb: delta(before, bars[name].after),
      attackLiftDb: delta(before, downbeat[name].after) }]
  }))
  const changes = bandNames.map(name => baseline[name].barLiftDb).filter((d): d is number => d !== null)
  const maxBandChangeDb = changes.length ? changes.reduce((m, d) => Math.abs(d) > Math.abs(m) ? d : m, 0) : null
  // gapMs is 0 when no qualifying gap was found; the rule only measures a real gap.
  const values: Record<RuleId, number | null> = {
    "impact.gap": gapMs, "impact.noBaseline": baseline.full.before, "impact.silentDestination": bars.full.after,
    "impact.noBarLift": bars.full.deltaDb, "impact.noAttackLift": downbeat.full.deltaDb,
    "impact.noBassAttackLift": downbeat.low.deltaDb,
    "impact.liftExpected": baseline.full.barLiftDb, "impact.liftAttackExpected": baseline.full.attackLiftDb,
    "impact.contrastExpected": maxBandChangeDb, "impact.reductionExpected": baseline.full.barLiftDb,
    "impact.sustainExpected": baseline.full.barLiftDb, "impact.releaseExpected": baseline.full.barLiftDb,
  } as Record<RuleId, number | null>
  const nullRule = (id: RuleId) => id === "impact.noBaseline" || id === "impact.silentDestination"
  const evaluate = (id: RuleId) => {
    const e = judge(id, values[id], nullRule(id))
    // Silence rules only fire on null; a measured value always passes.
    if (nullRule(id) && e.value !== null) return { ...e, status: "pass" as const }
    // A silent destination is the strongest reduction or release.
    if ((id === "impact.reductionExpected" || id === "impact.releaseExpected") &&
      bars.full.after === null && baseline.full.before !== null)
      return { ...e, status: "pass" as const, note: "destination bar is silent" }
    return e
  }
  const warnings: string[] = []
  let rules: RuleEvidence[]
  let suppressed: { rule: RuleId; reason: string }[] = []
  if (!resolved) {
    const quiet = quietSection || isQuietSection(s, bar)
    rules = []
    for (const r of LEGACY_IMPACT) {
      if (quiet && ["impact.noBarLift", "impact.noAttackLift", "impact.noBassAttackLift"].includes(r.rule)) {
        suppressed.push({ rule: r.rule, reason: "This section does not request a lift." })
        continue
      }
      const evidence = evaluate(r.rule)
      rules.push(evidence)
      if (evidence.status === "warn") warnings.push(r.text(gapMs))
    }
  } else {
    const ids = INTENT_RULES[resolved]
    rules = ids.map(evaluate)
    for (const e of rules) if (e.status === "warn")
      warnings.push(e.rule === "impact.gap" ? LEGACY_IMPACT[0]!.text(gapMs) : warningText(e))
    suppressed = LEGACY_IMPACT.filter(r => !ids.includes(r.rule)).map(r => ({ rule: r.rule,
      reason: `Not evaluated for intent ${resolved}: ${INTENT_HELP[resolved]}` }))
  }
  return { bar, atMs: round(boundary * 1000 / sr), profile, ...bandInfo, bars, downbeat, sectionRole: section?.role ?? null,
    baselineBars, gapMs, gapThresholdDbfs: round(threshold), baseline, maxBandChangeDb, warnings,
    ...(suppressed.length ? { suppressed } : {}),
    ...(resolved ? { intent: resolved, ...(intent !== resolved ? { intentAlias: intent } : {}),
      expectation: INTENT_HELP[resolved] } : {}),
    rules }
}

export function transients(score: Score, ch: Float32Array[], sr: number, track: string,
  fromBar: number, untilBar: number, profile = "original", origin = 0,
  options: { excludeEntry?: boolean; skipGaps?: boolean; summaryOnly?: boolean } = {}) {
  const { fromFrame, untilFrame } = barRange(score, sr, fromBar, untilBar, origin)
  const { signal, start } = listenWindow(ch, sr, fromFrame, untilFrame, profile)
  const part = expandScore(score).find(t => t.id === track)
  if (!part) {
    const ids = score.tracks.map(t => t.id)
    const hint = closest(track, ids)
    throw recoverable("BAD_TRACKS", `Unknown track: ${track}`, { entity: { kind: "track", id: track },
      expected: ids.slice(0, 32), suggestions: [hint ? `Use track ${hint}.` : "Pass a track id from read."] })
  }
  if (score.tracks.find(t => t.id === track)?.frozen) throw Error("Use the pre-freeze revision for original note timings")
  const filtered = bands(signal, sr)
  const onsets = new Map<number, number>()
  const threshold = Math.max(-60, (rms(signal, fromFrame - start) ?? -Infinity) - 20)
  let skipped = 0
  for (const n of part.notes) {
    const frame = scoreTickToFrame(n.at, score, sr) - origin
    if (frame >= fromFrame && frame < untilFrame) onsets.set(n.at, Math.max(n.velocity, onsets.get(n.at) ?? 0))
  }
  if (onsets.size > (options.summaryOnly ? 2048 : 256)) throw Error("Select a shorter range or request summaryOnly")
  const hits = Array.from(onsets).flatMap(([tick, velocity]) => {
    const frame = scoreTickToFrame(tick, score, sr)
    const bar = barAtTick(tick, score)
    const measured = attack(filtered, sr, frame - origin - start)
    const afterGap = measured.full.before !== null && measured.full.before < threshold
    if ((options.excludeEntry && bar === fromBar) || (options.skipGaps && afterGap)) {
      skipped++
      return []
    }
    return [{ tick, velocity, bar, atMs: round(frame * 1000 / sr), afterGap, attack: measured }]
  })
  const summary = Object.fromEntries(bandNames.map(name => {
    const values = hits.map(h => h.attack[name].deltaDb).filter((d): d is number => d !== null).sort((a, b) => a - b)
    const i = Math.floor(values.length / 2)
    return [name, { measured: values.length, noLift: values.filter(d => d <= 0).length,
      medianDb: values.length ? round((values[i] + values[values.length - 1 - i]) / 2) : null }]
  }))
  return { track, profile, fromBar, untilBar, ...bandInfo, included: hits.length, skipped, summary,
    ...(options.summaryOnly ? {} : { hits }),
    method: "WAV contrast at scheduled onsets, including other simultaneous sounds. Null means silence or incomplete context." }
}

type ToneReport = ReturnType<MonoToneMeter["report"]>
type ChannelTones = { left: ToneReport, right: ToneReport }
type MonoBassReport = {
  lowPassHz: number, originalDbfs: Level, monoDbfs: Level, lossDb: Level,
  cancelled: boolean, minimumBassDbfs: number, evidence: RuleEvidence,
}
type ProfileResult = {
  name: string, mono: boolean, highPassHz: number, lowPassHz: number,
  rmsDbfs: Level, levelChangeDb: Level, warning: string | null, evidence: RuleEvidence,
  samplePeakDbfs?: Level, samplePeakFrame?: number | null, truePeakDbtp?: Level, crestDb?: Level,
  monoTones?: ToneReport & { channels?: ChannelTones }, monoBass?: MonoBassReport,
}

/** Unmatched per-profile RMS for every call. Default mode runs one mono tone
 *  analysis reused by original; detailed mode adds true/sample peaks, crest and
 *  per-profile tones, with left/right channel tones on stereo profiles. */
function* translationSteps(ch: Float32Array[], sr: number, fromFrame: number, untilFrame: number, detailed: boolean) {
  if (fromFrame >= untilFrame) throw Error("Expected a nonempty playback range")
  const original = rms(ch, fromFrame, untilFrame)
  let monoReport: ToneReport | undefined
  let originalChannels: ChannelTones | undefined
  const results: ProfileResult[] = []
  for (const [name, spec] of Object.entries(profiles)) {
    const stereo = detailed && !spec.mono && ch.length === 2
    const meters = detailed ? Array.from({ length: spec.mono ? 1 : ch.length }, () => new TruePeakMeter()) : []
    // Reuse the mono analysis for original's mono average.
    const averageTone = name === "mono" || (detailed && name !== "original") ? new MonoToneMeter(sr, fromFrame) : null
    const leftTone = stereo ? new MonoToneMeter(sr, fromFrame) : null
    const rightTone = stereo ? new MonoToneMeter(sr, fromFrame) : null
    let sum = 0, samplePeak = 0, peakFrame: number | null = null
    for (let at = fromFrame; at < untilFrame; at += sr * 8) {
      const end = Math.min(at + sr * 8, untilFrame)
      if (at > fromFrame) yield
      const { signal, offset } = listenWindow(ch, sr, at, end, name)
      // Filter lead-in is context, never part of this measurement.
      const block = signal.map(c => c.subarray(offset))
      averageTone?.push(block)
      if (leftTone && rightTone) {
        leftTone.push([block[0]])
        rightTone.push([block[1]])
      }
      if (!detailed) {
        for (const c of block) for (let i = 0; i < c.length; i++) sum += c[i] * c[i]
        continue
      }
      for (const [index, c] of block.entries()) {
        meters[index].push(c)
        for (let i = 0; i < c.length; i++) {
          const v = c[i]
          sum += v * v
          const a = Math.abs(v)
          if (a > samplePeak) {
            samplePeak = a
            peakFrame = at + i
          }
        }
      }
    }
    const level = db(sum / (untilFrame - fromFrame) / (spec.mono ? 1 : ch.length))
    const levelChangeDb = delta(original, level)
    const cancelled = original !== null && level === null
    const evidence = cancelled ? { ...judge("translation.cancelled", null, true) } : judge("translation.loss", levelChangeDb)
    const result: ProfileResult = { name, ...spec, rmsDbfs: level, levelChangeDb,
      warning: cancelled ? "Signal cancelled" :
        evidence.status === "warn" ? (name === "mono"
          ? "Large mono loss; check stereo cancellation" : "Large filtered loss; compare transients and bass harmonics on this profile") : null,
      evidence }
    if (detailed) {
      const samplePeakDbfs = db(samplePeak ** 2)
      result.samplePeakDbfs = samplePeakDbfs
      result.samplePeakFrame = peakFrame
      result.truePeakDbtp = db(Math.max(...meters.map(m => m.finish())) ** 2)
      result.crestDb = delta(level, samplePeakDbfs)
    }
    if (name === "mono") {
      monoReport = averageTone!.report()
      result.monoTones = monoReport
    } else if (detailed && name !== "original") {
      const average = averageTone!.report()
      result.monoTones = stereo
        ? { ...average, channels: { left: leftTone!.report("Left channel"), right: rightTone!.report("Right channel") } }
        : average
    }
    if (name === "original" && stereo) originalChannels = { left: leftTone!.report("Left channel"), right: rightTone!.report("Right channel") }
    results.push(result)
  }
  const minimumBassDbfs = RULES["translation.monoBass"].minimumSignalDbfs ?? -60
  const lowPassHz = 120
  let monoBass: MonoBassReport
  if (ch.length !== 2) {
    monoBass = { lowPassHz, originalDbfs: null, monoDbfs: null, lossDb: null, cancelled: false,
      minimumBassDbfs, evidence: { ...judge("translation.monoBass", null),
        note: "Requires stereo input for a mono fold-down measurement." } }
  } else {
    // An eighth-order Butterworth keeps upper-mid cancellation out of
    // the bass measurement. Folding the filtered pair preserves linearity.
    const bassFilter = () => {
      const section = (k: number) => lowpassStep(sr, lowPassHz, .5 / Math.cos((2 * k + 1) * Math.PI / 16))
      const a = section(0), b = section(1), c = section(2), d = section(3)
      return (v: number) => d(c(b(a(v))))
    }
    const lowLeft = bassFilter(), lowRight = bassFilter()
    const frames = untilFrame - fromFrame
    const lead = Math.max(0, fromFrame - Math.round(sr / 5))
    // Warm the filters on the same 200 ms lead-in the window checks use,
    // without counting it in the measurement.
    for (let i = lead; i < fromFrame; i++) {
      const l = ch[0][i], r = ch[1][i]
      lowLeft(l); lowRight(r)
    }
    let originalPower = 0, monoPower = 0
    for (let at = fromFrame; at < untilFrame; at += sr * 8) {
      const end = Math.min(at + sr * 8, untilFrame)
      if (at > fromFrame) yield
      for (let i = at; i < end; i++) {
        const l = ch[0][i], r = ch[1][i]
        const fl = lowLeft(l), fr = lowRight(r), fm = (fl + fr) / 2
        originalPower += fl * fl + fr * fr
        monoPower += fm * fm
      }
    }
    const originalDbfs = db(originalPower / (2 * frames))
    const monoDbfs = db(monoPower / frames)
    const rawLoss = originalPower > 0 && monoPower > 0 ? 10 * Math.log10(2 * monoPower / originalPower) : null
    const lossDb = rawLoss === null ? null : round(rawLoss)
    const gate = Math.max(minimumBassDbfs, (original ?? -Infinity) + RULES["translation.monoBass"].minimumRelativeDb)
    const audible = originalPower / (2 * frames) >= 10 ** (gate / 10)
    const cancelled = audible && monoDbfs === null
    const evidence: RuleEvidence = !audible
      ? { ...judge("translation.monoBass", null),
        note: `Original bass ${originalDbfs === null ? "is silent" : `is ${originalDbfs} dBFS RMS`}, below the ${gate} dBFS level gate.` }
      : cancelled
        ? { ...judge("translation.monoBass", null, true),
          note: `Original bass is ${originalDbfs} dBFS RMS, but mono bass cancels below the reporting floor.` }
        : judge("translation.monoBass", rawLoss)
    monoBass = { lowPassHz, originalDbfs, monoDbfs, lossDb, cancelled, minimumBassDbfs: gate, evidence }
  }
  const originalProfile = results.find(p => p.name === "original")!
  if (monoReport) originalProfile.monoTones = originalChannels ? { ...monoReport, channels: originalChannels } : monoReport
  const monoProfile = results.find(p => p.name === "mono")!
  monoProfile.monoBass = monoBass
  if (monoBass.evidence.status === "warn") {
    const bassWarning = "Mono bass loss below 120 Hz; check polarity and stereo processing"
    monoProfile.warning = monoProfile.warning ? `${monoProfile.warning}. ${bassWarning}` : bassWarning
  }
  return { fromFrame, untilFrame, profiles: results, monoBass,
    method: "Unmatched RMS; approximate playback filters, not hardware measurements; mono bass compares the <120 Hz band separately from broadband RMS",
    monoToneMethod: MONO_TONE_METHOD,
    rules: disclose(rulesFor("translation")) }
}

// Direct DSP consumers can use the synchronous API. The host yields between
// chunks so long playback checks do not monopolize the event loop.
export function translation(ch: Float32Array[], sr: number, fromFrame: number, untilFrame: number, detailed = false) {
  const steps = translationSteps(ch, sr, fromFrame, untilFrame, detailed)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export async function translationAsync(ch: Float32Array[], sr: number, fromFrame: number, untilFrame: number, detailed = false) {
  const steps = translationSteps(ch, sr, fromFrame, untilFrame, detailed)
  let step = steps.next()
  while (!step.done) {
    await new Promise<void>(resolve => setImmediate(resolve))
    step = steps.next()
  }
  return step.value
}

/** Reporting floor for `phase` window levels, in dBFS: RMS 2^-24, i.e.
 *  20*log10(2^-24) = -144.49 dBFS (half the 2^-23 step of the pcm24 export in
 *  wav.ts). This is a reporting convention, not a measurement claim: a window
 *  whose mean-square level is below it is reported as null ("not reported"),
 *  like digital zero, because levels of decaying tails keep falling without
 *  bound (-494 or -702 dBFS) and such numbers are not useful to compare. A null
 *  does not establish that the window is silent, that its samples would export
 *  as zero, or that it contains no audio. Levels at or above the floor are
 *  reported unchanged. */
export const PHASE_LEVEL_FLOOR_DBFS = round(20 * Math.log10(2 ** -24))
const PHASE_LEVEL_FLOOR_POWER = 2 ** -48
const phaseDb = (power: number): Level => power >= PHASE_LEVEL_FLOOR_POWER ? db(power) : null

/** Phase interaction in the actual aligned low-band PCM, not FFT similarity.
 * Compare the summed signal to the sum of the individual powers. */
export function phase(a: Float32Array[], b: Float32Array[], sr: number, at: number) {
  const lowA = a.map(c => filter(c, sr, 120, false))
  const lowB = b.map(c => filter(c, sr, 120, false))
  function measure(start: number, end: number) {
    if (start < 0 || end > a[0].length || end <= start) return null
    let aa = 0, bb = 0, ab = 0, sum = 0
    for (let c = 0; c < lowA.length; c++) for (let i = start; i < end; i++) {
      const x = lowA[c][i], y = lowB[c][i]
      aa += x*x; bb += y*y; ab += x*y; sum += (x+y)**2
    }
    const n = (end - start) * a.length
    const both = aa / n > 1e-8 && bb / n > 1e-8
    return { aDbfs: phaseDb(aa / n), bDbfs: phaseDb(bb / n), sumDbfs: phaseDb(sum / n),
      correlation: both ? round(ab / Math.sqrt(aa * bb)) : null,
      interactionDb: both ? db(sum / (aa + bb)) : null,
      cancellation: both ? sum < 0.5 * (aa + bb) : null }
  }
  const before = measure(at - Math.round(0.1 * sr), at)
  const onset = measure(at, at + Math.round(0.1 * sr))
  return { before, onset, lowPassHz: 120, windowMs: 100, levelFloorDbfs: PHASE_LEVEL_FLOOR_DBFS,
    method: `Aligned post-fader taps. Negative interaction means destructive summation; cancellation flags >3 dB loss. Check before levels for tails. Null means insufficient signal/context, digital zero or an RMS level below the ${PHASE_LEVEL_FLOOR_DBFS} dBFS reporting floor (levelFloorDbfs); a null level is not reported, not proof of silence.` }
}

export function arrangement(score: Score, fromBar: number, untilBar: number, againstBar: number, intent?: string) {
  const length = untilBar - fromBar
  if (length > 32) throw Error("Compare at most 32 bars")
  barRange(score, 48000, fromBar, untilBar)
  barRange(score, 48000, againstBar, againstBar + length)
  if (fromBar === againstBar) throw Error("Compare two different section starts")
  const tracks = expandScore(score)
  const solo = score.tracks.some(t => t.solo)
  const rows = tracks.flatMap((track, i) => {
    const t = score.tracks[i]
    if (t.mute || (solo && !t.solo)) return []
    const phrase = (bar: number) => {
      const lo = barStartTick(bar, score), hi = barStartTick(bar + length, score)
      return track.notes.filter(n => n.at < hi && n.at + n.duration > lo)
        .map(n => {
          const gain = isNoteRamp(n.expression) ? n.expression : undefined
          return [n.at - lo, n.duration, n.pitch, n.velocity,
            n.bendCents?.from, n.bendCents?.to, n.bendCents?.at ?? 0, n.bendCents?.ticks,
            gain?.from, gain?.to, gain?.at ?? 0, gain?.ticks] as const
        })
    }
    const a = phrase(againstBar), b = phrase(fromBar)
    if (!a.length && !b.length) return []
    const change = t.frozen ? "unknown" : !a.length ? "entered" : !b.length ? "left" :
      a.length !== b.length ? "varied" : a.every((n, i) => n.every((v, j) => v === b[i][j])) ? "repeated" : "varied"
    const chain = score.chains?.find(c => c.owner === t.id)
    const first = score.devices?.find(d => d.id === chain?.order[0])
    return [{ track: t.id, name: t.name, change, notesBefore: a.length, notesAfter: b.length,
      firstInsert: first?.type ?? null, mode: first?.params?.mode ?? null,
      onDownbeat: b.some(n => n[0] === 0), firstOnsetTicks: b.find(n => n[0] >= 0)?.[0] ?? null }]
  })
  const resolved = intent === undefined ? undefined : parseIntent(intent)
  const repeated = rows.length > 0 && rows.every(r => r.change === "repeated")
  return { fromBar, untilBar, againstBar, length, tracks: rows,
    // Repetition is the expectation for a sustained section.
    warning: repeated && resolved !== "sustain"
      ? "All active parts repeat their notes. Check whether automation or sound design supplies the contrast." : null,
    ...(resolved ? { intent: resolved, ...(repeated && resolved === "sustain" ? { note: "Repetition matches intent sustain." } : {}) } : {}),
    method: "Expanded score: relative timing, duration, pitch, velocity and note ramps. Excludes muted and solo-excluded tracks; frozen audio is unknown." }
}

/** Describe written parts rather than inferring performers from track names.
 * One representative pitch per attack keeps chords from inflating synchrony. */
export function layers(score: Score, fromBar = 1, untilBar?: number, tracks?: string[],
    /** Native length/rate of an audio asset; without it a clip with no sourceEndFrame has unknown extent. */
    assetInfo?: (asset: string) => { frames: number; sampleRate: number } | undefined) {
  if (untilBar !== undefined) barRange(score, 48000, fromBar, untilBar)
  if (!Number.isSafeInteger(fromBar) || fromBar < 1) throw Error("fromBar must be a positive integer")
  if (tracks && (!tracks.length || tracks.length > MAX_TRACKS || new Set(tracks).size !== tracks.length ||
    !tracks.every(id => score.tracks.some(t => t.id === id)))) throw Error(`Choose 1..${MAX_TRACKS} distinct track IDs`)
  const start = barStartTick(fromBar, score), end = untilBar === undefined ? Infinity : barStartTick(untilBar, score)
  const solo = score.tracks.some(t => t.solo)
  const tolerance = Math.max(1, Math.round(0.035 * PPQ * bpmAtTick(start, score) / 60))
  const section = sectionAtBar(score, fromBar)
  const doublingRole = section?.role === "chorus" || section?.role === "drop"
  const devices = new Map(score.devices?.map(d => [d.id, d]))
  const chains = new Map(score.chains?.map(c => [c.owner, c.order]))
  const frozen: string[] = []
  const boundaries: [number, number][] = []
  const registers = new Map<number, number>()
  let lastTick = start
  const parts = expandScore(score).flatMap(({ id, notes }, i) => {
    const track = score.tracks[i]
    if (track.mute || (solo && !track.solo) || (tracks && !tracks.includes(id))) return []
    if (track.frozen) { frozen.push(id); return [] }
    const events = notes.filter(n => n.at < end && n.at + n.duration > start)
    // Unmuted audio clips overlapping the window, as tick spans; extent unknown (no asset info) counts from its start.
    const audio = (track.audioClips ?? []).filter(c => !c.muted).flatMap(c => {
      const info = assetInfo?.(c.asset)
      try {
        const span = clipSpan(score, c, 48000, info && { frames: Math.round(info.frames * 48000 / info.sampleRate), rate: info.sampleRate })
        return [{ clip: c, on: scoreFrameToTick(span.startFrame, score, 48000), off: scoreFrameToTick(span.startFrame + span.outFrames, score, 48000), known: true }]
      } catch {
        const on = "tick" in c.anchor ? c.anchor.tick : scoreFrameToTick(c.anchor.frame, score, 48000)
        return [{ clip: c, on, off: on + 1, known: false }]
      }
    }).filter(a => a.on < end && a.off > start)
    if (!events.length && !audio.length) return []
    for (const a of audio) {
      boundaries.push([Math.max(start, a.on), 1], [Math.min(end, a.off), -1])
      lastTick = Math.max(lastTick, Math.min(end, a.off))
    }
    const attacks: { at: number; pitch: number }[] = []
    let low = 127, high = 0, minVelocity = 127, maxVelocity = 0
    for (const n of events) {
      const on = Math.max(start, n.at), off = Math.min(end, n.at + n.duration)
      boundaries.push([on, 1], [off, -1])
      lastTick = Math.max(lastTick, off)
      const octave = Math.floor(n.pitch / 12)
      registers.set(octave, (registers.get(octave) ?? 0) + off - on)
      low = Math.min(low, n.pitch); high = Math.max(high, n.pitch)
      minVelocity = Math.min(minVelocity, n.velocity); maxVelocity = Math.max(maxVelocity, n.velocity)
      if (n.at < start) continue
      const last = attacks.at(-1)
      if (last && n.at - last.at <= tolerance) last.pitch = Math.max(last.pitch, n.pitch)
      else attacks.push({ at: n.at, pitch: n.pitch })
    }
    const first = devices.get(chains.get(id)?.[0] ?? "")
    const sampled = first?.type === "stock.multisampler"
    const instrument = sampled ? (first.pack !== undefined ? { pack: first.pack } : first.preset !== undefined ? { preset: first.preset }
      : first.asset !== undefined ? { asset: first.asset } : { sfz: "inline" }) : undefined
    // Identity of the first sound source: DSP source text, or the multisampler's pack/preset/asset/inline SFZ.
    const source = first?.type === "dsl" ? dslSourceOf(first) ?? first.source
      : sampled ? (first.pack !== undefined ? `pack:${first.pack}` : first.preset !== undefined ? `preset:${first.preset}`
        : first.asset !== undefined ? `asset:${first.asset}` : first.sfz !== undefined ? `sfz:${first.sfz}` : undefined)
      : undefined
    const noteSource = source ?? (audio.length && !events.length ? `asset:${audio[0]!.clip.asset}` : undefined)
    const row = { id, notes: events.length, attacks: attacks.length, low: events.length ? low : 0, high: events.length ? high : 0, minVelocity, maxVelocity,
      pan: track.pan ?? 0, firstDevice: first?.plugin ?? first?.type ?? null, ...(instrument ? { instrument } : {}),
      ...(audio.length ? { audioClips: audio.length, audioAssets: [...new Set(audio.map(a => a.clip.asset))], ...(audio.some(a => !a.known) ? { audioExtentUnknown: true } : {}) } : {}) }
    return [{ attacks, source: noteSource, row }]
  })
  const pairs = []
  const selected = parts
  for (const [i, a] of selected.entries()) for (const b of selected.slice(i + 1)) {
    let j = 0, matched = 0, unison = 0, parallel = 0, contrary = 0, stationary = 0
    let prevA = -1, prevB = -1
    for (const x of a.attacks) {
      while (j < b.attacks.length && b.attacks[j].at < x.at - tolerance) j++
      const y = b.attacks[j]
      if (!y || y.at > x.at + tolerance) continue
      j++
      if (matched) {
        const movement = (x.pitch - prevA) * (y.pitch - prevB)
        if (movement > 0) parallel++
        else if (movement < 0) contrary++
        else stationary++
      }
      if (x.pitch === y.pitch) unison++
      prevA = x.pitch; prevB = y.pitch; matched++
    }
    const commonSource = !!a.source && a.source === b.source
    if (!matched && !commonSource) continue
    pairs.push({ a: a.row.id, b: b.row.id, commonSource, matched, unison,
      sharedAttackFraction: round(2 * matched / Math.max(1, a.attacks.length + b.attacks.length)),
      sameDirection: parallel, oppositeDirection: contrary, stationary,
      intentionalDoubling: doublingRole ? true : undefined,
      sharedSemitones: a.row.notes && b.row.notes ? Math.max(0, Math.min(a.row.high, b.row.high) - Math.max(a.row.low, b.row.low) + 1) : 0 })
  }
  pairs.sort((a, b) => Number(b.commonSource) - Number(a.commonSource) || b.sharedAttackFraction - a.sharedAttackFraction)
  // Off before on: adjacent notes at a boundary never count as a chord.
  boundaries.sort(([a, x], [b, y]) => a - b || x - y)
  let voices = 0, peakNotes = 0, peakAtTick: number | null = null, prior = start, occupied = 0, simultaneous = 0
  for (const [tick, change] of boundaries) {
    if (voices > 0) occupied += tick - prior
    if (voices > 1) simultaneous += tick - prior
    voices += change
    if (voices > peakNotes) { peakNotes = voices; peakAtTick = tick }
    prior = tick
  }
  const span = (Number.isFinite(end) ? end : lastTick) - start
  const density = { peakNotes, peakAtTick, occupiedTicks: occupied, simultaneousTicks: simultaneous,
    meanNotes: span > 0 ? round([...registers.values()].reduce((a, b) => a + b, 0) / span) : null,
    registers: [...registers].sort(([a], [b]) => a - b).map(([octave, noteTicks]) =>
      ({ lowMidi: octave * 12, highMidi: Math.min(127, octave * 12 + 11), noteTicks })) }
  return { fromBar, untilBar: untilBar ?? null, active: parts.length, frozen, sectionRole: section?.role ?? null,
    density,
    parts: selected.map(p => p.row), pairs: pairs.slice(0, 128), truncated: pairs.length > 128,
    method: "Density counts written gates, excluding release and frozen audio; each unmuted AudioClip counts as one gate over its placed span (no register or attacks; a shared asset is a commonSource), to untilBar or last note. Written ranges and top note per 35 ms onset group. Matched attacks within 35 ms. commonSource compares the first source (DSP source, or multisampler pack/preset/asset/SFZ), not params. Static pan only. Doubling may be deliberate; use contribution to audition. In chorus/drop sections unison/parallel pairs carry intentionalDoubling." }
}

// Compare time-coincident energy, rather than comparing whole-song spectra.
// The overlap coefficient sums the smaller normalized power at each FFT bin.
export function masking(taps: Map<string, [Float32Array, Float32Array]>, ids: string[], sr: number) {
  const win = 2048, hop = win / 2
  const ear = new EarBank(sr, win)
  const maskers = ids.map(() => new Masker(ear, hop * 1000 / sr))
  const edges = [...[0, 120, 500, 2500, 6000].filter(hz => hz < sr / 2), sr / 2]
  const inputs = ids.map(id => taps.get(id)!)
  const count = inputs[0][0].length
  const pairs = ids.flatMap((a, i) => ids.slice(i + 1).map((b, k) => ({
    a, b, i, j: i + 1 + k, together: 0, overlap: 0,
    aByB: new MaskingEvidence(), bByA: new MaskingEvidence(),
    bands: edges.slice(1).map(() => ({ powerA: 0, powerB: 0, shared: 0 })),
  })))
  const band = Uint8Array.from({ length: win / 2 + 1 }, (_, bin) =>
    edges.slice(1, -1).filter(hz => bin * sr / win >= hz).length)
  for (let start = -hop; start < count; start += hop) {
    const spectra = inputs.map(ch => {
      const power = magnitudes(ch, start, win)
      let total = 0
      for (let i = 0; i < power.length; i++) {
        power[i] *= power[i]
        total += power[i]
      }
      // Ignore tails below -60 dBFS (stereo, one-sided Hann-window power).
      return total > 1e-6 * win * win * 0.375 ? { power, total } : null
    })
    const auditory = spectra.map((s, i) => maskers[i].advance(s?.power ?? null))
    const centerMs = (start + hop) * 1000 / sr
    for (const pair of pairs) {
      if (start + hop < count) {
        pair.aByB.add(auditory[pair.i].target, auditory[pair.j], ear, centerMs)
        pair.bByA.add(auditory[pair.j].target, auditory[pair.i], ear, centerMs)
      }
      if (start < 0) continue
      const x = spectra[pair.i], y = spectra[pair.j]
      if (!x || !y) continue
      const weight = Math.min(hop, count - start)
      pair.together += weight
      let overlap = 0
      for (let i = 0; i < x.power.length; i++) {
        const a = x.power[i], b = y.power[i], bin = pair.bands[band[i]]
        overlap += Math.min(a / x.total, b / y.total)
        bin.powerA += a
        bin.powerB += b
        bin.shared += Math.min(a, b)
      }
      pair.overlap += overlap * weight
    }
  }
  const results = pairs.map(({ a, b, together, overlap, bands, aByB, bByA }) => {
    const similarity = together ? round(overlap / together) : null
    const index = bands.reduce((best, s, i) => s.shared > bands[best].shared ? i : best, 0)
    const strongest = bands[index]
    const sharedBandHz = strongest.shared > 0 ? [edges[index], edges[index + 1]] : null
    const bMinusADb = sharedBandHz ? db(strongest.powerB / strongest.powerA) : null
    const aMaskedByB = aByB.report(), bMaskedByA = bByA.report()
    const shares = [aMaskedByB.atRiskShare, bMaskedByA.atRiskShare].filter((x): x is number => typeof x === "number")
    const directional = judge("masking.directional", shares.length ? Math.max(...shares) : null)
    const overlapRule = judge("masking.similarity", similarity)
    return { a, b, simultaneousMs: round(together * 1000 / sr), similarity, sharedBandHz, bMinusADb,
      aMaskedByB, bMaskedByA,
      flag: directional.status === "warn" ? "Check the more exposed part with contribution" :
        overlapRule.status === "warn" ? "Check separation by ear" : null,
      evidence: [directional, overlapRule] }
  })
  return { kind: "estimate", pairs: results.sort((x, y) => (y.similarity ?? -1) - (x.similarity ?? -1)),
    rules: disclose(rulesFor("masking")),
    method: "Post-fader taps. Similarity is normalized spectral overlap. Directional risk is target power below a relative threshold in ERB bands: -6 dB at the masker, -10 dB/ERB upward, -20 downward. Forward trace falls 12 dB per 50 ms; time is relative to the selection. No prior history outside selection, spatial unmasking or SPL calibration. Not proof of inaudibility." }
}
