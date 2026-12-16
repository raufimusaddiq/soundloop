import { MIDI_MAX_TRACKS } from "./capacity.ts"
import { recoverable } from "./errors.ts"
import { CONTROL_SPEC, controlValue, curveU, expandScore, isTrackControl, meterSegments, PPQ, scoreTickToSeconds, tempoSegments, type ExpandedNote } from "./score.ts"
import { isNoteRamp, type Score } from "./types.ts"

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

type Lane = NonNullable<Score["automation"]>[number]
type Ev = [tick: number, status: number, a: number, b: number]
export const CONTROL_STEP = PPQ / 16 // sampling grid for eased curves between lane points
const bend14 = (semitones: number): number =>
  Math.round((Math.min(12, Math.max(-12, semitones)) + 12) * 16383 / 24)

/** Piecewise value of a lane's points at `tick` (held before the first / after the last point). */
export function laneAt(lane: Lane, tick: number): number {
  const pts = lane.points
  let k = 0
  while (k + 1 < pts.length && pts[k + 1]!.tick <= tick) k++
  const a = pts[k]!, b = pts[k + 1]
  if (!b || tick <= a.tick || lane.curve === "step" || lane.curve === "hold") return a.value
  return a.value + (b.value - a.value) * curveU(lane.curve, (tick - a.tick) / (b.tick - a.tick))
}

/** Track CC1/CC11/CC64/pitchBend lanes as channel events; ticks are lane-sampled and de-duplicated. */
function controlEvents(trackId: string, lanes: Lane[], channel: number): Ev[] {
  const out: Ev[] = []
  for (const lane of lanes) {
    const t = lane.target
    if (t?.kind !== "track" || t.id !== trackId || !isTrackControl(t.parameter) || !lane.points.length) continue
    const spec = CONTROL_SPEC[t.parameter]
    const ticks = new Set<number>()
    lane.points.forEach((p, i) => {
      ticks.add(p.tick)
      const next = lane.points[i + 1]
      if (next && lane.curve !== "step" && lane.curve !== "hold")
        for (let k = p.tick + CONTROL_STEP; k < next.tick; k += CONTROL_STEP) ticks.add(k)
    })
    let last = NaN
    for (const tick of [...ticks].sort((a, b) => a - b)) {
      const v = Math.min(spec.max, Math.max(spec.min, controlValue(t.parameter, lane.unit, laneAt(lane, tick))))
      const q = t.parameter === "pitchBend" ? bend14(v) : Math.round(v)
      if (q === last) continue
      last = q
      out.push(t.parameter === "pitchBend"
        ? [tick, 0xe0 | channel, q & 127, (q >> 7) & 127]
        : [tick, 0xb0 | channel, t.parameter === "cc1" ? 1 : t.parameter === "cc11" ? 11 : 64, q])
    }
  }
  return out
}

