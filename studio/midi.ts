import { expandScore, meterSegments, PPQ, scoreTickToSeconds, tempoSegments } from "./score.ts"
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

/** MIDI time-signature encoding: numerator, denominator as log2, clocks/click. */
function timeSig(numerator: number, denominator: number): number[] {
  const log2 = Math.round(Math.log2(denominator))
  return [numerator & 255, log2, 24, 8]
}

export function encodeMidi(score: unknown): Buffer {
  const s = score as Score
  const tracks = expandScore(score)
  const tempos = tempoSegments(s)
  const meters = meterSegments(s)
  const header = chunk("MThd", [0, 1, 0, tracks.length + 1, PPQ >> 8, PPQ & 255])
  const conductor: number[] = []
  const events: { tick: number; bytes: number[]; order: number }[] = []
  for (const p of tempos) {
    const tempo = Math.round(60_000_000 / p.bpm)
    events.push({ tick: p.atTick, order: 0, bytes: [0xff, 0x51, 3, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255] })
  }
  for (const m of meters)
    events.push({ tick: m.atTick, order: 1, bytes: [0xff, 0x58, 4, ...timeSig(m.numerator, m.denominator)] })
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)
  let last = 0
  for (const e of events) {
    conductor.push(...vlq(e.tick - last), ...e.bytes)
    last = e.tick
  }
  conductor.push(0, 0xff, 0x2f, 0)
  return Buffer.concat([header, chunk("MTrk", conductor), ...tracks.map((t, i) => midiTrack(t, i % 16))])
}
