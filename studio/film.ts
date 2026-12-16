// Film handoff: exact 48 kHz sample/frame and SMPTE timecode math plus
// Baku-compatible stem.set operations and a sidecar manifest. Picture and
// audio share one rational rate; drop-frame is implied by `;` in timecode.
import { createHash } from "node:crypto"
import { barStartTick, scoreBarToFrame } from "./score.ts"
import type { Score } from "./types.ts"

export const FILM_SAMPLE_RATE = 48000
export const FILM_ROLES = ["dialogue", "music", "sfx", "ambience"] as const
export type FilmRole = (typeof FILM_ROLES)[number]
export const DEFAULT_FPS = "24/1"
export const DEFAULT_START_TIMECODE = "00:00:00:00"

// Keep in sync with Baku's Timeline::validate limits.
const MAX_FRAMES = 1_000_000
const MAX_SAMPLES = 48_000 * 60 * 60 * 4

export interface FilmRate { num: number; den: number }

export interface FilmCue {
  id: string
  name: string
  role: string
  startBar: number
  tick: number
  /** Timeline sample offset of the cue, including the handoff placement offset. */
  sample: number
  /** Picture frame containing the cue at the handoff rate. */
  frame: number
  timecode: string
}

export interface FilmManifestStem {
  id: string
  tap: string
  role: FilmRole
  /** Project-relative safe WAV path, valid as Baku stem.source. */
  source: string
  filename: string
  /** Placement offset in 48 kHz sample frames (Baku stem.at). */
  at: number
  sourceIn: number
  /** Picture-aligned WAV length in 48 kHz sample frames. */
  samples: number
  pictureFrames: number
  timecode: string
}

export interface FilmManifest {
  schema: "soundloop.film/1"
  revision: string
  fps: string
  rate: [number, number]
  nominalFps: number
  dropFrame: boolean
  startTimecode: string
  /** Exclusive end of the picture, startTimecode + frames. */
  endTimecode: string
  frames: number
  sampleRate: typeof FILM_SAMPLE_RATE
  samples: number
  offsetFrames: number
  offsetSamples: number
  stems: FilmManifestStem[]
  files: string[]
  cues: FilmCue[]
  markers: FilmCue[]
}

export interface FilmStem {
  id: string
  role: FilmRole
  source: string
  at: number
  source_in: 0
  samples: number
}
export interface FilmStemOp { op: "stem.set"; stem: FilmStem }
export interface FilmHandoff { ops: FilmStemOp[]; manifest: FilmManifest }

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = -MAX_SAFE

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a
  b = b < 0n ? -b : b
  while (b) [a, b] = [b, a % b]
  return a
}

// Rounded nearest, ties away from zero, matching Baku's time::div_round.
function divRound(n: bigint, d: bigint, label: string): bigint {
  if (d <= 0n) throw RangeError(`${label}: denominator must be positive`)
  let q = n / d
  const r = n % d
  if ((r < 0n ? -r : r) * 2n >= d) q += n < 0n ? -1n : 1n
  return q
}

function toBigInt(value: number | bigint, label: string): bigint {
  if (typeof value === "bigint") return value
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw RangeError(`${label} must be a safe integer`)
  return BigInt(value)
}

function fromBigInt(value: bigint, label: string): number {
  if (value > MAX_SAFE || value < MIN_SAFE) throw RangeError(`${label} exceeds safe integer range`)
  return Number(value)
}

function rateFromBig(num: bigint, den: bigint): FilmRate {
  if (num <= 0n || den <= 0n) throw RangeError("fps must be a positive rational")
  const g = gcd(num, den)
  num /= g
  den /= g
  if (num < den) throw RangeError(`fps ${num}/${den} must be at least 1/1`)
  if (num > 1_000_000n) throw RangeError(`fps numerator exceeds Baku limit 1000000: ${num}/${den}`)
  if (num > den * 240n) throw RangeError(`fps exceeds Baku limit 240: ${num}/${den}`)
  if (num > 0xffff_ffffn || den > 0xffff_ffffn) throw RangeError(`fps does not fit Baku u32 rate: ${num}/${den}`)
  return { num: Number(num), den: Number(den) }
}

