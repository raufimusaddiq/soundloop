// PLAN.md §1 composition utilities: pure, deterministic, no I/O.
// Note material is editable; conversions round to the nearest sample once
// at the boundary (never accumulate rounded beat lengths).
import { barStartTick } from "./score.ts"
import type { MeterPoint, Note, Pattern } from "./types.ts"

export const PPQ = 960 // ticks per quarter; C4 = 60; bars start at 1

export interface TempoSegment {
  atTick: number // segment start (bar boundary); first segment must be 0
  bpm: number
}
export type TempoMap = TempoSegment[]

const MAX_TICK = 0x0fffffff
const EIGHTH = PPQ / 2

function integer(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${label} must be an integer in ${min}..${max}`)
  return value
}

function parseMap(tempo: TempoMap | number): TempoMap {
  const map: TempoMap = typeof tempo === "number"
    ? [{ atTick: 0, bpm: integer(tempo, 30, 300, "bpm") }]
    : tempo.map(s => ({
        atTick: integer(s.atTick, 0, MAX_TICK, "atTick"),
        bpm: integer(s.bpm, 30, 300, "bpm"),
      }))
  if (map.length === 0) throw Error("tempo map needs one or more segments")
  if (map[0].atTick !== 0) throw Error("first tempo segment must start at tick 0")
  for (let i = 1; i < map.length; i++)
    if (map[i].atTick <= map[i - 1].atTick) throw Error("tempo segments must increase in atTick")
  return map
}

const framesPerTick = (bpm: number, sampleRate: number): number =>
  (60 * sampleRate) / (PPQ * bpm)

// Frames at tick as an exact sum of unrounded segment durations.
function cumulativeFrames(tick: number, map: TempoMap, sampleRate: number): number {
  let i = 0
  while (i + 1 < map.length && map[i + 1].atTick <= tick) i++
  let frames = 0
  for (let j = 0; j < i; j++)
    frames += (map[j + 1].atTick - map[j].atTick) * framesPerTick(map[j].bpm, sampleRate)
  return frames + (tick - map[i].atTick) * framesPerTick(map[i].bpm, sampleRate)
}

export function tickToFrame(tick: number, tempo: TempoMap | number, sampleRate: number): number {
  const map = parseMap(tempo)
  const sr = integer(sampleRate, 1, 384000, "sampleRate")
  integer(tick, 0, MAX_TICK, "tick")
  return Math.round(cumulativeFrames(tick, map, sr))
}

export function frameToTick(frame: number, tempo: TempoMap | number, sampleRate: number): number {
  const map = parseMap(tempo)
  const sr = integer(sampleRate, 1, 384000, "sampleRate")
  integer(frame, 0, Number.MAX_SAFE_INTEGER, "frame")
  let i = 0
  for (let j = 1; j < map.length; j++)
    if (frame >= Math.round(cumulativeFrames(map[j].atTick, map, sr))) i = j
  const base = cumulativeFrames(map[i].atTick, map, sr)
  return map[i].atTick + Math.round((frame - base) / framesPerTick(map[i].bpm, sr))
}

export function barToTick(bar: number, beatsPerBar = 4): number {
  integer(bar, 1, MAX_TICK, "bar")
  integer(beatsPerBar, 1, 64, "beatsPerBar")
  return (bar - 1) * beatsPerBar * PPQ
}

/** Meter-aware bar start tick: `src` is a score (its meterMap) or a meterMap array;
 *  omitted/empty = 4/4 (same as barToTick). */
export function barTick(bar: number, src?: { meterMap?: MeterPoint[] } | MeterPoint[] | null): number {
  return barStartTick(bar, { meterMap: Array.isArray(src) ? src : src?.meterMap })
}

const LETTER_PITCH: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

function rootPitch(tonic: string): number {
  const m = /^([A-G])([#b]?)$/.exec(tonic)
  if (!m) throw Error(`Invalid tonic: ${tonic}`)
  const pc = LETTER_PITCH[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0)
  return 60 + ((pc % 12) + 12) % 12
}

const SCALES: Record<string, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  minorPentatonic: [0, 3, 5, 7, 10],
  majorPentatonic: [0, 2, 4, 7, 9],
  blues: [0, 3, 5, 6, 7, 10],
}

const NOTE_NAME = /^([A-G])([#b]?)(-?\d+)$/

/** MIDI pitch for a note name such as "C4" (60), "F#3" (54), "Bb2" (46). */
export function notePitch(name: string): number {
  const m = NOTE_NAME.exec(name.trim())
  if (!m) throw Error(`Invalid note name: ${name}; expected e.g. C4, F#3 or Bb2`)
  const pc = LETTER_PITCH[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0)
  const pitch = 12 * (Number(m[3]) + 1) + pc
  if (!Number.isInteger(Number(m[3])) || pitch < 0 || pitch > 127)
    throw Error(`Note name out of MIDI range 0..127: ${name}`)
  return pitch
}

