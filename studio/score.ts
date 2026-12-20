import { isNoteRamp, TRACK_CONTROLS, type AudioClip, type MeterPoint, type Note, type NoteRamp, type Pattern, type Score, type ScoreSection, type TempoPoint, type Track, type TrackControl } from "./types.ts"
import { closest, MAX_LISTED, recoverable } from "./errors.ts"

export const PPQ = 960
/** Audio track capacity per score. Downstream per-track work (render state, streaming meters, masking pairs) is budgeted against this. */
export const MAX_TRACKS = 128

export type { SectionRole, KnownSectionRole } from "./types.ts"
/** One role-name rule for score sections, sectionBars and both tool schemas: lowercase, digits and hyphens, starting with a letter. */
export const SECTION_ROLE_PATTERN = "^[a-z][a-z0-9-]{0,63}$"
const SECTION_ROLE_RE = new RegExp(SECTION_ROLE_PATTERN)
export const isSectionRoleName = (v: unknown): v is string => typeof v === "string" && SECTION_ROLE_RE.test(v)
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
    if (role !== undefined && !isSectionRoleName(role))
      throw Error(`sectionBars role must match ${SECTION_ROLE_PATTERN}, got ${JSON.stringify(role)}`)
    out.push({ bar, ...(role ? { role } : {}) })
  }
  if (out[0]!.bar !== 1)
    throw Error(`sectionBars must start at 1 and increase through bar ${totalBars} (max 1024 starts)`)
  return out
}
export const MAX_TICK = 0x0fffffff
const MAX_NOTES = 100_000

const KEYS = {
  score: ["version", "bpm", "tempoMap", "meterMap", "sections", "patterns", "tracks", "devices", "chains", "sends", "returns", "buses", "automation", "assets", "packages"],
  tempoPoint: ["atTick", "bpm", "curve"],
  meterPoint: ["atTick", "numerator", "denominator"],
  section: ["id", "name", "role", "startBar", "energyTarget", "expectLift"],
  pattern: ["id", "length", "notes", "allowOverlap"],
  note: ["id", "at", "duration", "pitch", "velocity", "articulation", "legato", "detuneCents", "pan", "bendCents", "expression"],
  "note.expression": ["bend", "pressure", "brightness"],
  "note.ramp": ["from", "to", "at", "ticks"],
  track: ["id", "name", "clips", "audioClips", "output", "gainDb", "pan", "mute", "solo", "allowOverlap", "frozen"],
  clip: ["pattern", "at", "repeats", "transpose"],
  audioClip: ["id", "asset", "anchor", "sourceStartFrame", "sourceEndFrame", "gainDb", "fadeInFrames", "fadeOutFrames", "fadeCurve", "reverse", "warp", "lane", "muted"],
  "audioClip.anchor": ["tick", "frame"],
  "audioClip.warp": ["mode", "targetTicks", "pitchSt", "formantPreserve", "warpMarkers"],
  "audioClip.warpMarker": ["sourceSec", "beat"],
  device: ["id", "type", "asset", "source", "patch", "preset", "pack", "sfz", "tables", "plugin", "version", "state", "binaryDigest", "params", "key"],
  "device.key": ["track", "bus", "return", "tap"],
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
    if (!allowed.includes(key)) {
      const hint = closest(key, allowed)
      throw recoverable("UNKNOWN_FIELD", `unknown field ${JSON.stringify(key)} in ${where}; allowed: ${allowed.join(", ")}`, {
        entity: { kind: "field", id: key, in: where }, expected: [...allowed],
        suggestions: [hint ? `Rename ${JSON.stringify(key)} to ${JSON.stringify(hint)}.` : `Remove ${JSON.stringify(key)}; run schema for the full score shape.`],
      })
    }
}

