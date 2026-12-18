// Shared analysis rules. Every advisory warning that compares a measurement
// to a threshold is defined here once, so tools, review, docs and tests read
// the same numbers. Rules are engineering heuristics, not taste targets: a
// triggered rule asks for a listen or a check, never an automatic rejection.

export type Comparison = "<" | "<=" | ">" | ">=" | "|x|<" | "|x|>="
export type RuleStatus = "pass" | "warn" | "unknown"

export interface Rule {
  id: string
  tools: string[]
  metric: string
  unit: string
  comparison: Comparison
  threshold: number
  minimumMeanDb?: number
  /** Optional local prominence gate in dB above the surrounding spectrum. */
  minimumProminenceDb?: number
  /** Optional absolute level gate in dBFS; below it the metric is not meaningful. */
  minimumSignalDbfs?: number
  minimumRelativeDb?: number
  /** What the measurement suggests when the rule triggers. */
  reason: string
  /** Next checks or corrections to consider. */
  check: string
}

const rule = (id: string, tools: string[], metric: string, unit: string, comparison: Comparison,
  threshold: number, reason: string, check: string, minimumMeanDb?: number, minimumProminenceDb?: number,
  minimumSignalDbfs?: number): Rule =>
  ({ id, tools, metric, unit, comparison, threshold, reason, check,
    ...(minimumMeanDb === undefined ? {} : { minimumMeanDb }),
    ...(minimumProminenceDb === undefined ? {} : { minimumProminenceDb }),
    ...(minimumSignalDbfs === undefined ? {} : { minimumSignalDbfs }) })

