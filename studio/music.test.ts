import { expect, test } from "bun:test"
import {
  barToTick, chord, clonePattern, frameToTick,
  humanize, scale, swing, tickToFrame,
} from "./music.ts"
import type { Note, Pattern } from "./types.ts"

const note = (id: string, at: number, pitch: number): Note =>
  ({ id, at, duration: 240, pitch, velocity: 100 })

test("time conversions match the PLAN checks at 128 BPM", () => {
  expect(barToTick(9)).toBe(30720) // 8 bars x 4 beats x 960
  expect(tickToFrame(30720, 128, 48000)).toBe(720000) // bar 9 start
  expect(tickToFrame(240, 128, 48000)).toBe(5625) // one sixteenth
  expect(frameToTick(725625, 128, 48000)).toBe(30960) // 30720 + 240
})

test("tempo map crosses segment boundaries and back", () => {
  const map = [{ atTick: 0, bpm: 120 }, { atTick: 3840, bpm: 240 }]
  expect(tickToFrame(3840, map, 48000)).toBe(96000) // one bar at 120 BPM
  expect(tickToFrame(7680, map, 48000)).toBe(144000) // + one bar at 240 BPM
  expect(frameToTick(96000, map, 48000)).toBe(3840)
  expect(frameToTick(99000, map, 48000)).toBe(4080) // 240 ticks into segment 2
  expect(frameToTick(144001, map, 48000)).toBe(7680) // nearest tick wins
})

test("scale voices F minor over two octaves on the eighth grid", () => {
  const notes = scale("F", "minor")
  expect(notes.length).toBe(15)
  expect(notes.slice(0, 7).map(n => n.pitch)).toEqual([65, 67, 68, 70, 72, 73, 75])
  expect(notes.map(n => n.at)).toEqual(notes.map((_, i) => i * 480))
  expect(notes.every(n => n.duration === 480 && n.velocity === 100)).toBe(true)
  expect(notes.every(n => n.pitch >= 0 && n.pitch <= 127)).toBe(true)
  expect(Math.max(...scale("B", "blues").map(n => n.pitch))).toBeLessThanOrEqual(127) // worst-case root
})

test("chord voices Fm7 simultaneously and rejects unknown input", () => {
  const notes = chord("Fm7")
  expect(notes.map(n => n.pitch)).toEqual([65, 68, 72, 75])
  expect(notes.every(n => n.at === 0 && n.duration === 960)).toBe(true)
  expect(chord("F").map(n => n.pitch)).toEqual([65, 69, 72]) // bare = major triad
  expect(() => chord("Fm64")).toThrow()
  expect(() => scale("H", "minor")).toThrow()
  expect(() => scale("F", "nope")).toThrow()
})

test("swing delays only offbeat eighths and leaves input untouched", () => {
  const notes = [note("a", 0, 60), note("b", 480, 62), note("c", 1440, 64)]
  const swung = swing(notes)
  expect(swung.map(n => n.at)).toEqual([0, 640, 1600]) // +160 = round(480/3)
  expect(notes.map(n => n.at)).toEqual([0, 480, 1440])
  expect(() => swing(notes, 0.9)).toThrow()
})

test("humanize is seeded, bounded, deterministic and input-pure", () => {
  const notes = [note("a", 100, 60), note("b", 900, 64), note("c", 1700, 67)]
  const humanized = humanize(notes, 7)
  expect(humanize(notes, 7)).toEqual(humanized) // same seed, same result
  notes.forEach((n, i) => {
    expect(Math.abs(humanized[i].at - n.at)).toBeLessThanOrEqual(12)
    expect(humanized[i].velocity).toBeGreaterThanOrEqual(94)
    expect(humanized[i].velocity).toBeLessThanOrEqual(106)
  })
  expect(notes[0].at).toBe(100) // input untouched
  expect(humanize(notes, 8)).not.toEqual(humanized) // seed matters
  expect(humanize(notes, 7, { atTicks: 0, velocity: 0 })).toEqual(notes)
  const hot = [note("d", 0, 60)]
  hot[0].velocity = 127
  expect(humanize(hot, 3).every(n => n.velocity <= 127 && n.velocity >= 1)).toBe(true)
})

test("clonePattern deep-copies notes and relinks the pattern id", () => {
  const pattern: Pattern = { id: "motif", length: 960, notes: [note("n", 0, 60)] }
  const copy = clonePattern(pattern)
  expect(copy.id).toBe("motif-copy")
  expect(copy.notes).toEqual(pattern.notes)
  copy.notes[0].pitch = 64
  expect(pattern.notes[0].pitch).toBe(60) // independent material
  expect(clonePattern(pattern, "answer").id).toBe("answer")
})

test("rejects bad numbers and malformed tempo maps at the boundary", () => {
  expect(() => tickToFrame(-1, 128, 48000)).toThrow()
  expect(() => tickToFrame(1.5, 128, 48000)).toThrow()
  expect(() => tickToFrame(0, [{ atTick: 0, bpm: 400 }], 48000)).toThrow()
  expect(() => frameToTick(0, [{ atTick: 480, bpm: 120 }], 48000)).toThrow()
  expect(() => tickToFrame(0, [{ atTick: 3840, bpm: 120 }, { atTick: 0, bpm: 240 }], 48000)).toThrow()
  expect(() => barToTick(0)).toThrow()
})