export function checkKnownKeys(score: unknown): void {
  const s = asRecord(score, "score")
  checkKeys(s, KEYS.score, "score")
  for (const p of objects(s.tempoMap)) checkKeys(p, KEYS.tempoPoint, label("tempoMap", p))
  for (const p of objects(s.meterMap)) checkKeys(p, KEYS.meterPoint, label("meterMap", p))
  for (const p of objects(s.sections)) checkKeys(p, KEYS.section, label("section", p))
  for (const p of objects(s.patterns)) {
    const where = label("pattern", p)
    checkKeys(p, KEYS.pattern, where)
    for (const n of objects(p.notes)) {
      checkKeys(n, KEYS.note, `${where} ${label("note", n)}`)
      checkKeys(n.expression, isNoteRamp(n.expression) ? KEYS["note.ramp"] : KEYS["note.expression"], `expression of ${where} ${label("note", n)}`)
    }
  }
  for (const t of objects(s.tracks)) {
    const where = label("track", t)
    checkKeys(t, KEYS.track, where)
    objects(t.clips).forEach((c, i) => checkKeys(c, KEYS.clip, `${where} clip ${i}`))
    objects(t.audioClips).forEach((c, i) => {
      const at = `${where} audioClip ${i}`
      checkKeys(c, KEYS.audioClip, at)
      checkKeys(c.anchor, KEYS["audioClip.anchor"], `anchor of ${at}`)
      checkKeys(c.warp, KEYS["audioClip.warp"], `warp of ${at}`)
      if (typeof c.warp === "object" && c.warp !== null)
        for (const m of objects((c.warp as Record<string, unknown>).warpMarkers))
          checkKeys(m, KEYS["audioClip.warpMarker"], `warpMarker of ${at}`)
    })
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

/** Known roles with default review expectations; other valid names are accepted and carry none. */
export const SECTION_ROLES = ["intro", "verse", "prechorus", "chorus", "drop", "bridge", "breakdown", "outro", "interlude"] as const
type TempoLike = Pick<Score, "bpm" | "tempoMap">
type MeterLike = Pick<Score, "meterMap">
type SectionLike = Pick<Score, "sections" | "meterMap">

/** Effective tempo segments: omitted/empty map is constant `score.bpm`; a map
 *  whose first point starts after tick 0 keeps `score.bpm` until that point.
 *  A point's `curve` governs bpm between it and the next point (default step). */
export function tempoSegments(score: TempoLike): TempoPoint[] {
  integer(score.bpm, 30, 300, "bpm")
  const map = score.tempoMap ?? []
  if (!map.length) return [{ atTick: 0, bpm: score.bpm }]
  const out = map[0].atTick > 0 ? [{ atTick: 0, bpm: score.bpm }, ...map] : [...map]
  return out.map(p => ({ atTick: p.atTick, bpm: p.bpm, ...(p.curve ? { curve: p.curve } : {}) }))
}

/** Effective meter segments (implicit 4/4 from tick 0 when the map starts later).
 *  Throws METER_NOT_ON_BAR_LINE when a change does not start on a bar line. */
export function meterSegments(score: MeterLike): MeterPoint[] {
  return meterGrid(score).map(r => ({ atTick: r.atTick, numerator: r.numerator, denominator: r.denominator }))
}

const framesPerTick = (bpm: number, sr: number) => (60 * sr) / (PPQ * bpm)

/** Frames for `span` ticks inside one segment starting at bpm b0 (optionally
 *  ramping linearly in tick domain toward b1 at the segment end). */
function segmentFrames(span: number, segLen: number, b0: number, b1: number | undefined, curve: string | undefined, sr: number): number {
  if (curve !== "linear" || b1 === undefined || segLen <= 0 || span <= 0) return span * framesPerTick(b0, sr)
  if (b1 === b0) return span * framesPerTick(b0, sr)
  const bpmAt = b0 + (b1 - b0) * (span / segLen)
  return sr * (60 / PPQ) * (segLen / (b1 - b0)) * Math.log(bpmAt / b0)
}

function cumulativeFrames(tick: number, segs: TempoPoint[], sr: number): number {
  let frames = 0
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i], next = segs[i + 1]
    const end = next ? next.atTick : Infinity
    if (tick <= end) {
      const len = next ? next.atTick - seg.atTick : tick - seg.atTick
      return frames + segmentFrames(Math.max(0, tick - seg.atTick), len, seg.bpm, next?.bpm, seg.curve, sr)
    }
    frames += segmentFrames(next.atTick - seg.atTick, next.atTick - seg.atTick, seg.bpm, next.bpm, seg.curve, sr)
  }
  return frames
}

export function scoreTickToFrame(tick: number, score: TempoLike, sampleRate: number): number {
  integer(tick, 0, MAX_TICK, "tick")
  integer(sampleRate, 1, 384000, "sampleRate")
  return Math.round(cumulativeFrames(tick, tempoSegments(score), sampleRate))
}

/** Resolve musical tempo directly in frame time. Build once per render;
 *  integer tick rounding would switch step changes up to half a tick early. */
export function renderTempo(score: TempoLike, sr: number): (frame: number) => number {
  const segments = tempoSegments(score)
  if (segments.length === 1) return () => segments[0].bpm
  let start = 0
  const grid = segments.map((p, i) => {
    const next = segments[i + 1]
    const length = next ? next.atTick - p.atTick : 0
    const slope = next && p.curve === "linear" ? (next.bpm - p.bpm) * PPQ / (60 * sr * length) : 0
    const row = { frame: Math.round(start), start, bpm: p.bpm, slope }
    if (next) start += segmentFrames(length, length, p.bpm, next.bpm, p.curve, sr)
    return row
  })
  let i = 0
  return frame => {
    while (i > 0 && frame < grid[i].frame) i--
    while (i + 1 < grid.length && frame >= grid[i + 1].frame) i++
    const p = grid[i]
    return p.slope ? p.bpm * Math.exp(Math.max(0, frame - p.start) * p.slope) : p.bpm
  }
}

export function scoreFrameToTick(frame: number, score: TempoLike, sampleRate: number): number {
  integer(frame, 0, Number.MAX_SAFE_INTEGER, "frame")
  integer(sampleRate, 1, 384000, "sampleRate")
  const segs = tempoSegments(score)
  let startFrames = 0
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i], next = segs[i + 1]
    const segLen = next ? next.atTick - seg.atTick : Infinity
    const full = next ? segmentFrames(segLen, segLen, seg.bpm, next.bpm, seg.curve, sampleRate) : Infinity
    if (frame < startFrames + full || i === segs.length - 1) {
      const within = Math.max(0, frame - startFrames)
      let tau: number
      if (seg.curve === "linear" && next && next.bpm !== seg.bpm && segLen > 0) {
        const integral = (within / sampleRate) * (PPQ / 60)
        const bpmAt = seg.bpm * Math.exp((integral * (next.bpm - seg.bpm)) / segLen)
        tau = (segLen * (bpmAt - seg.bpm)) / (next.bpm - seg.bpm)
      } else tau = within / framesPerTick(seg.bpm, sampleRate)
      return seg.atTick + Math.round(tau)
    }
    startFrames += full
  }
  return segs[segs.length - 1].atTick
}

export function scoreTickToSeconds(tick: number, score: TempoLike): number {
  integer(tick, 0, MAX_TICK, "tick")
  const segs = tempoSegments(score)
  let seconds = 0
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i], next = segs[i + 1]
    if (next && tick > next.atTick) {
      const len = next.atTick - seg.atTick
      seconds += (60 / PPQ) * (seg.curve === "linear" && next.bpm !== seg.bpm
        ? (len / (next.bpm - seg.bpm)) * Math.log(next.bpm / seg.bpm) : len / seg.bpm)
    } else {
      const span = Math.max(0, tick - seg.atTick)
      if (seg.curve === "linear" && next && next.bpm !== seg.bpm) {
        const bpmAt = seg.bpm + (next.bpm - seg.bpm) * (span / (next.atTick - seg.atTick))
        seconds += (60 / PPQ) * ((next.atTick - seg.atTick) / (next.bpm - seg.bpm)) * Math.log(bpmAt / seg.bpm)
      } else seconds += (60 / PPQ) * (span / seg.bpm)
      break
    }
  }
  return seconds
}

