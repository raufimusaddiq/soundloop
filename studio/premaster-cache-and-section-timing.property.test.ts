import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounce, bouncePremaster, masterFinish } from "./bounce.ts"
import { critiqueScore } from "./critique.ts"
import { impact } from "./listening.ts"
import { barTick } from "./music.ts"
import { fingerprintBars, tapMetrics } from "./perception.ts"
import { barStartTick, isQuietSection, PPQ, scoreBarStartFrames, scoreTickToFrame, validateScore } from "./score.ts"
import { renderSheet } from "./visual.ts"
import type { Score } from "./types.ts"

const sr = 48000
const BAR = 4 * PPQ

const chordScore = (extra: Partial<Score> = {}): Score => validateScore({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 2 * BAR, notes: [
    { id: "a", at: 0, duration: BAR, pitch: 48, velocity: 110 },
    { id: "b", at: 0, duration: BAR, pitch: 64, velocity: 100 },
    { id: "c", at: BAR, duration: BAR, pitch: 55, velocity: 110 },
    { id: "d", at: BAR, duration: BAR, pitch: 71, velocity: 100 },
  ] }],
  tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  ...extra,
})

describe("master cached premaster vs full bounce with pre-limiter devices", () => {
  const rack = (inputGainDb: number): Pick<Score, "devices" | "chains"> => ({
    devices: [
      { id: "eq", type: "stock.eq", params: { band1Type: "highShelf", band1Hz: 2000, band1GainDb: 4, band1Q: 0.707 } },
      { id: "tape", type: "stock.tape", params: { driveDb: 9 } },
      { id: "lim", type: "stock.limiter", params: { inputGainDb, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 } },
    ],
    chains: [{ id: "mc", owner: "master", order: ["eq", "tape", "lim"] }],
  })

  exampleTest("bouncePremaster caches the limiter input: EQ + tape included", async () => {
    const score = chordScore(rack(6))
    const cap = await bouncePremaster(score, {})
    expect(cap).not.toBeNull()
    const fin = masterFinish(cap!.channels, sr, { gainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 })
    const full = tapMetrics(await bounce(score, {}), sr)
    const cached = tapMetrics(fin.channels, sr)
    expect(Math.abs((cached.lufs.value ?? 0) - (full.lufs.value ?? 0))).toBeLessThan(0.15)
    expect(Math.abs((cached.truePeakDbtp.value ?? 0) - (full.truePeakDbtp.value ?? 0))).toBeLessThan(0.1)
    // cache must differ from the raw premaster (the rack changed the signal)
    expect(tapMetrics(cap!.premaster, sr).lufs.value).not.toBeCloseTo(tapMetrics(cap!.channels, sr).lufs.value ?? 0, 1)
  })

  exampleTest("host master() reports what a full bounce of the committed revision measures", async () => {
    const { Soundloop } = await import("./host.ts")
    const root = mkdtempSync(join(tmpdir(), "soundloop-p0-followup-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const base = chordScore(rack(0))
      const setup = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup",
        remove: [{ kind: "track", id: "main" }],
        replace: [
          { kind: "pattern", ...base.patterns[0]! },
          { kind: "track", ...base.tracks[0]! },
          ...base.devices!.map((d) => ({ kind: "device", ...d })),
          { kind: "chain", ...base.chains![0]! },
        ],
      }) as { revision: string }
      const res = await sl.call("master", { session: created.session, base: setup.revision, requestId: "m", targetLufs: -13.5, ceilingDbtp: -1, maxIterations: 6 }) as
        { ok: boolean; revision: string; finalLufs: number; finalTruePeakDbtp: number }
      expect(res.ok).toBe(true)
      const committed = (await sl.call("read", { session: created.session, revision: res.revision }) as { score: Score }).score
      const m = tapMetrics(await bounce(committed, {}), sr)
      expect(Math.abs((m.lufs.value ?? 0) - res.finalLufs)).toBeLessThan(0.15)
      expect(Math.abs((m.truePeakDbtp.value ?? 0) - res.finalTruePeakDbtp)).toBeLessThan(0.1)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 60000)
})

describe("section timeline honors tempoMap + meterMap", () => {
  // 2 bars 4/4 @120, 2 bars 3/4 @100 (bridge), 2 bars 4/4 @100
  const timed = chordScore({
    tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: 2 * BAR, bpm: 100 }],
    meterMap: [{ atTick: 0, numerator: 4, denominator: 4 }, { atTick: 2 * BAR, numerator: 3, denominator: 4 }, { atTick: 2 * BAR + 6 * PPQ, numerator: 4, denominator: 4 }],
    sections: [{ role: "verse", startBar: 1 }, { role: "bridge", startBar: 3 }, { role: "outro", startBar: 5 }],
  })
  const endFrame = scoreTickToFrame(barStartTick(7, timed), timed, sr)
  const audio = (): Float32Array[] => {
    const x = new Float32Array(endFrame)
    for (let i = 0; i < endFrame; i++) x[i] = 0.3 * Math.sin(i * 0.05)
    return [x, x]
  }

  exampleTest("barStartFrames match barStartTick + scoreTickToFrame; constant grid does not", () => {
    const frames = scoreBarStartFrames(timed, sr, endFrame)!
    for (let bar = 1; bar <= 7; bar++) expect(frames[bar - 1]).toBe(scoreTickToFrame(barStartTick(bar, timed), timed, sr))
    expect(scoreBarStartFrames(chordScore(), sr, endFrame)).toBeUndefined()
    const fp = fingerprintBars(audio(), { sampleRate: sr, bpm: 120, sections: timed.sections, barStartFrames: frames })
    expect(fp.bars.length).toBe(6)
    expect(fp.sections.map(s => [s.fromBar, s.toBar])).toEqual([[1, 2], [3, 4], [5, 6]])
    for (const s of fp.sections) expect(s.fromMs).toBeCloseTo(scoreTickToFrame(barStartTick(s.fromBar!, timed), timed, sr) * 1000 / sr, 2)
    expect(fp.sections[2]!.toMs).toBeCloseTo(endFrame * 1000 / sr, 2)
    const flat = fingerprintBars(audio(), { sampleRate: sr, bpm: 120, sections: timed.sections })
    expect(flat.sections[2]!.fromMs).not.toBeCloseTo(fp.sections[2]!.fromMs, 0)
  })

  exampleTest("renderSheet labels use the real bar numbers", async () => {
    const frames = scoreBarStartFrames(timed, sr, endFrame)!
    const fp = fingerprintBars(audio(), { sampleRate: sr, bpm: 120, sections: timed.sections, barStartFrames: frames })
    const { svg } = await renderSheet(audio(), sr, fp.sections)
    for (const label of ["B1", "B3", "B5"]) expect(svg).toContain(`aria-label="${label}"`)
    expect(svg).not.toContain(`aria-label="B7"`)
  })
})

