/** One linear gesture relative to a note's onset. Endpoints hold outside the ramp. */
export interface NoteRamp { from: number; to: number; ticks: number; at?: number }
/** Per-note expression curves; `offsetTick` is relative to the note start (0..duration). */
export interface NoteExpression {
  /** Pitch bend in semitones (-48..48). */
  bend?: { offsetTick: number; semitones: number }[]
  /** Pressure / aftertouch, 0..1. */
  pressure?: { offsetTick: number; value: number }[]
  /** Brightness (CC74-style), 0..1. */
  brightness?: { offsetTick: number; value: number }[]
}
/** `Note.expression` is either a NoteRamp (linear amplitude-gain ramp 0..1) or NoteExpression curves; a ramp has `from`/`to`/`ticks`. */
export const isNoteRamp = (e: unknown): e is NoteRamp => typeof e === "object" && e !== null && ("from" in e || "to" in e || "ticks" in e)
export interface Note {
  id: string
  at: number
  duration: number
  pitch: number
  velocity: number
  /** Pitch-bend ramp in cents (-4800..4800), linear from `from` to `to` over `ticks` after `at`. */
  bendCents?: NoteRamp
  /** Instrument articulation / SFZ keyswitch name (e.g. "pizz", "spiccato"). */
  articulation?: string
  /** Glide into this note without a hard re-attack. */
  legato?: boolean
  /** Micro-pitch offset in cents, -1200..1200. */
  detuneCents?: number
  /** Per-note stereo placement, -1..1. */
  pan?: number
  expression?: NoteExpression | NoteRamp
}
/** `allowOverlap` permits same-pitch overlap (explicit polyphonic layering). */
export interface Pattern { id: string; length: number; notes: Note[]; allowOverlap?: boolean }
export interface Clip { pattern: string; at: number; repeats: number; transpose: number }
export type FadeCurve = "linear" | "equalPower" | "exp"
/** Render policy when a device emits NaN/Infinity: "abort" throws NON_FINITE_AUDIO (default); "contain" zeroes the block, resets the device and records a finding. */
export type OnNonFinite = "abort" | "contain"
export type WarpMode = "none" | "repitch" | "beats" | "vocal" | "poly"
/** One tempo-locked warp anchor: a source position (seconds from the trimmed selection start)
 *  lands exactly on a score beat (quarter notes from the clip start tick). Segment rates between
 *  consecutive markers (and the clip endpoints) follow the map piecewise, so transients stay on
 *  the beat grid across tempoMap ramps/steps. */