/** BPM in force at a tick (interpolated inside a linear segment). */
export function bpmAtTick(tick: number, score: TempoLike): number {
  integer(tick, 0, MAX_TICK, "tick")
  const segs = tempoSegments(score)
  let i = 0
  while (i + 1 < segs.length && segs[i + 1].atTick <= tick) i++
  const seg = segs[i], next = segs[i + 1]
  if (seg.curve === "linear" && next && next.atTick > seg.atTick)
    return seg.bpm + (next.bpm - seg.bpm) * ((tick - seg.atTick) / (next.atTick - seg.atTick))
  return seg.bpm
}

export const meterTicksPerBar = (m: MeterPoint): number => (m.numerator * 4 * PPQ) / m.denominator

/** A run of equal-length bars: starts on a bar line, `startBar` is its 1-based first bar. */
interface MeterRun extends MeterPoint { ticksPerBar: number; startBar: number }
const METER_DENOMINATORS: readonly number[] = [1, 2, 4, 8, 16, 32]
const DEFAULT_METER_GRID: readonly MeterRun[] = [{ atTick: 0, numerator: 4, denominator: 4, ticksPerBar: 4 * PPQ, startBar: 1 }]

/** One bar grid for every consumer (renderer, plugin transport, MIDI, DAWproject, live
 *  transport). A meter change must start on a bar line of the meter before it; a change
 *  mid-bar has no single meaning (a DAW honors it at the tick, bar counting at the next
 *  bar), so it is rejected with the nearest valid ticks. */
function buildMeterGrid(map: readonly MeterPoint[]): MeterRun[] {
  const first = map[0]!
  const points = first.atTick > 0 ? [{ atTick: 0, numerator: 4, denominator: 4 }, ...map] : map
  const lead = points.length - map.length // 1 when the implicit 4/4 run precedes the map
  const runs: MeterRun[] = []
  let prev: MeterRun | undefined
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!
    const index = i - lead
    integer(p.atTick, 0, MAX_TICK, "meterMap atTick")
    integer(p.numerator, 1, 32, "meterMap numerator")
    integer(p.denominator, 1, 32, "meterMap denominator")
    if (!METER_DENOMINATORS.includes(p.denominator)) throw Error(`meterMap denominator must be a power of two, got ${p.denominator}`)
    let startBar = 1
    if (prev) {
      const span = p.atTick - prev.atTick
      if (span <= 0) throw Error("meterMap atTick must increase")
      const whole = Math.floor(span / prev.ticksPerBar)
      if (span % prev.ticksPerBar !== 0) throw meterOffGrid(index, p.atTick, prev, whole)
      startBar = prev.startBar + whole
    }
    const run: MeterRun = { atTick: p.atTick, numerator: p.numerator, denominator: p.denominator, ticksPerBar: meterTicksPerBar(p), startBar }
    if (!Number.isInteger(run.ticksPerBar)) throw Error("meterMap bar length must be a whole number of ticks")
    runs.push(run)
    prev = run
  }
  return runs
}

function meterOffGrid(index: number, atTick: number, prev: MeterRun, wholeBars: number): Error {
  const before = prev.atTick + wholeBars * prev.ticksPerBar, after = before + prev.ticksPerBar
  const barBefore = prev.startBar + wholeBars, barAfter = barBefore + 1
  // Moving the point onto an explicit preceding point would create a duplicate.
  const duplicate = index > 0 && before === prev.atTick
  const nearestAfter = after <= MAX_TICK && (duplicate || after - atTick <= atTick - before)
  const nearest = nearestAfter ? after : before, nearestBar = nearestAfter ? barAfter : barBefore
  const where = prev.atTick === 0 && index === 0 ? "the default 4/4 before the first point" : `the ${prev.numerator}/${prev.denominator} section that starts at tick ${prev.atTick}`
  return recoverable("METER_NOT_ON_BAR_LINE",
    `meterMap[${index}] atTick ${atTick} is mid-bar: bar ${barBefore} of ${where} spans ticks ${before}..${after} (${prev.ticksPerBar} ticks per bar). A meter change must start on a bar line; nearest valid atTick is ${nearest} (start of bar ${nearestBar}); the neighbouring bar line is ${nearestAfter ? before : after}`,
    {
      entity: { kind: "meterMap", index, atTick },
      actual: atTick,
      expected: { atTick: nearest, bar: nearestBar },
      barLines: { before: { atTick: before, bar: barBefore }, after: { atTick: after, bar: barAfter } },
      ticksPerBar: prev.ticksPerBar,
      suggestions: [duplicate && after > MAX_TICK ? `Remove meterMap[${index}] or replace the preceding point; no further bar fits.` :
        `Set meterMap[${index}].atTick to ${nearest} (bar ${nearestBar}).`,
        "Bar lines follow the meter before the change; if an earlier meterMap point changed, move the later points to its new bar lines."],
    })
}

/** Built grids by meterMap array. Entries are re-verified against the array's values on
 *  every lookup (cheap: a handful of numbers), so in-place edits never see a stale grid. */
const meterGrids = new WeakMap<readonly MeterPoint[], { key: number[]; grid: MeterRun[] }>()

function meterGrid(score: MeterLike): readonly MeterRun[] {
  const map = score.meterMap
  if (!map?.length) return DEFAULT_METER_GRID
  const hit = meterGrids.get(map)
  if (hit && hit.key.length === map.length * 3) {
    let same = true
    for (let i = 0, k = 0; i < map.length && same; i++, k += 3) {
      const p = map[i]!
      same = hit.key[k] === p.atTick && hit.key[k + 1] === p.numerator && hit.key[k + 2] === p.denominator
    }
    if (same) return hit.grid
  }
  const grid = buildMeterGrid(map)
  meterGrids.set(map, { key: map.flatMap(p => [p.atTick, p.numerator, p.denominator]), grid })
  return grid
}

