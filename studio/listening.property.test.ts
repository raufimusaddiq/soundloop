import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { impact, masking, phase, PHASE_LEVEL_FLOOR_DBFS, transients, translation } from "./listening.ts"
import { verify } from "./perception.ts"
import { critiqueScore } from "./critique.ts"
import { tickToFrame } from "./score.ts"
import { alignment, transientLoss } from "./mastering.ts"

const sr = 8000
const tone = (hz: number, n: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / sr))

propTest("long-clip-transition-uses-actual-notes-at-authored-boundaries", property(
  gen.int({ min: 3, max: 16 }), bar => {
    const notes = Array.from({ length: bar }, (_, i) =>
      ({ id: `n${i}`, pitch: 40, at: i * 3840, duration: 80, velocity: 90 }))
    const check = () => critiqueScore({
      version: 1, bpm: 120, patterns: [{ id: "p", length: bar * 3840, notes }],
      tracks: [{ id: "a", name: "A", clips: [{ at: 0, pattern: "p", repeats: 1, transpose: 0 }] }],
    }, undefined, { sectionBars: [1, bar] }).find(c => c.id === "transitions")!
    expect(check().status).toBe("warn")
    notes.push({ id: "fill", pitch: 42, at: (bar - 1) * 3840 - 240, duration: 80, velocity: 110 })
    expect(check().status).toBe("pass")
    expect(check().evidence).toContain(`${bar}: turnaround`)
  }))

propTest("bar-and-hit-contrast-match-known-gain-in-offset-preview", property(
  gen.int({ min: 90, max: 200 }), gen.int({ min: -12, max: 6 }), (bpm, gainDb) => {
    const frame = (bar: number) => tickToFrame((bar - 1) * 3840, bpm, sr)
    const origin = frame(3), split = frame(4) - origin
    const x = tone(1000, frame(5) - origin)
    for (let i = split; i < x.length; i++) x[i] *= 10 ** (gainDb / 20)
    const result = impact([x], sr, bpm, 4, "original", origin)
    expect(result.bars.full.deltaDb).toBeCloseTo(gainDb, 1)
    expect(result.downbeat.full.deltaDb).toBeCloseTo(gainDb, 1)
    const hits = transients({
      version: 1, bpm,
      tracks: [{ id: "a", name: "Lead", clips: [{ at: 3 * 3840, pattern: "p", repeats: 1, transpose: 0 }] }],
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, pitch: 36, velocity: 100, duration: 120 }] }],
    }, [x], sr, "a", 4, 5, "original", origin)
    expect(hits.hits?.[0]?.attack.full.deltaDb).toBeCloseTo(gainDb, 1)
  }))

propTest("a-pause-is-not-sustained-drop-lift", property(
  gen.int({ min: 10, max: 150 }), blocks => {
    const x = tone(1000, sr * 3)
    x.fill(0, 2 * sr - blocks * 40, 2 * sr)
    const r = impact([x], sr, 240, 3, "original", 0, 2)
    expect(r.gapMs).toBe(blocks * 5)
    expect(r.baseline.full.barLiftDb).toBeCloseTo(0, 1)
    expect(r.bars.full.deltaDb!).toBeGreaterThan(0)
  }))

propTest("low-band-cancellation-vs-reinforcement", property(
  gen.int({ min: 34, max: 95 }), hz => {
    const x = tone(hz, sr)
    const same = phase([x], [x], sr, sr / 2)
    const opposite = phase([x], [x.map(v => -v)], sr, sr / 2)
    expect(same.onset?.interactionDb).toBeCloseTo(3.01, 1)
    expect(opposite.onset?.cancellation).toBe(true)
    expect(opposite.onset?.correlation).toBe(-1)
  }))