/** Parse/reduce a positive rational fps string (`num/den`) within Baku's rate bounds. */
export function parseRate(input: string | FilmRate = DEFAULT_FPS): FilmRate {
  if (typeof input === "string") {
    const m = /^(\d{1,32})\/(\d{1,32})$/.exec(input)
    if (!m) throw Error(`fps must be a rational string "num/den", got ${JSON.stringify(input)}`)
    return rateFromBig(BigInt(m[1]), BigInt(m[2]))
  }
  if (typeof input === "object" && input !== null) {
    const { num, den } = input as FilmRate
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den))
      throw RangeError("fps numerator and denominator must be positive safe integers")
    return rateFromBig(BigInt(num), BigInt(den))
  }
  throw Error(`fps must be a rational string "num/den", got ${JSON.stringify(input)}`)
}

export function rateString(rate: string | FilmRate = DEFAULT_FPS): string {
  const r = parseRate(rate)
  return `${r.num}/${r.den}`
}

function smpteInfo(rate: FilmRate): { nominal: number; dropFrames: number; fractional: boolean } {
  const num = BigInt(rate.num), den = BigInt(rate.den)
  let nominal: bigint
  let fractional = false
  if (num % den === 0n) {
    nominal = num / den
  } else {
    // NTSC: fps = nominal * 1000/1001, reduced to num/den.
    const scaled = num * 1001n
    const divisor = den * 1000n
    if (scaled % divisor !== 0n)
      throw Error(`fps ${rate.num}/${rate.den} has no integer SMPTE nominal rate`)
    nominal = scaled / divisor
    fractional = true
  }
  if (nominal < 1n || nominal > 240n)
    throw Error(`fps ${rate.num}/${rate.den} has unsupported SMPTE nominal rate`)
  const n = Number(nominal)
  const dropFrames = n >= 30 && n % 30 === 0 ? n / 15 : 0
  return { nominal: n, dropFrames, fractional }
}

function framesPerDay(rate: FilmRate, dropFrame: boolean): bigint {
  const info = smpteInfo(rate)
  const n = BigInt(info.nominal)
  if (!dropFrame) return n * 86_400n
  return (n * 600n - 9n * BigInt(info.dropFrames)) * 144n
}

/** Exact rational frame -> 48 kHz sample position (nearest, ties away from zero). */
export function frameToSample(
  frame: number | bigint,
  fps: string | FilmRate = DEFAULT_FPS,
  sampleRate = FILM_SAMPLE_RATE,
): number {
  const rate = parseRate(fps)
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0)
    throw RangeError("sampleRate must be a positive safe integer")
  const f = toBigInt(frame, "frame")
  const n = f * BigInt(sampleRate) * BigInt(rate.den)
  return fromBigInt(divRound(n, BigInt(rate.num), "sample"), "sample")
}

/** Exact rational 48 kHz sample -> picture frame (nearest, ties away from zero). */
export function sampleToFrame(
  sample: number | bigint,
  fps: string | FilmRate = DEFAULT_FPS,
  sampleRate = FILM_SAMPLE_RATE,
): number {
  const rate = parseRate(fps)
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0)
    throw RangeError("sampleRate must be a positive safe integer")
  const s = toBigInt(sample, "sample")
  const n = s * BigInt(rate.num)
  const d = BigInt(sampleRate) * BigInt(rate.den)
  return fromBigInt(divRound(n, d, "frame"), "frame")
}

const pad2 = (n: bigint): string => n.toString().padStart(2, "0")
const mod = (n: bigint, d: bigint): bigint => ((n % d) + d) % d

