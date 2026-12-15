import type { Report, FingerprintSection } from "./perception.ts"
import type { CritiqueCheck } from "./critique.ts"
import type { integrity } from "./lab.ts"
import type { translation } from "./listening.ts"
import type { ReferenceComparison } from "./reference.ts"
import type { VocalAnalysis } from "./vocal.ts"
import { RULES, triggers } from "./rules.ts"

export interface Finding {
  id: string
  priority: "repair" | "investigate" | "context"
  observation: string
  evidence: Record<string, unknown>
  investigate: string
  nextTools: string[]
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
    nextTools: ["probe", "contribution"],
  })
  const peak = report.levels.truePeakDbtp.value
  const headroom = RULES["review.headroom"]
  if (peak !== undefined && triggers(headroom, peak)) out.push({
    id: "headroom", priority: "investigate", observation: "True peak exceeds 0 dBTP.",
    evidence: { truePeakDbtp: peak, rule: headroom.id, trigger: headroom.threshold, comparison: headroom.comparison }, investigate: "Check loud inserts and gain staging before setting a delivery ceiling.",
    nextTools: ["mix", "verify"],
  })
  for (const p of playback.profiles) if (p.warning) out.push({
    id: `translation-${p.name}`, priority: "investigate", observation: p.warning,
    evidence: { profile: p.name, levelChangeDb: p.levelChangeDb, method: playback.method, rule: p.evidence.rule,
      trigger: Number.isFinite(p.evidence.threshold) ? p.evidence.threshold : null, comparison: p.evidence.comparison },
    investigate: p.name === "mono" ? "Check polarity and stereo effects on the same passage." :
      "Compare the foreground before and after filtering. Loss can be intentional if its energy lies outside this playback band.",
    nextTools: ["audition", "contribution", "translation"],
  })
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
      nextTools: ["mix", "timbre", "masking", "contribution"] })
  }
  const correlation = report.stereo.correlation.value
  const stereoRule = RULES["review.sharedStereo"]
  if (report.channels === 2 && correlation !== undefined && triggers(stereoRule, correlation))
    out.push({ id: "shared-stereo", priority: "context", observation: "The two channels are strongly correlated.",
      evidence: { correlation, rule: stereoRule.id, trigger: stereoRule.threshold, comparison: stereoRule.comparison, midSideDb: report.stereo.midSideDb.value ?? null },
      investigate: "A centered mix can be intentional. If width matters, compare the room return and pan pairs against mono.",
      nextTools: ["contribution", "translation"] })
  if (report.tone.centroidHz.value === undefined) out.push({
    id: "unknown-spectrum", priority: "context", observation: "Insufficient spectral evidence.",
    evidence: { reason: report.tone.centroidHz.reason, durationMs: report.durationMs },
    investigate: "Check the render range and routing; try a longer active passage.", nextTools: ["sheet", "mix"],
  })
  for (const c of checks) if (c.status === "warn" || c.status === "fail") {
    const section = c.id.startsWith("section-")
    out.push({ id: `score-${c.id}`, priority: section ? "investigate" : "context", observation: c.evidence,
      evidence: { source: section ? "section-role" : "score", status: c.status }, investigate: c.suggestion,
      nextTools: section ? ["impact", "audition", "fingerprint"] : ["preflight", "layers"] })
  }
  return out
}

const f = (v: number | null | undefined) => v ?? "n/a"

