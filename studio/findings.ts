import type { Report, FingerprintSection } from "./perception.ts"
import type { CritiqueCheck } from "./critique.ts"
import type { integrity } from "./lab.ts"
import type { translation } from "./listening.ts"
import type { ReferenceComparison } from "./reference.ts"
import type { VocalAnalysis } from "./vocal.ts"
import { judge, RULES, triggers, type RuleEvidence } from "./rules.ts"

export interface Finding {
  id: string
  priority: "repair" | "investigate" | "context"
  observation: string
  evidence: Record<string, unknown>
  investigate: string
  nextTools: string[]
  /** Rules behind this finding: id, metric, measured value, comparison, threshold and status.
   *  Escalation rules (status "pass") explain why the priority was not raised. */
  rules?: RuleEvidence[]
}

/** Order by engineering urgency, not taste. Rules are disclosed with
 * their evidence so a client can disagree or supply its own rubric. */
export function findings(report: Report, signal: ReturnType<typeof integrity>,
  playback: ReturnType<typeof translation>, sections: FingerprintSection[], checks: CritiqueCheck[]) {
  const out: Finding[] = []
  if (signal.railWindows) out.push({
    id: "stuck-output", priority: "repair", observation: "Sustained nonzero samples with almost no variation.",
    evidence: { windows100ms: signal.railWindows, spans: signal.rails, sampleRate: report.sampleRate },
    investigate: "Isolate affected passages. Check envelopes after gate-off and nonlinear feedback before changing gain.",
    nextTools: ["mix", "contribution", "probe"],
  })
  const dc = RULES["review.dcOffset"]
  if (signal.dc.some(v => triggers(dc, v))) out.push({
    id: "dc-offset", priority: "investigate", observation: `A channel mean reaches ${dc.threshold} in magnitude.`,
    evidence: { channelMeans: signal.dc, rule: dc.id, trigger: dc.threshold, comparison: dc.comparison }, investigate: "Probe excitation, waveshaping and releases. Remove DC at its source.",
    nextTools: ["probe", "contribution"], rules: [judge("review.dcOffset", Math.max(...signal.dc.map(Math.abs)))],
  })
  const peak = report.levels.truePeakDbtp.value
  const headroom = RULES["review.headroom"]
  if (peak !== undefined && triggers(headroom, peak)) out.push({
    id: "headroom", priority: "investigate", observation: "True peak exceeds 0 dBTP.",
    evidence: { truePeakDbtp: peak, rule: headroom.id, trigger: headroom.threshold, comparison: headroom.comparison }, investigate: "Check loud inserts and gain staging before setting a delivery ceiling.",
    nextTools: ["mix", "verify"], rules: [judge("review.headroom", peak)],
  })
  for (const p of playback.profiles) if (p.warning) {
    const bass = p.monoBass
    const bassWarn = bass?.evidence.status === "warn"
    const primary = bassWarn && p.evidence.status !== "warn" ? bass!.evidence : p.evidence
    const rules: RuleEvidence[] = [p.evidence as RuleEvidence]
    if (bass) rules.push(bass.evidence)
    out.push({
      id: `translation-${p.name}`, priority: "investigate", observation: p.warning,
      evidence: { profile: p.name, levelChangeDb: p.levelChangeDb, method: playback.method, rule: primary.rule,
        trigger: Number.isFinite(primary.threshold) ? primary.threshold : null, comparison: primary.comparison,
        ...(bass ? { monoBass: { lowPassHz: bass.lowPassHz, originalDbfs: bass.originalDbfs, monoDbfs: bass.monoDbfs,
          lossDb: bass.lossDb, cancelled: bass.cancelled, minimumBassDbfs: bass.minimumBassDbfs } } : {}) },
      investigate: p.name === "mono"
        ? (bassWarn ? "Check polarity and stereo effects below 120 Hz on the same passage; sum bass and kick to mono and compare phase."
          : "Check polarity and stereo effects on the same passage.")
        : "Compare the foreground before and after filtering. Loss can be intentional if its energy lies outside this playback band.",
      nextTools: ["audition", "contribution", "translation"], rules,
    })
  }
  // Report the mono cue once. Detailed checks can also expose a note
  // that was attenuated or cancelled on fold-down.
  const mono = playback.profiles.find(p => p.name === "mono")?.monoTones
  const channels = playback.profiles.find(p => p.name === "original")?.monoTones?.channels
  const addTone = (id: string, tones: typeof mono) => {
    if (!tones) return
    const peak = tones.evidence.status === "warn" ? tones.peaks[0] : tones.intermittent ?? tones.maskedPeak
    if (!peak) return
    out.push({ id, priority: "context",
      observation: tones.input + ": " + (tones.evidence.note ??
        `Persistent peak near ${peak.hz} Hz at ${peak.atMs} ms (${peak.rmsDbfs} dBFS RMS).`),
      evidence: { peak, input: tones.input, sampleRate: tones.sampleRate },
      investigate: tones.evidence.check, nextTools: ["mix", "contribution", "audition"], rules: [tones.evidence] })
  }
  addTone("mono-tone", mono)
  addTone("left-tone", channels?.left)
  addTone("right-tone", channels?.right)
  const lowShare = (bands: Report["tone"]["bands"]) => {
    const low = bands.filter(b => b.hiHz <= 250)
    return low.length && low.every(b => b.fraction !== null)
      ? +low.reduce((s, b) => s + b.fraction!, 0).toFixed(3) : null
  }
  const low = lowShare(report.tone.bands)
  const lowRule = RULES["review.lowConcentration"]
  if (low !== null && triggers(lowRule, low)) {
    const windows = sections.map(s => ({ fromMs: s.fromMs, toMs: s.toMs, share: lowShare(s.bands ?? []) }))
      .filter(s => s.share !== null).sort((a, b) => b.share! - a.share!).slice(0, 3)
    out.push({ id: "low-concentration", priority: "investigate",
      observation: `${+(low * 100).toFixed(1)}% of spectral power is below 250 Hz.`,
      evidence: { fraction: low, rule: lowRule.id, trigger: lowRule.threshold, comparison: lowRule.comparison, strongestSections: windows },
      investigate: "Check mix.bandLeaders and the upper partials of intended foreground parts. Compare removing a low layer before boosting treble. Bass concentration may be deliberate.",
      nextTools: ["mix", "timbre", "masking", "contribution"], rules: [judge("review.lowConcentration", low)] })
  }
  const correlation = report.stereo.correlation.value
  const stereoRule = RULES["review.sharedStereo"]
  if (report.channels === 2 && correlation !== undefined && triggers(stereoRule, correlation))
    out.push({ id: "shared-stereo", priority: "context", observation: "The two channels are strongly correlated.",
      evidence: { correlation, rule: stereoRule.id, trigger: stereoRule.threshold, comparison: stereoRule.comparison, midSideDb: report.stereo.midSideDb.value ?? null },
      investigate: "A centered mix can be intentional. If width matters, compare the room return and pan pairs against mono.",
      nextTools: ["contribution", "translation"], rules: [judge("review.sharedStereo", correlation)] })
  if (report.tone.centroidHz.value === undefined) out.push({
    id: "unknown-spectrum", priority: "context", observation: "Insufficient spectral evidence.",
    evidence: { reason: report.tone.centroidHz.reason, durationMs: report.durationMs },
    investigate: "Check the render range and routing; try a longer active passage.", nextTools: ["sheet", "mix"],
  })
  for (const c of checks) if (c.status === "warn" || c.status === "fail") {
    const section = c.id.startsWith("section-")
    out.push({ id: `score-${c.id}`, priority: section ? "investigate" : "context", observation: c.evidence,
      evidence: { source: section ? "section-role" : "score", status: c.status, ...(c.context ? { context: c.context } : {}) },
      investigate: c.suggestion, nextTools: section ? ["impact", "audition", "fingerprint"] : ["preflight", "layers"],
      ...(c.rules?.length ? { rules: c.rules } : {}) })
  }
  return out
}