describe("intentional pullbacks", () => {
  const sections = (extra: Record<string, unknown>) => chordScore({ sections: [
    { role: "verse", startBar: 1, energyTarget: 0.8 }, { role: "verse", startBar: 2, ...extra }] as Score["sections"] })

  exampleTest("bridge role, expectLift:false and lower energyTarget are quiet; plain lift sections are not", () => {
    expect(isQuietSection(sections({ role: "bridge" }), 2)).toBe(true)
    expect(isQuietSection(sections({ role: "bridge", expectLift: true, energyTarget: 0.2 }), 2)).toBe(false)
    expect(isQuietSection(sections({ role: "bridge", energyTarget: 0.9 }), 2)).toBe(false)
    expect(isQuietSection(sections({ expectLift: false }), 2)).toBe(true)
    expect(isQuietSection(sections({ energyTarget: 0.3 }), 2)).toBe(true)
    expect(isQuietSection(sections({ energyTarget: 0.9 }), 2)).toBe(false)
    expect(isQuietSection(sections({}), 2)).toBe(false)
    expect(() => validateScore(sections({ expectLift: "no" }))).toThrow(/expectLift/)
  })

  exampleTest("impact: quiet transition warns for a plain section, not for a bridge/lower energyTarget", () => {
    const n = 4 * 2 * sr // bars 1..4 at 120 bpm
    const x = new Float32Array(n)
    for (let i = 0; i < n; i++) x[i] = (i < 2 * 2 * sr ? 0.5 : 0.05) * Math.sin(i * 0.3)
    const at = (extra: Record<string, unknown>) => {
      const s = chordScore({ sections: [{ role: "verse", startBar: 1, energyTarget: 0.8 }, { role: "verse", startBar: 3, ...extra }] as Score["sections"] })
      return impact([x], sr, s, 3, "original", 0, 1).warnings
    }
    expect(at({}).some(w => w.includes("no louder"))).toBe(true)
    expect(at({ role: "bridge" })).toEqual([])
    expect(at({ energyTarget: 0.2 }).filter(w => w.includes("no louder") || w.includes("attack lift"))).toEqual([])
    expect(at({ expectLift: false }).filter(w => w.includes("no louder") || w.includes("attack lift"))).toEqual([])
    expect(critiqueScore(sections({ role: "bridge" }))).toBeDefined()
  })
})

describe("music.barTick", () => {
  exampleTest("is music.bar-compatible in 4/4 and meter-aware otherwise", () => {
    const map = [{ atTick: 0, numerator: 4, denominator: 4 }, { atTick: 16 * BAR, numerator: 3, denominator: 4 }, { atTick: 16 * BAR + 12 * PPQ, numerator: 4, denominator: 4 }]
    expect(barTick(5)).toBe(4 * BAR)
    expect(barTick(5, { meterMap: [] })).toBe(4 * BAR)
    expect(barTick(17, map)).toBe(16 * BAR)
    expect(barTick(21, { meterMap: map as never })).toBe(16 * BAR + 12 * PPQ)
    expect(barTick(22, { meterMap: map as never })).toBe(16 * BAR + 12 * PPQ + BAR)
  })
})