/** Last run whose `key` is at or before `value` (runs ascend in both atTick and startBar). */
function meterRunAt(grid: readonly MeterRun[], key: "atTick" | "startBar", value: number): MeterRun {
  let lo = 0, hi = grid.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (grid[mid]![key] <= value) lo = mid
    else hi = mid - 1
  }
  return grid[lo]!
}

export function meterAtTick(tick: number, score: MeterLike): MeterPoint {
  integer(tick, 0, MAX_TICK, "tick")
  const r = meterRunAt(meterGrid(score), "atTick", tick)
  return { atTick: r.atTick, numerator: r.numerator, denominator: r.denominator }
}

/** Tick of a 1-based bar start under the score meterMap (default 4/4). Meter
 *  changes sit on bar lines; after checking for map edits the lookup is logarithmic. */
export function barStartTick(bar: number, score: MeterLike): number {
  integer(bar, 1, MAX_TICK, "bar")
  const r = meterRunAt(meterGrid(score), "startBar", bar)
  return r.atTick + (bar - r.startBar) * r.ticksPerBar
}

/** 1-based bar containing a tick under the score meterMap. */
export function barAtTick(tick: number, score: MeterLike): number {
  integer(tick, 0, MAX_TICK, "tick")
  const r = meterRunAt(meterGrid(score), "atTick", tick)
  return r.startBar + Math.floor((tick - r.atTick) / r.ticksPerBar)
}

/** Bar-start frames (bar 1 first) under the score's tempoMap + meterMap, up to
 *  and including the first start at/after `totalFrames`. Undefined when the
 *  score is plain constant-tempo 4/4 (callers keep the cheap constant grid). */
export function scoreBarStartFrames(score: Pick<Score, "bpm" | "tempoMap" | "meterMap">, sampleRate: number, totalFrames: number): number[] | undefined {
  if (!score.tempoMap?.length && !score.meterMap?.length) return undefined
  const out: number[] = []
  do {
    out.push(scoreTickToFrame(barStartTick(out.length + 1, score), score, sampleRate))
  } while (out[out.length - 1]! < totalFrames && out.length < 4096)
  return out
}

/** Everything that decides where ticks, bars and seconds land: bpm, tempoMap
 *  (step or linear segments) and meterMap. Every frame/bar conversion in the
 *  studio (bounce, live preview, native transport, planBounce, masking, MIDI,
 *  compose helpers) goes through the functions below so they cannot disagree. */
export type TimingLike = Pick<Score, "bpm" | "tempoMap" | "meterMap">

export function scoreBarToFrame(bar: number, score: TimingLike, sampleRate: number): number {
  return scoreTickToFrame(barStartTick(bar, score), score, sampleRate)
}

/** [fromBar, untilBar) as ticks and session frames under the score's tempoMap + meterMap. */
export function scoreBarFrames(score: TimingLike, fromBar: number, untilBar: number, sampleRate: number):
  { fromTick: number; untilTick: number; fromFrame: number; untilFrame: number } {
  integer(fromBar, 1, MAX_TICK, "fromBar")
  integer(untilBar, 1, MAX_TICK, "untilBar")
  if (untilBar <= fromBar) throw RangeError(`untilBar ${untilBar} must be after fromBar ${fromBar}`)
  const fromTick = barStartTick(fromBar, score), untilTick = barStartTick(untilBar, score)
  return { fromTick, untilTick, fromFrame: scoreTickToFrame(fromTick, score, sampleRate), untilFrame: scoreTickToFrame(untilTick, score, sampleRate) }
}

/** Frame of the first bar start at or after `frame` (0 for frame 0). */
export function scoreBarStartAtOrAfter(frame: number, score: TimingLike, sampleRate: number): number {
  integer(frame, 0, Number.MAX_SAFE_INTEGER, "frame")
  if (frame === 0) return 0
  let bar = barAtTick(Math.min(MAX_TICK, scoreFrameToTick(frame, score, sampleRate)), score)
  let at = scoreBarToFrame(bar, score, sampleRate)
  while (at < frame) at = scoreBarToFrame(++bar, score, sampleRate)
  return at
}

/** Canonical identity of a score's timing (bpm, effective tempo and meter segments). */
export function timingKey(score: TimingLike): string {
  return JSON.stringify([tempoSegments(score), meterSegments(score)])
}

export function sectionBarsOf(score: SectionLike): number[] {
  return (score.sections ?? []).map(s => s.startBar)
}

export function sectionAtBar(score: SectionLike, bar: number): ScoreSection | undefined {
  integer(bar, 1, MAX_TICK, "bar")
  let found: ScoreSection | undefined
  for (const s of score.sections ?? []) {
    if (s.startBar > bar) break
    found = s
  }
  return found
}

const QUIET_SECTION_ROLES = new Set(["intro", "breakdown", "outro", "interlude", "bridge"])
/** True when a section at `bar` is an intentional pullback: quiet role, expectLift:false,
 *  or an energyTarget below the preceding section's. Lift/attack warnings do not apply. */
export function isQuietSection(score: SectionLike, bar: number, role?: string): boolean {
  const sec = sectionAtBar(score, bar)
  if (!sec) return QUIET_SECTION_ROLES.has(role ?? "")
  if (sec.expectLift !== undefined) return !sec.expectLift
  const prev = (score.sections ?? []).filter(s => s.startBar < sec.startBar).at(-1)
  if (sec.energyTarget !== undefined && prev?.energyTarget !== undefined && sec.energyTarget !== prev.energyTarget)
    return sec.energyTarget < prev.energyTarget
  return QUIET_SECTION_ROLES.has(role ?? sec.role)
}

export function sectionAtTick(score: SectionLike, tick: number): ScoreSection | undefined {
  return sectionAtBar(score, barAtTick(tick, score))
}

function inRange(value: unknown, min: number, max: number, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
    throw Error(`${label} must be a number in ${min}..${max}`)
}