/** Mix-vs-reference findings, ranked repair > investigate > context. A reference is a comparison, never a target. */
export function referenceFindings(r: ReferenceComparison): Finding[] {
  const out: Finding[] = []
  const { dynamics: d, stereo, arc, tone } = r
  for (const h of tone.eqHints) {
    const gain = h.suggestedGainDb as number, delta = h.measuredDeltaDb as number
    out.push({ id: `reference-tone-${h.fromHz}-${h.toHz}`, priority: Math.abs(delta) >= 5 ? "investigate" : "context",
      observation: `Mix has ${Math.abs(delta)} dB ${delta > 0 ? "more" : "less"} energy than the reference at ${h.fromHz}-${h.toHz} Hz (level-normalized).`,
      evidence: { hint: h, tiltDeltaDbPerOctave: tone.tiltDeltaDbPerOctave },
      investigate: `Try a ${h.shape} near ${h.centerHz} Hz of about ${gain} dB on the mix, or find the source layers in that range with mix.bandLeaders. Keep it if the difference is the intent of this mix.`,
      nextTools: ["mix", "masking", "contribution"] })
  }
  if (d.deltaPlrDb !== null && Math.abs(d.deltaPlrDb) >= 1.5)
    out.push({ id: "reference-plr", priority: d.deltaPlrDb <= -3 ? "investigate" : "context",
      observation: `Peak-to-loudness ratio is ${Math.abs(d.deltaPlrDb)} dB ${d.deltaPlrDb < 0 ? "lower (denser, more limited)" : "higher (more dynamic)"} than the reference.`,
      evidence: { mixPlrDb: d.mixPlrDb, refPlrDb: d.refPlrDb, deltaPlrDb: d.deltaPlrDb, mixLufs: d.mixLufs, refLufs: d.refLufs, deltaLraLu: d.deltaLraLu },
      investigate: d.deltaPlrDb < 0 ? "Check limiter and bus-compressor gain reduction before raising loudness further; compare transients with transients." :
        "A higher PLR leaves loudness headroom; confirm the target loudness before adding limiting.",
      nextTools: ["master", "transients", "verify"] })
  const sub = stereo.zones[0]
  if (sub.correlation !== null && sub.refCorrelation !== null && sub.sideToMidDb !== null &&
    (sub.correlation < 0.85 || sub.sideToMidDb > -12) && sub.correlation < sub.refCorrelation - 0.1)
    out.push({ id: "reference-sub-width", priority: sub.correlation < 0.5 ? "repair" : "investigate",
      observation: `Below 120 Hz the mix is wider than the reference (correlation ${sub.correlation} vs ${f(sub.refCorrelation)}, side/mid ${sub.sideToMidDb} dB).`,
      evidence: { zone: sub },
      investigate: "Sum the sub range to mono (bass and kick above all) and check the mono translation. Wide low frequencies cost headroom and cancel on mono playback.",
      nextTools: ["phase", "translation", "contribution"] })
  for (const z of stereo.zones.slice(sub ? 1 : 0)) if (z.deltaSideToMidDb !== null && Math.abs(z.deltaSideToMidDb) >= 6)
    out.push({ id: `reference-width-${z.name}`, priority: "context",
      observation: `${z.name} (${z.loHz}-${z.hiHz} Hz) is ${Math.abs(z.deltaSideToMidDb)} dB ${z.deltaSideToMidDb > 0 ? "wider" : "narrower"} than the reference (side/mid).`,
      evidence: { zone: z }, investigate: "Compare pan pairs, widening effects and the room return in this range against the reference by ear.",
      nextTools: ["contribution", "translation"] })
  if ((arc.deltaContrastDb !== null && Math.abs(arc.deltaContrastDb) >= 3) || (arc.envelopeCorrelation !== null && arc.envelopeCorrelation < 0.3))
    out.push({ id: "reference-arc", priority: "context",
      observation: `Loudness arc differs from the reference (contrast ${f(arc.mixContrastDb)} vs ${f(arc.refContrastDb)} dB, envelope correlation ${f(arc.envelopeCorrelation)}).`,
      evidence: { arc: { ...arc, mixLufs: undefined, refLufs: undefined } },
      investigate: "Compare section energy (fingerprint) between the two forms; a different arc is a structural choice, not an error.",
      nextTools: ["fingerprint", "impact"] })
  const rank = { repair: 0, investigate: 1, context: 2 }
  return out.sort((a, b) => rank[a.priority] - rank[b.priority])
}

/** Findings for a supplied vocal stem (and optional backing bed). */
export function vocalFindings(r: VocalAnalysis): Finding[] {
  const out: Finding[] = []
  const { pitch: p, sibilance: s, intelligibility: i } = r
  if (s.eventCount && s.peakIndexDb !== null && s.suggestion)
    out.push({ id: "vocal-sibilance", priority: s.peakIndexDb >= 6 ? "repair" : "investigate",
      observation: `${s.eventCount} sibilant event(s); the strongest 4-10 kHz burst is ${s.peakIndexDb} dB relative to voiced body, near ${s.events[0].peakHz} Hz at ${s.events[0].atMs} ms.`,
      evidence: { threshold: s.thresholdDb, events: s.events, deesser: s.suggestion },
      investigate: "Try stock.deesser with the suggested frequency and threshold in listen mode, or automate the sibilant syllables. Check the sound, not only the number.",
      nextTools: ["audition", "device", "contribution"] })
  if (i && i.maskedBands.length)
    out.push({ id: "vocal-masking", priority: (i.maskedShare ?? 0) >= 0.5 ? "investigate" : "context",
      observation: `${Math.round((i.maskedShare ?? 0) * 100)}% of 1-5 kHz vocal energy sits below the bed's masking threshold, worst near ${i.maskedBands[0].centerHz} Hz.`,
      evidence: { vocalToBedDb: i.vocalToBedDb, maskedBands: i.maskedBands, carve: i.carve },
      investigate: "Carve the bed (dynamic EQ keyed by the vocal) at the listed frequencies, or move the competing part. Confirm with contribution.",
      nextTools: ["masking", "contribution", "mix"] })
  if (p.voicedRatio !== null && p.voicedRatio < 0.2)
    out.push({ id: "vocal-unvoiced", priority: "context", observation: `Only ${Math.round(p.voicedRatio * 100)}% of active frames are pitched.`,
      evidence: { voicedRatio: p.voicedRatio, activeFrames: p.activeFrames }, investigate: "The stem may be spoken, whispered, heavily effected or not a lead vocal; pitch metrics are unreliable here.",
      nextTools: ["inspect"] })
  else if ((p.driftCentsPerSecond ?? 0) >= 15 || (p.stabilityCents ?? 0) >= 30)
    out.push({ id: "vocal-pitch-drift", priority: "context", observation: `Sustained pitch wanders (drift ${f(p.driftCentsPerSecond)} cents/s, spread ${f(p.stabilityCents)} cents).`,
      evidence: { drift: p.driftCentsPerSecond, stabilityCents: p.stabilityCents, vibrato: p.vibrato },
      investigate: "Compare against the intended melody; deliberate scoops and slides also read as drift.", nextTools: ["audition", "probe"] })
  return out
}
