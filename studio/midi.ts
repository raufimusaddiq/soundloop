import { MIDI_MAX_TRACKS } from "./capacity.ts"
import { recoverable } from "./errors.ts"
import { expandScore, PPQ } from "./score.ts"
import type { Score } from "./types.ts"

function vlq(value: number): number[] {
  const bytes = [value & 127]
  while ((value >>>= 7)) bytes.unshift(128 | (value & 127))
  return bytes
}

function chunk(tag: string, bytes: number[]): Buffer {
  const data = Buffer.alloc(8 + bytes.length)
  data.write(tag, 0, "ascii")
  data.writeUInt32BE(bytes.length, 4)
  data.set(bytes, 8)
  return data
}

function midiTrack({ name, notes }: { name: string; notes: { at: number; pitch: number; duration: number; velocity: number }[] }, channel: number): Buffer {
  const label = Buffer.from(name)
  const data = [0, 0xff, 3, ...vlq(label.length), ...label]
  const events: [number, number, number, number][] = []
  const ends = new Map<number, number>()
  for (const { at, pitch, duration, velocity } of notes) {
    // Note-off events cannot address individual overlapping voices in MIDI 1.
    const end = ends.get(pitch)
    if (end !== undefined && at < end)
      throw Error(`Overlapping pitch ${pitch} on ${name} at tick ${at}`)
    ends.set(pitch, at + duration)
    events.push([at, 0x90 | channel, pitch, velocity],
                [at + duration, 0x80 | channel, pitch, 0])
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let last = 0
  for (const [tick, status, pitch, velocity] of events) {
    data.push(...vlq(tick - last), status, pitch, velocity)
    last = tick
  }
  data.push(0, 0xff, 0x2f, 0)
  return chunk("MTrk", data)
}

export function encodeMidi(score: unknown): Buffer {
  const tracks = expandScore(score)
  if (tracks.length > MIDI_MAX_TRACKS)
    throw recoverable("MIDI_TRACK_LIMIT", `MIDI export supports at most ${MIDI_MAX_TRACKS} tracks (one channel each); the score has ${tracks.length}`, {
      expected: { tracks: `1–${MIDI_MAX_TRACKS}` }, actual: tracks.length,
      suggestions: ["Export a copy of the score with at most 16 tracks (merge or drop parts), or bounce audio stems instead."],
    })
  if (tracks.some(track => track.notes.some(n => n.bendCents || n.expression)))
    throw Error("MIDI 1 export cannot preserve independent note ramps; bounce WAV or export a score copy without bendCents/expression")
  const bpm = (score as Score).bpm
  const tempo = Math.round(60_000_000 / bpm)
  const header = chunk("MThd", [0, 1, 0, tracks.length + 1, PPQ >> 8, PPQ & 255])
  const conductor = chunk("MTrk", [
    0, 0xff, 0x51, 3, tempo >> 16, (tempo >> 8) & 255, tempo & 255,
    0, 0xff, 0x58, 4, 4, 2, 24, 8,
    0, 0xff, 0x2f, 0,
  ])
  return Buffer.concat([header, conductor, ...tracks.map(midiTrack)])
}
