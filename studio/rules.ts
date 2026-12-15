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
  /** What the measurement suggests when the rule triggers. */
  reason: string
  /** Next checks or corrections to consider. */
  check: string
}

const rule = (id: string, tools: string[], metric: string, unit: string, comparison: Comparison,
  threshold: number, reason: string, check: string, minimumMeanDb?: number): Rule =>
  ({ id, tools, metric, unit, comparison, threshold, reason, check, ...(minimumMeanDb === undefined ? {} : { minimumMeanDb }) })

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
  "translation.loss": rule("translation.loss", ["translation", "review"], "levelChangeDb", "dB", "<", -6,
    "Unmatched RMS falls by more than the threshold under this playback profile.",
    "Compare the foreground with audition on the same profile; loss outside the playback band can be intentional."),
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

/** Judge one value. null means unmeasurable, unless nullTriggers (e.g. silence rules). */
export function judge(id: RuleId, value: number | null | undefined, nullTriggers = false): RuleEvidence {
  const r: Rule = RULES[id]
  const v = value === undefined || value === null || !Number.isFinite(value) ? null : value
  const status: RuleStatus = v === null ? (nullTriggers ? "warn" : "unknown") : triggers(r, v) ? "warn" : "pass"
  // Status uses the raw value; the reported value is rounded for reading.
  return { rule: id, metric: r.metric, value: v === null ? null : Math.round(v * 1000) / 1000, comparison: r.comparison,
    ...(Number.isFinite(r.threshold) ? { threshold: r.threshold } : { threshold: null, condition: "no measurable signal" }),
    unit: r.unit, status, reason: r.reason, check: r.check }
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
