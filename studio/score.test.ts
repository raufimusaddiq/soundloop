import { expect, test } from "bun:test"
import { expandScore, tickToFrame, validateScore } from "./score.ts"
import { encodeMidi } from "./midi.ts"
import { compose } from "./compose.ts"
import type { Score } from "./types.ts"

function fixture(): Score {
  return {
    version: 1, bpm: 128,
    patterns: [{ id: "p", length: 960, notes: [
      { id: "answer", at: 0, duration: 960, pitch: 41, velocity: 100 },
    ] }],
    tracks: [{ id: "bass", name: "B", clips: [
      { pattern: "p", at: 0, repeats: 2, transpose: 7 },
    ] }],
  }
}

test("delaying a repeated pattern moves each onset by one sixteenth", () => {
  const score = fixture()
  score.tracks[0].clips[0].at = 8 * 3840
  const note = score.patterns[0].notes[0]
  note.duration = 240
  const frames = () => expandScore(score)[0].notes.map(n => tickToFrame(n.at, score.bpm, 48000))
  expect(frames()).toEqual([720000, 742500])
  note.at += 240
  expect(frames()).toEqual([725625, 748125])
  expect(note.pitch).toBe(41)
})

test("reject invalid references, pitches and expansion before allocating events", () => {
  for (const edit of [{ pattern: "unknown" }, { transpose: 90 }, { repeats: 100001 },
    { at: 0x0fffffff }, { repeats: 0.5 }]) {
    const score = fixture()
    Object.assign(score.tracks[0].clips[0], edit)
    expect(() => validateScore(score)).toThrow()
  }
})

test("MIDI uses multi-byte deltas and releases a pitch before retriggering it", () => {
  const bytes = encodeMidi(fixture())
  expect(bytes.subarray(-22).toString("hex")).toBe(
    "00903064" + "8740803000" + "00903064" + "8740803000" + "00ff2f00",
  )
})

test("MIDI rejects ambiguous overlaps on the same channel", () => {
  const score = fixture()
  score.tracks[0].clips.push({ ...score.tracks[0].clips[0], at: 120 })
  expect(() => encodeMidi(score)).toThrow("Overlapping")
})

test("confined house example produces conductor, kick and bass in a type-1 file", async () => {
  const midi = await compose(await Bun.file(import.meta.dir + "/house.js").text())
  expect(midi.subarray(0, 14).toString("hex")).toBe("4d546864000000060001000303c0")
  expect(midi.readUIntBE(26, 3)).toBe(468750)
  let offset = 14
  for (let i = 0; i < 3; i++) {
    expect(midi.toString("ascii", offset, offset + 4)).toBe("MTrk")
    offset += 8 + midi.readUInt32BE(offset + 4)
    expect(midi.readUInt32BE(offset - 4)).toBe(0xff2f00)
  }
  expect(offset).toBe(midi.length)
})