/** Optional expressive note fields: articulation, legato, detuneCents, pan, expression curves. */
function checkExpressive(n: Note, at: string): void {
  if (n.articulation !== undefined && (typeof n.articulation !== "string" || !n.articulation.trim() || n.articulation.length > 64))
    throw Error(`${at}: articulation must be a non-empty string up to 64 chars`)
  if (n.legato !== undefined && typeof n.legato !== "boolean") throw Error(`${at}: legato must be a boolean`)
  if (n.detuneCents !== undefined) inRange(n.detuneCents, -1200, 1200, `${at}: detuneCents`)
  if (n.pan !== undefined) inRange(n.pan, -1, 1, `${at}: pan`)
  if (n.expression === undefined || isNoteRamp(n.expression)) return
  asRecord(n.expression, `${at}: expression`)
  for (const [key, lo, hi, field] of [["bend", -48, 48, "semitones"], ["pressure", 0, 1, "value"], ["brightness", 0, 1, "value"]] as const) {
    const pts = n.expression[key] as Record<string, number>[] | undefined
    if (pts === undefined) continue
    if (!Array.isArray(pts) || pts.length > 256) throw Error(`${at}: expression.${key} must be an array of at most 256 points`)
    let last = -1
    for (const pt of pts) {
      integer(pt?.offsetTick, 0, n.duration, `${at}: expression.${key} offsetTick`)
      if (pt.offsetTick! <= last) throw Error(`${at}: expression.${key} offsetTick must increase`)
      last = pt.offsetTick!
      inRange(pt[field], lo, hi, `${at}: expression.${key} ${field}`)
    }
  }
}

function validateTempoMeterSections(s: Record<string, unknown>): void {
  if (s.tempoMap !== undefined) {
    if (!Array.isArray(s.tempoMap)) throw Error("Expected tempoMap array")
    integer(s.tempoMap.length, 0, 1024, "tempoMap count")
    let last = -1
    for (const raw of s.tempoMap) {
      const p = asRecord(raw, "tempoMap point")
      integer(p.atTick, 0, MAX_TICK, "tempoMap atTick")
      if ((p.atTick as number) <= last) throw Error("tempoMap atTick must increase")
      last = p.atTick as number
      integer(p.bpm, 30, 300, "tempoMap bpm")
      if (p.curve !== undefined && p.curve !== "step" && p.curve !== "linear")
        throw Error(`tempoMap curve must be "step" or "linear", got ${JSON.stringify(p.curve)}`)
    }
  }
  if (s.meterMap !== undefined) {
    if (!Array.isArray(s.meterMap)) throw Error("Expected meterMap array")
    integer(s.meterMap.length, 0, 1024, "meterMap count")
    let last = -1
    for (const raw of s.meterMap) {
      const p = asRecord(raw, "meterMap point")
      integer(p.atTick, 0, MAX_TICK, "meterMap atTick")
      if ((p.atTick as number) <= last) throw Error("meterMap atTick must increase")
      last = p.atTick as number
      integer(p.numerator, 1, 32, "meterMap numerator")
      integer(p.denominator, 1, 32, "meterMap denominator")
      if (![1, 2, 4, 8, 16, 32].includes(p.denominator as number))
        throw Error(`meterMap denominator must be a power of two, got ${p.denominator}`)
      if (!Number.isInteger(meterTicksPerBar(p as unknown as MeterPoint)))
        throw Error("meterMap bar length must be a whole number of ticks")
    }
    meterGrid({ meterMap: s.meterMap as MeterPoint[] }) // every change must start on a bar line
  }
  if (s.sections !== undefined) {
    if (!Array.isArray(s.sections)) throw Error("Expected sections array")
    integer(s.sections.length, 0, 1024, "sections count")
    let last = 0
    const ids = new Set<string>()
    for (const raw of s.sections) {
      const p = asRecord(raw, "section")
      if (!isSectionRoleName(p.role))
        throw Error(`section role must match ${SECTION_ROLE_PATTERN} (known roles with defaults: ${SECTION_ROLES.join(", ")}), got ${JSON.stringify(p.role)}`)
      integer(p.startBar, 1, MAX_TICK, "section startBar")
      if ((p.startBar as number) <= last) throw Error("section startBar must increase")
      last = p.startBar as number
      if (p.energyTarget !== undefined && (typeof p.energyTarget !== "number" || !Number.isFinite(p.energyTarget) || p.energyTarget < 0 || p.energyTarget > 1))
        throw Error("section energyTarget must be a number in 0..1")
      if (p.expectLift !== undefined && typeof p.expectLift !== "boolean") throw Error("section expectLift must be a boolean")
      for (const k of ["id", "name"] as const) {
        if (p[k] !== undefined && (typeof p[k] !== "string" || !(p[k] as string).trim() || (p[k] as string).length > 256))
          throw Error(`section ${k} must be a non-empty string up to 256 chars`)
      }
      if (typeof p.id === "string") {
        if (ids.has(p.id)) throw Error(`duplicate section ID: ${p.id}`)
        ids.add(p.id)
      }
    }
  }
}

/** Same-pitch overlap is legal on a layered track: `allowOverlap`, or a cc64 sustain lane. */
export function trackAllowsOverlap(track: Pick<Track, "id" | "allowOverlap">, automation: Score["automation"]): boolean {
  return track.allowOverlap === true || (automation ?? []).some(l => l.target?.kind === "track" && l.target.id === track.id && l.target.parameter === "cc64")
}

