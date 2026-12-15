import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { impact, masking, phase, transients, translation } from "./listening.ts"
import { verify } from "./perception.ts"
import { critiqueScore } from "./critique.ts"
import { tickToFrame } from "./score.ts"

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
