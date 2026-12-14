export const PPQ = 960
const MAX_TICK = 0x0fffffff
const MAX_NOTES = 100_000

function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${label} must be an integer in ${min}..${max}`)
}

function indexed(items, label) {
  if (!Array.isArray(items)) throw Error(`Expected ${label} array`)
  const index = new Map()
  for (const item of items) {
    const id = item?.id
    if (typeof id !== "string" || !id.trim() || index.has(id))
      throw Error(`Invalid or duplicate ${label} ID: ${id}`)
    index.set(id, item)
  }
  return index
}

export function tickToFrame(tick, bpm, sampleRate) {
  integer(tick, 0, MAX_TICK, "tick")
  integer(bpm, 30, 300, "bpm")
  integer(sampleRate, 1, 384000, "sampleRate")
  return Math.round((tick * 60 * sampleRate) / (PPQ * bpm))
}

function inspect(score) {
  if (score?.version !== 1) throw Error("Expected score version 1")
  integer(score.bpm, 30, 300, "bpm")
  const patterns = indexed(score.patterns, "pattern")
  const tracks = indexed(score.tracks, "track")
  integer(tracks.size, 1, 16, "track count")
  for (const p of patterns.values()) {
    integer(p.length, 1, MAX_TICK, "pattern length")
    indexed(p.notes, "note")
    for (const n of p.notes) {
      integer(n.at, 0, p.length - 1, "note start")
      integer(n.duration, 1, p.length - n.at, "duration")
      integer(n.pitch, 0, 127, "pitch")
      integer(n.velocity, 1, 127, "velocity")
    }
  }
  let count = 0
  for (const track of tracks.values()) {
    if (typeof track.name !== "string" || !track.name.trim() || track.name.length > 256)
      throw Error(`Invalid name for ${track.id}`)
    if (!Array.isArray(track.clips)) throw Error(`Expected clips for ${track.id}`)
    for (const clip of track.clips) {
      const p = patterns.get(clip.pattern)
      if (!p) throw Error(`Missing pattern: ${clip.pattern}`)
      integer(clip.at, 0, MAX_TICK, "clip start")
      integer(clip.repeats, 1, Math.floor((MAX_TICK - clip.at) / p.length), "repeats")
      integer(clip.transpose, -127, 127, "transpose")
      count += clip.repeats * p.notes.length
      if (count > MAX_NOTES) throw Error("Expanded note limit exceeded")
      for (const n of p.notes)
        integer(n.pitch + clip.transpose, 0, 127, "transposed pitch")
    }
  }
  return patterns
}

export function validateScore(score) {
  inspect(score)
  return score
}

export function expandScore(score) {
  const patterns = inspect(score)
  return score.tracks.map(({ id, name, clips }) => {
    const notes = []
    for (const clip of clips) {
      const p = patterns.get(clip.pattern)
      if (!p.notes.length) continue
      for (let i = 0; i < clip.repeats; i++) {
        const start = clip.at + i * p.length
        for (const n of p.notes)
          notes.push({ at: start + n.at, duration: n.duration,
            pitch: n.pitch + clip.transpose, velocity: n.velocity })
      }
    }
    return { id, name, notes: notes.sort((a, b) => a.at - b.at) }
  })
}
