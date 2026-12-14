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

test("rejects same-pitch overlaps across clips with both pattern and note IDs", () => {
  const score = fixture()
  score.patterns = [
    { id: "p", length: 3840, notes: [{ id: "a", at: 0, duration: 3840, pitch: 60, velocity: 100 }] },
    { id: "q", length: 3840, notes: [{ id: "b", at: 0, duration: 600, pitch: 60, velocity: 100 }] },
  ]
  score.tracks[0].clips = [
    { pattern: "p", at: 0, repeats: 1, transpose: 0 },
    { pattern: "q", at: 1920, repeats: 1, transpose: 0 },
  ]
  expect(() => validateScore(score)).toThrow(
    'Overlapping pitch 60 on track "bass" at tick 1920: pattern "p" note "a" and pattern "q" note "b"',
  )
})

test("note bounds errors name the pattern and note", () => {
  const score = fixture()
  score.patterns[0].length = 3840
  const note = score.patterns[0].notes[0]
  note.id = "a"
  note.at = 3744
  note.duration = 136
  expect(() => validateScore(score)).toThrow('pattern "p" note "a": ends at 3880, past pattern length 3840')
  note.at = 3840
  note.duration = 10
  expect(() => validateScore(score)).toThrow('pattern "p" note "a": starts at 3840, past pattern length 3840')
})

test("repeats errors name the track and clip", () => {
  const score = fixture()
  score.tracks[0].id = "lead"
  score.tracks[0].clips = [
    { pattern: "p", at: 0, repeats: 1, transpose: 0 },
    { pattern: "p", at: 100000, repeats: 1, transpose: 0 },
    { pattern: "p", at: 200000, repeats: 0, transpose: 0 },
  ]
  expect(() => validateScore(score)).toThrow('track "lead" clip 2: repeats must be an integer >= 1')
})

test("rejects unknown score and entity fields and lists allowed keys", () => {
  expect(() => validateScore({ ...fixture(), master: {} })).toThrow(/unknown field "master" in score; allowed: .*version/)
  expect(() => validateScore({ ...fixture(), buses: {} })).toThrow(/unknown field "buses" in score/)
  expect(() => validateScore({ ...fixture(), masterRack: {} })).toThrow(/unknown field "masterRack" in score/)
  const withSends = fixture()
  ;(withSends.tracks[0] as unknown as Record<string, unknown>).sends = []
  expect(() => validateScore(withSends)).toThrow(
    /unknown field "sends" in track "bass"; allowed: id, name, clips, output, gainDb, pan, mute, solo/,
  )
  const withNote = fixture()
  ;(withNote.patterns[0].notes[0] as unknown as Record<string, unknown>).pitchClass = 3
  expect(() => validateScore(withNote)).toThrow(/unknown field "pitchClass" in pattern "p" note "answer"/)
  expect(() => validateScore(fixture())).not.toThrow()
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