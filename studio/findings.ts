import type { Report, FingerprintSection } from "./perception.ts"
import type { CritiqueCheck } from "./critique.ts"
import type { integrity } from "./lab.ts"
import type { translation } from "./listening.ts"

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
  if (signal.dc.some(v => Math.abs(v) > 0.005)) out.push({
    id: "dc-offset", priority: "investigate", observation: "A channel mean exceeds 0.005 in magnitude.",
    evidence: { channelMeans: signal.dc }, investigate: "Probe excitation, waveshaping and releases. Remove DC at its source.",
    nextTools: ["probe", "contribution"],
  })
  const peak = report.levels.truePeakDbtp.value
  if (peak !== undefined && peak > 0) out.push({
    id: "headroom", priority: "investigate", observation: "True peak exceeds 0 dBTP.",
    evidence: { truePeakDbtp: peak }, investigate: "Check loud inserts and gain staging before setting a delivery ceiling.",
    nextTools: ["mix", "verify"],
  })
  for (const p of playback.profiles) if (p.warning) out.push({
    id: `translation-${p.name}`, priority: "investigate", observation: p.warning,
    evidence: { profile: p.name, levelChangeDb: p.levelChangeDb, method: playback.method },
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
  if (low !== null && low >= 0.75) {
    const windows = sections.map(s => ({ fromMs: s.fromMs, toMs: s.toMs, share: lowShare(s.bands ?? []) }))
      .filter(s => s.share !== null).sort((a, b) => b.share! - a.share!).slice(0, 3)
    out.push({ id: "low-concentration", priority: "investigate",
      observation: `${+(low * 100).toFixed(1)}% of spectral power is below 250 Hz.`,
      evidence: { fraction: low, trigger: 0.75, strongestSections: windows },
      investigate: "Check mix.bandLeaders and the upper partials of intended foreground parts. Compare removing a low layer before boosting treble. Bass concentration may be deliberate.",
      nextTools: ["mix", "timbre", "masking", "contribution"] })
  }
  const correlation = report.stereo.correlation.value
  if (report.channels === 2 && correlation !== undefined && correlation >= 0.9)
    out.push({ id: "shared-stereo", priority: "context", observation: "The two channels are strongly correlated.",
      evidence: { correlation, trigger: 0.9, midSideDb: report.stereo.midSideDb.value ?? null },
      investigate: "A centered mix can be intentional. If width matters, compare the room return and pan pairs against mono.",
      nextTools: ["contribution", "translation"] })
  if (report.tone.centroidHz.value === undefined) out.push({
    id: "unknown-spectrum", priority: "context", observation: "Insufficient spectral evidence.",
    evidence: { reason: report.tone.centroidHz.reason, durationMs: report.durationMs },
    investigate: "Check the render range and routing; try a longer active passage.", nextTools: ["sheet", "mix"],
  })
  for (const c of checks) if (c.status === "warn" || c.status === "fail")
    out.push({ id: `score-${c.id}`, priority: "context", observation: c.evidence,
      evidence: { source: "score", status: c.status }, investigate: c.suggestion, nextTools: ["preflight", "layers"] })
  return out
}