function resolveTonic(tonic: string | number): number {
  if (typeof tonic === "number") return integer(tonic, 0, 127, "tonic")
  if (typeof tonic !== "string") throw Error(`Invalid tonic: ${String(tonic)}`)
  if (NOTE_NAME.test(tonic.trim())) return notePitch(tonic)
  return rootPitch(tonic)
}

export function scale(tonic: string | number, quality: string): Note[] {
  const steps = SCALES[quality]
  if (!steps) throw Error(`Unknown scale: ${quality}`)
  const root = resolveTonic(tonic)
  const notes: Note[] = []
  for (let i = 0; i < steps.length * 2 + 1; i++) {
    const octave = Math.floor(i / steps.length)
    const pitch = root + steps[i % steps.length] + octave * 12
    if (pitch < 0 || pitch > 127)
      throw Error(`Scale starting at pitch ${root} exceeds MIDI range 0..127`)
    notes.push({
      id: `s${i}`, at: i * EIGHTH, duration: EIGHTH,
      pitch, velocity: 100,
    })
  }
  return notes
}

const CHORDS: Record<string, number[]> = {
  "": [0, 4, 7], m: [0, 3, 7], dim: [0, 3, 6], dim7: [0, 3, 6, 9],
  aug: [0, 4, 8], "7": [0, 4, 7, 10], maj7: [0, 4, 7, 11], "6": [0, 4, 7, 9],
  "6/9": [0, 4, 7, 9, 14], m7: [0, 3, 7, 10], m7b5: [0, 3, 6, 10],
  sus2: [0, 2, 7], sus4: [0, 5, 7], "7sus4": [0, 5, 7, 10],
  add9: [0, 4, 7, 14], add11: [0, 4, 7, 17],
  "9": [0, 4, 7, 10, 14], maj9: [0, 4, 7, 11, 14], m9: [0, 3, 7, 10, 14],
  "11": [0, 4, 7, 10, 14, 17], m11: [0, 3, 7, 10, 14, 17],
  "13": [0, 4, 7, 10, 14, 17, 21],
}

export interface NoteOptions { duration?: number; velocity?: number }

export function note(name: string, options: NoteOptions = {}): Note {
  const duration = integer(options.duration ?? PPQ, 1, MAX_TICK, "duration")
  const velocity = integer(options.velocity ?? 100, 1, 127, "velocity")
  return { id: "n0", at: 0, duration, pitch: notePitch(name), velocity }
}

export interface ChordOptions {
  duration?: number
  octave?: number
  inversion?: number
  voicing?: "close" | "open" | "drop2" | "spread"
}