/** Per-note bend (detuneCents + expression.bend) and pressure/brightness, reset to centre/zero at note end. */
function noteExpressionEvents(n: ExpandedNote, channel: number): Ev[] {
  const out: Ev[] = []
  const curves = isNoteRamp(n.expression) ? undefined : n.expression
  const bends = curves?.bend ?? []
  const base = (n.detuneCents ?? 0) / 100
  if (bends.length || base) {
    const at = (off: number): number => {
      let k = 0
      while (k + 1 < bends.length && bends[k + 1]!.offsetTick <= off) k++
      const a = bends[k], b = bends[k + 1]
      if (!a || off < a.offsetTick) return base
      return base + (b && off < b.offsetTick ? a.semitones + (b.semitones - a.semitones) * ((off - a.offsetTick) / (b.offsetTick - a.offsetTick)) : a.semitones)
    }
    const offs = new Set<number>([0, ...bends.map(b => b.offsetTick)])
    // Ramp between points on the same grid as lanes so per-note glides stay smooth.
    for (let i = 0; i + 1 < bends.length; i++)
      for (let k = bends[i]!.offsetTick + CONTROL_STEP; k < bends[i + 1]!.offsetTick; k += CONTROL_STEP) offs.add(k)
    for (const off of [...offs].sort((a, b) => a - b)) {
      const v = bend14(at(off))
      out.push([n.at + off, 0xe0 | channel, v & 127, (v >> 7) & 127])
    }
    const c = bend14(0)
    out.push([n.at + n.duration, 0xe0 | channel, c & 127, (c >> 7) & 127])
  }
  const mono = (pts: { offsetTick: number; value: number }[] | undefined, cc: number): void => {
    if (!pts?.length) return
    for (const p of pts) out.push([n.at + p.offsetTick, 0xb0 | channel, cc, Math.round(p.value * 127)])
  }
  mono(curves?.brightness, 74)
  if (curves?.pressure?.length)
    for (const p of curves.pressure) out.push([n.at + p.offsetTick, 0xd0 | channel, Math.round(p.value * 127), 0])
  return out
}

function midiTrack({ name, notes, allowOverlap }: { name: string; notes: ExpandedNote[]; allowOverlap?: boolean }, channel: number, lanes: Lane[], id: string): Buffer {
  const label = Buffer.from(name)
  const data = [0, 0xff, 3, ...vlq(label.length), ...label]
  const events: Ev[] = []
  const ends = new Map<number, number>()
  for (const n of notes) {
    const { at, pitch, duration, velocity } = n
    const end = ends.get(pitch)
    if (!allowOverlap && end !== undefined && at < end)
      throw Error(`Overlapping pitch ${pitch} on ${name} at tick ${at}`)
    ends.set(pitch, Math.max(end ?? 0, at + duration))
    events.push([at, 0x90 | channel, pitch, velocity], [at + duration, 0x80 | channel, pitch, 0],
      ...noteExpressionEvents(n, channel))
  }
  events.push(...controlEvents(id, lanes, channel))
  // Bend range RPN 0 = ±12 semitones (the host's pitch-bend range) before any bend.
  if (events.some(e => e[1] >> 4 === 0xe))
    data.push(0, 0xb0 | channel, 101, 0, 0, 0xb0 | channel, 100, 0, 0, 0xb0 | channel, 6, 12, 0, 0xb0 | channel, 38, 0)
  // Tick order; note-off before note-on at a tick, controllers before notes so they take effect first.
  const rank = (e: Ev): number => e[1] >> 4 === 0x8 ? 0 : e[1] >> 4 === 0x9 ? 2 : 1
  events.sort((a, b) => a[0] - b[0] || rank(a) - rank(b) || a[1] - b[1])
  let last = 0
  for (const [tick, status, a, b] of events) {
    data.push(...vlq(tick - last), status, a)
    if (status >> 4 !== 0xd) data.push(b) // channel pressure carries one data byte
    last = tick
  }
  data.push(0, 0xff, 0x2f, 0)
  return chunk("MTrk", data)
}

/** Most Set Tempo events one linear tempoMap segment may expand into. */
export const MIDI_LINEAR_TEMPO_STEPS = 128
/** Most Set Tempo events in one file; a denser map is rejected rather than thinned silently. */
export const MIDI_MAX_TEMPO_EVENTS = 8192

/** Conductor tempo events for a score. Step segments map 1:1. MIDI 1 has no tempo
 *  ramps, so a linear segment becomes bounded constant-tempo sub-steps (at most
 *  MIDI_LINEAR_TEMPO_STEPS of ceil(length / steps) ticks) whose tempo is the
 *  sub-step's exact mean (duration from the same log integral as scoreTickToSeconds).
 *  Every sub-step boundary therefore lands at the score's own time, up to integer-µs
 *  tempo rounding (< 0.5 µs per quarter); notes inside a sub-step drift by at most the
 *  ramp's curvature over that sub-step. */
