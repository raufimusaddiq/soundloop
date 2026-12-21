import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { critiqueSectionRoles, type SectionRoleInput } from "./critique.ts"
import { compareReference } from "./reference.ts"
import { analyzeVocal } from "./vocal.ts"

const sr = 44100
const TAU = 2 * Math.PI
const centers = Array.from({ length: 28 }, (_, i) => 1000 * 2 ** ((i - 15) / 3))
// Deterministic phases so band power is repeatable.
const phase = (k: number) => (k * 2.399963) % TAU
const bed = (seconds: number, gainDb: (hz: number) => number = () => 0) => {
  const x = new Float32Array(Math.round(seconds * sr))
  centers.forEach((c, b) => [0.95, 1, 1.05].forEach((m, j) => {
    const hz = c * m, a = 0.004 * 10 ** (gainDb(c) / 20)
    for (let i = 0; i < x.length; i++) x[i] += a * Math.sin(TAU * hz * i / sr + phase(b * 3 + j))
  }))
  return x
}
const scale = (x: Float32Array, g: number) => x.map(v => v * g)
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol

describe("compareReference", () => {
  exampleTest("self-comparison is neutral in tone, dynamics and width", () => {
    const m = bed(6), side = bed(6).map((v, i) => 0.3 * v * Math.sin(i / 900))
    const L = m.map((v, i) => v + side[i]), R = m.map((v, i) => v - side[i])
    const r = compareReference([L, R], [L, R], { sampleRate: sr })
    expect(r.tone.bands).toHaveLength(28)
    for (const b of r.tone.bands!) expect(Math.abs(b.deltaDb ?? 0)).toBeLessThan(0.01)
    expect(r.dynamics.deltaPlrDb).toBe(0)
    expect(r.dynamics.deltaLraLu ?? 0).toBe(0)
    for (const z of r.stereo.zones) expect(z.deltaSideToMidDb ?? 0).toBe(0)
    expect(r.tone.eqHints).toHaveLength(0)
    expect(r.findings).toHaveLength(0)
  })

  exampleTest("a +6 dB band, wide sub and tighter peaks are located and ranked", () => {
    const ref = bed(6)
    // +6 dB at the 1 kHz band; the level-normalized delta should land within 1.5 dB.
    const boosted = bed(6, hz => Math.abs(Math.log2(hz / 1000)) < 0.1 ? 6 : 0)
    const r = compareReference([boosted], [ref], { sampleRate: sr })
    const band = r.tone.bands!.find(b => Math.round(b.centerHz) === 1000)!
    expect(near(band.deltaDb!, 5.5, 1.5)).toBe(true)
    expect(r.tone.overRepresented[0].centerHz).toBeCloseTo(1000, -1)
    expect(r.tone.eqHints[0]).toMatchObject({ shape: "bell" })
    expect((r.tone.eqHints[0].suggestedGainDb as number)).toBeLessThan(0)

    // Anti-phase 60 Hz in the mix against a mono reference.
    const sub = Float32Array.from({ length: 6 * sr }, (_, i) => 0.2 * Math.sin(TAU * 60 * i / sr)), base = bed(6)
    const mono = base.map((v, i) => v + sub[i])
    const wideL = mono, wideR = base.map((v, i) => v - sub[i])
    const w = compareReference([wideL, wideR], [mono], { sampleRate: sr })
    expect(w.stereo.zones[0].name).toBe("sub")
    expect(w.stereo.zones[0].correlation!).toBeLessThan(0.5)
    expect(w.stereo.zones[0].refCorrelation!).toBeGreaterThan(0.95)
    const sf = w.findings.find(f => f.id === "reference-sub-width")
    expect(sf?.priority).toBe("repair")
    expect(w.findings[0].priority).toBe("repair")

    // Over-compressed: same program, no transient bursts, so peak-to-loudness drops.
    const dyn = bed(8), squashed = bed(8)
    for (let s = 0; s < 8; s += 1) for (let i = 0; i < 0.02 * sr; i++) dyn[Math.round(s * sr) + i] *= 40
    const p = compareReference([squashed], [dyn], { sampleRate: sr })
    expect(p.dynamics.deltaPlrDb!).toBeLessThan(-3)
    expect(p.findings.some(f => f.id === "reference-plr")).toBe(true)
  })

  exampleTest("summaryOnly omits per-band series", () => {
    const r = compareReference([bed(3)], [bed(3)], { sampleRate: sr, summaryOnly: true })
    expect("bands" in r.tone).toBe(false)
    expect("mixLufs" in r.arc).toBe(false)
  })
})

