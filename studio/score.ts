import type { Pattern, Score, Track } from "./types.ts"

export const PPQ = 960

export type SectionRole = "intro" | "breakdown" | "outro" | "drop" | "bridge" | "chorus" | "verse" | "build"
export type SectionBar = number | { bar: number; role?: string }

/** Authored section starts are 1-based; the last section runs to the end. */
export function sectionStarts(bars: Array<number | { bar: number; role?: string }>, totalBars: number): number[] {
  const nums = normalizeSectionBars(bars, totalBars).map((s) => s.bar)
  return nums
}

export function normalizeSectionBars(
  bars: unknown, totalBars: number,
): { bar: number; role?: string }[] {
  if (!Array.isArray(bars) || bars.length === 0 || bars.length > 1024)
    throw Error(`sectionBars must start at 1 and increase through bar ${totalBars} (max 1024 starts)`)
  const out: { bar: number; role?: string }[] = []
  for (let i = 0; i < bars.length; i++) {
    const raw = bars[i] as number | { bar?: unknown; role?: unknown }
    const bar = typeof raw === "number" ? raw : raw?.bar
    const role = typeof raw === "object" && raw !== null && typeof raw.role === "string" ? raw.role : undefined
    if (typeof bar !== "number" || !Number.isSafeInteger(bar) || bar < 1 || bar > totalBars ||
      (i > 0 && bar <= out[i - 1]!.bar))
      throw Error(`sectionBars must start at 1 and increase through bar ${totalBars} (max 1024 starts)`)
    if (role !== undefined && !/^[a-z][a-z-]*$/.test(role))
      throw Error(`sectionBars role must be a lowercase name, got ${JSON.stringify(role)}`)
    out.push({ bar, ...(role ? { role } : {}) })
  }
  if (out[0]!.bar !== 1)
    throw Error(`sectionBars must start at 1 and increase through bar ${totalBars} (max 1024 starts)`)
  return out
}
const MAX_TICK = 0x0fffffff
const MAX_NOTES = 100_000

const KEYS = {
  score: ["version", "bpm", "patterns", "tracks", "devices", "chains", "sends", "returns", "buses", "automation", "assets", "packages"],
  pattern: ["id", "length", "notes"],
  note: ["id", "at", "duration", "pitch", "velocity"],
  track: ["id", "name", "clips", "output", "gainDb", "pan", "mute", "solo", "frozen"],
  clip: ["pattern", "at", "repeats", "transpose"],
  device: ["id", "type", "asset", "source", "patch", "plugin", "version", "state", "binaryDigest", "params", "key"],
  "device.key": ["track", "tap"],
  chain: ["id", "owner", "order"],
  send: ["id", "from", "to", "tap", "gainDb"],
  return: ["id", "output", "gainDb", "pan"],
  bus: ["id", "name", "output", "gainDb", "pan"],
  automation: ["id", "device", "parameter", "target", "unit", "curve", "points"],
  "automation.target": ["kind", "id", "parameter"],
  point: ["tick", "value"],
  asset: ["id", "hash", "meta"],
  package: ["id", "version", "hash"],
} as const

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

const objects = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((x): x is Record<string, unknown> =>
        typeof x === "object" && x !== null && !Array.isArray(x))
    : []
const label = (kind: string, row: Record<string, unknown>): string =>
  typeof row.id === "string" && row.id ? `${kind} ${JSON.stringify(row.id)}` : kind

function checkKeys(value: unknown, allowed: readonly string[], where: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      throw Error(`unknown field ${JSON.stringify(key)} in ${where}; allowed: ${allowed.join(", ")}`)
}

export function checkKnownKeys(score: unknown): void {
  const s = asRecord(score, "score")
  checkKeys(s, KEYS.score, "score")
  for (const p of objects(s.patterns)) {
    const where = label("pattern", p)
    checkKeys(p, KEYS.pattern, where)
    for (const n of objects(p.notes)) checkKeys(n, KEYS.note, `${where} ${label("note", n)}`)
  }
  for (const t of objects(s.tracks)) {
    const where = label("track", t)
    checkKeys(t, KEYS.track, where)
    objects(t.clips).forEach((c, i) => checkKeys(c, KEYS.clip, `${where} clip ${i}`))
  }
  for (const d of objects(s.devices)) {
    const where = label("device", d)
    checkKeys(d, KEYS.device, where)
    checkKeys(d.key, KEYS["device.key"], `key of ${where}`)
  }
  for (const c of objects(s.chains)) checkKeys(c, KEYS.chain, label("chain", c))
  for (const r of objects(s.sends)) checkKeys(r, KEYS.send, label("send", r))
  for (const r of objects(s.returns)) checkKeys(r, KEYS.return, label("return", r))
  for (const b of objects(s.buses)) checkKeys(b, KEYS.bus, label("bus", b))
  for (const a of objects(s.automation)) {
    const where = label("automation", a)
    checkKeys(a, KEYS.automation, where)
    if (a.target !== undefined) checkKeys(a.target, KEYS["automation.target"], `target in ${where}`)
    for (const pt of objects(a.points)) checkKeys(pt, KEYS.point, `point in ${where}`)
  }
  for (const a of objects(s.assets)) checkKeys(a, KEYS.asset, label("asset", a))
  for (const p of objects(s.packages)) checkKeys(p, KEYS.package, label("package", p))
}

export function tickToFrame(tick: number, bpm: number, sampleRate: number): number {
  integer(tick, 0, MAX_TICK, "tick")
  integer(bpm, 30, 300, "bpm")
  integer(sampleRate, 1, 384000, "sampleRate")
  return Math.round((tick * 60 * sampleRate) / (PPQ * bpm))
}