export const RULES = {
  // ---- impact (bar transitions) -------------------------------------------
  "impact.gap": rule("impact.gap", ["impact", "review"], "gapMs", "ms", ">=", 50,
    "A quiet run (below gapThresholdDbfs = max(-60, active baseline RMS - 20 dB)) ends at the boundary and inflates raw downbeat deltas.",
    "Judge sustained change with baseline.full.barLiftDb, not downbeat.full.deltaDb."),
  "impact.noBaseline": rule("impact.noBaseline", ["impact", "review"], "baseline.full.before", "RMS dBFS", "<", -Infinity,
    "The baseline window has no measurable signal.", "Increase baselineBars or check the audioStartBar alignment."),
  "impact.silentDestination": rule("impact.silentDestination", ["impact", "review"], "bars.full.after", "RMS dBFS", "<", -Infinity,
    "The destination bar is digital silence.", "Check routing, mutes and the WAV range; silence may be intended."),
  "impact.noBarLift": rule("impact.noBarLift", ["impact", "review"], "bars.full.deltaDb", "dB", "<=", 0,
    "The destination bar is no louder than the preceding bar.", "If a lift was intended, compare arrangement density and contribution; otherwise pass an intent."),
  "impact.noAttackLift": rule("impact.noAttackLift", ["impact", "review"], "downbeat.full.deltaDb", "dB", "<=", 0,
    "The 30 ms after the downbeat is no louder than the 55 ms before it.", "Check the downbeat hit, pre-boundary tails and sidechain timing."),
  "impact.noBassAttackLift": rule("impact.noBassAttackLift", ["impact", "review"], "downbeat.low.deltaDb", "dB", "<=", 0,
    "Below 120 Hz the downbeat does not rise over the preceding 55 ms.", "Check bass tails, buildup low end and kick/bass entries."),
  "impact.liftExpected": rule("impact.liftExpected", ["impact", "review"], "baseline.full.barLiftDb", "dB", "<=", 0,
    "Intent lift: the destination bar is not louder than the active baseline.", "Add energy, density or register, or reconsider the intent."),
  "impact.liftAttackExpected": rule("impact.liftAttackExpected", ["impact", "review"], "baseline.full.attackLiftDb", "dB", "<=", 0,
    "Intent lift: the downbeat attack is not louder than the active baseline.", "Check the entrance hit and pre-boundary tails."),
  "impact.contrastExpected": rule("impact.contrastExpected", ["impact", "review"], "maxBandChangeDb", "dB", "|x|<", 1.5,
    "Intent contrast: no band (full, low, mid, high) changes by at least the threshold against the active baseline.",
    "Change level, register, density or spectrum at the boundary, or use arrangement to compare parts."),
  "impact.reductionExpected": rule("impact.reductionExpected", ["impact", "review"], "baseline.full.barLiftDb", "dB", ">", -1,
    "Intent reduction/breakdown: the destination bar is not at least 1 dB quieter than the active baseline.",
    "Thin the arrangement or lower levels if a reduction was intended; check that the right bar was selected."),
  "impact.sustainExpected": rule("impact.sustainExpected", ["impact", "review"], "baseline.full.barLiftDb", "dB", "|x|>=", 3,
    "Intent sustain: the level jumps across the boundary although continuity was intended.",
    "Check for unintended entries, exits or automation steps at this bar."),
  "impact.releaseExpected": rule("impact.releaseExpected", ["impact", "review"], "baseline.full.barLiftDb", "dB", ">", 1.5,
    "Intent release: energy rises after the boundary instead of easing or holding.",
    "Check for an unintended entrance or fader step; a release may still keep its downbeat."),

  // ---- mastering ------------------------------------------------------------
  "master.peakGainReduction": rule("master.peakGainReduction", ["master"], "gainReduction.maxDb", "dB", ">", 6,
    "The limiter's largest block gain reduction is high; peaks may flatten audibly.",
    "Audition the loudest passage; lower targetLufs or reduce the peak sources before the limiter."),
  "master.sustainedLimiting": rule("master.sustainedLimiting", ["master"], "gainReduction.activeShare", "share", ">=", 0.5,
    "The limiter reduces gain (>0.1 dB) in at least half of all render blocks while mean reduction is at least 2 dB.",
    "Compare with a lower target or with bus compression earlier; listen for pumping and lost punch.", 2),
  "master.sustainedCompression": rule("master.sustainedCompression", ["master"], "compressor.activeShare", "share", ">=", 0.5,
    "A master-chain compressor reduces gain in at least half of the blocks while mean reduction is at least 3 dB.",
    "Check threshold, ratio and release; confirm the density is deliberate.", 3),
  "master.crestLoss": rule("master.crestLoss", ["master"], "crestLossDb", "dB", ">=", 3,
    "Whole-signal crest factor (sample peak minus RMS) fell by at least the threshold from premaster to master.",
    "Audition drums and accents before and after; the loss may be acceptable for the material."),
  "master.transientLoss": rule("master.transientLoss", ["master"], "transientLossDb.median", "dB", ">=", 2,
    "In the most transient premaster windows, the local peak-to-RMS ratio fell by at least the threshold after mastering.",
    "Audition the listed windows; lower targetLufs, raise the ceiling or shape transients before the limiter."),
  "master.tonalShift": rule("master.tonalShift", ["master"], "centroid.ratio - 1", "ratio", "|x|>=", 0.1,
    "Spectral centroid moved by at least 10% between premaster and master (|ratio - 1|).",
    "Check saturation or EQ on the master chain."),

  // ---- translation / masking / review --------------------------------------
  "translation.cancelled": rule("translation.cancelled", ["translation", "review"], "rmsDbfs", "RMS dBFS", "<", -Infinity,
    "The playback profile cancels the signal to digital silence.", "Check polarity and mid/side processing."),
  "translation.monoTone": rule("translation.monoTone", ["mix", "master", "translation", "review"], "sustainedToneDbfs", "RMS dBFS", ">=", -20,
    "A sustained narrow peak exceeds the level and local prominence thresholds. A solo can do this intentionally.",
    "Compare the named frequency and window at matched level. Check source dynamics and doubling before changing the master.", undefined, 12),
  "translation.loss": rule("translation.loss", ["translation", "review"], "levelChangeDb", "dB", "<", -6,
    "Unmatched RMS falls by more than the threshold under this playback profile.",
    "Compare the foreground with audition on the same profile; loss outside the playback band can be intentional."),
  "translation.monoBass": { minimumRelativeDb: -30, ...rule("translation.monoBass", ["translation", "review"], "monoBassLossDb", "dB", "<", -6,
    "Below 120 Hz, mono fold-down falls by more than the threshold while original bass exceeds the level gate; broadband RMS can still pass.",
    "Check polarity and stereo processing below 120 Hz; sum bass and kick to mono and compare phase.", undefined, undefined, -60) },
  "masking.directional": rule("masking.directional", ["masking"], "atRiskShare", "share", ">=", 0.25,
    "At least a quarter of the target's ERB-band energy sits below the estimated masked threshold of the other part.",
    "Check the more exposed part with contribution; consider register, timing or spectral separation."),
  "masking.similarity": rule("masking.similarity", ["masking"], "similarity", "0..1", ">=", 0.35,
    "Normalized spectral overlap while both parts sound is high.", "Check separation by ear; overlap is not proof of masking."),
  "audibility.masked": rule("audibility.masked", ["audibility", "contribution", "vocalSpace"], "atRiskShare", "share", ">=", 0.75,
    "Most of the target energy is below the estimated masking threshold.",
    "Compare the most and least masked windows. Check timing, overlapping registers and downstream gain."),
  "audibility.quiet": rule("audibility.quiet", ["audibility", "contribution", "vocalSpace"], "relativeToRestDb", "dB", "<", -24,
    "The target is quiet relative to the remaining signal.",
    "Check send and track level during an active phrase. A quiet part in an open register can still be audible."),
  "review.dcOffset": rule("review.dcOffset", ["review"], "channelMean", "linear", "|x|>=", 0.005,
    "A channel mean departs from zero.", "Probe excitation, waveshaping and releases; remove DC at its source."),
  "review.headroom": rule("review.headroom", ["review"], "truePeakDbtp", "dBTP", ">", 0,
    "True peak exceeds 0 dBTP.", "Check loud inserts and gain staging before setting a delivery ceiling."),
  "review.lowConcentration": rule("review.lowConcentration", ["review"], "lowShare", "share", ">=", 0.75,
    "Most spectral power sits below 250 Hz.", "Check band leaders and upper partials of the foreground; may be deliberate."),
  "review.sharedStereo": rule("review.sharedStereo", ["review"], "correlation", "-1..1", ">=", 0.9,
    "The two channels are strongly correlated.", "A centered mix can be intentional; compare against mono if width matters."),

  // ---- reference comparison (mix minus reference; a comparison, not a target)
  "reference.toneBand": rule("reference.toneBand", ["reference", "review"], "tone.bands.smoothedDeltaDb", "dB", "|x|>=", 2.5,
    "A run of 1/3-octave bands differs from the reference by at least the threshold (level-normalized, 3-tap smoothed); reported as an EQ hint.",
    "Find the source layers in that range with mix.bandLeaders before equalizing; keep the difference if it is the intent of this mix."),
  "reference.toneBandStrong": rule("reference.toneBandStrong", ["reference", "review"], "eqHint.measuredDeltaDb", "dB", "|x|>=", 5,
    "The mean band difference of an EQ hint is large; the finding is raised from context to investigate.",
    "Audition the range against the reference at matched loudness."),
  "reference.plr": rule("reference.plr", ["reference", "review"], "dynamics.deltaPlrDb", "dB", "|x|>=", 1.5,
    "Peak-to-loudness ratio (true peak - integrated LUFS) differs from the reference by at least the threshold.",
    "Compare limiter and bus-compressor gain reduction, and transients, before changing loudness."),
  "reference.plrDense": rule("reference.plrDense", ["reference", "review"], "dynamics.deltaPlrDb", "dB", "<=", -3,
    "The mix is markedly denser (lower PLR) than the reference; the finding is raised to investigate.",
    "Check limiter gain reduction and transient loss with master and transients."),
  "reference.subCorrelation": rule("reference.subCorrelation", ["reference", "review"], "stereo.zones.sub.correlation", "-1..1", "<", 0.85,
    "Below 120 Hz the channels are not strongly correlated (one of two width conditions).",
    "Check mono translation of bass and kick."),
  "reference.subSideToMid": rule("reference.subSideToMid", ["reference", "review"], "stereo.zones.sub.sideToMidDb", "dB", ">", -12,
    "Below 120 Hz side energy is within the threshold of mid energy (one of two width conditions).",
    "Check for stereo widening, chorus or panned low parts."),
  "reference.subWiderThanRef": rule("reference.subWiderThanRef", ["reference", "review"], "stereo.zones.sub.deltaCorrelation", "-1..1", "<", -0.1,
    "Below 120 Hz the mix correlation is lower than the reference by more than the threshold. Required together with a width condition.",
    "Compare the sub range of both files in mono."),
  "reference.subOutOfPhase": rule("reference.subOutOfPhase", ["reference", "review"], "stereo.zones.sub.correlation", "-1..1", "<", 0.5,
    "Sub correlation is low enough that mono playback can cancel bass; a triggered sub-width finding is raised to repair.",
    "Sum the sub range to mono and check polarity with phase."),
  "reference.zoneWidth": rule("reference.zoneWidth", ["reference", "review"], "stereo.zones.deltaSideToMidDb", "dB", "|x|>=", 6,
    "Side/mid ratio in a zone above 120 Hz differs from the reference by at least the threshold.",
    "Compare pan pairs, wideners and the room return in this range by ear."),
  "reference.arcContrast": rule("reference.arcContrast", ["reference", "review"], "arc.deltaContrastDb", "dB", "|x|>=", 3,
    "The spread of the 16-point short-term loudness arc differs from the reference by at least the threshold.",
    "Compare section energy with fingerprint; a different arc is a structural choice, not an error."),
  "reference.arcShape": rule("reference.arcShape", ["reference", "review"], "arc.envelopeCorrelation", "-1..1", "<", 0.3,
    "The normalized-time loudness envelopes of mix and reference are weakly correlated.",
    "Different forms produce different arcs; compare only if the forms are meant to match."),

  // ---- vocal stem -----------------------------------------------------------
  "vocal.sibilance": rule("vocal.sibilance", ["vocal", "review"], "sibilance.peakIndexDb", "dB", ">", -6,
    "A 4-10 kHz frame exceeds the voiced-body reference by more than the threshold (overridable with sibilanceThresholdDb).",
    "Try stock.deesser with the suggested settings in listen mode, or automate the sibilant syllables."),
  "vocal.sibilanceStrong": rule("vocal.sibilanceStrong", ["vocal", "review"], "sibilance.peakIndexDb", "dB", ">=", 6,
    "The strongest sibilant burst is well above the voiced body; the finding is raised to repair.",
    "Audition the listed events; check that de-essing does not lisp the consonants."),
  "vocal.maskedBand": rule("vocal.maskedBand", ["vocal", "review"], "intelligibility.band.maskedShare", "share", ">=", 0.5,
    "Within 1-5 kHz, at least half of a band's vocal energy (bands with >= 3% of vocal energy) sits below the bed's masking threshold.",
    "Carve the bed at the listed frequencies (dynamic EQ keyed by the vocal) or move the competing part."),
  "vocal.maskedShare": rule("vocal.maskedShare", ["vocal", "review"], "intelligibility.maskedShare", "share", ">=", 0.5,
    "At least half of all 1-5 kHz vocal energy is masked; the finding is raised to investigate.",
    "Confirm with contribution and masking on the vocal track."),
  "vocal.unvoiced": rule("vocal.unvoiced", ["vocal", "review"], "pitch.voicedRatio", "share", "<", 0.2,
    "Few active frames are pitched; pitch metrics are unreliable.",
    "The stem may be spoken, whispered, heavily effected or not a lead vocal."),
  "vocal.pitchDrift": rule("vocal.pitchDrift", ["vocal", "review"], "pitch.driftCentsPerSecond", "cents/s", ">=", 15,
    "The median slope of sustained voiced runs is high.", "Compare against the intended melody; scoops and slides also read as drift."),
  "vocal.pitchSpread": rule("vocal.pitchSpread", ["vocal", "review"], "pitch.stabilityCents", "cents", ">=", 30,
    "The median spread of sustained voiced runs is wide.", "Compare against the intended melody; vibrato and ornaments widen the spread."),

  // ---- section roles (audio) ------------------------------------------------
  "section.setupPeak": rule("section.setupPeak", ["section", "review"], "peakDbfs", "dBFS", ">", -1,
    "A section judged as setup (intro/breakdown/outro/interlude role, a quiet intent or expectLift:false) peaks near full scale.",
    "Check which element peaks; headroom here leaves room for later lifts. A loud setup can be deliberate."),
  "section.liftLoudness": rule("section.liftLoudness", ["section", "review"], "deltaLufs", "LU", "<", 1,
    "A section expected to lift is less than the threshold louder than the comparison section (one of three lift axes).",
    "Add level or density, or mark the plateau with expectLift:false or an intent."),
  "section.liftBrightness": rule("section.liftBrightness", ["section", "review"], "centroidRatio - 1", "ratio", "<", 0.05,
    "A section expected to lift is less than 5% brighter (spectral centroid) than the comparison section (one of three lift axes).",
    "Consider brighter or denser upper parts if a lift was intended."),
  "section.liftWidth": rule("section.liftWidth", ["section", "review"], "deltaSideToMidDb", "dB", "<", 1,
    "A section expected to lift is less than the threshold wider (side/mid) than the comparison section (one of three lift axes).",
    "Consider wider layers if a lift was intended; width is optional."),
  "section.prepBuild": rule("section.prepBuild", ["section", "review"], "lastQuarterMinusFirstQuarterDb", "dB", "<", 1,
    "Before a section expected to lift, level rises by less than the threshold from the first to the last quarter (one of two preparation cues).",
    "A ramp (filter, level, density) is one way to prepare; a deliberate pull-back is another."),
  "section.prepPullback": rule("section.prepPullback", ["section", "review"], "lastTenthMinusSectionDb", "dB", ">", -6,
    "Before a section expected to lift, the final tenth does not drop by the threshold below the section level (one of two preparation cues).",
    "If a flat approach is intended, set intent sustain or expectLift:false on the next section."),
} as const satisfies Record<string, Rule>