describe("analyzeVocal", () => {
  const voice = (seconds: number, f0: (t: number) => number, harmonics = 8) => {
    const x = new Float32Array(Math.round(seconds * sr))
    let ph = 0
    for (let i = 0; i < x.length; i++) {
      ph += TAU * f0(i / sr) / sr
      for (let h = 1; h <= harmonics; h++) x[i] += 0.12 / h * Math.sin(h * ph)
    }
    return x
  }
  const centsOf = (hz: number, ref: number) => 1200 * Math.log2(hz / ref)

  exampleTest("tracks pitch and vibrato within 15 cents", () => {
    for (const base of [220, 440]) {
      const rate = 5.5, depth = 40
      const v = voice(4, t => base * 2 ** (depth * Math.sin(TAU * rate * t) / 1200))
      const r = analyzeVocal([v], undefined, sr)
      expect(r.pitch.voicedRatio!).toBeGreaterThan(0.9)
      expect(Math.abs(centsOf(r.pitch.medianF0Hz!, base))).toBeLessThan(15)
      expect(r.pitch.vibrato.detected).toBe(true)
      expect(near(r.pitch.vibrato.rateHz!, rate, 0.8)).toBe(true)
      expect(near(r.pitch.vibrato.depthCents!, depth, 15)).toBe(true)
    }
  })

  exampleTest("flags an injected 7 kHz burst with a de-esser suggestion", () => {
    const v = voice(3, () => 220)
    const clean = analyzeVocal([v], undefined, sr)
    for (let i = Math.round(1.5 * sr); i < Math.round(1.65 * sr); i++) v[i] += 0.25 * Math.sin(TAU * 7000 * i / sr)
    const r = analyzeVocal([v], undefined, sr)
    expect(clean.sibilance.eventCount).toBe(0)
    expect(r.sibilance.eventCount).toBeGreaterThan(0)
    const e = r.sibilance.events[0]
    expect(near(e.atMs, 1575, 150)).toBe(true)
    expect(near(e.peakHz, 7000, 200)).toBe(true)
    expect(r.sibilance.suggestion?.device).toBe("stock.deesser")
    expect(near(r.sibilance.suggestion!.params.freqHz as number, 7000, 700)).toBe(true)
    expect(r.findings.some(f => f.id === "vocal-sibilance")).toBe(true)
  })

  exampleTest("reports 2.5 kHz bed masking, and none against a quiet bed", () => {
    const v = voice(3, () => 220, 20)
    const tone = (a: number) => Float32Array.from({ length: 3 * sr }, (_, i) =>
      a * (Math.sin(TAU * 2500 * i / sr) + 0.7 * Math.sin(TAU * 2300 * i / sr) + 0.7 * Math.sin(TAU * 2750 * i / sr)))
    const heavy = analyzeVocal([v], [tone(0.9)], sr).intelligibility!
    const quiet = analyzeVocal([v], [tone(0.005)], sr).intelligibility!
    expect(heavy.maskedBands.length).toBeGreaterThan(0)
    expect(heavy.maskedBands.some(b => b.fromHz <= 2600 && b.toHz >= 2400)).toBe(true)
    expect(heavy.carve[0]).toMatchObject({ target: "bed", keyedBy: "vocal" })
    expect(heavy.maskedShare!).toBeGreaterThan(quiet.maskedShare!)
    expect(heavy.vocalToBedDb!).toBeLessThan(quiet.vocalToBedDb!)
  })
})