/** Format a non-negative frame count as SMPTE timecode. `;` selects drop frame. */
export function formatTimecode(
  frameNumber: number | bigint,
  fps: string | FilmRate = DEFAULT_FPS,
  dropFrame = false,
): string {
  if (typeof dropFrame !== "boolean") throw Error("dropFrame must be a boolean")
  const rate = parseRate(fps)
  const info = smpteInfo(rate)
  if (dropFrame && !info.dropFrames)
    throw Error(`drop-frame timecode needs a 30/60 fps rate, got ${rate.num}/${rate.den}`)
  const frames = toBigInt(frameNumber, "timecode frame")
  if (frames < 0n) throw RangeError("timecode frame must be non-negative")
  const n = BigInt(info.nominal)
  if (!dropFrame) {
    const f = frames % (n * 86_400n)
    const ff = f % n
    const totalSeconds = f / n
    const s = totalSeconds % 60n
    const totalMinutes = totalSeconds / 60n
    const m = totalMinutes % 60n
    const h = totalMinutes / 60n
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}:${pad2(ff)}`
  }
  const drop = BigInt(info.dropFrames)
  const perMinute = n * 60n - drop
  const per10Minutes = n * 600n - 9n * drop
  let f = frames % (per10Minutes * 144n)
  const ten = f / per10Minutes
  const rem = f % per10Minutes
  let label = f + drop * 9n * ten
  if (rem > drop) label += drop * ((rem - drop) / perMinute)
  f = label
  const ff = f % n
  const totalSeconds = f / n
  const s = totalSeconds % 60n
  const totalMinutes = totalSeconds / 60n
  const m = totalMinutes % 60n
  const h = totalMinutes / 60n
  return `${pad2(h)}:${pad2(m)}:${pad2(s)};${pad2(ff)}`
}

export interface ParsedTimecode {
  frames: number
  dropFrame: boolean
  rate: FilmRate
  nominalFps: number
}

/** Parse SMPTE `HH:MM:SS:FF` or drop-frame `HH:MM:SS;FF` into frame count from 00:00:00:00. */
export function parseTimecode(text: string, fps: string | FilmRate = DEFAULT_FPS): ParsedTimecode {
  if (typeof text !== "string") throw Error("startTimecode must be a string")
  const rate = parseRate(fps)
  const info = smpteInfo(rate)
  const m = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2})$/.exec(text)
  if (!m) throw Error(`timecode must be HH:MM:SS:FF or HH:MM:SS;FF, got ${JSON.stringify(text)}`)
  const h = Number(m[1]), min = Number(m[2]), sec = Number(m[3]), ff = Number(m[5])
  const dropFrame = m[4] === ";"
  if (h > 23 || min > 59 || sec > 59 || ff >= info.nominal)
    throw Error(`timecode out of range for ${info.nominal} fps: ${JSON.stringify(text)}`)
  if (dropFrame && !info.dropFrames)
    throw Error(`drop-frame timecode needs a 30/60 fps rate, got ${rate.num}/${rate.den}`)
  const n = BigInt(info.nominal)
  let frames = n * 3600n * BigInt(h) + n * 60n * BigInt(min) + n * BigInt(sec) + BigInt(ff)
  if (dropFrame) {
    const totalMinutes = BigInt(h * 60 + min)
    frames -= BigInt(info.dropFrames) * (totalMinutes - totalMinutes / 10n)
  }
  const count = fromBigInt(frames, "timecode frame")
  if (formatTimecode(count, rate, dropFrame) !== text)
    throw Error(`invalid ${dropFrame ? "drop-frame " : ""}timecode ${JSON.stringify(text)}`)
  return { frames: count, dropFrame, rate, nominalFps: info.nominal }
}

export function timecodeToFrames(text: string, fps: string | FilmRate = DEFAULT_FPS): number {
  return parseTimecode(text, fps).frames
}

export function framesToTimecode(
  frames: number | bigint,
  fps: string | FilmRate = DEFAULT_FPS,
  dropFrame = false,
): string {
  return formatTimecode(frames, fps, dropFrame)
}

/** Add a signed picture-frame offset to a start timecode, preserving drop-frame mode. */
export function shiftTimecode(
  startTimecode: string,
  offsetFrames: number | bigint,
  fps: string | FilmRate = DEFAULT_FPS,
): string {
  const parsed = parseTimecode(startTimecode, fps)
  const day = framesPerDay(parsed.rate, parsed.dropFrame)
  const total = mod(BigInt(parsed.frames) + toBigInt(offsetFrames, "offsetFrames"), day)
  return formatTimecode(total, parsed.rate, parsed.dropFrame)
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

const SAFE_STEM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const STEM_ID_UNSAFE = /[A-Za-z0-9_-]+/g

function safeSlug(tap: string): string {
  const matches = tap.match(STEM_ID_UNSAFE)
  const raw = (matches ? matches.join("-") : "").replace(/^[-_]+|[-_]+$/g, "")
  return raw.slice(0, 32) || "stem"
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw Error(`${label} must be a string`)
  return value
}

/**
 * Build Baku `stem.set` operations (in `ids` order) and a sidecar manifest.
 * `ids` is `["master"]` or selected score track IDs. Files are safe relative
 * names whose fingerprint changes with revision/score/rate/length/offset/tap,
 * so a changed take never overwrites an earlier handoff in the Baku project.
 */
export function filmHandoff(
  score: Score,
  revision: string,
  ids: string[],
  frames: number,
  args: Record<string, unknown>,
): FilmHandoff {
  if (typeof revision !== "string" || !revision.trim())
    throw Error("filmHandoff: revision must be a non-empty string")
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw Error("filmHandoff: args must be an object")
  const allowed = new Set(["fps", "startTimecode", "roles", "offset", "offsetFrames", "offsetSamples"])
  for (const key of Object.keys(args))
    if (!allowed.has(key)) throw Error(`filmHandoff: unknown argument ${JSON.stringify(key)}`)

  const rate = parseRate(args.fps === undefined ? DEFAULT_FPS : requireString(args.fps, "args.fps"))
  const fps = `${rate.num}/${rate.den}`
  const info = smpteInfo(rate)
  const tcText = args.startTimecode === undefined
    ? DEFAULT_START_TIMECODE : requireString(args.startTimecode, "args.startTimecode")
  const start = parseTimecode(tcText, rate)
  const startTimecode = formatTimecode(start.frames, rate, start.dropFrame)
  const dropFrame = start.dropFrame

  if (typeof frames !== "number" || !Number.isSafeInteger(frames) || frames <= 0)
    throw Error("filmHandoff: frames must be a positive integer")
  if (frames > MAX_FRAMES)
    throw Error(`filmHandoff: frames exceeds Baku limit ${MAX_FRAMES}`)
  const samples = frameToSample(frames, rate)
  if (samples <= 0 || samples > MAX_SAMPLES)
    throw Error(`filmHandoff: audio duration exceeds Baku limit ${MAX_SAMPLES} samples`)

  let offsetFrames: number
  let offsetSamples: number
  const hasOffset = args.offset !== undefined
  const hasOffsetFrames = args.offsetFrames !== undefined
  const hasOffsetSamples = args.offsetSamples !== undefined
  if (hasOffset && hasOffsetFrames && args.offset !== args.offsetFrames)
    throw Error("filmHandoff: args.offset and args.offsetFrames disagree")
  if ((hasOffset || hasOffsetFrames) && hasOffsetSamples)
    throw Error("filmHandoff: use args.offsetFrames or args.offsetSamples, not both")
  if (hasOffsetSamples) {
    const raw = args.offsetSamples
    if (typeof raw !== "number" || !Number.isSafeInteger(raw))
      throw Error("filmHandoff: args.offsetSamples must be a safe integer")
    offsetSamples = raw
    offsetFrames = sampleToFrame(raw, rate)
  } else {
    const raw = hasOffsetFrames ? args.offsetFrames : hasOffset ? args.offset : 0
    if (typeof raw !== "number" || !Number.isSafeInteger(raw))
      throw Error("filmHandoff: offset frames must be a safe integer")
    offsetFrames = raw
    offsetSamples = frameToSample(raw, rate)
  }

  if (!Array.isArray(ids) || ids.length === 0)
    throw Error("filmHandoff: ids must be a non-empty array")
  const selected: string[] = []
  const seenIds = new Set<string>()
  for (const raw of ids) {
    if (typeof raw !== "string" || !raw.trim())
      throw Error("filmHandoff: ids entries must be non-empty strings")
    if (seenIds.has(raw)) throw Error(`filmHandoff: duplicate id ${JSON.stringify(raw)}`)
    seenIds.add(raw)
    selected.push(raw)
  }
  const master = selected.length === 1 && selected[0] === "master"
  if (!master && selected.includes("master"))
    throw Error('filmHandoff: ids must be ["master"] or selected track IDs, not mixed')
  const tracks = Array.isArray(score?.tracks) ? score.tracks : []
  const trackIds = new Set(tracks.map((t) => t.id))
  if (!master)
    for (const id of selected)
      if (!trackIds.has(id)) throw Error(`filmHandoff: unknown track ID ${JSON.stringify(id)}`)

  const roles = new Map<string, FilmRole>()
  if (args.roles !== undefined) {
    const raw = args.roles
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw Error("filmHandoff: args.roles must be an object keyed by tap ID")
    for (const [tap, role] of Object.entries(raw as Record<string, unknown>)) {
      if (!seenIds.has(tap))
        throw Error(`filmHandoff: args.roles has unknown tap ID ${JSON.stringify(tap)}`)
      if (typeof role !== "string" || !(FILM_ROLES as readonly string[]).includes(role))
        throw Error(`filmHandoff: invalid role for ${JSON.stringify(tap)}; expected ${FILM_ROLES.join(", ")}`)
      roles.set(tap, role as FilmRole)
    }
  }

  const usedStemIds = new Set<string>()
  const stemIdFor = (tap: string): string => {
    if (tap === "master") return "master"
    let id = SAFE_STEM_ID.test(tap) && tap !== "master" ? tap : `track-${sha256(tap).slice(0, 24)}`
    if (usedStemIds.has(id)) id = `track-${sha256(tap).slice(0, 24)}`
    let n = 1
    while (usedStemIds.has(id)) id = `track-${sha256(tap).slice(0, 24)}-${n++}`
    usedStemIds.add(id)
    return id
  }

  const scoreDigest = sha256(canonical(score))
  const day = framesPerDay(rate, dropFrame)
  const timecodeAt = (frame: number) =>
    formatTimecode(mod(BigInt(start.frames) + BigInt(frame), day), rate, dropFrame)

  const ops: FilmStemOp[] = []
  const manifestStems: FilmManifestStem[] = []
  for (const tap of selected) {
    const role = roles.get(tap) ?? "music"
    const id = stemIdFor(tap)
    const token = sha256([revision, scoreDigest, fps, String(frames), String(offsetSamples), tap].join("\0")).slice(0, 16)
    const source = `film-${safeSlug(tap)}-${token}.wav`
    const stem: FilmStem = { id, role, source, at: offsetSamples, source_in: 0, samples }
    ops.push({ op: "stem.set", stem })
    manifestStems.push({
      id, tap, role, source, filename: source, at: offsetSamples, sourceIn: 0,
      samples, pictureFrames: frames, timecode: timecodeAt(offsetFrames),
    })
  }

  const usedCueIds = new Set<string>()
  const cues: FilmCue[] = (score.sections ?? []).map((section, index) => {
    let id = section.id ?? `section-${index + 1}`
    let suffix = 2
    while (usedCueIds.has(id)) id = `${section.id ?? `section-${index + 1}`}-${suffix++}`
    usedCueIds.add(id)
    const tick = barStartTick(section.startBar, score)
    const scoreSample = scoreBarToFrame(section.startBar, score, FILM_SAMPLE_RATE)
    const sample = offsetSamples + scoreSample
    const frame = sampleToFrame(sample, rate)
    return {
      id,
      name: section.name ?? section.id ?? `${section.role} ${index + 1}`,
      role: section.role,
      startBar: section.startBar,
      tick,
      sample,
      frame,
      timecode: timecodeAt(frame),
    }
  })

  const manifest: FilmManifest = {
    schema: "soundloop.film/1",
    revision,
    fps,
    rate: [rate.num, rate.den],
    nominalFps: info.nominal,
    dropFrame,
    startTimecode,
    endTimecode: timecodeAt(frames),
    frames,
    sampleRate: FILM_SAMPLE_RATE,
    samples,
    offsetFrames,
    offsetSamples,
    stems: manifestStems,
    files: manifestStems.map((s) => s.source),
    cues,
    markers: cues,
  }
  return { ops, manifest }
}