// Regression: a decaying low-pass tail after a note stops used to report levels
// like -494 or -702 dBFS. Levels below one float32 ulp at full scale (2^-24,
// -144.49 dBFS) are filter residue and report null; quieter-but-real audio stays.
propTest("phase-levels-below-float-resolution-are-null-not-extreme-db", property(
  gen.int({ min: 40, max: 100 }), hz => {
    const rate = 48000
    expect(PHASE_LEVEL_FLOOR_DBFS).toBe(-144.49)
    const x = new Float32Array(Math.round(0.7 * rate))
    for (let i = 0; i < 0.3 * rate; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * hz * i / rate)
    const r = phase([x], [x], rate, Math.round(0.5 * rate))
    expect(r.levelFloorDbfs).toBe(PHASE_LEVEL_FLOOR_DBFS)
    for (const level of [r.before!.aDbfs, r.before!.bDbfs, r.before!.sumDbfs])
      expect(level === null || level >= PHASE_LEVEL_FLOOR_DBFS).toBe(true)
    expect(r.before!.correlation).toBeNull()
    // The onset window is silent too: digital zero stays null.
    expect(r.onset).toEqual({ aDbfs: null, bDbfs: null, sumDbfs: null, correlation: null, interactionDb: null, cancellation: null })
  }))

propTest("phase-keeps-meaningful-quiet-levels-and-floors-residue", property(
  gen.int({ min: 40, max: 80 }), hz => {
    const rate = 48000, n = rate
    const at = Math.round(0.5 * rate)
    // -120 dBFS peak tone: far below audibility but above float resolution -> reported.
    const amp = 10 ** (-120 / 20)
    const quiet = Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / rate))
    const q = phase([quiet], [quiet], rate, at)
    // Sine RMS is -3.01 dB; the 120 Hz Butterworth adds <=0.8 dB loss at 40..80 Hz.
    expect(q.onset!.aDbfs!).toBeLessThanOrEqual(-123)
    expect(q.onset!.aDbfs!).toBeGreaterThan(-124)
    expect(q.onset!.sumDbfs!).toBeCloseTo(q.onset!.aDbfs! + 6.02, 1)
    // DC just above and below the floor (one octave either side of 2^-24).
    const dc = (v: number) => new Float32Array(n).fill(v)
    const above = phase([dc(2 ** -23)], [dc(2 ** -23)], rate, at).onset!
    expect(above.aDbfs!).toBeCloseTo(-138.47, 1)
    const below = phase([dc(2 ** -25)], [dc(2 ** -25)], rate, at).onset!
    expect(below.aDbfs).toBeNull()
    expect(below.bDbfs).toBeNull()
    // Summing two sub-floor signals 6 dB louder can cross the floor; each side is judged on its own power.
    expect(below.sumDbfs!).toBeCloseTo(-144.49, 1)
    // One audible side next to residue: the audible level survives, the residue side is null.
    const mixed = phase([quiet], [dc(1e-30)], rate, at).onset!
    expect(mixed.aDbfs).not.toBeNull()
    expect(mixed.bDbfs).toBeNull()
  }))

propTest("trailing-silence-uses-latest-channel-and-is-not-end-peak", property(
  gen.int({ min: 20, max: 200 }), ms => {
    const left = new Float32Array(sr), right = left.slice()
    left[sr - ms * 8 - 1] = 0.25
    right[0] = 0.5
    const [silence, end] = verify([left, right], { maxTrailingSilenceMs: 0, maxEndPeakDbfs: -80 }, { sampleRate: sr })
    expect(silence.value).toBe(ms)
    expect(silence.status).toBe("fail")
    expect(end.status).toBe("pass")
  }))

propTest("phone-loses-sub-and-mono-cancels-inverted-channel", property(
  gen.int({ min: 32, max: 85 }), hz => {
    const x = tone(hz, sr)
    const get = (y: Float32Array, name: string) =>
      translation([x, y], sr, 0, sr).profiles.find(p => p.name === name)!
    expect(get(x, "phone").levelChangeDb!).toBeLessThan(-15)
    expect(get(x, "mono").levelChangeDb).toBe(0)
    expect(get(x.map(v => -v), "mono").rmsDbfs).toBeNull()
  }))

propTest("masking-needs-coincident-energy-and-matching-spectrum", property(
  gen.int({ min: 100, max: 900 }), hz => {
    const x = tone(hz, 8192)
    const pair = (y: Float32Array) => masking(new Map<string, [Float32Array, Float32Array]>([
      ["a", [x, x]], ["b", [y, y]],
    ]), ["a", "b"], sr).pairs[0]
    expect(pair(x.map(v => v / 2)).similarity).toBe(1)
    expect(pair(x.map(v => v / 2)).bMinusADb).toBeCloseTo(-6.02, 1)
    expect(pair(tone(hz + 1000, x.length)).similarity!).toBeLessThan(0.05)
    expect(pair(new Float32Array(x.length)).similarity).toBeNull()
  }))