describe("critiqueSectionRoles", () => {
  const sec = 2, rate = 22050
  const make = (plan: { role: string; amp: (t: number) => number; wide?: number; lufs: number; centroidHz: number }[]) => {
    const n = plan.length * sec * rate, L = new Float32Array(n), R = new Float32Array(n)
    plan.forEach((p, k) => {
      for (let i = 0; i < sec * rate; i++) {
        const t = i / (sec * rate), a = p.amp(t), x = a * Math.sin(TAU * 220 * i / rate), w = a * (p.wide ?? 0) * Math.sin(TAU * 1700 * i / rate)
        L[k * sec * rate + i] = x + w; R[k * sec * rate + i] = x - w
      }
    })
    const sections: SectionRoleInput[] = plan.map((p, k) => ({ fromMs: k * sec * 1000, toMs: (k + 1) * sec * 1000, role: p.role,
      lufs: p.lufs, centroidHz: p.centroidHz, fromBar: k * 4 + 1 }))
    return { ch: [L, R], sections }
  }
  const status = (c: ReturnType<typeof critiqueSectionRoles>, id: string) => c.find(x => x.id === id)?.status

  exampleTest("calibrates setup, lift, preparation and exit by role", () => {
    const { ch, sections } = make([
      { role: "intro", amp: () => 0.02, lufs: -40, centroidHz: 400 },
      { role: "verse", amp: () => 0.2, lufs: -20, centroidHz: 500 },
      { role: "prechorus", amp: t => 0.2 + 0.2 * t, lufs: -17, centroidHz: 600 },
      { role: "chorus", amp: () => 0.5, wide: 0.5, lufs: -10, centroidHz: 900 },
      { role: "outro", amp: t => 0.3 * (1 - t) ** 3, lufs: -25, centroidHz: 500 },
    ])
    const checks = critiqueSectionRoles(ch, rate, sections)
    expect(status(checks, "section-intro-1")).toBe("pass")
    expect(checks.find(c => c.id === "section-intro-1")!.evidence).toContain("low energy not penalized")
    expect(status(checks, "section-prechorus-9")).toBe("pass")
    expect(status(checks, "section-chorus-13")).toBe("pass")
    expect(checks.find(c => c.id === "section-chorus-13")!.evidence).toContain("lift:")
    expect(status(checks, "section-outro-17")).toBe("pass")
    expect(status(checks, "section-verse-5")).toBeUndefined()
  })

  exampleTest("flags a flat chorus, a flat prechorus and a clipped intro; describes but does not judge the outro ending", () => {
    const { ch, sections } = make([
      { role: "intro", amp: () => 0.99, lufs: -6, centroidHz: 400 },
      { role: "verse", amp: () => 0.2, lufs: -20, centroidHz: 500 },
      { role: "prechorus", amp: () => 0.2, lufs: -20, centroidHz: 500 },
      { role: "chorus", amp: () => 0.2, lufs: -20, centroidHz: 500 },
      { role: "outro", amp: () => 0.2, lufs: -20, centroidHz: 500 },
    ])
    const checks = critiqueSectionRoles(ch, rate, sections)
    expect(status(checks, "section-intro-1")).toBe("warn")
    expect(status(checks, "section-prechorus-9")).toBe("warn")
    expect(status(checks, "section-chorus-13")).toBe("warn")
    // No ending shape is mandated: a level-holding outro below full scale passes, with its exit described.
    expect(status(checks, "section-outro-17")).toBe("pass")
    expect(checks.find(c => c.id === "section-outro-17")!.context).toMatchObject({ exit: "holds its level" })
    // An intended plateau opts out.
    const off = critiqueSectionRoles(ch, rate, sections, { noLiftBars: new Set([13]) })
    expect(status(off, "section-chorus-13")).toBe("pass")
  })
})
