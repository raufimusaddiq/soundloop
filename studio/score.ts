import type { Pattern, Score, Track } from "./types.ts"

export const PPQ = 960
const MAX_TICK = 0x0fffffff
const MAX_NOTES = 100_000

function integer(value: unknown, min: number, max: number, label: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw Error(`${label} must be an integer in ${min}..${max}`)
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error(`Expected ${label} object`)
  return value as Record<string, unknown>
}

function indexed(items: unknown, label: string): Map<string, Record<string, unknown>> {
  if (!Array.isArray(items)) throw Error(`Expected ${label} array`)
  const index = new Map<string, Record<string, unknown>>()
  for (const item of items) {
    const row = asRecord(item, label)
    const id = row.id
    if (typeof id !== "string" || !id.trim() || index.has(id))
      throw Error(`Invalid or duplicate ${label} ID: ${id}`)
    index.set(id, row)
  }
  return index
}

export function tickToFrame(tick: number, bpm: number, sampleRate: number): number {
  integer(tick, 0, MAX_TICK, "tick")
  integer(bpm, 30, 300, "bpm")
  integer(sampleRate, 1, 384000, "sampleRate")
  return Math.round((tick * 60 * sampleRate) / (PPQ * bpm))
}

function inspect(score: unknown): Map<string, Record<string, unknown>> {
  const s = asRecord(score, "score")
  if (s.version !== 1) throw Error("Expected score version 1")
  integer(s.bpm, 30, 300, "bpm")
  const patterns = indexed(s.patterns, "pattern")
  const tracks = indexed(s.tracks, "track")
  integer(tracks.size, 1, 16, "track count")
  for (const key of ["devices","chains","sends","returns","automation","assets","packages"]) {
    if (s[key] === undefined) continue
    const rows = indexed(s[key], key)
    integer(rows.size, 0, 1024, `${key} count`)
    for (const entity of rows.values()) {
      if (key === "chains" && !Array.isArray(entity.order)) throw Error("Expected insert order")
      if (key === "automation" && !Array.isArray(entity.points)) throw Error("Expected automation points")
      if (key === "devices") {
        asRecord(entity.params, "params")
        if (typeof entity.type !== "string") throw Error("Expected device type")
        if (entity.asset !== undefined && typeof entity.asset !== "string") throw Error("Expected asset ID")
      }
      if (key === "packages" && (typeof entity.version !== "string" || typeof entity.hash !== "string"
        || !/^sha256-[0-9a-f]{64}$/.test(entity.hash))) throw Error("Invalid package lock")
    }
  }
  for (const p of patterns.values()) {
    integer(p.length, 1, MAX_TICK, "pattern length")
    indexed(p.notes, "note")
    const pattern = p as unknown as Pattern
    for (const n of pattern.notes) {
      integer(n.at, 0, pattern.length - 1, "note start")
      integer(n.duration, 1, pattern.length - n.at, "duration")
      integer(n.pitch, 0, 127, "pitch")
      integer(n.velocity, 1, 127, "velocity")
    }
  }
  let count = 0
  for (const row of tracks.values()) {
    const track = row as unknown as Track
    if (typeof track.name !== "string" || !track.name.trim() || track.name.length > 256)
      throw Error(`Invalid name for ${track.id}`)
    if (!Array.isArray(track.clips)) throw Error(`Expected clips for ${track.id}`)
    for (const clip of track.clips) {
      const row = typeof clip.pattern === "string" ? patterns.get(clip.pattern) : undefined
      if (!row) throw Error(`Missing pattern: ${clip.pattern}`)
      const pattern = row as unknown as Pattern
      integer(clip.at, 0, MAX_TICK, "clip start")
      const at = clip.at as number
      const repeats = clip.repeats as number
      const transpose = clip.transpose as number
      integer(repeats, 1, Math.floor((MAX_TICK - at) / pattern.length), "repeats")
      integer(transpose, -127, 127, "transpose")
      count += repeats * pattern.notes.length
      if (count > MAX_NOTES) throw Error("Expanded note limit exceeded")
      for (const n of pattern.notes)
        integer(n.pitch + transpose, 0, 127, "transposed pitch")
    }
  }
  return patterns
}

export function validateScore(score: unknown): Score {
  inspect(score)
  return score as Score
}

export interface ExpandedNote { at: number; duration: number; pitch: number; velocity: number }
export interface ExpandedTrack { id: string; name: string; notes: ExpandedNote[] }

export function expandScore(score: unknown): ExpandedTrack[] {
  const patterns = inspect(score)
  const s = score as Score
  return s.tracks.map(({ id, name, clips }) => {
    const notes: ExpandedNote[] = []
    for (const clip of clips) {
      const p = patterns.get(clip.pattern) as unknown as Pattern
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
