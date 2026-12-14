import { expandScore, PPQ } from "./score.mjs"

function vlq(value) {
  const bytes = [value & 127]
  while ((value >>>= 7)) bytes.unshift(128 | (value & 127))
  return bytes
}

function chunk(tag, bytes) {
  const data = Buffer.alloc(8 + bytes.length)
  data.write(tag, 0, "ascii")
  data.writeUInt32BE(bytes.length, 4)
  data.set(bytes, 8)
  return data
}

function midiTrack({ name, notes }, channel) {
  const label = Buffer.from(name)
  const data = [0, 0xff, 3, ...vlq(label.length), ...label]
  const events = []
  const ends = new Map()
  for (const { at, pitch, duration, velocity } of notes) {
    // Note-off events cannot address individual overlapping voices in MIDI 1.
    if (at < ends.get(pitch))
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

export function encodeMidi(score) {
  const tracks = expandScore(score)
  const tempo = Math.round(60_000_000 / score.bpm)
  const header = chunk("MThd", [0, 1, 0, tracks.length + 1, PPQ >> 8, PPQ & 255])
  const conductor = chunk("MTrk", [
    0, 0xff, 0x51, 3, tempo >> 16, (tempo >> 8) & 255, tempo & 255,
    0, 0xff, 0x58, 4, 4, 2, 24, 8,
    0, 0xff, 0x2f, 0,
  ])
  return Buffer.concat([header, conductor, ...tracks.map(midiTrack)])
}