export function chord(symbol: string, options: ChordOptions = {}): Note[] {
  const m = /^([A-G][#b]?)(.*)$/.exec(symbol)
  if (!m) throw Error(`Invalid chord: ${symbol}`)
  const tones = CHORDS[m[2]]
  if (!tones) throw Error(`Unknown chord quality: ${symbol}`)
  const duration = integer(options.duration ?? PPQ, 1, MAX_TICK, "duration")
  const octave = options.octave === undefined ? 0 : integer(options.octave, -1, 9, "octave")
  const root = rootPitch(m[1]) + (octave ? (octave - 4) * 12 : 0)
  let pitches = tones.map((offset) => root + offset)
  const voicing = options.voicing ?? "close"
  if (voicing === "open") pitches = pitches.map((p, i) => (i % 2 === 1 ? p + 12 : p))
  else if (voicing === "spread") pitches = pitches.map((p, i) =>
    i === 0 ? p - 12 : i === pitches.length - 1 ? p + 12 : p)
  else if (voicing === "drop2") {
    const i = pitches.length - 2
    if (i >= 0) pitches[i] -= 12
    pitches.sort((a, b) => a - b)
  } else if (voicing !== "close") throw Error(`Unknown voicing: ${String(voicing)}`)
  if (options.inversion !== undefined) {
    const inversion = integer(options.inversion, 0, pitches.length - 1, "inversion")
    pitches.sort((a, b) => a - b)
    for (let k = 0; k < inversion; k++) pitches[k] += 12
    pitches.sort((a, b) => a - b)
  }
  for (const pitch of pitches)
    if (pitch < 0 || pitch > 127)
      throw Error(`Chord ${symbol} voicing out of MIDI range 0..127 (pitch ${pitch})`)
  return pitches.map((pitch, i) => ({
    id: `c${i}`, at: 0, duration, pitch, velocity: 100,
  }))
}

export interface SwingOptions {
  /** Trim notes/durations at this pattern-relative tick boundary (e.g. pattern length). */
  clampToLength?: number
}

export function swing(notes: Note[], ratio = 1 / 3, options: SwingOptions | number = {}): Note[] {
  // ponytail: numeric 3rd arg accepted as clampToLength for terse call sites.
  const opts = typeof options === "number" ? { clampToLength: options } : options
  if (!(ratio >= 0 && ratio <= 0.5)) throw Error("swing ratio must be within 0..0.5")
  if (opts.clampToLength !== undefined && (!Number.isInteger(opts.clampToLength) || opts.clampToLength < 1))
    throw Error("swing clampToLength must be a positive integer tick boundary")
  const delay = Math.round(ratio * EIGHTH)
  const out: Note[] = []
  for (const n of notes) {
    let at = n.at % PPQ === EIGHTH ? n.at + delay : n.at
    let duration = n.duration
    if (opts.clampToLength !== undefined) {
      if (at >= opts.clampToLength) continue
      duration = Math.min(duration, opts.clampToLength - at)
      if (duration < 1) continue
    }
    out.push(at === n.at && duration === n.duration ? { ...n } : { ...n, at, duration })
  }
  return out
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function humanize(
  notes: Note[],
  seed: number,
  bounds: { atTicks?: number; velocity?: number } = {},
): Note[] {
  integer(seed, 0, 0xffffffff, "seed")
  const atTicks = integer(bounds.atTicks ?? 12, 0, PPQ, "atTicks")
  const vel = integer(bounds.velocity ?? 6, 0, 126, "velocity")
  const rand = mulberry32(seed)
  const spread = (bound: number): number => Math.round((rand() * 2 - 1) * bound)
  return notes.map(n => ({
    ...n,
    at: Math.max(0, n.at + spread(atTicks)),
    velocity: Math.min(127, Math.max(1, n.velocity + spread(vel))),
  }))
}

export function clonePattern(pattern: Pattern, id = `${pattern.id}-copy`): Pattern {
  return { ...pattern, id, notes: pattern.notes.map(n => ({ ...n })) }
}

interface PlayerOptions {
  count: number
  atTicks?: number
  velocity?: number
  durationTicks?: number
  cents?: number
  width?: number
}

/** Split a written part into editable performances. Keep every attack,
 * including adjacent repetitions of the same pitch, inside the pattern. */
export function players(part: Pattern, seed: number, options: PlayerOptions) {
  const count = integer(options?.count, 1, 32, "count")
  const length = integer(part?.length, 1, MAX_TICK, "pattern length")
  if (!part.id || typeof part.id !== "string" || !Array.isArray(part.notes) || part.notes.length * count > 8192)
    throw Error("players requires a named pattern and at most 8192 output notes")
  const timing = integer(options.atTicks ?? 0, 0, PPQ, "atTicks")
  const velocity = integer(options.velocity ?? 0, 0, 126, "velocity")
  const duration = integer(options.durationTicks ?? 0, 0, PPQ, "durationTicks")
  const cents = options.cents ?? 0, width = options.width ?? 0
  if (!Number.isFinite(cents) || cents < 0 || cents > 100 || !Number.isFinite(width) || width < 0 || width > 1)
    throw Error("players requires cents in 0..100 and width in 0..1")
  integer(seed, 0, 0xffffffff, "seed")
  const ids = new Set<string>()
  const ends = new Map<number, number>()
  const notes = [...part.notes].sort((a, b) => a.at - b.at)
  for (const n of notes) {
    integer(n.pitch, 0, 127, "pitch")
    integer(n.velocity, 1, 127, "velocity")
    integer(n.at, ends.get(n.pitch) ?? 0, length - 1, "non-overlapping note start")
    integer(n.duration, 1, length - n.at, "duration")
    if (!n.id || typeof n.id !== "string" || ids.has(n.id)) throw Error("players needs unique note IDs")
    ids.add(n.id)
    ends.set(n.pitch, n.at + n.duration)
  }
  return Array.from({ length: count }, (_, index) => {
    const rand = mulberry32(seed + Math.imul(index, 0x9e3779b9))
    const vary = (bound: number) => Math.round((rand() * 2 - 1) * bound)
    const tuning = (rand() * 2 - 1) * cents
    const played = notes.map(n => ({
      ...n, at: Math.max(0, Math.min(length - 1, n.at + vary(timing))),
      duration: Math.max(1, n.duration + vary(duration)),
      velocity: Math.max(1, Math.min(127, n.velocity + vary(velocity))),
    }))
    const next = new Map<number, number>()
    for (let i = played.length - 1; i >= 0; i--) {
      const n = played[i]
      const end = next.get(n.pitch) ?? length
      // Make room for the next same-pitch attack. The forward pass
      // resolves any cluster pushed across the start of the pattern.
      n.at = Math.min(n.at, end - 1)
      next.set(n.pitch, n.at)
    }
    const previous = new Map<number, Note>()
    for (const n of played) {
      const prev = previous.get(n.pitch)
      n.at = Math.max(n.at, prev ? prev.at + 1 : 0)
      if (prev) prev.duration = Math.min(prev.duration, n.at - prev.at)
      n.duration = Math.min(n.duration, length - n.at)
      previous.set(n.pitch, n)
    }
    return {
      pattern: { id: `${part.id}-${index + 1}`, length, notes: played.sort((a, b) => a.at - b.at) },
      pan: count === 1 ? 0 : width * (2 * index / (count - 1) - 1), cents: tuning,
    }
  })
}

type Point = { tick: number; value: number }
/** Sum piecewise linear modulation sources at their union of breakpoints. */
export function modulate(base: number, routes: { depth: number; points: Point[] }[]) {
  if (!Number.isFinite(base) || !Array.isArray(routes) || !routes.length || routes.length > 32)
    throw Error("modulate requires a finite base and 1..32 routes")
  const ticks = new Set<number>()
  for (const route of routes) {
    if (!Number.isFinite(route.depth) || !Array.isArray(route.points) || !route.points.length || route.points.length > 4096)
      throw Error("Each route needs a finite depth and 1..4096 points")
    let last = -1
    for (const p of route.points) {
      last = integer(p.tick, last + 1, MAX_TICK, "increasing tick")
      if (!Number.isFinite(p.value)) throw Error("Expected finite modulation value")
      ticks.add(last)
      if (ticks.size > 4096) throw Error("At most 4096 distinct modulation ticks")
    }
  }
  const cursors = routes.map(() => 0)
  return [...ticks].sort((a, b) => a - b).map(tick => {
    let value = base
    routes.forEach(({ depth, points }, i) => {
      while (points[cursors[i] + 1]?.tick <= tick) cursors[i]++
      const a = points[cursors[i]], b = points[cursors[i] + 1]
      const u = b ? Math.max(0, (tick - a.tick) / (b.tick - a.tick)) : 0
      value += depth * (b ? a.value + u * (b.value - a.value) : a.value)
    })
    if (!Number.isFinite(value)) throw Error(`Modulation overflow at tick ${tick}`)
    return { tick, value }
  })
}

/** Signatures documented in `describe` and the skill references. */
export const MUSIC_HELP = [
  {
    name: "players", signature: "music.players(pattern, seed, options)",
    options: "count 1..32; optional atTicks, durationTicks, velocity, cents (max detune), width (0..1). Spreads default to 0.",
    returns: "{pattern,pan,cents}[]; place each pattern on its own track, set track.pan and pass cents to a DSP param used in tune(v.freq,p.cents).",
  },
  {
    name: "modulate", signature: "music.modulate(base, routes)",
    options: "1..32 {depth,points:[{tick,value}]} routes. Endpoints held. Depth is signed, in destination units.",
    returns: "Linear automation points for base + sum(depth × source). Check destination limits.",
  },
  {
    name: "chord",
    signature: "music.chord(symbol, options?)",
    options: '{duration?: ticks (default 960), octave?: MIDI octave (4=C4=60), inversion?: 0..tones-1, voicing?: "close"|"open" (raise alternate voices an octave)|"drop2" (lower second-highest an octave)|"spread" (root -12, top +12)}',
    returns: "Note[] simultaneous at tick 0, ids c0.., velocity 100",
    qualities: Object.keys(CHORDS).map(q => q || "major").join(", "),
  },
  {
    name: "note",
    signature: "music.note(name, options?)",
    options: '{duration?: ticks (default 960), velocity?: 1..127 (default 100)}; name e.g. "C4" (60), "F#3" (54), "Bb2" (46)',
    returns: 'single Note {id:"n0", at:0, duration, pitch, velocity}',
  },
  {
    name: "scale",
    signature: "music.scale(tonic, mode)",
    options: 'tonic: pitch-class "F", note name "F3", or MIDI number 53; modes: ' + Object.keys(SCALES).join(", "),
    returns: "Note[] 2 octaves + 1 on consecutive eighth notes (at = i*480, duration 480, velocity 100, ids s0..)",
  },
  {
    name: "bar",
    signature: "music.bar(bar)",
    options: "1-based bar number, 4/4",
    returns: "tick index (bar 1 = 0, 3840 ticks per bar)",
  },
  {
    name: "barTick",
    signature: "music.barTick(bar, scoreOrMeterMap?)",
    options: "1-based bar; pass `score` (or its meterMap) so 3/4, 6/8 etc. bars are counted at their real length",
    returns: "tick index of the bar start; equals music.bar(bar) when the meter is 4/4",
  },
  {
    name: "swing",
    signature: "music.swing(notes, ratio?, options?)",
    options: "ratio 0..0.5 (default 1/3); delays offbeat eighths by round(ratio*480) ticks; options {clampToLength?: ticks} trims notes/durations at the boundary (3rd arg may be the number directly)",
    returns: "new Note[]; input untouched",
  },
  {
    name: "humanize",
    signature: "music.humanize(notes, seed, bounds?)",
    options: "seed integer 0..4294967295; bounds {atTicks?: 0..960 (default 12), velocity?: 0..126 (default 6)}",
    returns: "new Note[] deterministic per seed; timing clamped >= 0, velocity clamped 1..127",
  },
]