function inspect(score: unknown): Map<string, Record<string, unknown>> {
  const s = asRecord(score, "score")
  checkKnownKeys(s)
  if (s.version !== 1) throw Error("Expected score version 1")
  integer(s.bpm, 30, 300, "bpm")
  const patterns = indexed(s.patterns, "pattern")
  const tracks = indexed(s.tracks, "track")
  integer(tracks.size, 1, 16, "track count")
  for (const key of ["devices","chains","sends","returns","buses","automation","assets","packages"]) {
    if (s[key] === undefined) continue
    const rows = indexed(s[key], key)
    integer(rows.size, 0, 1024, `${key} count`)
    for (const entity of rows.values()) {
      if (key === "chains" && !Array.isArray(entity.order)) throw Error("Expected insert order")
      if (key === "automation" && !Array.isArray(entity.points)) throw Error("Expected automation points")
      if (key === "devices") {
        if (entity.params === undefined) {
          if (entity.type !== "dsl" && entity.type !== "plugin") throw Error("Expected params object")
        } else asRecord(entity.params, "params")
        if (typeof entity.type !== "string") throw Error("Expected device type")
        if (entity.asset !== undefined && typeof entity.asset !== "string") throw Error("Expected asset ID")
        for (const k of ["source", "patch", "plugin", "version", "state", "binaryDigest"] as const)
          if (entity[k] !== undefined && typeof entity[k] !== "string") throw Error(`Expected device ${k} string`)
        if (entity.binaryDigest !== undefined && !/^[0-9a-f]{64}$/.test(entity.binaryDigest as string))
          throw Error("Expected device binaryDigest sha256 hex")
      }
      if (key === "packages" && (typeof entity.version !== "string" || typeof entity.hash !== "string"
        || !/^sha256-[0-9a-f]{64}$/.test(entity.hash))) throw Error("Invalid package lock")
    }
  }
  for (const p of patterns.values()) {
    const where = label("pattern", p)
    integer(p.length, 1, MAX_TICK, `${where} length`)
    indexed(p.notes, "note")
    const pattern = p as unknown as Pattern
    for (const n of pattern.notes) {
      const at = `${where} ${label("note", n as unknown as Record<string, unknown>)}`
      if (typeof n.at !== "number" || !Number.isInteger(n.at) || n.at < 0)
        throw Error(`${at}: note start must be an integer >= 0`)
      if (n.at >= pattern.length)
        throw Error(`${at}: starts at ${n.at}, past pattern length ${pattern.length}`)
      if (typeof n.duration !== "number" || !Number.isInteger(n.duration) || n.duration < 1)
        throw Error(`${at}: duration must be an integer >= 1`)
      if (n.at + n.duration > pattern.length)
        throw Error(`${at}: ends at ${n.at + n.duration}, past pattern length ${pattern.length}`)
      integer(n.pitch, 0, 127, `${at}: pitch`)
      integer(n.velocity, 1, 127, `${at}: velocity`)
    }
  }
  let count = 0
  for (const row of tracks.values()) {
    const track = row as unknown as Track
    if (typeof track.name !== "string" || !track.name.trim() || track.name.length > 256)
      throw Error(`Invalid name for ${track.id}`)
    if (!Array.isArray(track.clips)) throw Error(`Expected clips for ${track.id}`)
    const expanded: { at: number; end: number; pitch: number; pattern: string; note: string }[] = []
    for (let i = 0; i < track.clips.length; i++) {
      const clip = track.clips[i]!
      const where = `track ${JSON.stringify(track.id)} clip ${i}`
      const row = typeof clip.pattern === "string" ? patterns.get(clip.pattern) : undefined
      if (!row) throw Error(`Missing pattern: ${clip.pattern}`)
      const pattern = row as unknown as Pattern
      integer(clip.at, 0, MAX_TICK, `${where}: clip start`)
      const at = clip.at as number
      const repeats = clip.repeats as number
      const transpose = clip.transpose as number
      if (typeof repeats !== "number" || !Number.isInteger(repeats) || repeats < 1)
        throw Error(`${where}: repeats must be an integer >= 1`)
      const maxRepeats = Math.floor((MAX_TICK - at) / pattern.length)
      if (repeats > maxRepeats)
        throw Error(`${where}: ends at ${at + repeats * pattern.length}, past max tick ${MAX_TICK}`)
      integer(transpose, -127, 127, `${where}: transpose`)
      count += repeats * pattern.notes.length
      if (count > MAX_NOTES) throw Error("Expanded note limit exceeded")
      for (const n of pattern.notes)
        integer(n.pitch + transpose, 0, 127, `${where}: transposed pitch`)
      for (let r = 0; r < repeats; r++) {
        const start = at + r * pattern.length
        for (const n of pattern.notes)
          expanded.push({
            at: start + n.at, end: start + n.at + n.duration, pitch: n.pitch + transpose,
            pattern: pattern.id, note: n.id,
          })
      }
    }
    expanded.sort((a, b) => a.at - b.at)
    const ends = new Map<number, { end: number; pattern: string; note: string }>()
    for (const n of expanded) {
      const prev = ends.get(n.pitch)
      if (prev && n.at < prev.end)
        throw Error(`Overlapping pitch ${n.pitch} on track ${JSON.stringify(track.id)} at tick ${n.at}: ` +
          `pattern ${JSON.stringify(prev.pattern)} note ${JSON.stringify(prev.note)} and ` +
          `pattern ${JSON.stringify(n.pattern)} note ${JSON.stringify(n.note)}`)
      ends.set(n.pitch, { end: n.end, pattern: n.pattern, note: n.note })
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