export interface WarpMarker { sourceSec: number; beat: number }
/** Timeline audio region. Content-addressed `asset` (WAV 8/16/24/32/float or FLAC) is converted to the session rate at render. */
export interface AudioClip {
  id: string
  asset: string
  /** `tick`: beat-locked, follows tempoMap/meterMap. `frame`: session-rate frame, survives tempo changes. */
  anchor: { tick: number } | { frame: number }
  /** Trim bounds in the asset's own (native-rate) frames; end exclusive. */
  sourceStartFrame?: number
  sourceEndFrame?: number
  gainDb?: number
  /** Fades, in session-rate output frames. */
  fadeInFrames?: number
  fadeOutFrames?: number
  /** Curve of explicit fades and of automatic overlap crossfades (default equalPower). */
  fadeCurve?: FadeCurve
  reverse?: boolean
  warp?: {
    mode: WarpMode
    /** Stretch the selection to exactly this many ticks (tempoMap-aware). */
    targetTicks?: number
    /** Semitones, -24..24. Not with mode "none"; with "repitch" only when targetTicks is absent. */
    pitchSt?: number
    /** Keep the spectral envelope when pitch-shifting (vocal defaults true, poly false; ignored by repitch/beats). */
    formantPreserve?: boolean
    /** Tempo-locked anchors (sourceSec from selection start → beat from clip start). When omitted
     *  and `targetTicks` crosses a tempoMap change, beats are derived from the tempoMap. */
    warpMarkers?: WarpMarker[]
  }
  /** Comping take lane, 0..255 (default 0). Higher lanes win over lower ones where takes overlap. */
  lane?: number
  muted?: boolean
}
export interface Track {
  id: string
  name: string
  clips: Clip[]
  /** Audio regions; a track may carry MIDI `clips`, `audioClips` or both (audio-only tracks use `clips: []`). */
  audioClips?: AudioClip[]
  output?: string
  gainDb?: number
  pan?: number
  mute?: boolean
  solo?: boolean
  /** Permit same-pitch overlap on this track (also implied by a track cc64 sustain lane). */
  allowOverlap?: boolean
  frozen?: FrozenTrack
}
export type Params = Record<string, number | string | boolean>
export interface FrozenTrack {
  chain: { id: string; owner: string; order: string[] } | null
  createdChain?: string
  sampler: string
  asset: string
  pattern: string
  // Pre-freeze arrangement end (last note end tick) and the tail the baked
  // asset carries past it. A later bounce clamps the frozen-pattern note to
  // endTick and counts bakedTailMs once, so the default window survives
  // freeze/thaw instead of re-counting the baked tail.
  endTick?: number
  bakedTailMs?: number
  clips: Clip[]
  audioClips?: AudioClip[]
  gainDb?: number
  pan?: number
  bakedAutomation?: AutomationLane[]
  incomingSends?: Send[]
  automationOrder?: string[]
  sendOrder?: string[]
  assetsExisted?: boolean
  devicesExisted?: boolean
  chainsExisted?: boolean
}
export interface Device {
  id: string
  type: string
  asset?: string
  source?: string
  /** Built-in patch name from studio/dsp/patches/ (e.g. "rhodes_tine"); alternative to inline source. */
  patch?: string
  /** stock.multisampler: built-in preset name (e.g. "stock.keys"), installed pack id, or inline SFZ text. */
  preset?: string
  pack?: string
  sfz?: string
  /** dsl: bind `const tables` names — "builtin:<name>", an asset sha256 (optionally "asset:"-prefixed), a sample array, or { ref, frames }. */
  tables?: Record<string, string | number[] | { ref?: string; data?: number[]; frames?: number }>
  plugin?: string
  version?: string
  state?: string
  binaryDigest?: string
  params: Params
  key?: DeviceKey
}
export type DeviceKey =
  | { track: string; tap: "postInsert" | "postFader" }
  | { bus: string; tap: "postInsert" | "postFader" }
  | { return: string; tap: "postInsert" | "postFader" }
export interface TempoPoint { atTick: number; bpm: number; curve?: "step" | "linear" }
export interface MeterPoint { atTick: number; numerator: number; denominator: number }
/** Roles with built-in review defaults. Any other name matching SECTION_ROLE_PATTERN is a valid custom role (e.g. "hook", "build") and carries no implicit expectation. */
export type KnownSectionRole = "intro" | "verse" | "prechorus" | "chorus" | "drop" | "bridge" | "breakdown" | "outro" | "interlude"
export type SectionRole = KnownSectionRole | (string & {})
export interface ScoreSection { id?: string; name?: string; role: SectionRole; startBar: number; energyTarget?: number; /** false: intentional pullback, skip lift/attack warnings */ expectLift?: boolean }
/** Node id a sidechain key taps. */
export function keyNodeId(key: DeviceKey): string {
  return "track" in key ? key.track : "bus" in key ? key.bus : key.return
}
export interface Bus {
  id: string
  name?: string
  output: string
  gainDb?: number
  pan?: number
}
export interface AutomationTarget {
  kind: "track" | "bus" | "return" | "send"
  id: string
  parameter: "gainDb" | "pan" | TrackControl
}
/** Track MIDI controller lanes (kind "track" only): mod wheel, expression, sustain pedal, pitch bend (semitones). */
export type TrackControl = "cc1" | "cc11" | "cc64" | "pitchBend"
export const TRACK_CONTROLS: readonly TrackControl[] = ["cc1", "cc11", "cc64", "pitchBend"]
export interface Send {
  id: string
  from: string
  to: string
  tap: "postFader" | "postInsert"
  gainDb: number
}
export interface AutomationLane {
  id: string
  device?: string
  parameter?: string
  target?: AutomationTarget
  unit: string
  curve: "linear" | "step" | "exp" | "log" | "scurve" | "hold"
  points: { tick: number; value: number }[]
}
export interface Score {
  version: 1
  bpm: number
  tempoMap?: TempoPoint[]
  meterMap?: MeterPoint[]
  sections?: ScoreSection[]
  tracks: Track[]
  patterns: Pattern[]
  devices?: Device[]
  chains?: { id: string; owner: string; order: string[] }[]
  returns?: { id: string; output: string; gainDb?: number; pan?: number }[]
  buses?: Bus[]
  sends?: Send[]
  automation?: AutomationLane[]
  assets?: { id: string; hash: string; meta?: Record<string, unknown> }[]
  packages?: { id: string; version: string; hash: string }[]
}