export function midiTempoEvents(score: Pick<Score, "bpm" | "tempoMap">): { tick: number; usPerQuarter: number }[] {
  const segs = tempoSegments(score)
  const out: { tick: number; usPerQuarter: number }[] = []
  const us = (seconds: number, ticks: number): number => Math.min(0xffffff, Math.max(1, Math.round((seconds * 1e6 * PPQ) / ticks)))
  segs.forEach((seg, i) => {
    const next = segs[i + 1]
    if (seg.curve !== "linear" || !next || next.bpm === seg.bpm) {
      out.push({ tick: seg.atTick, usPerQuarter: Math.round(60_000_000 / seg.bpm) })
      return
    }
    const len = next.atTick - seg.atTick
    const step = Math.ceil(len / MIDI_LINEAR_TEMPO_STEPS)
    const at = (t: number): number => scoreTickToSeconds(t, score)
    for (let t = seg.atTick; t < next.atTick; t += step) {
      const end = Math.min(next.atTick, t + step)
      out.push({ tick: t, usPerQuarter: us(at(end) - at(t), end - t) })
    }
  })
  if (out.length > MIDI_MAX_TEMPO_EVENTS)
    throw recoverable("MIDI_TEMPO_EVENTS", `MIDI export would need ${out.length} tempo events to approximate the linear tempo ramps (limit ${MIDI_MAX_TEMPO_EVENTS})`, {
      entity: { kind: "argument", id: "tempoMap" }, expected: { tempoEvents: `<= ${MIDI_MAX_TEMPO_EVENTS}` }, actual: out.length,
      suggestions: ["Use fewer linear tempoMap segments (step points are exported exactly), or export .dawproject, which keeps linear tempo automation."],
    })
  return out
}

/** MIDI time-signature encoding: numerator, denominator as log2, clocks/click. */
function timeSig(numerator: number, denominator: number): number[] {
  const log2 = Math.round(Math.log2(denominator))
  return [numerator & 255, log2, 24, 8]
}

export function encodeMidi(score: unknown): Buffer {
  const s = score as Score
  const tracks = expandScore(score)
  if (tracks.length > MIDI_MAX_TRACKS)
    throw recoverable("MIDI_TRACK_LIMIT", `MIDI export supports at most ${MIDI_MAX_TRACKS} tracks (one channel each); the score has ${tracks.length}`, {
      expected: { tracks: `1–${MIDI_MAX_TRACKS}` }, actual: tracks.length,
      suggestions: ["Export a copy of the score with at most 16 tracks (merge or drop parts), or bounce audio stems instead."],
    })
  if (tracks.some(track => track.notes.some(n => n.bendCents || isNoteRamp(n.expression))))
    throw Error("MIDI 1 export cannot preserve independent note ramps; bounce WAV or export a score copy without bendCents/expression ramps")
  const tempos = tempoSegments(s)
  const meters = meterSegments(s)
  const header = chunk("MThd", [0, 1, 0, tracks.length + 1, PPQ >> 8, PPQ & 255])
  const conductor: number[] = []
  const events: { tick: number; bytes: number[]; order: number }[] = []
  for (const { tick, usPerQuarter: tempo } of midiTempoEvents(s))
    events.push({ tick, order: 0, bytes: [0xff, 0x51, 3, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255] })
  for (const m of meters)
    events.push({ tick: m.atTick, order: 1, bytes: [0xff, 0x58, 4, ...timeSig(m.numerator, m.denominator)] })
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)
  let last = 0
  for (const e of events) {
    conductor.push(...vlq(e.tick - last), ...e.bytes)
    last = e.tick
  }
  conductor.push(0, 0xff, 0x2f, 0)
  return Buffer.concat([header, chunk("MTrk", conductor), ...tracks.map((t, i) => midiTrack(t, i % 16, s.automation ?? [], t.id))])
}