function inspect(score: unknown): Map<string, Record<string, unknown>> {
  const s = asRecord(score, "score")
  checkKnownKeys(s)
  if (s.version !== 1) throw Error("Expected score version 1")
  integer(s.bpm, 30, 300, "bpm")
  validateTempoMeterSections(s)
  const patterns = indexed(s.patterns, "pattern")
  const tracks = indexed(s.tracks, "track")
  integer(tracks.size, 1, MAX_TRACKS, "track count")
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
        for (const k of ["source", "patch", "preset", "pack", "sfz", "plugin", "version", "state", "binaryDigest"] as const)
          if (entity[k] !== undefined && typeof entity[k] !== "string") throw Error(`Expected device ${k} string`)
        if (entity.binaryDigest !== undefined && !/^[0-9a-f]{64}$/.test(entity.binaryDigest as string))
          throw Error("Expected device binaryDigest sha256 hex")
        if (entity.tables !== undefined) {
          if (entity.type !== "dsl") throw Error("Device tables are only for type dsl")
          const bound = asRecord(entity.tables, "tables")
          for (const [name, b] of Object.entries(bound)) {
            const spec = Array.isArray(b) ? { data: b } : typeof b === "string" ? { ref: b } : asRecord(b, `table ${name}`)
            if (spec.ref !== undefined && typeof spec.ref !== "string") throw Error(`Expected table ${name} ref string`)
            if (spec.frames !== undefined && !Number.isInteger(spec.frames)) throw Error(`Expected table ${name} frames integer`)
            if (spec.data !== undefined && (!Array.isArray(spec.data) || spec.data.length > 8192 || spec.data.some(x => typeof x !== "number" || !Number.isFinite(x))))
              throw Error(`Expected table ${name} data: up to 8192 finite numbers`)
            if (spec.ref === undefined && spec.data === undefined) throw Error(`Table ${name} needs a ref or data`)
          }
        }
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
      const entity = { kind: "note", id: n.id, pattern: pattern.id, at: n.at, duration: n.duration }
      if (n.at >= pattern.length)
        throw recoverable("NOTE_RANGE", `${at}: starts at ${n.at}, past pattern length ${pattern.length}`, {
          entity, expected: { at: `0..${pattern.length - 1}` },
          suggestions: [`Move the note inside the pattern, or set pattern ${JSON.stringify(pattern.id)} length to at least ${n.at + 1}.`] })
      if (typeof n.duration !== "number" || !Number.isInteger(n.duration) || n.duration < 1)
        throw recoverable("NOTE_RANGE", `${at}: duration must be an integer >= 1`, {
          entity, expected: { duration: `1..${pattern.length - n.at}` } })
      if (n.at + n.duration > pattern.length)
        throw recoverable("NOTE_RANGE", `${at}: ends at ${n.at + n.duration}, past pattern length ${pattern.length}`, {
          entity, expected: { duration: `1..${pattern.length - n.at}` },
          suggestions: [`Set duration to ${pattern.length - n.at} or less, or lengthen pattern ${JSON.stringify(pattern.id)} to ${n.at + n.duration}.`] })
      integer(n.pitch, 0, 127, `${at}: pitch`)
      integer(n.velocity, 1, 127, `${at}: velocity`)
      checkExpressive(n, at)
      for (const key of ["bendCents", "expression"] as const) {
        const ramp = n[key] as NoteRamp | undefined
        if (ramp === undefined || (key === "expression" && !isNoteRamp(ramp))) continue
        const field = `${at}: ${key}`
        asRecord(ramp, field)
        checkKeys(ramp, KEYS["note.ramp"], field)
        integer(ramp.at === undefined ? 0 : ramp.at, 0, MAX_TICK, `${field}.at`)
        integer(ramp.ticks, 1, MAX_TICK - (ramp.at ?? 0), `${field}.ticks`)
        const [lo, hi] = key === "bendCents" ? [-4800, 4800] : [0, 1]
        for (const v of [ramp.from, ramp.to]) if (!Number.isFinite(v) || v < lo || v > hi)
          throw recoverable("NOTE_RANGE", `${field} endpoints must be within ${lo}..${hi}`, {
            entity, expected: { from: [lo, hi], to: [lo, hi] }, actual: v })
      }
    }
    if (p.allowOverlap !== undefined && typeof p.allowOverlap !== "boolean")
      throw Error(`${where}: allowOverlap must be a boolean`)
  }
  let count = 0
  const overlaps: Overlaps = { count: 0, listed: [], tracks: new Set() }
  for (const row of tracks.values()) {
    const track = row as unknown as Track
    checkAudioClips(track)
    if (typeof track.name !== "string" || !track.name.trim() || track.name.length > 256)
      throw Error(`Invalid name for ${track.id}`)
    if (!Array.isArray(track.clips)) throw Error(`Expected clips for ${track.id}`)
    const expanded: Expanded[] = []
    const layered = trackAllowsOverlap(track, s.automation as Score["automation"])
    for (let i = 0; i < track.clips.length; i++) {
      const clip = track.clips[i]!
      const where = `track ${JSON.stringify(track.id)} clip ${i}`
      const row = typeof clip.pattern === "string" ? patterns.get(clip.pattern) : undefined
      if (!row) {
        const ids = [...patterns.keys()]
        const hint = typeof clip.pattern === "string" ? closest(clip.pattern, ids) : undefined
        throw recoverable("MISSING_PATTERN", `Missing pattern: ${clip.pattern}`, {
          entity: { kind: "clip", track: track.id, index: i, pattern: clip.pattern },
          expected: ids.slice(0, MAX_LISTED), total: ids.length, truncated: ids.length > MAX_LISTED,
          suggestions: [hint ? `Use pattern ${JSON.stringify(hint)}.` : "Add the pattern in the same edit (replace kind pattern) or point the clip at an existing pattern."],
        })
      }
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
            pattern: pattern.id, note: n.id, clip: i, repeat: r, noteAt: n.at, overlap: layered || pattern.allowOverlap === true,
          })
      }
    }
    collectOverlaps(track.id, expanded, overlaps)
  }
  if (overlaps.count) throw overlapError(overlaps)
  return patterns
}