export type RuleId = keyof typeof RULES

export interface RuleEvidence {
  rule: RuleId
  metric: string
  value: number | null
  comparison: Comparison
  threshold: number | null
  condition?: string
  unit: string
  status: RuleStatus
  reason: string
  check: string
  note?: string
}

/** True when value meets the trigger condition. */
export function triggers(r: Rule, value: number): boolean {
  switch (r.comparison) {
    case "<": return value < r.threshold
    case "<=": return value <= r.threshold
    case ">": return value > r.threshold
    case ">=": return value >= r.threshold
    case "|x|<": return Math.abs(value) < r.threshold
    case "|x|>=": return Math.abs(value) >= r.threshold
  }
}

/** Judge one value. null means unmeasurable, unless nullTriggers (e.g. silence rules).
 *  `threshold` replaces the rule default when a caller supplied its own (the evidence notes it). */
export function judge(id: RuleId, value: number | null | undefined, nullTriggers = false, threshold?: number): RuleEvidence {
  const base: Rule = RULES[id]
  const custom = threshold !== undefined && Number.isFinite(threshold) && threshold !== base.threshold
  const r: Rule = custom ? { ...base, threshold } : base
  const v = value === undefined || value === null || !Number.isFinite(value) ? null : value
  const status: RuleStatus = v === null ? (nullTriggers ? "warn" : "unknown") : triggers(r, v) ? "warn" : "pass"
  // Status uses the raw value; the reported value is rounded for reading.
  return { rule: id, metric: r.metric, value: v === null ? null : Math.round(v * 1000) / 1000, comparison: r.comparison,
    ...(Number.isFinite(r.threshold) ? { threshold: r.threshold } : { threshold: null, condition: "no measurable signal" }),
    unit: r.unit, status, reason: r.reason, check: r.check,
    ...(custom ? { note: `caller threshold ${threshold} replaces default ${base.threshold}` } : {}) }
}

