import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { critiqueScore, critiqueSectionRoles, STRUM_WINDOW_SECONDS, type SectionRoleInput } from "./critique.ts"
import { referenceFindings, vocalFindings } from "./findings.ts"
import type { ReferenceComparison } from "./reference.ts"
import { judge, RULES, triggers, type RuleId } from "./rules.ts"
import { PPQ, scoreTickToSeconds } from "./score.ts"
import type { Score } from "./types.ts"
import type { VocalAnalysis } from "./vocal.ts"

const IDS = Object.keys(RULES) as RuleId[]

propTest("every-rule-discloses-id-threshold-comparison-and-the-measured-value", property(
  gen.int({ min: 0, max: IDS.length - 1 }), gen.int({ min: -400, max: 400 }), gen.int({ min: -40, max: 40 }), (k, raw, shift) => {
    const id = IDS[k], r = RULES[id], value = raw / 10
    expect(r.id).toBe(id)
    const e = judge(id, value)
    expect(e).toMatchObject({ rule: id, metric: r.metric, comparison: r.comparison, unit: r.unit })
    expect(e.threshold).toBe(Number.isFinite(r.threshold) ? r.threshold : null)
    expect(e.value).toBeCloseTo(value, 3)
    expect(e.status).toBe(triggers(r, value) ? "warn" : "pass")
    // A caller threshold is applied and disclosed, never silently mixed with the default.
    if (Number.isFinite(r.threshold) && shift !== 0) {
      const custom = r.threshold + shift / 4
      const o = judge(id, value, false, custom)
      expect(o.threshold).toBe(custom)
      expect(o.note).toContain(String(r.threshold))
      expect(o.status).toBe(triggers({ ...r, threshold: custom }, value) ? "warn" : "pass")
    }
    expect(judge(id, null).status).toBe("unknown")
  }))

// Synthetic measurements: findings must appear exactly when their rules fire
// and must carry the evidence that fired them.
const reference = (deltaPlrDb: number, subCorr: number, refSubCorr: number, zoneDelta: number, contrast: number, toneDelta: number) => ({
  tone: { tiltDeltaDbPerOctave: 0, eqHints: Math.abs(toneDelta) >= RULES["reference.toneBand"].threshold
    ? [{ shape: "bell", fromHz: 900, toHz: 1100, centerHz: 1000, measuredDeltaDb: toneDelta, suggestedGainDb: -toneDelta * 0.75 }] : [] },
  dynamics: { deltaPlrDb, mixPlrDb: 10 + deltaPlrDb, refPlrDb: 10, mixLufs: -10, refLufs: -10, deltaLraLu: 0 },
  stereo: { zones: [
    { name: "sub", loHz: 20, hiHz: 120, correlation: subCorr, refCorrelation: refSubCorr, sideToMidDb: -30,
      deltaCorrelation: +(subCorr - refSubCorr).toFixed(2), deltaSideToMidDb: 0 },
    { name: "air", loHz: 4000, hiHz: 16000, correlation: 0.5, refCorrelation: 0.5, sideToMidDb: -6, deltaCorrelation: 0, deltaSideToMidDb: zoneDelta },
  ] },
  arc: { mixContrastDb: 6 + contrast, refContrastDb: 6, deltaContrastDb: contrast, envelopeCorrelation: 0.9 },
}) as unknown as ReferenceComparison

propTest("reference-findings-fire-iff-their-rules-warn-and-disclose-them", property(
  gen.int({ min: -80, max: 80 }), gen.int({ min: -100, max: 100 }), gen.int({ min: -100, max: 100 }), gen.int({ min: -120, max: 120 }),
  gen.int({ min: -60, max: 60 }), gen.int({ min: -90, max: 90 }), (plr, sc, rc, zone, arc, tone) => {
    const out = referenceFindings(reference(plr / 10, sc / 100, rc / 100, zone / 10, arc / 10, tone / 10))
    for (const f of out) {
      expect(f.rules?.length).toBeGreaterThan(0)
      expect(f.rules!.some(e => e.status === "warn")).toBe(true)
      for (const e of f.rules!) expect(Object.hasOwn(RULES, e.rule)).toBe(true)
    }
    const has = (id: string) => out.some(f => f.id === id)
    expect(has("reference-plr")).toBe(triggers(RULES["reference.plr"], plr / 10))
    expect(has("reference-width-air")).toBe(triggers(RULES["reference.zoneWidth"], zone / 10))
    expect(has("reference-arc")).toBe(triggers(RULES["reference.arcContrast"], arc / 10))
    const sub = triggers(RULES["reference.subCorrelation"], sc / 100) &&
      triggers(RULES["reference.subWiderThanRef"], +((sc - rc) / 100).toFixed(2))
    expect(has("reference-sub-width")).toBe(sub)
    if (sub) expect(out.find(f => f.id === "reference-sub-width")!.priority)
      .toBe(triggers(RULES["reference.subOutOfPhase"], sc / 100) ? "repair" : "investigate")
    const tf = out.find(f => f.id.startsWith("reference-tone-"))
    if (tf) expect(tf.priority).toBe(triggers(RULES["reference.toneBandStrong"], tone / 10) ? "investigate" : "context")
  }))