const WARP_MODES = ["none", "repitch", "beats", "vocal", "poly"]
function checkAudioClips(track: Track): void {
  if (track.audioClips === undefined) return
  if (!Array.isArray(track.audioClips) || track.audioClips.length > 10_000)
    throw Error(`track ${JSON.stringify(track.id)}: audioClips must be an array of at most 10000 clips`)
  const ids = new Set<string>()
  for (const clip of track.audioClips) {
    const c = asRecord(clip, "audio clip") as unknown as AudioClip
    const where = `track ${JSON.stringify(track.id)} audio clip ${JSON.stringify(c.id)}`
    if (typeof c.id !== "string" || !c.id.trim() || ids.has(c.id)) throw Error(`${where}: id must be a unique non-empty string`)
    ids.add(c.id)
    if (typeof c.asset !== "string" || !/^[a-f0-9]{64}$/.test(c.asset)) throw Error(`${where}: asset must be a sha256 hex digest`)
    const anchor = asRecord(c.anchor, `${where} anchor`)
    if ((anchor.tick === undefined) === (anchor.frame === undefined)) throw Error(`${where}: anchor needs exactly one of tick or frame`)
    if (anchor.tick !== undefined) integer(anchor.tick, 0, MAX_TICK, `${where}: anchor.tick`)
    else integer(anchor.frame, 0, Number.MAX_SAFE_INTEGER, `${where}: anchor.frame`)
    if (c.sourceStartFrame !== undefined) integer(c.sourceStartFrame, 0, Number.MAX_SAFE_INTEGER, `${where}: sourceStartFrame`)
    if (c.sourceEndFrame !== undefined) integer(c.sourceEndFrame, 1, Number.MAX_SAFE_INTEGER, `${where}: sourceEndFrame`)
    if ((c.sourceEndFrame ?? Infinity) <= (c.sourceStartFrame ?? 0)) throw Error(`${where}: sourceEndFrame must be greater than sourceStartFrame`)
    if (c.gainDb !== undefined && (typeof c.gainDb !== "number" || !Number.isFinite(c.gainDb) || c.gainDb < -120 || c.gainDb > 60))
      throw Error(`${where}: gainDb must be a number in -120..60`)
    if (c.fadeInFrames !== undefined) integer(c.fadeInFrames, 0, Number.MAX_SAFE_INTEGER, `${where}: fadeInFrames`)
    if (c.fadeOutFrames !== undefined) integer(c.fadeOutFrames, 0, Number.MAX_SAFE_INTEGER, `${where}: fadeOutFrames`)
    if (c.fadeCurve !== undefined && !["linear", "equalPower", "exp"].includes(c.fadeCurve)) throw Error(`${where}: fadeCurve must be linear, equalPower or exp`)
    if (c.reverse !== undefined && typeof c.reverse !== "boolean") throw Error(`${where}: reverse must be a boolean`)
    if (c.muted !== undefined && typeof c.muted !== "boolean") throw Error(`${where}: muted must be a boolean`)
    if (c.lane !== undefined) integer(c.lane, 0, 255, `${where}: lane`)
    const w = c.warp
    if (w === undefined) continue
    asRecord(w, `${where} warp`)
    if (!WARP_MODES.includes(w.mode)) throw Error(`${where}: warp.mode must be one of ${WARP_MODES.join(", ")}`)
    if (w.targetTicks !== undefined) integer(w.targetTicks, 1, MAX_TICK, `${where}: warp.targetTicks`)
    if (w.pitchSt !== undefined && (typeof w.pitchSt !== "number" || !Number.isFinite(w.pitchSt) || Math.abs(w.pitchSt) > 24))
      throw Error(`${where}: warp.pitchSt must be a number in -24..24`)
    if (w.formantPreserve !== undefined && typeof w.formantPreserve !== "boolean") throw Error(`${where}: warp.formantPreserve must be a boolean`)
    if (w.warpMarkers !== undefined) {
      if (!Array.isArray(w.warpMarkers) || w.warpMarkers.length > 4096) throw Error(`${where}: warp.warpMarkers must be an array of at most 4096 markers`)
      let lastSrc = -Infinity, lastBeat = -Infinity
      for (const m of w.warpMarkers) {
        if (typeof m !== "object" || m === null) throw Error(`${where}: warp.warpMarkers entries must be objects`)
        const mk = m as { sourceSec?: unknown; beat?: unknown }
        if (typeof mk.sourceSec !== "number" || !Number.isFinite(mk.sourceSec) || mk.sourceSec < 0) throw Error(`${where}: warpMarkers.sourceSec must be a number >= 0`)
        if (typeof mk.beat !== "number" || !Number.isFinite(mk.beat) || mk.beat < 0) throw Error(`${where}: warpMarkers.beat must be a number >= 0`)
        if (mk.sourceSec <= lastSrc || mk.beat <= lastBeat) throw Error(`${where}: warpMarkers must strictly increase in sourceSec and beat`)
        lastSrc = mk.sourceSec; lastBeat = mk.beat
      }
    }
    if (w.warpMarkers !== undefined && w.mode === "none") throw Error(`${where}: warpMarkers need a warp mode; drop them for mode none`)
    if (w.mode === "none" && (w.targetTicks !== undefined || (w.pitchSt ?? 0) !== 0)) throw Error(`${where}: warp.mode none cannot stretch or pitch-shift; use repitch, beats, vocal or poly`)
    if (w.mode === "repitch" && w.targetTicks !== undefined && (w.pitchSt ?? 0) !== 0) throw Error(`${where}: repitch derives pitch from targetTicks; drop pitchSt or targetTicks`)
  }
}

interface Expanded { at: number; end: number; pitch: number; pattern: string; note: string; clip: number; repeat: number; noteAt: number; overlap: boolean }
interface Overlaps { count: number; listed: Record<string, unknown>[]; tracks: Set<string>; first?: string }
const MAX_OVERLAPS = 25

const position = (tick: number) => ({ tick, bar: Math.floor(tick / (4 * PPQ)) + 1,
  beat: Math.floor((tick % (4 * PPQ)) / PPQ) + 1, tickInBeat: tick % PPQ })