/** Combined status of alternative cues: any passing cue passes; otherwise any
 *  measured trigger warns; all unmeasurable is unknown. */
export function allWarn(evidence: RuleEvidence[]): RuleStatus {
  if (evidence.some(e => e.status === "pass")) return "pass"
  return evidence.some(e => e.status === "warn") ? "warn" : "unknown"
}

/** Rule definitions used by a tool, for disclosure next to its results. */
export function rulesFor(tool?: string): Rule[] {
  const all = Object.values(RULES) as Rule[]
  return tool ? all.filter(r => r.tools.includes(tool)) : all
}

/** One-line warning carrying the measured value and its threshold. */
export function warningText(e: RuleEvidence): string {
  const shown = e.value === null ? "unmeasurable" : `${e.value} ${e.unit}`
  const limit = Number.isFinite(e.threshold) ? `; rule ${e.metric} ${e.comparison} ${e.threshold}` : ""
  return `${e.reason} (${e.metric} = ${shown}${limit})`
}

/** JSON-safe disclosure (-Infinity thresholds mean "no signal"). */
export function disclose(rules: Rule[]) {
  return rules.map(r => ({ ...r, threshold: Number.isFinite(r.threshold) ? r.threshold : null,
    ...(Number.isFinite(r.threshold) ? {} : { condition: "no measurable signal" }) }))
}