const f = (v: number | null | undefined) => v ?? "n/a"
const warns = (e: RuleEvidence) => e.status === "warn"
const rank = { repair: 0, investigate: 1, context: 2 }

/** Mix-vs-reference findings, ranked repair > investigate > context. A reference is a comparison, never a target.
 *  Every trigger and escalation comes from rules.ts and is returned on the finding. */
export function referenceFindings(r: ReferenceComparison): Finding[] {
  const out: Finding[] = []
  const { dynamics: d, stereo, arc, tone } = r
  for (const h of tone.eqHints) {
    const gain = h.suggestedGainDb as number, delta = h.measuredDeltaDb as number
    const strong = judge("reference.toneBandStrong", delta)
    out.push({ id: `reference-tone-${h.fromHz}-${h.toHz}`, priority: warns(strong) ? "investigate" : "context",
      observation: `Mix has ${Math.abs(delta)} dB ${delta > 0 ? "more" : "less"} energy than the reference at ${h.fromHz}-${h.toHz} Hz (level-normalized).`,
      evidence: { hint: h, tiltDeltaDbPerOctave: tone.tiltDeltaDbPerOctave },
      investigate: `Try a ${h.shape} near ${h.centerHz} Hz of about ${gain} dB on the mix, or find the source layers in that range with mix.bandLeaders. Keep it if the difference is the intent of this mix.`,
      nextTools: ["mix", "masking", "contribution"], rules: [judge("reference.toneBand", delta), strong] })
  }
  const plr = judge("reference.plr", d.deltaPlrDb)
  if (warns(plr) && d.deltaPlrDb !== null) {
    const dense = judge("reference.plrDense", d.deltaPlrDb)
    out.push({ id: "reference-plr", priority: warns(dense) ? "investigate" : "context",
      observation: `Peak-to-loudness ratio is ${Math.abs(d.deltaPlrDb)} dB ${d.deltaPlrDb < 0 ? "lower (denser, more limited)" : "higher (more dynamic)"} than the reference.`,
      evidence: { mixPlrDb: d.mixPlrDb, refPlrDb: d.refPlrDb, deltaPlrDb: d.deltaPlrDb, mixLufs: d.mixLufs, refLufs: d.refLufs, deltaLraLu: d.deltaLraLu },
      investigate: d.deltaPlrDb < 0 ? "Check limiter and bus-compressor gain reduction before raising loudness further; compare transients with transients." :
        "A higher PLR leaves loudness headroom; confirm the target loudness before adding limiting.",
      nextTools: ["master", "transients", "verify"], rules: [plr, dense] })
  }
  const sub = stereo.zones[0]
  if (sub) {
    const corr = judge("reference.subCorrelation", sub.correlation), side = judge("reference.subSideToMid", sub.sideToMidDb)
    const wider = judge("reference.subWiderThanRef", sub.deltaCorrelation)
    if ((warns(corr) || warns(side)) && warns(wider)) {
      const phase = judge("reference.subOutOfPhase", sub.correlation)
      out.push({ id: "reference-sub-width", priority: warns(phase) ? "repair" : "investigate",
        observation: `Below 120 Hz the mix is wider than the reference (correlation ${sub.correlation} vs ${f(sub.refCorrelation)}, side/mid ${sub.sideToMidDb} dB).`,
        evidence: { zone: sub, condition: "(subCorrelation or subSideToMid) and subWiderThanRef" },
        investigate: "Sum the sub range to mono (bass and kick above all) and check the mono translation. Wide low frequencies cost headroom and cancel on mono playback.",
        nextTools: ["phase", "translation", "contribution"], rules: [corr, side, wider, phase] })
    }
  }
  for (const z of stereo.zones.slice(sub ? 1 : 0)) {
    const width = judge("reference.zoneWidth", z.deltaSideToMidDb)
    if (warns(width) && z.deltaSideToMidDb !== null)
      out.push({ id: `reference-width-${z.name}`, priority: "context",
        observation: `${z.name} (${z.loHz}-${z.hiHz} Hz) is ${Math.abs(z.deltaSideToMidDb)} dB ${z.deltaSideToMidDb > 0 ? "wider" : "narrower"} than the reference (side/mid).`,
        evidence: { zone: z }, investigate: "Compare pan pairs, widening effects and the room return in this range against the reference by ear.",
        nextTools: ["contribution", "translation"], rules: [width] })
  }
  const contrast = judge("reference.arcContrast", arc.deltaContrastDb), shape = judge("reference.arcShape", arc.envelopeCorrelation)
  if (warns(contrast) || warns(shape))
    out.push({ id: "reference-arc", priority: "context",
      observation: `Loudness arc differs from the reference (contrast ${f(arc.mixContrastDb)} vs ${f(arc.refContrastDb)} dB, envelope correlation ${f(arc.envelopeCorrelation)}).`,
      evidence: { arc: { ...arc, mixLufs: undefined, refLufs: undefined } },
      investigate: "Compare section energy (fingerprint) between the two forms; a different arc is a structural choice, not an error.",
      nextTools: ["fingerprint", "impact"], rules: [contrast, shape] })
  return out.sort((a, b) => rank[a.priority] - rank[b.priority])
}

