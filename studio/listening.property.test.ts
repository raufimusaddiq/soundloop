import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { impact, masking, transients, translation } from "./listening.ts"
import { tickToFrame } from "./score.ts"

const sr = 8000
const tone = (hz: number, n: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / sr))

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
    expect(hits.hits[0]?.attack.full.deltaDb).toBeCloseTo(gainDb, 1)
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