// ---- section intent --------------------------------------------------------

export const INTENTS = ["lift", "contrast", "reduction", "sustain", "release"] as const
export type Intent = typeof INTENTS[number]
/** Aliases map common section words to the measurable intent they imply. */
export const INTENT_ALIASES: Record<string, Intent> = { breakdown: "reduction" }

export const INTENT_HELP: Record<Intent | "breakdown", string> = {
  lift: "Expect the destination bar and its attack to exceed the active baseline.",
  contrast: "Expect at least one band (full, low, mid, high) to change by 1.5 dB or more, in either direction.",
  reduction: "Expect the destination bar to be at least 1 dB quieter than the active baseline. Lift warnings are suppressed.",
  breakdown: "Alias of reduction.",
  sustain: "Expect continuity: |bar lift| below 3 dB. Lift and onset-cue warnings are suppressed.",
  release: "Expect energy to ease or hold: bar lift at most 1.5 dB. Lift and gap warnings are suppressed.",
}

export function parseIntent(value: unknown, where = "intent"): Intent {
  if (typeof value === "string") {
    const key = value.trim().toLowerCase()
    if ((INTENTS as readonly string[]).includes(key)) return key as Intent
    if (Object.hasOwn(INTENT_ALIASES, key)) return INTENT_ALIASES[key]!
  }
  throw Object.assign(Error(`${where} must be one of ${[...INTENTS, ...Object.keys(INTENT_ALIASES)].join(", ")}; got ${JSON.stringify(value)}`), {
    code: "BAD_INTENT",
    details: { expected: [...INTENTS, ...Object.keys(INTENT_ALIASES)], actual: value,
      suggestions: [`Use e.g. {"21":"breakdown"} or intent:"lift"`] },
  })
}

