// PLAN.md §1 composition utilities: pure, deterministic, no I/O.
// Note material is editable; conversions round to the nearest sample once
// at the boundary (never accumulate rounded beat lengths).
import type { Note, Pattern } from "./types.ts"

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

export function scale(tonic: string, quality: string): Note[] {
  const steps = SCALES[quality]
  if (!steps) throw Error(`Unknown scale: ${quality}`)
  const root = rootPitch(tonic)
  const notes: Note[] = []
  for (let i = 0; i < steps.length * 2 + 1; i++) {
    const octave = Math.floor(i / steps.length)
    notes.push({
      id: `s${i}`, at: i * EIGHTH, duration: EIGHTH,
      pitch: root + steps[i % steps.length] + octave * 12, velocity: 100,
    })
  }
  return notes
}

const CHORDS: Record<string, number[]> = {
  "": [0, 4, 7], m: [0, 3, 7], dim: [0, 3, 6], dim7: [0, 3, 6, 9],
  "7": [0, 4, 7, 10], maj7: [0, 4, 7, 11], "6": [0, 4, 7, 9],
  m7: [0, 3, 7, 10], m7b5: [0, 3, 6, 10],
  sus2: [0, 2, 7], sus4: [0, 5, 7],
  "9": [0, 4, 7, 10, 14], maj9: [0, 4, 7, 11, 14], m9: [0, 3, 7, 10, 14],
}

export function chord(symbol: string): Note[] {
  const m = /^([A-G][#b]?)(.*)$/.exec(symbol)
  if (!m) throw Error(`Invalid chord: ${symbol}`)
  const tones = CHORDS[m[2]]
  if (!tones) throw Error(`Unknown chord quality: ${symbol}`)
  const root = rootPitch(m[1])
  return tones.map((offset, i) => ({
    id: `c${i}`, at: 0, duration: PPQ,
    pitch: root + offset, velocity: 100,
  }))
}

export function swing(notes: Note[], ratio = 1 / 3): Note[] {
  if (!(ratio >= 0 && ratio <= 0.5)) throw Error("swing ratio must be within 0..0.5")
  const delay = Math.round(ratio * EIGHTH)
  return notes.map(n => (n.at % PPQ === EIGHTH ? { ...n, at: n.at + delay } : { ...n }))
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
