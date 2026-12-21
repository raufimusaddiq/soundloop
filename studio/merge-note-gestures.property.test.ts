// Reconciliation of the two Note.expression shapes: upstream amplitude ramps {from,to,ticks,at?}
// and expression curves {bend,pressure,brightness}, plus bendCents ramps, in one score.
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce } from "./bounce.ts"
import { encodeMidi } from "./midi.ts"
import { expandScore, validateScore } from "./score.ts"
import type { Score } from "./types.ts"

const score = (notes: unknown[]): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 3840, notes }],
  tracks: [{ id: "t", name: "t", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
} as unknown as Score)

const ramp = { id: "a", at: 0, duration: 960, pitch: 60, velocity: 100, bendCents: { from: -100, to: 0, ticks: 120 }, expression: { from: 1, to: 0.5, ticks: 480 } }
const curves = { id: "b", at: 960, duration: 960, pitch: 64, velocity: 100, expression: { bend: [{ offsetTick: 0, semitones: 0 }, { offsetTick: 480, semitones: 1 }] } }

exampleTest("ramp and curve expression coexist: validate, expand, bounce", async () => {
  const s = validateScore(score([ramp, curves]))
  const [t] = expandScore(s)
  expect(t!.notes[0]).toMatchObject({ bendCents: ramp.bendCents, expression: ramp.expression })
  expect(t!.notes[1]!.expression).toEqual(curves.expression)
  const out = await bounce(s, { untilFrame: 48000 })
  expect(out[0]!.some(x => x !== 0)).toBe(true)
})

exampleTest("bad ramp keys and ranges are rejected; MIDI export refuses ramps but exports curves", () => {
  expect(() => validateScore(score([{ ...ramp, expression: { from: 1, to: 2, ticks: 10 } }]))).toThrow()
  expect(() => validateScore(score([{ ...ramp, expression: { from: 1, to: 0.5, ticks: 10, extra: 1 } }]))).toThrow()
  expect(() => encodeMidi(validateScore(score([ramp])))).toThrow(/ramps/)
  expect(encodeMidi(validateScore(score([curves]))).length).toBeGreaterThan(0)
})