/** Parse {"21":"breakdown"} or [{bar:21,intent:"breakdown"}] into a bar→intent map. */
export function parseSectionIntents(value: unknown): Map<number, Intent> {
  const out = new Map<number, Intent>()
  if (value === undefined) return out
  const rows: [unknown, unknown][] = Array.isArray(value)
    ? value.map(r => [(r as { bar?: unknown })?.bar, (r as { intent?: unknown })?.intent])
    : value !== null && typeof value === "object" ? Object.entries(value) : []
  if (!rows.length && !(Array.isArray(value) || (value && typeof value === "object")))
    throw Object.assign(Error("sectionIntents must be an object like {\"21\":\"breakdown\"}"), { code: "BAD_INTENT" })
  if (rows.length > 256) throw Object.assign(Error("sectionIntents accepts at most 256 bars"), { code: "BAD_INTENT" })
  for (const [k, v] of rows) {
    const bar = typeof k === "number" ? k : typeof k === "string" && /^\d+$/.test(k) ? Number(k) : NaN
    if (!Number.isSafeInteger(bar) || bar < 2)
      throw Object.assign(Error(`sectionIntents bar ${JSON.stringify(k)} must be an integer >= 2 (a transition into that bar)`), {
        code: "BAD_INTENT", details: { entity: { kind: "bar", id: k }, expected: "integer >= 2" } })
    out.set(bar, parseIntent(v, `sectionIntents[${bar}]`))
  }
  return out
}