propTest("vocal-sibilance-follows-the-user-threshold-and-reports-it", property(
  gen.int({ min: -20, max: 20 }), gen.int({ min: -15, max: 0 }), (peak, threshold) => {
    const events = peak > threshold ? [{ atMs: 100, durationMs: 12, indexDb: peak, peakHz: 7000, bandDbfs: -20, centroidHz: 7000 }] : []
    const r = { pitch: { voicedRatio: 0.9, activeFrames: 100, driftCentsPerSecond: 1, stabilityCents: 3, vibrato: {} },
      sibilance: { thresholdDb: threshold, peakIndexDb: peak, eventCount: events.length, events, suggestion: events.length ? {} : null },
      intelligibility: null } as unknown as VocalAnalysis
    const f = vocalFindings(r).find(x => x.id === "vocal-sibilance")
    expect(Boolean(f)).toBe(peak > threshold)
    if (f) {
      const e = f.rules!.find(x => x.rule === "vocal.sibilance")!
      expect(e).toMatchObject({ threshold, value: peak, status: "warn" })
      expect(f.priority).toBe(triggers(RULES["vocal.sibilanceStrong"], peak) ? "repair" : "investigate")
    }
  }))

// Two flat sections at the same level: a chorus with no stated intent has no
// measured lift. Any explicit plateau intent must silence that warning; an
// explicit lift on a verse must create it. Endings are never judged.
const rate = 8000
const flat = (sections: number, amp = 0.2) => {
  const n = sections * 2 * rate, L = new Float32Array(n)
  for (let i = 0; i < n; i++) L[i] = amp * Math.sin(2 * Math.PI * 220 * i / rate)
  return [L, L.slice()]
}
const plan = (roles: string[], extra: Partial<SectionRoleInput>[] = []): SectionRoleInput[] => roles.map((role, k) =>
  ({ fromMs: k * 2000, toMs: (k + 1) * 2000, role, lufs: -20, centroidHz: 220, fromBar: k * 4 + 1, ...extra[k] }))

propTest("explicit-section-intent-overrides-role-defaults", property(
  gen.constantFrom("chorus", "drop"), gen.constantFrom("none", "sustain", "reduction", "release", "contrast", "expectLift", "lift"),
  (role, declared) => {
    const sections = plan(["verse", role])
    const intents = new Map<number, string>()
    if (declared !== "none" && declared !== "expectLift") intents.set(5, declared)
    const checks = critiqueSectionRoles(flat(2), rate, sections,
      { intents, ...(declared === "expectLift" ? { noLiftBars: new Set([5]) } : {}) })
    const c = checks.find(x => x.id === `section-${role}-5`)!
    expect(c.status).toBe(declared === "none" || declared === "lift" ? "warn" : "pass")
    expect(c.context?.expectation).toMatchObject({ source: declared === "none" ? "role" : declared === "expectLift" ? "expectLift" : "intent" })
    if (c.status === "warn") expect(c.rules!.map(e => e.rule)).toEqual(["section.liftLoudness", "section.liftBrightness", "section.liftWidth"])
    // A verse declared as a lift is held to the same rules.
    const verse = critiqueSectionRoles(flat(2), rate, plan(["intro", "verse"]), { liftBars: new Set([5]) })
    expect(verse.find(x => x.id === "section-verse-5")?.status).toBe("warn")
  }))

propTest("outro-ending-shape-is-described-never-required", property(
  gen.int({ min: 1, max: 80 }), gen.constantFrom("hold", "fade", "rise", "cut"), (level, shape) => {
    const amp = level / 100, n = 2 * rate
    const env = (t: number) => shape === "fade" ? 1 - t : shape === "rise" ? 0.3 + 0.7 * t : shape === "cut" ? (t < 0.95 ? 1 : 0) : 1
    const L = Float32Array.from({ length: n }, (_, i) => amp * env(i / n) * Math.sin(2 * Math.PI * 220 * i / rate))
    const c = critiqueSectionRoles([L, L.slice()], rate, plan(["outro"]))[0]
    expect(c.status).toBe("pass")
    expect(c.rules!.map(e => e.rule)).toEqual(["section.setupPeak"])
    expect(typeof c.context?.exit).toBe("string")
  }))

// The strum window is 45 ms of real time where the pattern plays, read from the tempo map.
propTest("strum-grouping-follows-the-tempo-map-where-the-pattern-plays", property(
  gen.int({ min: 40, max: 240 }), gen.int({ min: 40, max: 240 }), gen.int({ min: 1, max: 160 }), (baseBpm, laterBpm, gap) => {
    const at = 8 * PPQ * 4
    const score: Score = {
      version: 1, bpm: baseBpm, tempoMap: [{ atTick: 0, bpm: baseBpm }, { atTick: at, bpm: laterBpm }],
      patterns: [{ id: "c", length: PPQ * 4, notes: [60, 64, 67].map((pitch, k) =>
        ({ id: `n${k}`, at: k * gap, duration: PPQ * 2, pitch, velocity: 90 })) }],
      tracks: [{ id: "keys", name: "Keys", clips: [{ pattern: "c", at, repeats: 1, transpose: 0 }] }],
    }
    const check = critiqueScore(score).find(c => c.id === "chordVoicing")!
    const spread = scoreTickToSeconds(at + 2 * gap, score) - scoreTickToSeconds(at, score)
    // Root-position triad: counted as a chord (fail) only if the strum fits the window at the played tempo.
    expect(check.status).toBe(spread <= STRUM_WINDOW_SECONDS + 1e-9 ? "fail" : "pass")
  }))