propTest("intent-judges-deliberate-changes-against-their-purpose", property(
  gen.int({ min: 2, max: 18 }), gen.int({ min: 0, max: 1 }), (dropDb, sign) => {
    // Three steady bars at 240 bpm, then the destination bar changes by ±dropDb.
    const change = sign ? dropDb : -dropDb
    const x = tone(1000, sr * 4)
    for (let i = 3 * sr; i < x.length; i++) x[i] *= 10 ** (change / 20)
    const legacy = impact([x], sr, 240, 4, "original", 0, 3)
    const reduction = impact([x], sr, 240, 4, "original", 0, 3, "breakdown")
    const lift = impact([x], sr, 240, 4, "original", 0, 3, "lift")
    const sustain = impact([x], sr, 240, 4, "original", 0, 3, "sustain")
    const status = (r: typeof legacy, rule: string) => r.rules.find(e => e.rule === rule)?.status
    expect(reduction.intent).toBe("reduction")
    expect(reduction.intentAlias).toBe("breakdown")
    expect(status(reduction, "impact.reductionExpected")).toBe(change <= -1 ? "pass" : "warn")
    expect(status(lift, "impact.liftExpected")).toBe(change > 0 ? "pass" : "warn")
    expect(status(sustain, "impact.sustainExpected")).toBe(Math.abs(change) >= 3 ? "warn" : "pass")
    // A deliberate quiet section is not told to be louder.
    if (change < 0) {
      expect(legacy.warnings).toContain("Destination bar is no louder than the preceding bar")
      expect(reduction.warnings).toEqual([])
      expect(reduction.suppressed?.map(s => s.rule)).toContain("impact.noBarLift")
    }
    for (const e of [...reduction.rules, ...lift.rules]) {
      expect(typeof e.reason).toBe("string")
      expect(e.metric.length).toBeGreaterThan(0)
    }
  }))

propTest("mastering-alignment-finds-lag-and-limiting-loses-transients", { maxRuns: 20 }, property(
  gen.int({ min: -400, max: 400 }), gen.int({ min: 2, max: 12 }), (lag, squash) => {
    const rate = 48000, n = rate
    // Sparse clicks over a quiet bed: strongly transient premaster.
    const pre = Float32Array.from({ length: n }, (_, i) => 0.02 * Math.sin(i * 0.05) + (i % 4800 < 48 ? 0.8 * Math.sin(i * 0.9) : 0))
    const shifted = Float32Array.from({ length: n }, (_, i) => pre[i - lag] ?? 0)
    const a = alignment([pre, pre], [shifted, shifted], rate)
    expect(a.lagFrames).toBe(lag)
    expect(a.aligned).toBe(lag === 0)
    const cap = 0.8 * 10 ** (-squash / 20)
    const limited = pre.map(v => Math.max(-cap, Math.min(cap, v)))
    const loss = transientLoss([pre, pre], [limited, limited], rate)
    // Clipping lowers the peak by squash dB and the RMS slightly, so the crest loss lies in (0, squash].
    expect(loss.medianLossDb!).toBeGreaterThan(squash / 4)
    expect(loss.maxLossDb!).toBeLessThanOrEqual(squash + 0.01)
    expect(transientLoss([pre, pre], [pre, pre], rate).medianLossDb).toBe(0)
  }))

propTest("sustain-intent-accepts-an-uncued-continuation", property(
  gen.int({ min: 3, max: 16 }), bar => {
    const notes = Array.from({ length: bar + 2 }, (_, i) => ({ id: `n${i}`, pitch: 40, at: i * 3840, duration: 80, velocity: 90 }))
    const score = { version: 1 as const, bpm: 120, patterns: [{ id: "p", length: (bar + 2) * 3840, notes }],
      tracks: [{ id: "a", name: "A", clips: [{ at: 0, pattern: "p", repeats: 1, transpose: 0 }] }] }
    const transitions = (intents?: Map<number, string>) =>
      critiqueScore(score, undefined, { sectionBars: [1, bar], sectionIntents: intents }).find(c => c.id === "transitions")!
    expect(transitions().status).toBe("warn")
    const sustained = transitions(new Map([[bar, "sustain"]]))
    expect(sustained.status).toBe("pass")
    expect(sustained.evidence).toContain(`intended continuation at bars ${bar}`)
  }))
