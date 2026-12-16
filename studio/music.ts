// PLAN.md §1 composition utilities: pure, deterministic, no I/O.
// Note material is editable; conversions round to the nearest sample once
// at the boundary (never accumulate rounded beat lengths).
import { barAtTick, barStartTick, bpmAtTick, scoreFrameToTick, scoreTickToFrame, scoreTickToSeconds } from "./score.ts"
import type { MeterPoint, Note, Pattern, Score } from "./types.ts"

export const PPQ = 960 // ticks per quarter; C4 = 60; bars start at 1

export interface TempoSegment {
  atTick: number // segment start; first segment must be 0
  bpm: number
  /** bpm between this point and the next: "step" (default) or "linear" ramp, as in Score.tempoMap. */
  curve?: "step" | "linear"
}
export type TempoMap = TempoSegment[]
/** Timing source for the helpers below: constant bpm, a TempoMap array, or a score
 *  (its bpm/tempoMap/meterMap). All conversions use score.ts, the same mapping bounce
 *  renders with, so a compose-time frame equals the rendered frame. */
export type TimingSource = number | TempoMap | Pick<Score, "bpm" | "tempoMap" | "meterMap">

const MAX_TICK = 0x0fffffff
const EIGHTH = PPQ / 2

function integer(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${label} must be an integer in ${min}..${max}`)
  return value
}

function parseMap(tempo: TempoMap): TempoMap {
  if (!Array.isArray(tempo)) throw Error("tempo map must be an array of {atTick, bpm, curve?}")
  const map: TempoMap = tempo.map(s => ({
    atTick: integer(s.atTick, 0, MAX_TICK, "atTick"),
    bpm: integer(s.bpm, 30, 300, "bpm"),
    ...(s.curve === undefined ? {} : { curve: s.curve }),
  }))
  if (map.length === 0) throw Error("tempo map needs one or more segments")
  if (map[0].atTick !== 0) throw Error("first tempo segment must start at tick 0")
  for (let i = 1; i < map.length; i++)
    if (map[i].atTick <= map[i - 1].atTick) throw Error("tempo segments must increase in atTick")
  for (const p of map)
    if (p.curve !== undefined && p.curve !== "step" && p.curve !== "linear")
      throw Error(`tempo curve must be "step" or "linear", got ${JSON.stringify(p.curve)}`)
  return map
}

/** Normalize any TimingSource to the score timing shape. */
export function timingOf(tempo: TimingSource): Pick<Score, "bpm" | "tempoMap" | "meterMap"> {
  if (typeof tempo === "number") return { bpm: integer(tempo, 30, 300, "bpm") }
  if (Array.isArray(tempo)) {
    const map = parseMap(tempo)
    return { bpm: map[0].bpm, tempoMap: map }
  }
  if (!tempo || typeof tempo !== "object") throw Error("tempo must be a bpm number, a tempo map array or a score")
  integer(tempo.bpm, 30, 300, "bpm")
  return { bpm: tempo.bpm, ...(tempo.tempoMap ? { tempoMap: tempo.tempoMap } : {}), ...(tempo.meterMap ? { meterMap: tempo.meterMap } : {}) }
}

/** Session frame of a tick (rounded once; step and linear tempo segments). */
export function tickToFrame(tick: number, tempo: TimingSource, sampleRate: number): number {
  integer(sampleRate, 1, 384000, "sampleRate")
  return scoreTickToFrame(integer(tick, 0, MAX_TICK, "tick"), timingOf(tempo), sampleRate)
}

/** Nearest tick of a session frame (inverse of tickToFrame). */
export function frameToTick(frame: number, tempo: TimingSource, sampleRate: number): number {
  integer(sampleRate, 1, 384000, "sampleRate")
  return scoreFrameToTick(integer(frame, 0, Number.MAX_SAFE_INTEGER, "frame"), timingOf(tempo), sampleRate)
}

/** Seconds from tick 0 to `tick`. */
export function tickToSeconds(tick: number, tempo: TimingSource): number {
  return scoreTickToSeconds(integer(tick, 0, MAX_TICK, "tick"), timingOf(tempo))
}

/** BPM in force at a tick (interpolated inside a linear segment). */
export function bpmAt(tick: number, tempo: TimingSource): number {
  return bpmAtTick(integer(tick, 0, MAX_TICK, "tick"), timingOf(tempo))
}

/** 1-based bar holding a tick under a score's meterMap (or a meterMap array); omitted = 4/4. */
export function barAt(tick: number, src?: { meterMap?: MeterPoint[] } | MeterPoint[] | null): number {
  return barAtTick(integer(tick, 0, MAX_TICK, "tick"), { meterMap: Array.isArray(src) ? src : src?.meterMap })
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

export type NoteOptions = Partial<Pick<Note, "duration" | "velocity" | "bendCents" | "expression">>

export function note(name: string, options: NoteOptions = {}): Note {
  const duration = integer(options.duration ?? PPQ, 1, MAX_TICK, "duration")
  const velocity = integer(options.velocity ?? 100, 1, 127, "velocity")
  return { id: "n0", at: 0, duration, pitch: notePitch(name), velocity,
    ...(options.bendCents !== undefined && { bendCents: options.bendCents }),
    ...(options.expression !== undefined && { expression: options.expression }) }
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

// ---- P1 performance helpers: groove, strum, voiceLead, phrase ----------------

const BAR = 4 * PPQ
const STEP = PPQ / 4 // 16th

/** Keep every same-pitch pair non-overlapping after a time shift (strict score validation). */
function fixOverlaps(notes: Note[], length?: number): Note[] {
  const order = notes.map((n, i) => i).sort((a, b) => notes[a].at - notes[b].at || a - b)
  const prev = new Map<number, Note>()
  for (const i of order) {
    const n = notes[i]
    const p = prev.get(n.pitch)
    if (p) {
      n.at = Math.max(n.at, p.at + 1)
      p.duration = Math.max(1, Math.min(p.duration, n.at - p.at))
    }
    prev.set(n.pitch, n)
  }
  if (length === undefined) return notes
  return notes.filter(n => {
    if (n.at >= length) return false
    n.duration = Math.min(n.duration, length - n.at)
    return n.duration >= 1
  })
}

// Per-16th-step micro-timing (ticks; + = late) and velocity (percent offset) for one 4/4 bar.
const GROOVES: Record<string, { timing: number[]; vel: number[] }> = {
  // MPC 16th swing: every second 16th delayed to ~62%, downbeats lead the dynamics.
  mpc16: { timing: [0, 58, 0, 58, 0, 58, 0, 58, 0, 58, 0, 58, 0, 58, 0, 58], vel: [8, -8, 0, -8, 4, -8, 0, -8, 8, -8, 0, -8, 4, -8, 0, -8] },
  // Dilla "drunk" feel: backbeat dragged, kick-position steps early, offbeats uneven.
  dilla: { timing: [-12, 22, -6, 34, 28, 16, -8, 40, -10, 24, -4, 30, 36, 14, -6, 44], vel: [10, -14, -4, -10, 6, -12, -2, -8, 8, -14, -4, -10, 6, -12, -2, -6] },
  // Triplet-leaning shuffle: offbeat eighths land at 2/3, offbeat 16ths trail slightly.
  shuffle: { timing: [0, 8, 80, 8, 0, 8, 80, 8, 0, 8, 80, 8, 0, 8, 80, 8], vel: [8, -10, -4, -10, 4, -10, -4, -10, 8, -10, -4, -10, 4, -10, -4, -10] },
  // Bossa clave pocket (steps 0,3,6,10,12 accented, anticipations pushed early).
  bossa: { timing: [4, 0, 0, -12, 0, 0, -12, 0, 0, 0, -12, 0, 4, 0, 0, 0], vel: [8, -8, -6, 8, -6, -6, 8, -6, -6, -6, 8, -6, 8, -6, -6, -6] },
  // Neo-soul: everything sits behind the beat, backbeat and ghosts drag most.
  neoSoul: { timing: [14, 30, 22, 36, 44, 30, 22, 40, 14, 32, 22, 36, 46, 30, 22, 42], vel: [6, -18, -8, -16, 8, -18, -8, -14, 6, -18, -8, -16, 8, -18, -8, -12] },
  // Tight/pushed: the whole bar leans ahead, offbeats most.
  tightPush: { timing: [-4, -14, -8, -14, -10, -14, -8, -14, -4, -14, -8, -14, -10, -14, -8, -14], vel: [10, -6, 2, -6, 8, -6, 2, -6, 10, -6, 2, -6, 8, -6, 2, -6] },
  // Laid back: uniformly late, backbeats latest, soft dynamic contour.
  laidBack: { timing: [20, 26, 22, 28, 36, 26, 22, 30, 20, 26, 22, 28, 36, 26, 22, 30], vel: [4, -10, -4, -10, 4, -10, -4, -10, 4, -10, -4, -10, 4, -10, -4, -10] },
}
export const GROOVE_TEMPLATES = Object.keys(GROOVES)

export function groove(notes: Note[], template: string, amount = 1, options: SwingOptions | number = {}): Note[] {
  const t = GROOVES[template]
  if (!t) throw Error(`Unknown groove template: ${template}; one of ${GROOVE_TEMPLATES.join(", ")}`)
  if (!Number.isFinite(amount) || amount < 0 || amount > 2) throw Error("groove amount must be within 0..2")
  const opts = typeof options === "number" ? { clampToLength: options } : options
  if (opts.clampToLength !== undefined && (!Number.isInteger(opts.clampToLength) || opts.clampToLength < 1))
    throw Error("groove clampToLength must be a positive integer tick boundary")
  const out = notes.map(n => {
    const step = Math.floor(((n.at % BAR) + STEP / 2) / STEP) % 16
    return {
      ...n,
      at: Math.max(0, n.at + Math.round(t.timing[step] * amount)),
      velocity: Math.min(127, Math.max(1, Math.round(n.velocity * (1 + (t.vel[step] * amount) / 100)))),
    }
  })
  return fixOverlaps(out, opts.clampToLength)
}

export interface StrumOptions {
  spreadMs?: number
  spreadTicks?: number
  /** Tempo for spreadMs (default 120). */
  bpm?: number
  direction?: "down" | "up" | "alternate"
  /** Velocity slope across the roll: first note ×(1 − tilt/2) … last ×(1 + tilt/2). */
  velTilt?: number
  /** Timing exponent: 1 even, >1 accelerating roll, <1 decelerating. */
  curve?: number
}

/** Roll simultaneous chord tones (grouped by start tick) from low→high ("down") or high→low ("up"). */
export function strum(chordNotes: Note[], options: StrumOptions = {}): Note[] {
  const dir = options.direction ?? "down"
  if (dir !== "down" && dir !== "up" && dir !== "alternate") throw Error(`Unknown strum direction: ${String(dir)}`)
  const bpm = integer(options.bpm ?? 120, 30, 300, "bpm")
  if (options.spreadMs !== undefined && !(options.spreadMs >= 0 && options.spreadMs <= 2000)) throw Error("spreadMs must be within 0..2000")
  const spread = Math.round(options.spreadTicks ?? (options.spreadMs !== undefined ? (options.spreadMs * bpm * PPQ) / 60000 : 60))
  const tilt = options.velTilt ?? 0
  const curve = options.curve ?? 1
  if (!Number.isInteger(spread) || spread < 0 || spread > PPQ * 2) throw Error("spreadTicks must be an integer within 0..1920")
  if (!(tilt >= -1 && tilt <= 1)) throw Error("velTilt must be within -1..1")
  if (!(curve > 0 && curve <= 8)) throw Error("curve must be within (0, 8]")
  const starts = [...new Set(chordNotes.map(n => n.at))].sort((a, b) => a - b)
  const out: Note[] = []
  starts.forEach((at, g) => {
    const group = chordNotes.filter(n => n.at === at).sort((a, b) => a.pitch - b.pitch || a.id.localeCompare(b.id))
    const up = dir === "up" || (dir === "alternate" && g % 2 === 1)
    if (up) group.reverse()
    const last = Math.max(1, group.length - 1)
    group.forEach((n, i) => {
      const u = i / last
      const offset = Math.min(n.duration - 1, Math.round(spread * u ** curve))
      out.push({
        ...n, at: n.at + offset, duration: n.duration - offset,
        velocity: Math.min(127, Math.max(1, Math.round(n.velocity * (1 + tilt * (u - 0.5))))),
      })
    })
  })
  return out
}

export type VoiceLeadSpec = string | { symbol: string; at?: number; duration?: number; velocity?: number }
export interface VoiceLeadOptions { range?: [number, number]; style?: "close" | "drop2" | "open" }

/** Sum of per-voice movement between two voicings (exact sorted pairing for equal sizes). */
export function voiceMovement(a: number[], b: number[]): number {
  const x = [...a].sort((p, q) => p - q), y = [...b].sort((p, q) => p - q)
  if (x.length === y.length) return x.reduce((sum, p, i) => sum + Math.abs(p - y[i]), 0)
  const near = (p: number, set: number[]) => Math.min(...set.map(q => Math.abs(p - q)))
  return x.reduce((sum, p) => sum + near(p, y), 0) + y.reduce((sum, q) => sum + near(q, x), 0)
}

/** One voicing per chord symbol, each chosen to minimise movement from the previous one. */
export function voiceLead(chordSpecs: VoiceLeadSpec[], options: VoiceLeadOptions = {}): Note[][] {
  if (!Array.isArray(chordSpecs) || !chordSpecs.length || chordSpecs.length > 256) throw Error("voiceLead needs 1..256 chords")
  const [lo, hi] = options.range ?? [48, 76]
  integer(lo, 0, 127, "range low"); integer(hi, lo + 11, 127, "range high")
  const style = options.style ?? "close"
  if (style !== "close" && style !== "drop2" && style !== "open") throw Error(`Unknown voicing style: ${String(style)}`)
  const prior: number[][] = []
  return chordSpecs.map((spec, ci) => {
    const o = typeof spec === "string" ? { symbol: spec } : spec
    const m = /^([A-G][#b]?)(.*)$/.exec(o.symbol)
    const tones = m && CHORDS[m[2]]
    if (!m || !tones) throw Error(`Invalid chord: ${o.symbol}`)
    const root = rootPitch(m[1]) % 12
    const pcs = [...new Set(tones.map(t => (root + t) % 12))]
    // Candidates: every inversion, shifted through the range, then restyled.
    const candidates: number[][] = []
    for (let inv = 0; inv < pcs.length; inv++) {
      const stack: number[] = []
      for (let k = 0; k < pcs.length; k++) {
        const pc = pcs[(inv + k) % pcs.length]
        let p = (stack.length ? stack[stack.length - 1] : 0) + 1
        while (p % 12 !== pc) p++
        stack.push(p)
      }
      for (let base = -24; base <= 108; base += 12) {
        let v = stack.map(p => p + base)
        if (style === "open") v = v.map((p, i) => (i % 2 === 1 ? p + 12 : p))
        else if (style === "drop2" && v.length >= 3) { v[v.length - 2] -= 12 }
        v.sort((a, b) => a - b)
        if (v[0] >= lo && v[v.length - 1] <= hi) candidates.push(v)
      }
    }
    if (!candidates.length) throw Error(`voiceLead: ${o.symbol} does not fit range ${lo}..${hi} in ${style} style`)
    const centre = (lo + hi) / 2
    const score = (v: number[]): number => ci === 0
      ? Math.abs(v.reduce((a, b) => a + b, 0) / v.length - centre)
      : voiceMovement(prior[ci - 1], v) + 1e-3 * (v[v.length - 1] - v[0])
    candidates.sort((a, b) => score(a) - score(b) || a[0] - b[0])
    const best = candidates[0]
    prior.push(best)
    return best.map((pitch, i) => ({
      id: `c${i}`, at: o.at ?? 0, duration: o.duration ?? PPQ, pitch, velocity: o.velocity ?? 100,
    }))
  })
}

export interface PhraseOptions {
  arc?: "arch" | "crescendo" | "decrescendo" | "swell"
  /** 1-based beats of the bar that get an accent (default [1]). */
  accentBeats?: number[]
  /** Ticks trimmed from the final note so the phrase breathes. */
  breatheTicks?: number
  /** Adds a correlated (AR-1) timing/velocity drift; omit for pure arc + accents. */
  seed?: number
}

/** Shape a line as one gesture: dynamic arc, metric accents, a closing breath and optional correlated drift. */
export function phrase(notes: Note[], options: PhraseOptions = {}): Note[] {
  const arc = options.arc ?? "arch"
  if (!["arch", "crescendo", "decrescendo", "swell"].includes(arc)) throw Error(`Unknown phrase arc: ${String(arc)}`)
  const accents = options.accentBeats ?? [1]
  const breathe = integer(options.breatheTicks ?? 0, 0, MAX_TICK, "breatheTicks")
  if (!notes.length) return []
  const sorted = notes.map((n, i) => i).sort((a, b) => notes[a].at - notes[b].at || a - b)
  const t0 = notes[sorted[0]].at
  const t1 = Math.max(...notes.map(n => n.at + n.duration))
  const span = Math.max(1, t1 - t0)
  const rand = options.seed === undefined ? undefined : mulberry32(integer(options.seed, 0, 0xffffffff, "seed"))
  const shape = (u: number): number => {
    switch (arc) {
      case "crescendo": return 0.82 + 0.36 * u
      case "decrescendo": return 1.18 - 0.36 * u
      case "swell": return 0.88 + 0.3 * Math.sin(Math.PI * Math.min(1, u * 1.4)) ** 2 * (u < 0.7 ? 1 : 1 - (u - 0.7) / 0.9)
      default: return 0.88 + 0.24 * Math.sin(Math.PI * u)
    }
  }
  let dt = 0, dv = 0
  const out = notes.map(n => ({ ...n }))
  for (const i of sorted) {
    const n = out[i]
    const u = (n.at - t0) / span
    const beat = Math.floor((n.at % BAR) / PPQ) + 1
    let v = n.velocity * shape(u) + (n.at % PPQ === 0 && accents.includes(beat) ? 8 : 0)
    if (rand) {
      // AR(1): each note keeps 85% of the previous drift, so the line leans rather than jitters.
      dt = 0.85 * dt + (rand() * 2 - 1) * 3
      dv = 0.8 * dv + (rand() * 2 - 1) * 2
      n.at = Math.max(0, n.at + Math.round(Math.max(-10, Math.min(10, dt))))
      v += dv
    }
    n.velocity = Math.min(127, Math.max(1, Math.round(v)))
  }
  if (breathe) {
    const end = out[sorted[sorted.length - 1]]
    end.duration = Math.max(1, end.duration - breathe)
  }
  return fixOverlaps(out)
}

/** Signatures documented in `describe` and the skill references. */
export const MUSIC_HELP = [
  {
    name: "players", signature: "music.players(pattern, seed, options)",
    options: "count 1..32; optional atTicks, durationTicks, velocity, cents (max detune), width (0..1). Spreads default to 0.",
    returns: "{pattern,pan,cents}[]; place each pattern on its own track, set track.pan and pass cents to a DSP param used in tune(v.freq,p.cents).",
  },
  {
    name: "groove", signature: "music.groove(notes, template, amount?, options?)",
    options: "template " + GROOVE_TEMPLATES.join("|") + "; amount 0..2 (default 1) scales pocket timing and velocity contour on the 16th grid of a 4/4 bar; options {clampToLength?: ticks} trims at the boundary (3rd arg after amount may be the number)",
    returns: "new Note[]; same-pitch overlaps from shifted notes are trimmed so strict validation holds",
  },
  {
    name: "strum", signature: "music.strum(chordNotes, options?)",
    options: 'groups by start tick; {spreadMs?(with bpm, default 120) | spreadTicks? (default 60), direction?: "down"(low→high)|"up"|"alternate" (per chord), velTilt?: -1..1, curve?: timing exponent}',
    returns: "new Note[] rolled; note ends stay put (duration shortened by the offset)",
  },
  {
    name: "voiceLead", signature: "music.voiceLead(chordSpecs, options?)",
    options: 'chordSpecs: symbols or {symbol, at?, duration?, velocity?}; {range?: [lo,hi] (default [48,76]), style?: "close"|"drop2"|"open"}',
    returns: "Note[][] one voicing per chord (ids c0.., at 0 unless given); each minimises voice movement from the previous chord",
  },
  {
    name: "phrase", signature: "music.phrase(notes, options?)",
    options: 'arc: "arch"|"crescendo"|"decrescendo"|"swell"; accentBeats (1-based, default [1]); breatheTicks trims the last note; seed adds correlated (AR-1) timing/velocity drift. Compose before music.players',
    returns: "new Note[] in input order; deterministic per seed",
  },
  {
    name: "modulate", signature: "music.modulate(base, routes)",
    options: "1..32 {depth,points:[{tick,value}]} routes. Endpoints held. Depth is signed, in destination units.",
    returns: "Linear automation points for base + sum(depth × source). Check destination limits. Feeds target lanes {kind:\"track\",parameter:\"cc1\"|\"cc11\"|\"cc64\"|\"pitchBend\"} too (unit \"cc\" 0..127, pitchBend unit \"semitones\").",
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
    options: '{duration?: ticks (default 960), velocity?: 1..127 (default 100), bendCents?, expression?}; each ramp {from,to,at?:0,ticks}. Name e.g. "C4" (60), "F#3" (54), "Bb2" (46)',
    returns: 'single Note {id:"n0", at:0, duration, pitch, velocity} with any supplied note ramps',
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
    options: "1-based bar number, always 4/4; use music.barTick(bar, score) when the score has a meterMap",
    returns: "tick index (bar 1 = 0, 3840 ticks per bar)",
  },
  {
    name: "barTick",
    signature: "music.barTick(bar, scoreOrMeterMap?)",
    options: "1-based bar; pass `score` (or its meterMap) so 3/4, 6/8 etc. bars are counted at their real length",
    returns: "tick index of the bar start; equals music.bar(bar) when the meter is 4/4",
  },
  {
    name: "tickToFrame",
    signature: "music.tickToFrame(tick, timing, sampleRate?)",
    options: "timing: score (bpm + tempoMap step/linear + meterMap), a tempo map [{atTick,bpm,curve?}] or a bpm number; sampleRate default 48000",
    returns: "session frame (rounded once), identical to the frame bounce renders the tick at",
  },
  {
    name: "frameToTick",
    signature: "music.frameToTick(frame, timing, sampleRate?)",
    options: "same timing forms as tickToFrame; sampleRate default 48000",
    returns: "nearest tick of a session frame",
  },
  {
    name: "seconds",
    signature: "music.seconds(tick, timing)",
    options: "same timing forms as tickToFrame",
    returns: "seconds from tick 0 (linear tempo ramps integrated exactly)",
  },
  {
    name: "bpmAt",
    signature: "music.bpmAt(tick, timing)",
    options: "same timing forms as tickToFrame",
    returns: "bpm in force at the tick (interpolated inside a linear segment)",
  },
  {
    name: "barAt",
    signature: "music.barAt(tick, scoreOrMeterMap?)",
    options: "pass `score` (or its meterMap) for 3/4, 6/8 etc.; omitted = 4/4",
    returns: "1-based bar holding the tick (inverse of barTick)",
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