/** Same-pitch overlaps on one track. Each note is compared with the sounding
 *  note of that pitch that ends last, so every overlap is reported once. */
function collectOverlaps(track: string, expanded: Expanded[], out: Overlaps): void {
  expanded.sort((a, b) => a.at - b.at || a.clip - b.clip || a.noteAt - b.noteAt)
  const sounding = new Map<number, Expanded>()
  for (const n of expanded) {
    const prev = sounding.get(n.pitch)
    if (prev && n.at < prev.end && !(n.overlap || prev.overlap)) {
      out.count++
      out.tracks.add(track)
      out.first ??= `Overlapping pitch ${n.pitch} on track ${JSON.stringify(track)} at tick ${n.at}: ` +
        `pattern ${JSON.stringify(prev.pattern)} note ${JSON.stringify(prev.note)} and ` +
        `pattern ${JSON.stringify(n.pattern)} note ${JSON.stringify(n.note)}`
      if (out.listed.length < MAX_OVERLAPS) {
        const room = n.at - prev.at
        const sameNote = prev.pattern === n.pattern && prev.note === n.note
        out.listed.push({
          track, pitch: n.pitch, ...position(n.at), overlapTicks: Math.min(prev.end, n.end) - n.at,
          earlier: { pattern: prev.pattern, note: prev.note, clip: prev.clip, repeat: prev.repeat, startTick: prev.at, endTick: prev.end },
          later: { pattern: n.pattern, note: n.note, clip: n.clip, repeat: n.repeat, startTick: n.at, endTick: n.end },
          fix: room > 0
            ? sameNote
              ? `Shorten pattern ${JSON.stringify(prev.pattern)} note ${JSON.stringify(prev.note)} to duration <= ${room} (it overlaps its own repeat), or move clip ${n.clip} later.`
              : `Shorten pattern ${JSON.stringify(prev.pattern)} note ${JSON.stringify(prev.note)} to duration <= ${room}, or move pattern ${JSON.stringify(n.pattern)} note ${JSON.stringify(n.note)} to start at or after tick ${prev.end} on the timeline.`
            : `Remove one of the notes starting together, or change one pitch.`,
        })
      }
    }
    if (!prev || n.end > prev.end) sounding.set(n.pitch, n)
  }
}

function overlapError(o: Overlaps): Error {
  const more = o.count > 1 ? ` (+${o.count - 1} more same-pitch overlap${o.count > 2 ? "s" : ""}; see overlaps)` : ""
  return recoverable("OVERLAPPING_NOTES", `${o.first}${more}`, {
    overlaps: o.listed, total: o.count, truncated: o.count > o.listed.length,
    tracks: [...o.tracks].slice(0, MAX_LISTED),
    expected: "no two notes of the same pitch sounding at once on one track (MIDI cannot address overlapping voices)",
    suggestions: [
      "Apply each fix in one edit; the commit is all-or-nothing, so the head did not move.",
      "Shorten the earlier note so it ends at or before the next start of the same pitch.",
      "For deliberate unisons or layered repeats, put the second part on its own track.",
    ],
  })
}
export function validateScore(score: unknown): Score {
  inspect(score)
  return score as Score
}

export type ExpandedNote = Omit<Note, "id">
export interface ExpandedTrack { id: string; name: string; notes: ExpandedNote[]; allowOverlap: boolean }

export function expandScore(score: unknown): ExpandedTrack[] {
  const patterns = inspect(score)
  const s = score as Score
  return s.tracks.map(({ id, name, clips, allowOverlap }) => {
    const notes: ExpandedNote[] = []
    for (const clip of clips) {
      const p = patterns.get(clip.pattern) as unknown as Pattern
      if (!p.notes.length) continue
      for (let i = 0; i < clip.repeats; i++) {
        const start = clip.at + i * p.length
        for (const n of p.notes)
          notes.push({ at: start + n.at, duration: n.duration,
            pitch: n.pitch + clip.transpose, velocity: n.velocity, ...expressiveOf(n) })
      }
    }
    return { id, name, notes: notes.sort((a, b) => a.at - b.at),
      allowOverlap: trackAllowsOverlap({ id, allowOverlap }, s.automation) }
  })
}

const expressiveOf = (n: Note): Partial<Note> => {
  const out: Partial<Note> = {}
  if (n.articulation !== undefined) out.articulation = n.articulation
  if (n.legato) out.legato = true
  if (n.detuneCents) out.detuneCents = n.detuneCents
  if (n.pan) out.pan = n.pan
  if (n.expression) out.expression = n.expression
  if (n.bendCents) out.bendCents = n.bendCents
  return out
}

/** Track controller lane specs: cc ranges are MIDI 0..127; pitchBend is semitones (±12, the host's bend range). */
export const CONTROL_SPEC: Record<TrackControl, { unit: string; min: number; max: number; def: number }> = {
  cc1: { unit: "cc", min: 0, max: 127, def: 0 },
  cc11: { unit: "cc", min: 0, max: 127, def: 127 },
  cc64: { unit: "cc", min: 0, max: 127, def: 0 },
  pitchBend: { unit: "semitones", min: -12, max: 12, def: 0 },
}
export const isTrackControl = (p: unknown): p is TrackControl => (TRACK_CONTROLS as readonly unknown[]).includes(p)

/** Map a lane value to the controller's native range (normalized lanes span min..max). */
export const controlValue = (parameter: TrackControl, unit: string, value: number): number => {
  const c = CONTROL_SPEC[parameter]
  return unit === "normalized" ? c.min + value * (c.max - c.min) : value
}

/** Eased interpolation position for the lane curves shared by bounce and MIDI export. */
export function curveU(curve: string, t: number): number {
  if (curve === "scurve") return t * t * (3 - 2 * t)
  if (curve === "exp") return (Math.exp(4 * t) - 1) / (Math.exp(4) - 1)
  if (curve === "log") return Math.log1p(15 * t) / Math.log(16)
  return t
}