/** Findings for a supplied vocal stem (and optional backing bed). */
export function vocalFindings(r: VocalAnalysis): Finding[] {
  const out: Finding[] = []
  const { pitch: p, sibilance: s, intelligibility: i } = r
  const sib = judge("vocal.sibilance", s.peakIndexDb, false, s.thresholdDb)
  if (s.eventCount && s.peakIndexDb !== null && s.suggestion && warns(sib)) {
    const strong = judge("vocal.sibilanceStrong", s.peakIndexDb)
    out.push({ id: "vocal-sibilance", priority: warns(strong) ? "repair" : "investigate",
      observation: `${s.eventCount} sibilant event(s); the strongest 4-10 kHz burst is ${s.peakIndexDb} dB relative to voiced body, near ${s.events[0].peakHz} Hz at ${s.events[0].atMs} ms.`,
      evidence: { threshold: s.thresholdDb, events: s.events, deesser: s.suggestion },
      investigate: "Try stock.deesser with the suggested frequency and threshold in listen mode, or automate the sibilant syllables. Check the sound, not only the number.",
      nextTools: ["audition", "device", "contribution"], rules: [sib, strong] })
  }
  if (i && i.maskedBands.length) {
    const share = judge("vocal.maskedShare", i.maskedShare)
    out.push({ id: "vocal-masking", priority: warns(share) ? "investigate" : "context",
      observation: `${Math.round((i.maskedShare ?? 0) * 100)}% of 1-5 kHz vocal energy sits below the bed's masking threshold, worst near ${i.maskedBands[0].centerHz} Hz.`,
      evidence: { vocalToBedDb: i.vocalToBedDb, maskedBands: i.maskedBands, carve: i.carve },
      investigate: "Carve the bed (dynamic EQ keyed by the vocal) at the listed frequencies, or move the competing part. Confirm with contribution.",
      nextTools: ["masking", "contribution", "mix"], rules: [judge("vocal.maskedBand", i.maskedBands[0].maskedShare), share] })
  }
  const unvoiced = judge("vocal.unvoiced", p.voicedRatio)
  const drift = judge("vocal.pitchDrift", p.driftCentsPerSecond), spread = judge("vocal.pitchSpread", p.stabilityCents)
  if (warns(unvoiced) && p.voicedRatio !== null)
    out.push({ id: "vocal-unvoiced", priority: "context", observation: `Only ${Math.round(p.voicedRatio * 100)}% of active frames are pitched.`,
      evidence: { voicedRatio: p.voicedRatio, activeFrames: p.activeFrames }, investigate: "The stem may be spoken, whispered, heavily effected or not a lead vocal; pitch metrics are unreliable here.",
      nextTools: ["inspect"], rules: [unvoiced] })
  else if (warns(drift) || warns(spread))
    out.push({ id: "vocal-pitch-drift", priority: "context", observation: `Sustained pitch wanders (drift ${f(p.driftCentsPerSecond)} cents/s, spread ${f(p.stabilityCents)} cents).`,
      evidence: { drift: p.driftCentsPerSecond, stabilityCents: p.stabilityCents, vibrato: p.vibrato },
      investigate: "Compare against the intended melody; deliberate scoops and slides also read as drift.", nextTools: ["audition", "probe"],
      rules: [drift, spread] })
  return out
}

/** Merge finding lists and keep the engineering-urgency order. */
export function rankFindings(...lists: Finding[][]): Finding[] {
  return lists.flat().sort((a, b) => rank[a.priority] - rank[b.priority])
}
