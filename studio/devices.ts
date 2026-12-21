// studio/devices.ts — stock DSP rack (§7) and scheduled-event consumption.
// Param names, ranges and defaults come from the mixer stock schema
// (resolveParams/describe/divisionMs); DSP reads them live so setParam
// automates without resetting filter/buffer/voice state.
import type { Device as ScoreDevice, Params } from "./types.ts"
import { CONVOLVER_PART, describe, divisionMs, EQ_LINPHASE_LATENCY, EQ_LINPHASE_M, resolveParams, satLatencyFrames, satOversample, SAT_HALFBAND_M, tapeLatencyMs, type DeviceDescriptor, type ParamSpec } from "./mixer.ts"
import { createDslDevice, resolveDeviceSource } from "./dsp/device.ts"
import type { TableBinding } from "./dsp/tables.ts"
import { normalizeNewlines } from "./dsp/compiler.ts"
import { TRUE_PEAK_BEHIND, TRUE_PEAK_GAIN_BOUND, TRUE_PEAK_PHASES, TRUE_PEAK_TAPS } from "./perception.ts"
import { createPluginDevice } from "./plugins/client.ts"
import { readStateObjectSync, requirePluginEntry, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import { decodeWav } from "./wav.ts"
import { SfzTrigger, multisamplerInstrument, sincWeights, type Instrument, type LoadedRegion } from "./sfz.ts"
import { Heap, Layout, FDN_GAIN, FDN_IN_M, FDN_IN_S, FDN_LEN, FDN_LP, FDN_OUT_L, FDN_OUT_R, FDN_PHASE, FDN_STATE_BYTES, MB_BAND, MB_RED, MB_STATE_BYTES, mbApId, mbBiq, limLayout, LIM_DQ_CAP, COMP_OFF, COMP_STATE_BYTES, SYNTH_OFF, SYNTH_VSTRIDE, ptr, type KernelMode } from "./dsp/kernels.ts"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const DENORMAL_FLUSH = 1e-25 // -500 dBFS: inaudible, far below any -120 dBFS audio state

/** Zero a state value that has decayed below the flush threshold; `-0` becomes `0`. */
const flush = (v: number): number => (Math.abs(v) < DENORMAL_FLUSH ? 0 : v)

export interface DeviceBuildOptions {
  binaryDigest?: string
  id?: string
  source?: string
  patch?: string
  plugin?: string
  state?: string
  plugins?: PluginRuntimeOptions
  maxDelayMs?: number // stock.delay history capacity hint (max reachable time, including automation)
  tapeLatencyMs?: number // stock.tape fixed centre-delay hint (max over params and automation)
  irAsset?: string // sha256 of WAV IR asset (stock.convolver); resolved when projectDir given
  projectDir?: string // <project>/assets/<sha256> lookup root for convolver IR assets
  irChannels?: [Float32Array, Float32Array] // pre-decoded stereo IR (host/library/tests)
  smooth?: "none" | number // global smoothing override (ms); "none" = instant steps
  sampleRateHint?: number
  instrument?: Instrument // stock.multisampler: decoded, rate-converted instrument (host/library/tests)
  preset?: string // stock.multisampler built-in preset name
  sfz?: string // stock.multisampler inline SFZ text
  pack?: string // stock.multisampler pack id (needs `instrument`)
  sfzAsset?: string // stock.multisampler SFZ asset hash (needs `instrument`)
  chokeBus?: ChokeBus // cross-device off_by planning for one render
  tables?: Record<string, TableBinding> // dsl: const-tables bindings (asset data already decoded by the host)
  kernels?: KernelMode // stock.convolver / stock.reverb inner loops: compiled "wasm" (default) or pure-"ts" reference
}

/** Scheduled MIDI events; `offset` is frames from block start. Negative = note started in an earlier block. */
export interface FrameRamp { from: number; to: number; start: number; frames: number }
/** Independent per-note gestures: bendCents (pitch, cents) and expression (output gain 0..1) ramps, in frames from the note start. */
interface Gesture { bendCents?: FrameRamp; expression?: FrameRamp }
export interface NoteEvent extends Gesture { offset: number; pitch: number; velocity: number; durationFrames: number; legato?: boolean; articulation?: string }
/** Per-note expression addressed by key (the most recent sounding note of that pitch), like CLAP note expressions.
 *  tuning: semitones (incl. detune), pan: -1..1, pressure/brightness: 0..1. */
export type NoteExpressionKind = "tuning" | "pan" | "pressure" | "brightness"
export interface NoteExpressionEvent { offset: number; expr: NoteExpressionKind; key: number; value: number }
/** MIDI control change (e.g. CC1 mod wheel, CC11 expression, CC64 sustain). */
export interface CcEvent { offset: number; cc: number; value: number }
/** MIDI pitch bend in semitones, -12..12. */
export interface PitchBendEvent { offset: number; pitchBend: number }
export type DeviceEvent = NoteEvent | CcEvent | PitchBendEvent | NoteExpressionEvent
/** Type guard for note events (stock DSP and DSL voices are note-driven). */
export const isNoteEvent = (ev: DeviceEvent): ev is NoteEvent => "pitch" in ev
/** Note events sorted by offset (copies only when out of order, else the input). */
const sortedNoteEvents = (events: DeviceEvent[] | undefined): NoteEvent[] => {
  const out: NoteEvent[] = []
  let sorted = true, prev = -Infinity
  for (const ev of events ?? []) {
    if (!isNoteEvent(ev)) continue
    if (ev.offset < prev) sorted = false
    prev = ev.offset
    out.push(ev)
  }
  return sorted ? out : out.sort((a, b) => a.offset - b.offset)
}
/** Timed parameter change; `offset` is frames from block start (applied before that sample). */
export interface ParamEvent { offset: number; parameter: string; value: number }
/** Musical transport block metadata: song position derived from the render timeline. */
export interface BlockTransport {
  bpm: number
  songPosBeats: number
  songPosSeconds: number
  barStartBeats: number
  barNumber: number
  tsigNum: number
  tsigDenom: number
  playing: boolean
}
function rampValue(ramp: FrameRamp, age: number) {
  const t = Math.max(0, Math.min(1, (age - ramp.start) / ramp.frames))
  return ramp.from + t * (ramp.to - ramp.from)
}
const tuning = (v: Gesture, age: number) => v.bendCents ? 2 ** (rampValue(v.bendCents, age) / 1200) : 1
const expression = (v: Gesture, age: number) => v.expression ? rampValue(v.expression, age) : 1
/** Block-relative output and triggering input indices; the trigger can predate the block. */
export type MeterReduction = (db: number, frame: number, trigger: number) => void
export interface DeviceContext {
  // A render block can straddle either edge of a requested meter window.
  meter?: { from: number; until: number; values: Record<string, number>; reduction?: MeterReduction }
  sidechain?: [Float32Array, Float32Array]
  /** Extra output buffers by CLAP output bus index (>= 1); multi-out plugins fill them, other devices ignore them. */
  aux?: Map<number, [Float32Array, Float32Array]>
  events?: DeviceEvent[]
  paramEvents?: ParamEvent[]                   // per-sample automation within one process block
  bpm?: number                               // delay division sync; defaults 120
  bpmEnd?: number                            // tempo at this block's end; tempo-synced rates interpolate bpm->bpmEnd per sample (defaults to bpm)
  transport?: BlockTransport                  // musical transport for CLAP instruments
  sample?: [Float32Array, Float32Array]      // sampler source; L channel used
}
export interface Device {
  id: string
  type: string
  params: Params
  latency: number                            // frames of processing latency (compensation only)
  setParam(name: string, value: number): void
  process(left: Float32Array, right: Float32Array, context?: DeviceContext): void // in-place
  telemetry(): Record<string, number>
  /** Optional exact internal state snapshot for stateful block-cache reuse. */
  captureState?(): Float64Array
  restoreState?(state: Float64Array): void
  /** Clear internal DSP state (filters, buffers, envelopes, voices) without rebuilding. */
  reset?(): void
  dispose?(): void
}
type Built = Omit<Device, "setParam">

/** Voice state shared by every stock polyphonic device. */
export interface AllocatedVoice {
  /** Absolute frame that spawned the voice; same-frame bursts may reuse any slot. */
  born: number
  /** Monotonic trigger order: equal levels steal the oldest voice first. */
  order: number
  /** Latest linear output amplitude, used for quietest-first selection. */
  level: number
  /** True once the voice has entered its release phase. */
  releasing: boolean
}

/** Bounded polyphony with release-first, quietest-first stealing. */
export class VoiceAllocator {
  private steals = 0
  constructor(readonly maxVoices: number) {}
  get stolenVoices(): number { return this.steals }
  /** Returns the victim to fold into the de-click tail and remove from `voices`. */
  steal<T extends AllocatedVoice>(voices: readonly T[], eligible: (v: T) => boolean = () => true, atFrame = 0): T | undefined {
    if (voices.length < this.maxVoices) return undefined
    const sameFrame = voices.length > 0 && voices.every((v) => v.born === atFrame)
    let victim: T | undefined
    for (const v of voices) {
      if (!eligible(v) || (!sameFrame && v.born === atFrame)) continue
      if (!victim || VoiceAllocator.better(v, victim)) victim = v
    }
    if (!victim) for (const v of voices) {
      if (!eligible(v)) continue
      if (!victim || VoiceAllocator.better(v, victim)) victim = v
    }
    if (!victim) for (const v of voices) {
      if (!victim || VoiceAllocator.better(v, victim)) victim = v
    }
    if (!victim) return undefined
    this.steals++
    return victim
  }
  private static better<T extends AllocatedVoice>(a: T, b: T): boolean {
    return a.releasing !== b.releasing ? a.releasing
      : a.level !== b.level ? a.level < b.level : a.order < b.order
  }
}

/** Exponentially decaying residual that bridges a stolen voice's last emitted samples. */
class DeClick {
  private l = 0
  private r = 0
  private from: number | null = null
  constructor(private readonly decay: number) {}
  fold(l: number, r: number, frame: number): void {
    this.l += l; this.r += r; this.from = this.from === null ? frame : Math.max(this.from, frame)
  }
  reset(): void { this.l = 0; this.r = 0; this.from = null }
  /** Call once per output frame, in increasing frame order. */
  apply(frame: number, i: number, l: Float32Array | Float64Array, r: Float32Array | Float64Array): void {
    if (this.from === null || frame + i < this.from) return
    this.l *= this.decay; this.r *= this.decay
    l[i] = l[i]! + this.l; r[i] = r[i]! + this.r
    if (Math.abs(this.l) < 1e-7 && Math.abs(this.r) < 1e-7) { this.l = 0; this.r = 0; this.from = null }
  }
}

const VOICE_DECCLICK_MS = 4 // ponytail: fixed 3-5 ms de-click ceiling; parameterise if a device needs a different tail.
const voiceCap = (p: Params, def: number): number => clamp(Math.round(num(p, "maxVoices", def)), 1, 256)
const deClickDecay = (sr: number): number => Math.exp(-1 / Math.max(1, Math.round((VOICE_DECCLICK_MS / 1000) * sr)))

const db = (d: number): number => 10 ** (d / 20)
const coef = (ms: number, sr: number): number => (ms <= 0 ? 1 : 1 - Math.exp(-1000 / (ms * sr)))
const num = (p: Params, k: string, d: number): number => (typeof p[k] === "number" ? (p[k] as number) : d)
const str = (p: Params, k: string, d: string): string => (typeof p[k] === "string" ? (p[k] as string) : d)
const bool = (p: Params, k: string, d: boolean): boolean =>
  (typeof p[k] === "boolean" ? (p[k] as boolean) : typeof p[k] === "number" ? p[k] !== 0 : d)
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
/** Normalized tanh drive with a unity small-signal crossfade over 0..3 dB:
 *  0 dB is exact unity bypass, >=3 dB keeps the legacy normalized tanh curve. */
const driveSat = (x: number, drive: number, norm: number, driveDb: number): number => {
  if (!(driveDb > 0)) return x
  const y = Math.tanh(x * drive) / norm
  if (driveDb >= 3) return y
  const t = driveDb / 3
  return x + (y - x) * (t * t * (3 - 2 * t)) // ponytail: fixed 3 dB blend; widen if low-drive tone needs more range
}

/** Deterministic parameter smoother: linear ramp to target over `frames` samples
 *  with exact snap on completion. Retargeting mid-ramp restarts from the current
 *  value, so a continuously moving target (envelope/LFO/automation lane) lags
 *  one-pole-style while a single step completes linearly. frames <= 0 = instant. */
export class Smoother {
  cur: number
  tgt: number
  private step = 0
  private remain = 0
  constructor(init = 0) { this.cur = this.tgt = init }
  get active(): boolean { return this.remain > 0 }
  snap(v: number): void { this.cur = this.tgt = v; this.remain = 0; this.step = 0 }
  setTarget(v: number, frames: number): void {
    if (frames <= 0) { this.snap(v); return }
    if (v === this.tgt) return
    if (v === this.cur) { this.snap(v); return }
    this.tgt = v
    this.remain = frames
    this.step = (v - this.cur) / frames
  }
  next(): number {
    if (this.remain > 0) {
      this.cur += this.step
      if (--this.remain === 0) this.cur = this.tgt
    }
    return this.cur
  }
  copyFrom(o: Smoother): void { this.cur = o.cur; this.tgt = o.tgt; this.step = o.step; this.remain = o.remain }
  /** Serialize [cur,tgt,step,remain] (step explicit: (tgt-cur)/remain need not
   *  reproduce it bit-exactly after accumulated fp steps). */
  writeTo(out: Float64Array, o: number): number {
    out[o] = this.cur; out[o + 1] = this.tgt; out[o + 2] = this.step; out[o + 3] = this.remain
    return o + 4
  }
  readFrom(s: Float64Array, o: number): number {
    this.cur = s[o]!; this.tgt = s[o + 1]!; this.step = s[o + 2]!; this.remain = s[o + 3]!
    return o + 4
  }
}

const DEFAULT_SMOOTH_MS = 5
function resolveSmoothFrames(specSmooth: "none" | number | undefined, optSmooth: "none" | number | undefined, sr: number): number {
  const m = optSmooth ?? specSmooth ?? DEFAULT_SMOOTH_MS
  return m === "none" || !(m > 0) ? 0 : Math.max(1, Math.round((m * sr) / 1000))
}
/** Per-device param-name -> smoothing frames (spec smooth, caller override wins). */
function smoothFramesFor(type: string, options: DeviceBuildOptions, sr: number): (name: string) => number {
  const m = new Map<string, number>()
  for (const sp of describe(type)?.params ?? []) m.set(sp.name, resolveSmoothFrames(sp.smooth, options.smooth, sr))
  const dflt = resolveSmoothFrames(undefined, options.smooth, sr)
  return (name: string): number => m.get(name) ?? dflt
}
const noteHz = (pitch: number): number => 440 * 2 ** ((clamp(pitch, 0, 127) - 69) / 12)
/** Enum specs: choices joined by "|", degenerate 0..0 range (see mixer S()). */
const isEnum = (s: ParamSpec): boolean => s.unit.includes("|") && s.min === 0 && s.max === 0

/** Musical division to frames: "1/8" quarter-based note, "." dotted, "t" triplet. 0 when unparseable. */
export function divisionFrames(division: string, bpm: number, sampleRate: number): number {
  const m = /^(\d+)\s*\/\s*(\d+)(\.|t)?$/.exec(division.trim())
  if (!m || bpm <= 0 || sampleRate <= 0) return 0
  let beats = (4 * Number(m[1])) / Number(m[2])
  if (m[3] === ".") beats *= 1.5
  if (m[3] === "t") beats *= 2 / 3
  return Math.round(((beats * 60) / bpm) * sampleRate)
}

const BIQ_TYPES = ["lp", "hp", "bp", "notch", "bell", "lowShelf", "highShelf"]
const BIQ_STATE_LEN = 22 // 5 coeffs + 4 state + type code + 3x smoother[4]

class Biq {
  x1 = 0; x2 = 0; y1 = 0; y2 = 0
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0
  private readonly tmpC = new Float64Array(5)
  private curType = "lp"
  private srV = 48000
  // Parameter-space smoothing (log-Hz, log-Q, dB gain): NEVER interpolate raw
  // DF-I coefficients (mid-ramp Q/gain spikes on large sweeps). Coefficients are
  // re-derived from the smoothed parameters on every run() while a ramp is live.
  private readonly smHz = new Smoother(0)
  private readonly smQ = new Smoother(0)
  private readonly smG = new Smoother(0)
  constructor(type: string, hz: number, q: number, gainDb: number, sr: number) { this.set(type, hz, q, gainDb, sr) }
  /** Normalized [b0,b1,b2,a1,a2] for the given design into out[0..4]. */
  private evalCoeffs(type: string, hz: number, q: number, gainDb: number, sr: number, out: Float64Array): void {
    const w = (2 * Math.PI * clamp(hz, 10, sr * 0.49)) / sr
    const c = Math.cos(w)
    const al = Math.sin(w) / (2 * Math.max(q, 0.05))
    let b0 = 1, b1 = 0, b2 = 0
    if (type === "hp") { b0 = b2 = (1 + c) / 2; b1 = -(1 + c) }
    else if (type === "lp") { b0 = b2 = (1 - c) / 2; b1 = 1 - c }
    else if (type === "bp") { b0 = al; b1 = 0; b2 = -al }
    else if (type === "notch") { b0 = 1; b1 = -2 * c; b2 = 1 }
    else if (type === "lowShelf" || type === "highShelf") {
      // RBJ cookbook shelves; As = 10^(g/40) = sqrt(db(gain)).
      const A = db(gainDb), As = Math.sqrt(A), sq = Math.sqrt(As), t = 2 * sq * al
      let a0 = 0, a1c = 0, a2c = 0
      if (type === "lowShelf") {
        b0 = As * ((As + 1) - (As - 1) * c + t); b1 = 2 * As * ((As - 1) - (As + 1) * c)
        b2 = As * ((As + 1) - (As - 1) * c - t); a0 = (As + 1) + (As - 1) * c + t
        a1c = -2 * ((As - 1) + (As + 1) * c); a2c = (As + 1) + (As - 1) * c - t
      } else {
        b0 = As * ((As + 1) + (As - 1) * c + t); b1 = -2 * As * ((As - 1) + (As + 1) * c)
        b2 = As * ((As + 1) + (As - 1) * c - t); a0 = (As + 1) - (As - 1) * c + t
        a1c = 2 * ((As - 1) - (As + 1) * c); a2c = (As + 1) - (As - 1) * c - t
      }
      out[0] = b0 / a0; out[1] = b1 / a0; out[2] = b2 / a0; out[3] = a1c / a0; out[4] = a2c / a0
      return
    }
    else {
      // RBJ peaking EQ: A = 10^(g/40); +g/-g are exact inverses (b/a swap).
      const A = 10 ** (gainDb / 40)
      b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A
      const a0 = 1 + al / A
      out[0] = b0 / a0; out[1] = b1 / a0; out[2] = b2 / a0; out[3] = (-2 * c) / a0; out[4] = (1 - al / A) / a0
      return
    }
    const a0 = 1 + al
    out[0] = b0 / a0; out[1] = b1 / a0; out[2] = b2 / a0; out[3] = (-2 * c) / a0; out[4] = (1 - al) / a0
  }
  /** Retune without resetting x/y state — automation-safe. Snaps the parameter
   *  smoothers to the design so a later setSmoothed ramps from here. */
  set(type: string, hz: number, q: number, gainDb: number, sr: number): void {
    this.curType = type
    this.srV = sr
    this.smHz.snap(Math.log2(clamp(hz, 10, sr * 0.49)))
    this.smQ.snap(Math.log2(Math.max(q, 0.05)))
    this.smG.snap(gainDb)
    this.evalCoeffs(type, hz, q, gainDb, sr, this.tmpC)
    this.b0 = this.tmpC[0]!; this.b1 = this.tmpC[1]!; this.b2 = this.tmpC[2]!; this.a1 = this.tmpC[3]!; this.a2 = this.tmpC[4]!
  }
  /** Retune with parameter-space smoothing over `frames` samples: log2(hz),
   *  log2(q) and gainDb ramp per-sample in run() (subdivision-invariant) and
   *  coefficients are re-derived from the smoothed design each sample — never
   *  interpolated raw. frames <= 0 = instant set(). */
  setSmoothed(type: string, hz: number, q: number, gainDb: number, sr: number, frames: number): void {
    if (frames <= 0) { this.set(type, hz, q, gainDb, sr); return }
    const typeChanged = type !== this.curType
    this.curType = type
    this.srV = sr
    this.smHz.setTarget(Math.log2(clamp(hz, 10, sr * 0.49)), frames)
    this.smQ.setTarget(Math.log2(Math.max(q, 0.05)), frames)
    this.smG.setTarget(gainDb, frames)
    // Type-only change with no parameter ramp: re-derive coefficients now so
    // run() never applies the old design under the new type.
    if (typeChanged && !this.smHz.active && !this.smQ.active && !this.smG.active) {
      this.evalCoeffs(type, 2 ** this.smHz.cur, 2 ** this.smQ.cur, this.smG.cur, sr, this.tmpC)
      this.b0 = this.tmpC[0]!; this.b1 = this.tmpC[1]!; this.b2 = this.tmpC[2]!; this.a1 = this.tmpC[3]!; this.a2 = this.tmpC[4]!
    }
  }
  coeffs(): number[] { return [this.b0, this.b1, this.b2, this.a1, this.a2] }
  /** Copy coefficients (and in-flight parameter ramp) from a twin retuned identically. */
  copyCoeffsFrom(o: Biq): void {
    this.b0 = o.b0; this.b1 = o.b1; this.b2 = o.b2; this.a1 = o.a1; this.a2 = o.a2
    this.curType = o.curType; this.srV = o.srV
    this.smHz.copyFrom(o.smHz); this.smQ.copyFrom(o.smQ); this.smG.copyFrom(o.smG)
  }
  /** Clear delay-line state; snap smoothers to targets and re-derive coeffs from them. */
  reset(): void {
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0
    this.smHz.snap(this.smHz.tgt); this.smQ.snap(this.smQ.tgt); this.smG.snap(this.smG.tgt)
    this.evalCoeffs(this.curType, 2 ** this.smHz.tgt, 2 ** this.smQ.tgt, this.smG.tgt, this.srV, this.tmpC)
    this.b0 = this.tmpC[0]!; this.b1 = this.tmpC[1]!; this.b2 = this.tmpC[2]!; this.a1 = this.tmpC[3]!; this.a2 = this.tmpC[4]!
  }
  writeState(out: Float64Array, o: number): number {
    out[o] = this.b0; out[o + 1] = this.b1; out[o + 2] = this.b2; out[o + 3] = this.a1; out[o + 4] = this.a2
    out[o + 5] = this.x1; out[o + 6] = this.x2; out[o + 7] = this.y1; out[o + 8] = this.y2
    out[o + 9] = Math.max(0, BIQ_TYPES.indexOf(this.curType))
    o += 10
    o = this.smHz.writeTo(out, o)
    o = this.smQ.writeTo(out, o)
    o = this.smG.writeTo(out, o)
    return o
  }
  readState(s: Float64Array, o: number): number {
    this.b0 = s[o]!; this.b1 = s[o + 1]!; this.b2 = s[o + 2]!; this.a1 = s[o + 3]!; this.a2 = s[o + 4]!
    this.x1 = s[o + 5]!; this.x2 = s[o + 6]!; this.y1 = s[o + 7]!; this.y2 = s[o + 8]!
    this.curType = BIQ_TYPES[Math.min(BIQ_TYPES.length - 1, Math.max(0, Math.round(s[o + 9]!)))]!
    o += 10
    o = this.smHz.readFrom(s, o)
    o = this.smQ.readFrom(s, o)
    o = this.smG.readFrom(s, o)
    return o
  }
  run(x: number): number {
    if (this.smHz.active || this.smQ.active || this.smG.active) {
      const hz = 2 ** this.smHz.next()
      const q = 2 ** this.smQ.next()
      const g = this.smG.next()
      this.evalCoeffs(this.curType, hz, q, g, this.srV, this.tmpC)
      this.b0 = this.tmpC[0]!; this.b1 = this.tmpC[1]!; this.b2 = this.tmpC[2]!; this.a1 = this.tmpC[3]!; this.a2 = this.tmpC[4]!
    }
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y
    return y
  }
  /** Flush DF-I state below -500 dBFS; called once per block, never per sample. */
  flushDenormals(): void {
    this.x1 = flush(this.x1); this.x2 = flush(this.x2); this.y1 = flush(this.y1); this.y2 = flush(this.y2)
  }
}

class Comb {
  private buf: Float32Array
  private i = 0
  private low = 0
  len = 1
  fb = 0
  damp = 1
  constructor(maxLen: number) { this.buf = new Float32Array(Math.max(2, maxLen)) }
  setLen(len: number): void {
    const n = Math.max(2, Math.min(this.buf.length, Math.round(len)))
    if (n !== this.len) { this.len = n; this.i = 0; this.low = 0; this.buf.fill(0) }
  }
  reset(): void { this.i = 0; this.low = 0; this.buf.fill(0) }
  run(x: number): number {
    const y = this.buf[this.i]!
    this.low += this.damp * (y - this.low)
    this.buf[this.i] = x + this.fb * this.low
    if (++this.i >= this.len) this.i = 0
    return y
  }
}

class Allpass {
  private buf: Float32Array
  private i = 0
  len = 1
  g = 0.5
  constructor(maxLen: number) { this.buf = new Float32Array(Math.max(2, maxLen)) }
  setLen(len: number): void {
    const n = Math.max(2, Math.min(this.buf.length, Math.round(len)))
    if (n !== this.len) { this.len = n; this.i = 0; this.buf.fill(0) }
  }
  reset(): void { this.i = 0; this.buf.fill(0) }
  run(x: number): number {
    const d = this.buf[this.i]!
    const out = d - this.g * x
    this.buf[this.i] = x + this.g * out
    if (++this.i >= this.len) this.i = 0
    return out
  }
}

export class Compressor {
  private env = 0
  private dcl = 0
  private dcr = 0
  private dk = 0
  private atkC = 1
  private relC = 1
  private thr = -18
  private ratio = 4
  private knee = 0
  gr = 0
  detDb = -120
  constructor(p: Params, sr: number) { this.refresh(p, sr) }
  refresh(p: Params, sr: number): void {
    this.thr = num(p, "thresholdDbfs", -18)
    this.ratio = Math.max(1, num(p, "ratio", 4))
    this.knee = Math.max(0, num(p, "kneeDb", 0))
    const hp = num(p, "detectorHpHz", 0)
    this.dk = hp > 0 ? 1 - Math.exp((-2 * Math.PI * hp) / sr) : 0
    this.atkC = coef(num(p, "attackMs", 10), sr)
    this.relC = coef(num(p, "releaseMs", 120), sr)
  }
  /** Per-sample smoothed gain-curve params (threshold/ratio/knee). */
  applyGainParams(thr: number, ratio: number, knee: number): void {
    this.thr = thr
    this.ratio = Math.max(1, ratio)
    this.knee = Math.max(0, knee)
  }
  /** x/xr = detector samples (linear). Returns gain reduction dB (>= 0). */
  step(x: number, xr: number): number {
    if (this.dk > 0) {
      this.dcl += this.dk * (x - this.dcl)
      this.dcr += this.dk * (xr - this.dcr)
      x -= this.dcl; xr -= this.dcr
    }
    const a = Math.max(Math.abs(x), Math.abs(xr))
    this.env += (a - this.env) * (a > this.env ? this.atkC : this.relC)
    this.detDb = 20 * Math.log10(Math.max(this.env, 1e-6))
    const over = this.detDb - this.thr
    let red = 0
    if (this.knee === 0) red = over > 0 ? over * (1 - 1 / this.ratio) : 0
    else if (over > this.knee / 2) red = over * (1 - 1 / this.ratio)
    else if (over > -this.knee / 2) {
      const t = over + this.knee / 2
      red = ((1 - 1 / this.ratio) * t * t) / (2 * this.knee)
    }
    this.gr = red
    return red
  }
  reset(): void { this.env = 0; this.dcl = 0; this.dcr = 0; this.gr = 0; this.detDb = -120 }
  /** Flush envelope / detector DC-blocker state once per block. */
  flushDenormals(): void { this.env = flush(this.env); this.dcl = flush(this.dcl); this.dcr = flush(this.dcr) }
}

const gainDevice = (p: Params): Built => {
  let peak = 0
  return {
    id: "stock.gain", type: "stock.gain", params: p, latency: 0,
    captureState: () => Float64Array.of(peak),
    restoreState: (s) => { peak = s[0]! },
    reset: () => { peak = 0 },
    process(l, r, { meter } = {}) {
      const trimDb = num(p, "trimDb", 0) + num(p, "fadeDb", 0)
      const trim = db(trimDb)
      const width = num(p, "width", 1)
      const mono = bool(p, "mono", false)
      const invL = bool(p, "invertL", false)
      const invR = bool(p, "invertR", false)
      for (let i = 0; i < l.length; i++) {
        let x = l[i]; let y = r[i]
        if (mono) { const m = (x + y) / 2; x = m; y = m }
        else if (width !== 1) { const m = (x + y) / 2; const s = ((x - y) / 2) * width; x = m + s; y = m - s }
        if (invL) x = -x
        if (invR) y = -y
        x *= trim; y *= trim
        l[i] = x; r[i] = y
        const a = Math.max(Math.abs(x), Math.abs(y))
        if (a > peak) peak = a
        if (meter && i >= meter.from && i < meter.until)
          meter.values.peak = Math.max(meter.values.peak ?? 0, a)
      }
    },
    telemetry: () => ({ gainDb: num(p, "trimDb", 0) + num(p, "fadeDb", 0), peak }),
  }
}

// RBJ magnitude (linear) of one biquad design at normalised angular freq w.
function biqMag(type: string, hz: number, q: number, gainDb: number, sr: number, w: number): number {
  const wc = (2 * Math.PI * clamp(hz, 10, sr * 0.49)) / sr
  const c = Math.cos(wc), al = Math.sin(wc) / (2 * Math.max(q, 0.05))
  let b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0
  if (type === "hp") { b0 = b2 = (1 + c) / 2; b1 = -(1 + c) }
  else if (type === "lp") { b0 = b2 = (1 - c) / 2; b1 = 1 - c }
  else if (type === "bp") { b0 = al; b2 = -al }
  else if (type === "notch") { b0 = 1; b1 = -2 * c; b2 = 1 }
  else if (type === "lowShelf" || type === "highShelf") {
    const A = db(gainDb), As = Math.sqrt(A), sq = Math.sqrt(As), t = 2 * sq * al
    let a0 = 0
    if (type === "lowShelf") {
      b0 = As * ((As + 1) - (As - 1) * c + t); b1 = 2 * As * ((As - 1) - (As + 1) * c)
      b2 = As * ((As + 1) - (As - 1) * c - t); a0 = (As + 1) + (As - 1) * c + t
      a1 = -2 * ((As - 1) + (As + 1) * c); a2 = (As + 1) + (As - 1) * c - t
    } else {
      b0 = As * ((As + 1) + (As - 1) * c + t); b1 = -2 * As * ((As - 1) + (As + 1) * c)
      b2 = As * ((As + 1) + (As - 1) * c - t); a0 = (As + 1) - (As - 1) * c + t
      a1 = 2 * ((As - 1) - (As + 1) * c); a2 = (As + 1) - (As - 1) * c - t
    }
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0
  } else {
    const A = 10 ** (gainDb / 40)
    b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A
    const a0 = 1 + al / A
    b0 /= a0; b1 /= a0; b2 /= a0; a1 = (-2 * c) / a0; a2 = (1 - al / A) / a0
  }
  if (type === "hp" || type === "lp" || type === "bp" || type === "notch") {
    const a0 = 1 + al
    b0 /= a0; b1 /= a0; b2 /= a0; a1 = (-2 * c) / a0; a2 = (1 - al) / a0
  }
  const cw = Math.cos(w), c2 = Math.cos(2 * w), s1 = Math.sin(w), s2 = Math.sin(2 * w)
  const nr = b0 + b1 * cw + b2 * c2, ni = -(b1 * s1 + b2 * s2)
  const dr = 1 + a1 * cw + a2 * c2, di = -(a1 * s1 + a2 * s2)
  const dn = dr * dr + di * di
  return dn > 0 ? Math.sqrt((nr * nr + ni * ni) / dn) : 0
}

/** Kaiser window (beta=8.6, ~-86 dB sidelobes); I0 via series. */
function kaiser(n: number, N: number): number {
  const beta = 8.6, x = (2 * n) / (N - 1) - 1
  const i0 = (v: number): number => {
    let s = 1, term = 1
    for (let k = 1; k < 30; k++) { term *= (v * v / 4) / (k * k); s += term; if (term < 1e-14 * s) break }
    return s
  }
  return i0(beta * Math.sqrt(Math.max(0, 1 - x * x))) / i0(beta)
}

const EQ_FIR_N = 2 * EQ_LINPHASE_M + 1
const EQ_FIR_BINS = 8192
/** Symmetric zero-phase FIR (2M+1 taps) sampling the composite magnitude response.
 *  One kernel per M/S class: "mid" = global hp/bell/lp + stereo bands + mid bands;
 *  "side" = global hp/bell/lp + stereo bands + side bands (item 105, B9). */
function eqFirKernel(p: Params, sr: number, cls: "mid" | "side"): Float64Array {
  const mag = new Float64Array(EQ_FIR_BINS + 1)
  const hpOn = num(p, "hpHz", 20) > 20 || num(p, "hpSlope", 12) >= 24
  const lpOn = num(p, "lpHz", 20000) < 20000 || num(p, "lpSlope", 12) >= 24
  const useMid = num(p, "midGainDb", 0) !== 0
  const bHz = useMid ? num(p, "midHz", 1000) : num(p, "bellHz", 1000)
  const bQ = useMid ? num(p, "midQ", 1) : num(p, "bellQ", 1)
  const bG = useMid ? num(p, "midGainDb", 0) : num(p, "bellGainDb", 0)
  const stages: [string, number, number, number][] = []
  if (hpOn) { stages.push(["hp", num(p, "hpHz", 20), 0.707, 0]); if (num(p, "hpSlope", 12) >= 24) stages.push(["hp", num(p, "hpHz", 20), 0.707, 0]) }
  if (bG !== 0) stages.push(["bell", bHz, bQ, bG])
  for (let i = 0; i < 8; i++) {
    const type = str(p, `band${i + 1}Type`, "off")
    if (type === "off") continue
    const ch = str(p, `band${i + 1}Channel`, "stereo")
    // Stereo bands apply to both classes; mid/side bands only to their own.
    if (cls === "side" ? ch === "mid" : ch === "side") continue
    const hz = num(p, `band${i + 1}Hz`, 1000), g = num(p, `band${i + 1}GainDb`, 0), q = num(p, `band${i + 1}Q`, 0.707)
    const s24 = str(p, `band${i + 1}Slope`, "12") === "24"
    if (type === "tilt") { stages.push(["lowShelf", hz, q, -g / 2]); stages.push(["highShelf", hz, q, g / 2]) }
    else if ((type === "hp" || type === "lp") && s24) { stages.push([type, hz, 0.707, 0]); stages.push([type, hz, 0.707, 0]) }
    else stages.push([type === "bell" ? "bell" : type, hz, q, g])
  }
  if (lpOn) { stages.push(["lp", num(p, "lpHz", 20000), 0.707, 0]); if (num(p, "lpSlope", 12) >= 24) stages.push(["lp", num(p, "lpHz", 20000), 0.707, 0]) }
  for (let b = 0; b <= EQ_FIR_BINS; b++) {
    const f = (b / EQ_FIR_BINS) * (sr / 2)
    const w = 2 * Math.PI * f / sr
    let m = 1
    for (const [t, hz, q, g] of stages) m *= biqMag(t, hz, q, g, sr, w)
    mag[b] = m
  }
  const h = new Float64Array(EQ_FIR_N)
  const M = EQ_LINPHASE_M
  // Symmetric: h[M-k] = h[M+k]; compute k=0..M then mirror. Trapezoidal integral
  // of M(f)cos(2*pi*f*k/sr) over 0..Nyq (bin b at f=b*sr/(2*BINS), endpoints half-weight).
  const half = new Float64Array(M + 1)
  for (let k = 0; k <= M; k++) {
    let s = 0.5 * mag[0]!
    for (let b = 1; b < EQ_FIR_BINS; b++) s += mag[b]! * Math.cos(Math.PI * b * k / EQ_FIR_BINS)
    s += 0.5 * mag[EQ_FIR_BINS]! * Math.cos(Math.PI * k)
    half[k] = (2 * s * ((sr / 2) / EQ_FIR_BINS) / sr)
  }
  for (let k = 0; k <= M; k++) { h[M - k] = half[k]! * kaiser(M - k, EQ_FIR_N); h[M + k] = half[k]! * kaiser(M + k, EQ_FIR_N) }
  // Renormalise DC to the sampled response (window + truncation loss).
  let dc = 0; for (let n = 0; n < EQ_FIR_N; n++) dc += h[n]!
  if (Math.abs(dc) > 1e-9 && mag[0]! > 1e-9) { const s = mag[0]! / dc; for (let n = 0; n < EQ_FIR_N; n++) h[n] = h[n]! * s }
  for (let n = 0; n < EQ_FIR_N; n++) h[n] = flush(h[n]!)
  return h
}

const eqDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const sFr = smoothFramesFor("stock.eq", options, sr)
  // ponytail: 8 bands x 2 cascaded biquads x (L/R-or-M/S slot). Tilt uses lowShelf+highShelf; 24 dB/oct HP/LP cascades both stages.
  const bandBiquads: Biq[][][] = Array.from({ length: 8 }, () =>
    [[new Biq("bell", 1000, 0.707, 0, sr), new Biq("bell", 1000, 0.707, 0, sr)],
     [new Biq("bell", 1000, 0.707, 0, sr), new Biq("bell", 1000, 0.707, 0, sr)]])
  const hp = [[new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)],
              [new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)]]
  const lp = [[new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)],
              [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]]
  const bell = [new Biq("bell", 1000, 1, 0, sr), new Biq("bell", 1000, 1, 0, sr)]
  // Dynamic bands: a band-pass detector (own input, or the sidechain key) pulls the band gain down by <= range dB.
  const det = Array.from({ length: 8 }, () => [new Biq("bp", 1000, 1, 0, sr), new Biq("bp", 1000, 1, 0, sr)])
  const dEnv = new Float64Array(8); const dRed = new Float64Array(8); const dApplied = new Float64Array(8).fill(NaN)
  const dHz = new Float64Array(8).fill(NaN); const dQ = new Float64Array(8).fill(NaN)
  let tick = 0
  // Numeric dirty-version snapshot (no per-block string key): paramVersion bumps
  // when any cached numeric/string param differs from the last applied values.
  let paramVersion = 0
  let appliedVersion = -1
  let snapInit = false
  let eqBuilt = false
  const NUMS = 42
  const snapN = new Float64Array(NUMS)
  const snapS: string[] = Array(25).fill("")
  const readSnap = (intoN: Float64Array, intoS: string[]): boolean => {
    let dirty = !snapInit
    let kN = 0, kS = 0
    const chkN = (v: number): void => { if (intoN[kN] !== v) dirty = true; intoN[kN++] = v }
    const chkS = (v: string): void => { if (intoS[kS] !== v) dirty = true; intoS[kS++] = v }
    chkN(num(p, "hpHz", 20)); chkN(num(p, "hpSlope", 12)); chkN(num(p, "lpHz", 20000)); chkN(num(p, "lpSlope", 12))
    chkN(num(p, "bellHz", 1000)); chkN(num(p, "bellQ", 1)); chkN(num(p, "bellGainDb", 0))
    chkN(num(p, "midHz", 1000)); chkN(num(p, "midQ", 1)); chkN(num(p, "midGainDb", 0))
    for (let i = 0; i < 8; i++) {
      chkN(num(p, `band${i + 1}Hz`, 1000)); chkN(num(p, `band${i + 1}GainDb`, 0))
      chkN(num(p, `band${i + 1}Q`, 0.707)); chkN(num(p, `band${i + 1}DynRangeDb`, 0))
      chkS(str(p, `band${i + 1}Type`, "off")); chkS(str(p, `band${i + 1}Slope`, "12")); chkS(str(p, `band${i + 1}Channel`, "stereo"))
    }
    chkS(str(p, "phaseMode", "minimum"))
    return dirty
  }
  const refresh = (): void => {
    if (paramVersion === appliedVersion) return
    appliedVersion = paramVersion
    const frames = eqBuilt ? 1 : 0 // 0 = snap (initial setup)
    dApplied.fill(NaN)
    const hpHz = num(p, "hpHz", 20); const lpHz = num(p, "lpHz", 20000)
    const hp24 = num(p, "hpSlope", 12) >= 24, lp24 = num(p, "lpSlope", 12) >= 24
    // mid* aliases the legacy bell when its gain is non-zero; bell* otherwise.
    const useMid = num(p, "midGainDb", 0) !== 0
    const bHz = useMid ? num(p, "midHz", 1000) : num(p, "bellHz", 1000)
    const bQ = useMid ? num(p, "midQ", 1) : num(p, "bellQ", 1)
    const bG = useMid ? num(p, "midGainDb", 0) : num(p, "bellGainDb", 0)
    const fHp = frames ? sFr("hpHz") : 0, fLp = frames ? sFr("lpHz") : 0
    const fBell = frames ? sFr(useMid ? "midGainDb" : "bellGainDb") : 0
    for (let c = 0; c < 2; c++) {
      hp[0][c].setSmoothed("hp", hpHz, 0.707, 0, sr, fHp)
      if (hp24) hp[1][c].setSmoothed("hp", hpHz, 0.707, 0, sr, fHp)
      lp[0][c].setSmoothed("lp", lpHz, 0.707, 0, sr, fLp)
      if (lp24) lp[1][c].setSmoothed("lp", lpHz, 0.707, 0, sr, fLp)
      bell[c].setSmoothed("bell", bHz, bQ, bG, sr, fBell)
    }
    const fBand = frames ? sFr("band1GainDb") : 0
    for (let i = 0; i < 8; i++) {
      const type = str(p, `band${i + 1}Type`, "off")
      if (type === "off") continue
      const hz = num(p, `band${i + 1}Hz`, 1000), gain = num(p, `band${i + 1}GainDb`, 0),
        q = num(p, `band${i + 1}Q`, 0.707), s24 = str(p, `band${i + 1}Slope`, "12") === "24"
      for (let slot = 0; slot < 2; slot++) {
        const s0 = bandBiquads[i][0][slot]!, s1 = bandBiquads[i][1][slot]!
        if (type === "tilt") { s0.setSmoothed("lowShelf", hz, q, -gain / 2, sr, fBand); s1.setSmoothed("highShelf", hz, q, gain / 2, sr, fBand) }
        else if ((type === "hp" || type === "lp") && s24) { s0.setSmoothed(type, hz, 0.707, 0, sr, fBand); s1.setSmoothed(type, hz, 0.707, 0, sr, fBand) }
        else { s0.setSmoothed(type === "bell" ? "bell" : type, hz, q, gain, sr, fBand); s1.setSmoothed("bell", 1000, 1, 0, sr, fBand) }
      }
    }
    eqBuilt = true
  }
  const refreshIfDirty = (): void => {
    if (readSnap(snapN, snapS)) { snapInit = true; paramVersion++; refresh() }
  }
  // Pre-allocated per-block band/dyn lists (reused slots, no per-block alloc).
  const activeBuf: { i: number; type: string; channel: string; cascade: boolean }[] =
    Array.from({ length: 8 }, () => ({ i: 0, type: "off", channel: "stereo", cascade: false }))
  const dynBuf: { i: number; thr: number; range: number; atk: number; rel: number; sc: boolean }[] =
    Array.from({ length: 8 }, () => ({ i: 0, thr: 0, range: 0, atk: 0, rel: 0, sc: false }))
  refreshIfDirty()
  // Linear-phase FIR path (item 105): lazily built PartitionedConvolvers, rebuilt
  // only when the structural phaseMode or any EQ param version changes. The
  // minimum-phase biquad path above stays bit-identical (default).
  let linConv: PartitionedConvolver | null = null
  let linVersion = -1
  let linMode = str(p, "phaseMode", "minimum")
  // Any mid/side band active? Then the single convolver runs on (M, S) with
  // separate kernels; otherwise it runs on (L, R) with the mid(=stereo) kernel
  // on both channels (B9: the old dual-convolver + linDryS scheme corrupted
  // every stereo signal, even at flat 0 dB).
  let linMS = false
  const linOn = (): boolean => str(p, "phaseMode", "minimum") === "linear"
  const ensureLin = (): void => {
    if (!linOn()) return
    if (linConv !== null && linVersion === paramVersion && linMode === "linear") return
    linMS = false
    for (let i = 0; i < 8; i++) {
      if (str(p, `band${i + 1}Type`, "off") === "off") continue
      const ch = str(p, `band${i + 1}Channel`, "stereo")
      if (ch === "mid" || ch === "side") { linMS = true; break }
    }
    linConv?.dispose()
    const midK = eqFirKernel(p, sr, "mid")
    linConv = new PartitionedConvolver(midK, linMS ? eqFirKernel(p, sr, "side") : midK, options.kernels)
    linVersion = paramVersion; linMode = "linear"
  }
  if (linOn()) ensureLin()
  const eqBiquads: Biq[] = []
  for (const band of bandBiquads) for (const pair of band) for (const b of pair) eqBiquads.push(b)
  for (const group of [hp, lp]) for (const pair of group) for (const b of pair) eqBiquads.push(b)
  for (const b of bell) eqBiquads.push(b)
  for (const pair of det) for (const b of pair) eqBiquads.push(b)
  const linInL = new Float32Array(PART), linInR = new Float32Array(PART)
  const linWetL = new Float32Array(PART), linWetR = new Float32Array(PART)
  let linFill = 0
  return {
    id: "stock.eq", type: "stock.eq", params: p, latency: linOn() ? EQ_LINPHASE_LATENCY : 0,
    reset() {
      linConv?.reset(); linFill = 0
      linInL.fill(0); linInR.fill(0); linWetL.fill(0); linWetR.fill(0)
      for (const b of eqBiquads) b.reset()
      dEnv.fill(0); dRed.fill(0); dApplied.fill(NaN); tick = 0
      // Dynamic bands: snap back to static configured gain (no post-reset ramp).
      for (let i = 0; i < 8; i++) {
        const type = str(p, `band${i + 1}Type`, "off")
        if (type === "off" || num(p, `band${i + 1}DynRangeDb`, 0) <= 0) continue
        const hz = num(p, `band${i + 1}Hz`, 1000), q = num(p, `band${i + 1}Q`, 0.707), gain = num(p, `band${i + 1}GainDb`, 0)
        for (let slot = 0; slot < 2; slot++) {
          const s0 = bandBiquads[i][0][slot]!, s1 = bandBiquads[i][1][slot]!
          if (type === "tilt") { s0.set("lowShelf", hz, q, -gain / 2, sr); s1.set("highShelf", hz, q, gain / 2, sr) }
          else if ((type === "hp" || type === "lp") && str(p, `band${i + 1}Slope`, "12") === "24") { s0.set(type, hz, 0.707, 0, sr); s1.set(type, hz, 0.707, 0, sr) }
          else { s0.set(type === "bell" ? "bell" : type, hz, q, gain, sr) }
        }
      }
    },
    captureState() {
      if (linOn()) return new Float64Array(0) // convolver history not serialisable; block-cache excluded via scope (linear checks params)
      const out = new Float64Array(eqBiquads.length * BIQ_STATE_LEN + 8 * 3 + 1)
      let o = 0
      for (const b of eqBiquads) o = b.writeState(out, o)
      out.set(dEnv, o); o += 8
      out.set(dRed, o); o += 8
      out.set(dApplied, o); o += 8
      out[o] = tick
      return out
    },
    restoreState(s) {
      if (linOn()) { if (s.length === 0) return; throw new Error("stock.eq: invalid state snapshot") }
      if (s.length !== eqBiquads.length * BIQ_STATE_LEN + 8 * 3 + 1) throw new Error("stock.eq: invalid state snapshot")
      let o = 0
      for (const b of eqBiquads) o = b.readState(s, o)
      dEnv.set(s.subarray(o, o + 8)); o += 8
      dRed.set(s.subarray(o, o + 8)); o += 8
      dApplied.set(s.subarray(o, o + 8)); o += 8
      tick = s[o]!
      readSnap(snapN, snapS); snapInit = true; appliedVersion = paramVersion
      for (let i = 0; i < 8; i++) {
        const type = str(p, `band${i + 1}Type`, "off")
        const live = type !== "off" && type !== "hp" && type !== "lp" && type !== "notch" && num(p, `band${i + 1}DynRangeDb`, 0) > 0
        dHz[i] = live ? num(p, `band${i + 1}Hz`, 1000) : NaN
        dQ[i] = live ? num(p, `band${i + 1}Q`, 0.707) : NaN
      }
    },
    process(l, r, ctx = {}) {
      refreshIfDirty()
      if (linOn()) {
        ensureLin()
        // Linear-phase path: dynamic bands fall back to static gains (kernel built from static params).
        // One convolver: on (L, R) with the stereo kernel, or on (M, S) with
        // mid/side kernels when any mid/side band is active (B9). Mid-stream
        // param changes rebuild the convolver with zeroed overlap-add history
        // (documented discontinuity; phaseMode is structural, auto: false).
        for (let i = 0; i < l.length; i++) {
          const inpL = l[i]!, inpR = r[i]!
          const wp = linFill
          if (linMS) {
            linInL[wp] = (inpL + inpR) / 2; linInR[wp] = (inpL - inpR) / 2
          } else {
            linInL[wp] = inpL; linInR[wp] = inpR
          }
          const wL = linWetL[wp]!, wR = linWetR[wp]!
          if (linMS) {
            l[i] = flush(wL + wR); r[i] = flush(wL - wR)
          } else {
            l[i] = flush(wL); r[i] = flush(wR)
          }
          if (++linFill === PART) {
            linConv!.processBlock(linInL, linInR, linWetL, linWetR)
            linInL.fill(0); linInR.fill(0)
            linFill = 0
          }
        }
        return
      }
      const hp24 = num(p, "hpSlope", 12) >= 24, lp24 = num(p, "lpSlope", 12) >= 24
      let nActive = 0
      for (let i = 0; i < 8; i++) {
        const type = str(p, `band${i + 1}Type`, "off")
        if (type === "off") continue
        const b = activeBuf[nActive++]!
        b.i = i; b.type = type; b.channel = str(p, `band${i + 1}Channel`, "stereo")
        b.cascade = type === "tilt" || ((type === "hp" || type === "lp") && str(p, `band${i + 1}Slope`, "12") === "24")
      }
      let nDyn = 0
      for (let ai = 0; ai < nActive; ai++) {
        const b = activeBuf[ai]!
        if (b.type === "off" || b.type === "hp" || b.type === "lp" || b.type === "notch") continue
        const n = `band${b.i + 1}`, range = num(p, `${n}DynRangeDb`, 0)
        if (range <= 0) continue
        const hz = num(p, `${n}Hz`, 1000), q = num(p, `${n}Q`, 0.707)
        if (hz !== dHz[b.i] || q !== dQ[b.i]) {
          dHz[b.i] = hz; dQ[b.i] = q
          det[b.i]![0]!.set("bp", hz, Math.max(q, 0.5), 0, sr); det[b.i]![1]!.set("bp", hz, Math.max(q, 0.5), 0, sr)
        }
        const d = dynBuf[nDyn++]!
        d.i = b.i; d.thr = num(p, `${n}DynThresholdDb`, -30); d.range = range
        d.atk = coef(num(p, `${n}DynAttackMs`, 10), sr); d.rel = coef(num(p, `${n}DynReleaseMs`, 120), sr)
        d.sc = bool(p, `${n}DynSidechain`, false) && ctx.sidechain !== undefined
      }
      const runBand = (i: number, cascade: boolean, slot: number, v: number): number => {
        const s0 = bandBiquads[i][0][slot]!
        return cascade ? bandBiquads[i][1][slot]!.run(s0.run(v)) : s0.run(v)
      }
      for (let i = 0; i < l.length; i++) {
        for (let di = 0; di < nDyn; di++) {
          const d = dynBuf[di]!
          const kL = d.sc ? ctx.sidechain![0][i]! : l[i]!, kR = d.sc ? ctx.sidechain![1][i]! : r[i]!
          const a = Math.max(Math.abs(det[d.i]![0]!.run(kL)), Math.abs(det[d.i]![1]!.run(kR)))
          dEnv[d.i] += (a - dEnv[d.i]!) * (a > dEnv[d.i]! ? d.atk : d.rel)
          dRed[d.i] = clamp(20 * Math.log10(Math.max(dEnv[d.i]!, 1e-6)) - d.thr, 0, d.range)
        }
        // coefficients retune on a fixed 8-sample grid (independent of block splits)
        if ((tick++ & 7) === 0) for (let di = 0; di < nDyn; di++) {
          const d = dynBuf[di]!
          if (Math.abs(dRed[d.i]! - dApplied[d.i]!) < 0.02) continue
          dApplied[d.i] = dRed[d.i]!
          const n = `band${d.i + 1}`, type = str(p, `${n}Type`, "off"), hz = num(p, `${n}Hz`, 1000),
            q = num(p, `${n}Q`, 0.707), gain = num(p, `${n}GainDb`, 0) - dRed[d.i]!
          const dynFrames = sFr("band1GainDb") === 0 && options.smooth === "none" ? 0 : 16
          for (let slot = 0; slot < 2; slot++) {
            const s0 = bandBiquads[d.i]![0]![slot]!
            if (type === "tilt") { s0.setSmoothed("lowShelf", hz, q, -gain / 2, sr, dynFrames); bandBiquads[d.i]![1]![slot]!.setSmoothed("highShelf", hz, q, gain / 2, sr, dynFrames) }
            else s0.setSmoothed(type, hz, q, gain, sr, dynFrames)
          }
        }
        let x = hp[0][0].run(l[i]!); let y = hp[0][1].run(r[i]!)
        if (hp24) { x = hp[1][0].run(x); y = hp[1][1].run(y) }
        x = bell[0].run(x); y = bell[1].run(y)
        x = lp[0][0].run(x); y = lp[0][1].run(y)
        if (lp24) { x = lp[1][0].run(x); y = lp[1][1].run(y) }
        for (let ai = 0; ai < nActive; ai++) {
          const b = activeBuf[ai]!
          if (b.channel === "mid") {
            const m = (x + y) / 2, s = (x - y) / 2, mo = runBand(b.i, b.cascade, 0, m)
            x = mo + s; y = mo - s
          } else if (b.channel === "side") {
            const m = (x + y) / 2, s = (x - y) / 2, so = runBand(b.i, b.cascade, 1, s)
            x = m + so; y = m - so
          } else { x = runBand(b.i, b.cascade, 0, x); y = runBand(b.i, b.cascade, 1, y) }
        }
        l[i] = x; r[i] = y
      }
      for (const b of eqBiquads) b.flushDenormals()
      for (let i = 0; i < 8; i++) dEnv[i] = flush(dEnv[i]!)
    },
    telemetry: () => ({ dynReductionDb: Math.max(...dRed) }),
    dispose: () => { linConv?.dispose(); linConv = null },
  }
}

const COMP_CH = 2048
/** stock.compressor hot loop in one Heap: detector/envelope/gain computer + smoothers (wasm), TS reference otherwise. */
class CompCore {
  readonly heap: Heap
  private readonly st: Float64Array
  private readonly l: Float64Array; private readonly r: Float64Array
  private readonly kl: Float64Array; private readonly kr: Float64Array
  readonly red: Float64Array; readonly det: Float64Array
  constructor(mode?: KernelMode) {
    const lay = new Layout()
    const oSt = lay.reserve(COMP_STATE_BYTES), oIo = lay.reserve(6 * COMP_CH * 8)
    this.heap = new Heap(lay, mode)
    this.st = this.heap.f64(oSt, COMP_STATE_BYTES / 8)
    const io = (i: number): Float64Array => this.heap.f64(oIo + i * COMP_CH * 8, COMP_CH)
    this.l = io(0); this.r = io(1); this.kl = io(2); this.kr = io(3); this.red = io(4); this.det = io(5)
  }
  get active(): boolean { return this.heap.k !== null }
  get state(): Float64Array { return this.st }
  reset(): void { this.st.fill(0); this.st[COMP_OFF.detDb] = -120; this.l.fill(0); this.r.fill(0); this.kl.fill(0); this.kr.fill(0); this.red.fill(0); this.det.fill(0) }
  dispose(): void { this.heap.dispose() }
  /** Smoother.setTarget law applied directly to state slots [cur,tgt,step,remain]. */
  setTarget(base: number, v: number, frames: number): void {
    const st = this.st
    if (frames <= 0) { st[base] = v; st[base + 1] = v; st[base + 2] = 0; st[base + 3] = 0; return }
    if (v === st[base + 1]) return
    if (v === st[base]) { st[base + 1] = v; st[base + 3] = 0; st[base + 2] = 0; return }
    st[base + 1] = v; st[base + 3] = frames; st[base + 2] = (v - st[base]!) / frames
  }
  snap(base: number): void { const st = this.st; st[base] = st[base + 1]!; st[base + 2] = 0; st[base + 3] = 0 }
  setStatics(dk: number, atk: number, rel: number): void { this.st[COMP_OFF.dk] = dk; this.st[COMP_OFF.atk] = atk; this.st[COMP_OFF.rel] = rel }
  syncSmoothersFrom(src: { cur: number; tgt: number }[], keys: number[]): void {
    for (let kI = 0; kI < keys.length; kI++) { const b = keys[kI]!; this.st[b] = src[kI]!.cur; this.st[b + 1] = src[kI]!.tgt; this.st[b + 2] = 0; this.st[b + 3] = 0 }
  }
  /** One chunk in place; gr/detDb read back into `comp` by caller. */
  run(l: Float32Array, r: Float32Array, keyL: Float32Array, keyR: Float32Array, off: number, n: number, fastLin = 0): void {
    this.l.set(l.subarray(off, off + n)); this.r.set(r.subarray(off, off + n))
    const kLp = keyL === l ? ptr(this.l) : ptr(this.kl)
    const kRp = keyR === r ? ptr(this.r) : ptr(this.kr)
    if (keyL !== l) this.kl.set(keyL.subarray(off, off + n))
    if (keyR !== r) this.kr.set(keyR.subarray(off, off + n))
    this.heap.k!.comp(ptr(this.st), ptr(this.l), ptr(this.r), kLp, kRp, n, ptr(this.red), ptr(this.det), fastLin)
    l.subarray(off, off + n).set(this.l.subarray(0, n)); r.subarray(off, off + n).set(this.r.subarray(0, n))
  }
  /** Linear fast-lane threshold when thr/knee smoothers are settled: env below this => reduction exactly 0. */
  fastLin(): number {
    const st = this.st
    if (st[COMP_OFF.smThr + 3]! > 0 || st[COMP_OFF.smKnee + 3]! > 0) return 0
    return 10 ** ((st[COMP_OFF.smThr]! - Math.max(0, st[COMP_OFF.smKnee]!) / 2 - 1) / 20)
  }
}

const compDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const sFr = smoothFramesFor("stock.compressor", options, sr)
  const comp = new Compressor(p, sr)
  // ponytail: comp WASM kernel measured 1.28x vs JIT TS on the bench corpus
  // (bench-baseline.json kernel-compressor) but transcendental-bound loops vary
  // by patch — default TS, opt in with kernels:"wasm".
  // Upgrade path: SIMD/vectorized log+pow, or fastLin-style skip when bounce signals sit quiet.
  const core = new CompCore(options.kernels ?? "ts")
  const SM_BASES = [COMP_OFF.smThr, COMP_OFF.smRatio, COMP_OFF.smKnee, COMP_OFF.smMakeup, COMP_OFF.smMix]
  // Numeric dirty-version snapshot for the snapping params (attack/release/detector HP).
  let paramVersion = 0
  let appliedVersion = -1
  let snapInit = false
  const snap = new Float64Array(6)
  // Smoothed per-sample (initial values snapped at build: no startup ramp).
  const smThr = new Smoother(num(p, "thresholdDbfs", -18))
  const smRatio = new Smoother(num(p, "ratio", 4))
  const smKnee = new Smoother(num(p, "kneeDb", 0))
  const smMakeup = new Smoother(num(p, "makeupDb", 0))
  const smMix = new Smoother(clamp(num(p, "mix", 1), 0, 1))
  const fThr = sFr("thresholdDbfs"), fRatio = sFr("ratio"), fKnee = sFr("kneeDb")
  const fMakeup = sFr("makeupDb"), fMix = sFr("mix")
  // Init Heap smoother/statics from the JS smoothers + compressor design.
  {
    const sms = [smThr, smRatio, smKnee, smMakeup, smMix]
    core.syncSmoothersFrom(sms, SM_BASES)
    const cc = comp as unknown as { dk: number; atkC: number; relC: number }
    core.setStatics(cc.dk, cc.atkC, cc.relC)
    core.state[COMP_OFF.detDb] = -120
  }
  return {
    id: "stock.compressor", type: "stock.compressor", params: p, latency: 0,
    reset() {
      comp.reset()
      for (const sm of [smThr, smRatio, smKnee, smMakeup, smMix]) sm.snap(sm.tgt)
      if (core.active) {
        const c = comp as unknown as { dk: number; atkC: number; relC: number }
        const tgts = SM_BASES.map((b) => core.state[b + 1]!)
        core.reset()
        for (let kI = 0; kI < SM_BASES.length; kI++) { const b = SM_BASES[kI]!; core.state[b] = tgts[kI]!; core.state[b + 1] = tgts[kI]!; core.state[b + 2] = 0; core.state[b + 3] = 0 }
        core.setStatics(c.dk, c.atkC, c.relC)
      }
    },
    process(l, r, ctx = {}) {
      let dirty = !snapInit
      const vThr = num(p, "thresholdDbfs", -18), vRatio = num(p, "ratio", 4), vKnee = num(p, "kneeDb", 0)
      const vDet = num(p, "detectorHpHz", 0), vAtk = num(p, "attackMs", 10), vRel = num(p, "releaseMs", 120)
      if (snap[0] !== vThr || snap[1] !== vRatio || snap[2] !== vKnee || snap[3] !== vDet || snap[4] !== vAtk || snap[5] !== vRel) dirty = true
      snap[0] = vThr; snap[1] = vRatio; snap[2] = vKnee; snap[3] = vDet; snap[4] = vAtk; snap[5] = vRel
      if (dirty) {
        snapInit = true
        paramVersion++
        if (paramVersion !== appliedVersion) { appliedVersion = paramVersion; comp.refresh(p, sr) }
      }
      const vMakeup = num(p, "makeupDb", 0), vMix = clamp(num(p, "mix", 1), 0, 1)
      const key = ctx.sidechain?.[0] ?? l
      const keyR = ctx.sidechain?.[1] ?? r
      let keyPeak = -1, keyAt = 0 // loudest detector sample so far in this block: what the reduction answers to
      if (core.active) {
        // WASM mode: smoothers live in the Heap only (mode is fixed at build; reset snaps Heap-side).
        const c2 = comp as unknown as { dk: number; atkC: number; relC: number; env: number; dcl: number; dcr: number; gr: number; detDb: number; thr: number; ratio: number; knee: number }
        core.setStatics(c2.dk, c2.atkC, c2.relC)
        core.setTarget(COMP_OFF.smThr, vThr, fThr); core.setTarget(COMP_OFF.smRatio, vRatio, fRatio)
        core.setTarget(COMP_OFF.smKnee, vKnee, fKnee); core.setTarget(COMP_OFF.smMakeup, vMakeup, fMakeup)
        core.setTarget(COMP_OFF.smMix, vMix, fMix)
        const meter = ctx.meter
        const flin = meter ? 0 : core.fastLin()
        for (let o = 0; o < l.length; o += COMP_CH) {
          const n = Math.min(COMP_CH, l.length - o)
          core.run(l, r, key, keyR, o, n, flin)
          if (meter) for (let i = Math.max(o, meter.from); i < Math.min(o + n, meter.until); i++) {
            const red = core.red[i - o]!
            meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, red)
            meter.values.detectorDb = Math.max(meter.values.detectorDb ?? -Infinity, core.det[i - o]!)
            const rd = meter.reduction
            if (rd) {
              const a = Math.max(Math.abs(key[i]!), Math.abs(keyR[i]!))
              if (a > keyPeak) { keyPeak = a; keyAt = i }
              if (red > 0) rd(red, i, keyAt)
            }
          }
        }
        const st = core.state
        c2.env = st[COMP_OFF.env]!; c2.dcl = st[COMP_OFF.dcl]!; c2.dcr = st[COMP_OFF.dcr]!
        c2.gr = st[COMP_OFF.gr]!; c2.detDb = st[COMP_OFF.detDb]!
        return
      }
      smThr.setTarget(vThr, fThr); smRatio.setTarget(vRatio, fRatio); smKnee.setTarget(vKnee, fKnee)
      smMakeup.setTarget(vMakeup, fMakeup)
      smMix.setTarget(vMix, fMix)
      for (let i = 0; i < l.length; i++) {
        comp.applyGainParams(smThr.next(), smRatio.next(), smKnee.next())
        const makeup = db(smMakeup.next())
        const mix = smMix.next()
        const red = comp.step(key[i], keyR[i])
        const meter = ctx.meter
        if (meter && i >= meter.from && i < meter.until) {
          meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, red)
          meter.values.detectorDb = Math.max(meter.values.detectorDb ?? -Infinity, comp.detDb)
          const rd = meter.reduction
          if (rd) {
            const a = Math.max(Math.abs(key[i]!), Math.abs(keyR[i]!))
            if (a > keyPeak) { keyPeak = a; keyAt = i }
            if (red > 0) rd(red, i, keyAt)
          }
        }
        const g = db(-red) * makeup
        l[i] += (l[i] * g - l[i]) * mix
        r[i] += (r[i] * g - r[i]) * mix
      }
      comp.flushDenormals()
    },
    telemetry: () => ({ gainReductionDb: comp.gr, detectorDb: comp.detDb }),
    dispose: () => core.dispose(),
  }
}

const delayDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const MAXF = 10 * sr // allocation bound: echoes longer than 10 s clamp
  const framesForMs = (ms: number): number => clamp(Math.round((ms * sr) / 1000), 1, MAXF)
  const msOf = (t: unknown, bpm: number): number =>
    typeof t === "string" ? divisionMs(t, bpm) : typeof t === "number" ? t : 250
  const hintMs = options.maxDelayMs
  // The planner resolves divisions at the song tempo. A second calculation
  // at 120 BPM could allocate more than the approved capacity at faster tempos.
  const maxFrames = typeof hintMs === "number" && Number.isFinite(hintMs) && hintMs > 0
    ? framesForMs(hintMs)
    : framesForMs(msOf(p.time, 120))
  let bufL = new Float32Array(maxFrames + 1)
  let bufR = new Float32Array(maxFrames + 1)
  let wp = 0
  let echoMs = num(p, "time", 250)
  let started = false
  let currentDelay = 0 // assigned from actual tempo on first process
  let filtKey = ""
  const smoothCoef = 1 - Math.exp(-1 / (0.005 * sr)) // 5 ms glide
  const hp = [new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)]
  const lp = [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]
  const grow = (needFrames: number): void => {
    const cap = bufL.length
    const newCap = Math.min(MAXF + 1, Math.max(needFrames + 1, cap * 2))
    const nl = new Float32Array(newCap)
    const nr = new Float32Array(newCap)
    for (let d = 1; d <= cap; d++) {
      const old = (wp - d + cap) % cap
      nl[cap - d] = bufL[old]
      nr[cap - d] = bufR[old]
    }
    bufL = nl; bufR = nr; wp = cap
  }
  // A fixed mid signal starts on the left. A gain derived from moving
  // correlation would modulate the repeats when L and R have different pitches.
  const pingInput = (x: number, y: number) => (x + y) * .5
  return {
    id: "stock.delay", type: "stock.delay", params: p, latency: 0, // echo is musical, not latency
    reset() {
      bufL.fill(0); bufR.fill(0); wp = 0; started = false; currentDelay = 0; filtKey = ""
      hp[0].reset(); hp[1].reset(); lp[0].reset(); lp[1].reset()
    },
    process(l, r, ctx = {}) {
      const ms = msOf(p.time, ctx.bpm ?? 120)
      echoMs = ms
      const target = framesForMs(ms)
      if (target > bufL.length - 1) grow(target)
      if (!started) { currentDelay = target; started = true }
      const cap = bufL.length
      const fk = `${num(p, "hpHz", 20)}|${num(p, "lpHz", 20000)}`
      if (fk !== filtKey) {
        filtKey = fk
        hp[0].set("hp", num(p, "hpHz", 20), 0.707, 0, sr)
        hp[1].set("hp", num(p, "hpHz", 20), 0.707, 0, sr)
        lp[0].set("lp", num(p, "lpHz", 20000), 0.707, 0, sr)
        lp[1].set("lp", num(p, "lpHz", 20000), 0.707, 0, sr)
      }
      const feedback = clamp(num(p, "feedback", 0.3), 0, 0.95)
      const pingpong = bool(p, "pingPong", false)
      const mix = clamp(num(p, "mix", 1), 0, 1)
      if (currentDelay === target) {
        let q = wp - target
        if (q < 0) q += cap
        for (let i = 0; i < l.length; i++) {
          const dl = lp[0].run(hp[0].run(bufL[q]))
          const dr = lp[1].run(hp[1].run(bufR[q]))
          const x = l[i]!; const y = r[i]!
          if (pingpong) {
            bufL[wp] = pingInput(x, y) + feedback * dr
            bufR[wp] = feedback * dl
          } else {
            bufL[wp] = x + feedback * dl
            bufR[wp] = y + feedback * dr
          }
          l[i] = x * (1 - mix) + mix * dl // wet-only at mix 1: no dry duplication on returns
          r[i] = y * (1 - mix) + mix * dr
          if (++q >= cap) q = 0
          if (++wp >= cap) wp = 0
        }
        for (const f of [...hp, ...lp]) f.flushDenormals()
        return
      }
      for (let i = 0; i < l.length; i++) {
        currentDelay += (target - currentDelay) * smoothCoef
        if (Math.abs(target - currentDelay) < 1e-4) currentDelay = target
        const d = currentDelay
        const whole = Math.floor(d)
        const frac = d - whole
        let i0 = wp - whole
        if (i0 < 0) i0 += cap
        let dlRaw = bufL[i0]!
        let drRaw = bufR[i0]!
        if (frac > 0) {
          let i1 = i0 - 1
          if (i1 < 0) i1 += cap
          dlRaw += (bufL[i1]! - dlRaw) * frac
          drRaw += (bufR[i1]! - drRaw) * frac
        }
        const dl = lp[0].run(hp[0].run(dlRaw))
        const dr = lp[1].run(hp[1].run(drRaw))
        const x = l[i]!; const y = r[i]!
        if (pingpong) {
          bufL[wp] = pingInput(x, y) + feedback * dr
          bufR[wp] = feedback * dl
        } else {
          bufL[wp] = x + feedback * dl
          bufR[wp] = y + feedback * dr
        }
        l[i] = x * (1 - mix) + mix * dl
        r[i] = y * (1 - mix) + mix * dr
        if (++wp >= cap) wp = 0
      }
      for (const f of [...hp, ...lp]) f.flushDenormals()
    },
    telemetry: () => ({ echoMs }),
  }
}

// FDN reverb v2: 8x8 orthonormal Hadamard feedback matrix over mutually prime, roomSize-scaled delay
// lines. Each line is read through a slowly sinusoid-modulated tap (chorus-free: depth is a fraction of a
// millisecond) and damped by an in-loop one-pole whose DC gain sets the exact RT60. A stereo
// early-reflection tap bank (damped + DC-blocked) is summed with the late field.
const FDN_MS = [31.7, 37.3, 41.9, 47.3, 53.9, 61.1, 67.7, 73.9] // base line lengths at roomSize 1, "room"
const ER_MS_L = [3.7, 8.9, 13.3, 19.1, 24.7, 31.3, 38.9, 47.9]
const ER_MS_R = [5.3, 10.7, 15.9, 21.7, 28.1, 35.3, 43.1, 52.7]
const ER_GAIN = [0.9, -0.8, 0.7, 0.62, -0.55, 0.48, -0.42, -0.36]
const FDN_SIZE = (sr: number): number => Math.ceil(0.16 * sr) + 16 // 2x room * 73.9 ms + bump + 5 ms mod
const REV_RING = (sr: number): number => Math.round(0.62 * sr) + 4 // 500 ms pre-delay + 2x room ER
/** Heap bytes for one stock.reverb instance (bounce memory estimate). */
export const reverbAllocationBytes = (sr: number): number => 8 * FDN_SIZE(sr) * 8 + 2 * REV_RING(sr) * 4 + 4 * FDN_CH * 8 * 2 + 65536 // + FDN/ER scratch + wasm page rounding

const nextPrime = (n: number, used: Set<number>): number => {
  for (let c = Math.max(3, Math.round(n)); ; c++) {
    if (used.has(c)) continue
    let ok = true
    for (let d = 2; d * d <= c; d++) if (c % d === 0) { ok = false; break }
    if (ok) { used.add(c); return c }
  }
}

const FDN_CH = 512 // frames per FDN kernel call (scratch is fixed-size)
/** 8-line FDN late field: delay lines, damping state and per-block I/O live in one Heap (wasm or reference TS). */
class FdnCore {
  readonly heap: Heap
  private readonly lines: Float64Array[]
  private readonly state: Float64Array
  readonly phase: Float64Array; readonly lp: Float64Array; readonly lenF: Float64Array; readonly gain: Float64Array
  readonly mid: Float64Array; readonly side: Float64Array; readonly outL: Float64Array; readonly outR: Float64Array
  private readonly d = new Float64Array(8)
  private readonly N: number
  constructor(N: number, mode?: KernelMode) {
    this.N = N
    const lay = new Layout()
    const oLines = lay.reserve(8 * N * 8), oState = lay.reserve(FDN_STATE_BYTES), oIo = lay.reserve(4 * FDN_CH * 8)
    this.heap = new Heap(lay, mode)
    this.lines = Array.from({ length: 8 }, (_, k) => this.heap.f64(oLines + k * N * 8, N))
    this.state = this.heap.f64(oState, 32)
    this.phase = this.state.subarray(FDN_PHASE / 8, FDN_PHASE / 8 + 8); this.lp = this.state.subarray(FDN_LP / 8, FDN_LP / 8 + 8)
    this.lenF = this.state.subarray(FDN_LEN / 8, FDN_LEN / 8 + 8); this.gain = this.state.subarray(FDN_GAIN / 8, FDN_GAIN / 8 + 8)
    for (let k = 0; k < 8; k++) this.phase[k] = k / 8
    const io = (i: number): Float64Array => this.heap.f64(oIo + i * FDN_CH * 8, FDN_CH)
    this.mid = io(0); this.side = io(1); this.outL = io(2); this.outR = io(3)
    this.lineBase = ptr(this.lines[0]!)
  }
  private readonly lineBase: number
  reset(): void {
    for (const line of this.lines) line.fill(0)
    this.lp.fill(0); this.d.fill(0)
    for (let k = 0; k < 8; k++) this.phase[k] = k / 8
    this.mid.fill(0); this.side.fill(0); this.outL.fill(0); this.outR.fill(0)
  }
  dispose(): void { this.heap.dispose() }
  /** TS-reference block-end flush matching the WASM kernel's. */
  private flushDenormals(): void {
    for (let j = 0; j < 8; j++) {
      this.lp[j] = flush(this.lp[j]!)
      const line = this.lines[j]!
      for (let i = 0; i < line.length; i++) line[i] = flush(line[i]!)
    }
  }
  /** Run n <= FDN_CH samples from write position wp; returns the new write position. */
  run(n: number, wp: number, damp: number, modInc: number, modDepth: number): number {
    const k = this.heap.k
    if (k) return k.fdn(this.lineBase, ptr(this.state), ptr(this.mid), ptr(this.side), ptr(this.outL), ptr(this.outR), n, wp, this.N, damp, modInc, modDepth)
    // pure-TS reference (the original per-sample loop)
    const { N, lines, phase, lp, lenF, gain, d } = this
    for (let i = 0; i < n; i++) {
      const mid = this.mid[i]!, side = this.side[i]!
      let wL = 0, wR = 0
      for (let j = 0; j < 8; j++) {
        phase[j] = (phase[j]! + modInc * (0.83 + 0.093 * j)) % 1
        let rd = wp - (lenF[j]! + modDepth * Math.sin(2 * Math.PI * phase[j]!))
        if (rd < 0) rd += N
        const i0 = Math.floor(rd); const fr = rd - i0
        const buf = lines[j]!
        // Catmull-Rom cubic: far less in-loop HF loss than linear, so RT60 stays on target while modulated
        const ym = buf[i0 === 0 ? N - 1 : i0 - 1]!; const y0 = buf[i0]!
        const y1 = buf[i0 + 1 >= N ? i0 + 1 - N : i0 + 1]!; const y2 = buf[i0 + 2 >= N ? i0 + 2 - N : i0 + 2]!
        const sm = y0 + fr * (0.5 * (y1 - ym) + fr * (ym - 2.5 * y0 + 2 * y1 - 0.5 * y2 + fr * (0.5 * (y2 - ym) + 1.5 * (y0 - y1))))
        wL += FDN_OUT_L[j]! * sm; wR += FDN_OUT_R[j]! * sm
        lp[j] += damp * (sm - lp[j]!)
        d[j] = gain[j]! * lp[j]!
      }
      // fast Walsh-Hadamard, orthonormal (1/sqrt 8)
      for (let h = 1; h < 8; h <<= 1)
        for (let a = 0; a < 8; a += h << 1)
          for (let b = a; b < a + h; b++) { const x0 = d[b]!, x1 = d[b + h]!; d[b] = x0 + x1; d[b + h] = x0 - x1 }
      for (let j = 0; j < 8; j++) lines[j]![wp] = d[j]! * 0.35355339 + 0.5 * (mid * FDN_IN_M[j]! + side * FDN_IN_S[j]!)
      wp = wp + 1 >= N ? 0 : wp + 1
      this.outL[i] = wL; this.outR[i] = wR
    }
    this.flushDenormals()
    return wp
  }
}

const reverbDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const N = FDN_SIZE(sr)
  const core = new FdnCore(N, options.kernels)
  const { phase: _phase, lp: _lp, lenF, gain, mid: midBuf, side: sideBuf, outL, outR } = core
  void _phase; void _lp
  const erDL = new Float64Array(FDN_CH), erDR = new Float64Array(FDN_CH)
  let wp = 0
  const cut = [new Biq("hp", 200, 0.707, 0, sr), new Biq("hp", 200, 0.707, 0, sr)]
  const hiCut = [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]
  let hiCutHz = -1
  const R = REV_RING(sr)
  const ringL = new Float32Array(R); const ringR = new Float32Array(R)
  let rp = 0
  const erLp = [0, 0]; const dcX = [0, 0]; const dcY = [0, 0]
  const erTapL = new Int32Array(8); const erTapR = new Int32Array(8)
  let revKey = ""; let erKey = ""; let wetNorm = 1
  const sFr = smoothFramesFor("stock.reverb", options, sr)
  // Smoothed per-sample (initial values snapped at build).
  const smMix = new Smoother(clamp(num(p, "mix", 1), 0, 1))
  const smWidth = new Smoother(clamp(num(p, "width", 1), 0, 2))
  const smErMix = new Smoother(clamp(num(p, "erMix", 0.3), 0, 1))
  const smDampDb = new Smoother(clamp(num(p, "dampingDb", 6), 0, 24))
  const fMix = sFr("mix"), fWidth = sFr("width"), fErMix = sFr("erMix"), fDamp = sFr("dampingDb"), fHiCut = sFr("highCutHz")
  const dampOf = (dampingDb: number): number => {
    const fc = clamp(20000 * 10 ** (-dampingDb / 20), 200, 20000)
    return dampingDb <= 0 ? 1 : clamp(1 - Math.exp((-2 * Math.PI * fc) / sr), 0.001, 1)
  }
  // Static engagement settles at t=0; live 20000 -> target automation ramps below.
  { const initHiCut = clamp(num(p, "highCutHz", 20000), 1000, 20000)
    if (initHiCut < 20000) { hiCutHz = initHiCut; hiCut[0].set("lp", initHiCut, 0.707, 0, sr); hiCut[1].set("lp", initHiCut, 0.707, 0, sr) } }
  return {
    id: "stock.reverb", type: "stock.reverb", params: p, latency: 0, // pre-delay and tail are musical
    reset() {
      core.reset(); wp = 0
      erDL.fill(0); erDR.fill(0)
      ringL.fill(0); ringR.fill(0); rp = 0
      erLp.fill(0); dcX.fill(0); dcY.fill(0)
      cut[0].reset(); cut[1].reset(); hiCut[0].reset(); hiCut[1].reset()
      for (const sm of [smMix, smWidth, smErMix, smDampDb]) sm.snap(sm.tgt)
    },
    process(l, r) {
      const decay = clamp(num(p, "decayS", 1.5), 0.05, 30)
      const dampingDb = clamp(num(p, "dampingDb", 6), 0, 24)
      const lowCut = clamp(num(p, "lowCutHz", 200), 20, 2000)
      // highCutHz: wet-only low-pass. dampingDb darkens the tail over successive
      // feedback passes, so the first ~0.3 s stays bright; this tames that onset too.
      const highCut = clamp(num(p, "highCutHz", 20000), 1000, 20000)
      // Never engaged (20000 throughout) = skipped, bit-identical to before. Once
      // engaged the filter stays in the path, even at 20000: switching between
      // filtered and raw output, or resuming stale state, would click.
      const trackHiCut = highCut < 20000 || hiCutHz !== -1
      if (trackHiCut && highCut !== hiCutHz) {
        // Live engagement from 20000 ramps over fHiCut (build-time init snaps above).
        hiCutHz = highCut
        hiCut[0].setSmoothed("lp", highCut, 0.707, 0, sr, fHiCut)
        hiCut[1].setSmoothed("lp", highCut, 0.707, 0, sr, fHiCut)
      }
      smMix.setTarget(clamp(num(p, "mix", 1), 0, 1), fMix)
      smWidth.setTarget(clamp(num(p, "width", 1), 0, 2), fWidth)
      smErMix.setTarget(clamp(num(p, "erMix", 0.3), 0, 1), fErMix)
      smDampDb.setTarget(dampingDb, fDamp)
      const plate = str(p, "algorithm", "room") === "plate"
      const room = clamp(num(p, "roomSize", 1), 0.5, 2)
      const modInc = clamp(num(p, "modRateHz", 0.6), 0.05, 5) / sr
      const modDepth = (clamp(num(p, "modDepthMs", 0.4), 0, 5) * sr) / 1000
      const pre = clamp(Math.round((num(p, "preDelayMs", 20) * sr) / 1000), 0, Math.round(0.5 * sr))
      // damp is excluded from the structural key: it no longer rebuilds lines (applied per-sample below).
      const key = `${decay}|${lowCut}|${plate ? 1 : 0}|${room}`
      if (key !== revKey) {
        revKey = key
        const used = new Set<number>()
        let g2 = 0; let gRef = 0
        for (let k = 0; k < 8; k++) {
          lenF[k] = nextPrime((FDN_MS[k]! * sr * room * (plate ? 0.75 : 1)) / 1000, used)
          gain[k] = 10 ** ((-3 * (lenF[k]! / sr)) / decay)
          g2 += 1 - gain[k]! ** 2; gRef += 1 - (10 ** ((-3 * (lenF[k]! / sr)) / 1.5)) ** 2
        }
        wetNorm = Math.sqrt(g2 / gRef) // steady-state loudness matches the 1.5 s default at any decay
        cut[0].set("hp", lowCut, 0.707, 0, sr)
        cut[1].set("hp", lowCut, 0.707, 0, sr)
      }
      const ekey = `${room}|${sr}`
      if (ekey !== erKey) {
        erKey = ekey
        for (let j = 0; j < 8; j++) {
          erTapL[j] = Math.round((ER_MS_L[j]! * sr * room) / 1000)
          erTapR[j] = Math.round((ER_MS_R[j]! * sr * room) / 1000)
        }
      }
      for (let o = 0; o < l.length;) {
        // While damping ramps, 1-sample chunks keep damp per-sample (split-invariant).
        const n = smDampDb.active ? 1 : Math.min(FDN_CH, l.length - o)
        let damp = dampOf(smDampDb.cur)
        // pass 1: pre-delayed input -> mid/side, early reflections (damped + DC-blocked)
        for (let i = 0; i < n; i++) {
          damp = dampOf(smDampDb.next())
          ringL[rp] = l[o + i]!; ringR[rp] = r[o + i]!
          const at = (back: number): number => { const q = rp - back; return q < 0 ? q + R : q }
          const xL = ringL[at(pre)]!; const xR = ringR[at(pre)]!
          let eL = 0; let eR = 0
          for (let j = 0; j < 8; j++) {
            eL += ER_GAIN[j]! * ringL[at(pre + erTapL[j]!)]!
            eR += ER_GAIN[j]! * ringR[at(pre + erTapR[j]!)]!
          }
          rp = rp + 1 >= R ? 0 : rp + 1
          erLp[0] += damp * (eL * 0.35 - erLp[0]!); erLp[1] += damp * (eR * 0.35 - erLp[1]!)
          const dL = erLp[0]! - dcX[0]! + 0.995 * dcY[0]!; dcX[0] = erLp[0]!; dcY[0] = dL
          const dR = erLp[1]! - dcX[1]! + 0.995 * dcY[1]!; dcX[1] = erLp[1]!; dcY[1] = dR
          erDL[i] = dL; erDR[i] = dR
          midBuf[i] = (xL + xR) * 0.5; sideBuf[i] = (xL - xR) * 0.5
        }
        // pass 2: late field (modulated reads, damped feedback, orthonormal Hadamard mix, stereo injection)
        wp = core.run(n, wp, damp, modInc, modDepth)
        // pass 3: early/late blend, low cut, width, dry/wet
        for (let i = 0; i < n; i++) {
          const dryL = l[o + i]!; const dryR = r[o + i]!
          const erMix = smErMix.next()
          const width = smWidth.next()
          const mix = smMix.next()
          // Decay normalization belongs to the late field alone.
          let wL = cut[0].run(outL[i]! * 0.7071 * wetNorm + erMix * erDL[i]!)
          let wR = cut[1].run(outR[i]! * 0.7071 * wetNorm + erMix * erDR[i]!)
          if (trackHiCut) { wL = hiCut[0].run(wL); wR = hiCut[1].run(wR) }
          // Small cross-mix keeps the L/R wet pair partially correlated for mono input.
          const blend = 0.18
          const bL = wL * (1 - blend) + wR * blend
          const bR = wR * (1 - blend) + wL * blend
          const m = (bL + bR) / 2
          const sd = ((bL - bR) / 2) * width
          l[o + i] = dryL * (1 - mix) + mix * (m + sd)
          r[o + i] = dryR * (1 - mix) + mix * (m - sd)
        }
        o += n
      }
      for (const f of [cut[0], cut[1], hiCut[0], hiCut[1]]) f.flushDenormals()
      for (let c = 0; c < 2; c++) {
        erLp[c] = flush(erLp[c]!); dcX[c] = flush(dcX[c]!); dcY[c] = flush(dcY[c]!)
      }
    },
    telemetry: () => ({ tailMs: num(p, "preDelayMs", 20) + num(p, "decayS", 1.5) * 1000 }),
    dispose: () => core.dispose(),
  }
}

// Linear-phase half-band FIR (Kaiser, odd taps + 0.5 centre, unity DC gain) shared by every 2x stage.
const HB_M = SAT_HALFBAND_M
const HB_C = ((): Float64Array => {
  const i0 = (x: number): number => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (x / (2 * k)) ** 2; s += t } return s }
  const beta = 7
  const c = new Float64Array(HB_M / 2)
  let sum = 0
  for (let j = 0; j < c.length; j++) {
    const n = 2 * j + 1
    c[j] = ((n % 4 === 1 ? 1 : -1) / (Math.PI * n)) * (i0(beta * Math.sqrt(1 - (n / HB_M) ** 2)) / i0(beta))
    sum += c[j]!
  }
  for (let j = 0; j < c.length; j++) c[j] *= 0.25 / sum // 0.5 + 2*sum(c) = 1
  return c
})()
/** 1 sample in -> 2 out (gain 2 folded in); delay HB_M/2 input samples. */
class HbUp {
  private h = new Float64Array(64); private w = 0
  reset(): void { this.h.fill(0); this.w = 0 }
  flushDenormals(): void { for (let i = 0; i < this.h.length; i++) this.h[i] = flush(this.h[i]!) }
  push(x: number, out: Float64Array, o: number): void {
    this.w = (this.w + 1) & 63; this.h[this.w] = x
    // Inlined ring reads (no per-push closure): same tap order => bit-identical output.
    const h = this.h, w = this.w, half = HB_M / 2
    let acc = 0
    for (let j = 0; j < half; j++) acc += HB_C[j]! * (h[(w - half - j) & 63]! + h[(w - half + j + 1) & 63]!)
    out[o] = h[(w - half) & 63]!; out[o + 1] = 2 * acc
  }
}
/** 2 samples in (time order) -> 1 out; delay HB_M input samples. */
class HbDown {
  private h = new Float64Array(128); private w = 0
  reset(): void { this.h.fill(0); this.w = 0 }
  flushDenormals(): void { for (let i = 0; i < this.h.length; i++) this.h[i] = flush(this.h[i]!) }
  push(a: number, b: number): number {
    this.w = (this.w + 1) & 127; this.h[this.w] = a
    this.w = (this.w + 1) & 127; this.h[this.w] = b
    const h = this.h, w = this.w
    let acc = 0
    for (let j = 0; j < HB_M / 2; j++) acc += HB_C[j]! * (h[(w - HB_M - 2 - 2 * j) & 127]! + h[(w - HB_M + 2 * j) & 127]!)
    return 0.5 * h[(w - HB_M - 1) & 127]! + acc
  }
}

const SAT_CURVES: Record<string, (x: number) => number> = {
  soft: Math.tanh,
  hard: (x) => clamp(x, -1, 1),
  hardClip: (x) => clamp(x, -1, 1),
  softClip: (x) => { const c = clamp(x, -1.5, 1.5); return c - (4 / 27) * c * c * c }, // cubic, flat at +-1.5
  tape: (x) => (2 / Math.PI) * Math.atan((Math.PI / 2) * x),
  tube: (x) => Math.tanh(x + 0.25) - Math.tanh(0.25), // asymmetric: even harmonics + DC (blocked below)
}

const satDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const sFr = smoothFramesFor("stock.saturation", options, sr)
  const latency = satLatencyFrames(satOversample(p.oversample)) // fixed at build; mismatch only if automated across factors
  const dcR = 1 - (2 * Math.PI * 20) / sr
  const tone = [0, 0]; const dcx = [0, 0]; const dcy = [0, 0]
  const dry: Float64Array[] = [new Float64Array(64), new Float64Array(64)]
  const wet: Float64Array[] = [new Float64Array(64), new Float64Array(64)]
  let w = 0
  const up2 = [new HbUp(), new HbUp()], dn2 = [new HbDown(), new HbDown()]
  const upA = [new HbUp(), new HbUp()], upB = [new HbUp(), new HbUp()]
  const dnA = [new HbDown(), new HbDown()], dnB = [new HbDown(), new HbDown()]
  const a = new Float64Array(2), b = new Float64Array(2)
  // Smoothed per-sample (initial values snapped at build).
  const smDrive = new Smoother(clamp(num(p, "driveDb", 6), -12, 24))
  const smOut = new Smoother(num(p, "outputDb", 0))
  const smMix = new Smoother(clamp(num(p, "mix", 1), 0, 1))
  const smToneHz = new Smoother(Math.log2(clamp(num(p, "toneHz", 5000), 100, sr * 0.49)))
  const fDrive = sFr("driveDb"), fOut = sFr("outputDb"), fMix = sFr("mix"), fTone = sFr("toneHz")
  let normCacheKey = NaN
  let normCache = 1
  let normCurve: ((x: number) => number) | undefined
  return {
    id: "stock.saturation", type: "stock.saturation", params: p, latency,
    reset() {
      tone.fill(0); dcx.fill(0); dcy.fill(0); w = 0
      for (const b of dry) b.fill(0)
      for (const b of wet) b.fill(0)
      for (const list of [up2, dn2, upA, upB, dnA, dnB]) for (const h of list) h.reset()
      for (const sm of [smDrive, smOut, smMix, smToneHz]) sm.snap(sm.tgt)
      normCacheKey = NaN
    },
    process(l, r) {
      smDrive.setTarget(clamp(num(p, "driveDb", 6), -12, 24), fDrive)
      smOut.setTarget(num(p, "outputDb", 0), fOut)
      smMix.setTarget(clamp(num(p, "mix", 1), 0, 1), fMix)
      smToneHz.setTarget(Math.log2(clamp(num(p, "toneHz", 5000), 100, sr * 0.49)), fTone)
      const os = satOversample(p.oversample)
      const extra = Math.max(0, latency - satLatencyFrames(os))
      const toneG = 0.4 // fixed-amount tilt; the schema has no tone amount
      const curve = SAT_CURVES[str(p, "mode", "soft")] ?? SAT_CURVES.soft!
      const chans = [l, r]
      for (let i = 0; i < l.length; i++) {
        w = (w + 1) & 63
        const driveDb = smDrive.next()
        const drive = db(driveDb)
        const outG = db(smOut.next())
        const mix = smMix.next()
        const tk = 1 - Math.exp((-2 * Math.PI * 2 ** smToneHz.next()) / sr)
        if (driveDb !== normCacheKey || curve !== normCurve) {
          const dl = Math.min(drive, 4)
          normCache = Math.max(Math.abs(curve(dl)), Math.abs(curve(-dl))) || 1 // auto output compensation
          normCacheKey = driveDb; normCurve = curve
        }
        const norm = normCache
        for (let c = 0; c < 2; c++) {
          const x = chans[c]![i]!
          dry[c]![w] = x
          let s: number
          if (os === 1) s = curve(x * drive) / norm
          else if (os === 2) {
            up2[c]!.push(x, a, 0)
            s = dn2[c]!.push(curve(a[0]! * drive) / norm, curve(a[1]! * drive) / norm)
          } else {
            upA[c]!.push(x, a, 0)
            upB[c]!.push(a[0]!, b, 0); const z0 = dnB[c]!.push(curve(b[0]! * drive) / norm, curve(b[1]! * drive) / norm)
            upB[c]!.push(a[1]!, b, 0); const z1 = dnB[c]!.push(curve(b[0]! * drive) / norm, curve(b[1]! * drive) / norm)
            s = dnA[c]!.push(z0, z1)
          }
          // DC blocker: asymmetric curves (tube) must not leave a rail
          const y = s - dcx[c]! + dcR * dcy[c]!; dcx[c] = s; dcy[c] = y
          tone[c] += tk * (y - tone[c]!)
          wet[c]![w] = y + toneG * (y - tone[c]!)
          const wv = wet[c]![(w - extra) & 63]!
          const dv = dry[c]![(w - latency) & 63]!
          chans[c]![i] = (dv + (wv - dv) * mix) * outG
        }
      }
    },
    telemetry: () => ({
      driveDb: num(p, "driveDb", 6),
      mode: str(p, "mode", "soft") === "hard" ? 1 : 0,
      oversample: satOversample(p.oversample),
      latencyFrames: latency,
    }),
  }
}

const LIM_CH = 512
const limiterDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const maxLook = Math.round((10 * sr) / 1000) // schema bound: lookaheadMs <= 10
  const half = TRUE_PEAK_BEHIND // 16 samples behind, 15 ahead
  const size = maxLook + 2 * TRUE_PEAK_TAPS + 16
  const ringL = new Float32Array(size)
  const ringR = new Float32Array(size)
  const dqIdx: number[] = []
  const dqVal: number[] = []
  let dqHead = 0
  let nAbs = 0
  let gEnv = 1
  let gr = 0 // last block peak reduction, positive dB
  let grPeak = 0 // device lifetime peak reduction, positive dB
  let trigC = -1 // absolute input index of the meter centre that last pulled the envelope down
  // WASM core: ring + polyphase kernels + deque + gain envelope in one Heap (TS reference above otherwise).
  const ll = limLayout(size)
  const lay = new Layout()
  const oSt = lay.reserve(ll.bytes)
  const oDqI = lay.reserve(LIM_DQ_CAP * 4)
  const oDqV = lay.reserve(LIM_DQ_CAP * 8)
  const oIo = lay.reserve(4 * LIM_CH * 8)
  const oScr = lay.reserve(LIM_CH * 8 + LIM_CH * 4)
  const limHeap = new Heap(lay, options.kernels)
  const limSt = limHeap.f64(oSt, ll.bytes / 8)
  const limDqI = limHeap.u32(oDqI, LIM_DQ_CAP)
  const limDqV = limHeap.f64(oDqV, LIM_DQ_CAP)
  const limL = limHeap.f64(oIo, LIM_CH); const limR = limHeap.f64(oIo + LIM_CH * 8, LIM_CH)
  const limRed = limHeap.f64(oScr, LIM_CH); const limTrig = limHeap.u32(oScr + LIM_CH * 8, LIM_CH)
  // NOTE: red f64[LIM_CH] follows io in oScr; trig i32 after. (offsets below use these views directly.)
  limSt[ll.gb] = TRUE_PEAK_GAIN_BOUND
  {
    const cp = (dst: number, src: Float64Array): void => { for (let j = 0; j < 32; j++) limSt[dst + j] = src[j]! }
    cp(ll.k1, TRUE_PEAK_PHASES[1]!); cp(ll.k2, TRUE_PEAK_PHASES[2]!); cp(ll.k3, TRUE_PEAK_PHASES[3]!)
  }
  limSt[ll.st + 0] = 1 // gEnv
  limSt[ll.st + 2] = -1 // trigC
  const sampleAt = (ring: Float32Array, idx: number): number => {
    if (idx < 0) return 0
    let q = idx % size
    if (q < 0) q += size
    return ring[q]!
  }
  // Interpolated true-peak magnitude at integer meter centre i, using the exact
  // polyphase kernels shared with perception's true-peak meter. Windows whose
  // sample peak cannot reach `floor` after interpolation return their sample
  // peak (callers only act on peaks above the ceiling), which is exact there.
  const win = new Float64Array(TRUE_PEAK_TAPS)
  const centredPeak = (i: number, floor: number): number => {
    let pk = 0
    for (let ch = 0; ch < 2; ch++) {
      const ring = ch === 0 ? ringL : ringR
      let wmax = 0
      for (let j = 0; j < TRUE_PEAK_TAPS; j++) {
        const idx = i + j - half
        const v = idx < 0 ? 0 : ring[idx % size]!
        win[j] = v
        const a = v < 0 ? -v : v
        if (a > wmax) wmax = a
      }
      const centre = Math.abs(win[half]!)
      if (centre > pk) pk = centre
      if (wmax * TRUE_PEAK_GAIN_BOUND <= floor) { if (wmax > pk) pk = wmax; continue }
      for (let ph = 1; ph < TRUE_PEAK_PHASES.length; ph++) {
        const ker = TRUE_PEAK_PHASES[ph]!
        let sum = 0
        for (let j = 0; j < TRUE_PEAK_TAPS; j++) sum += win[j]! * ker[j]!
        const a = Math.abs(sum)
        if (a > pk) pk = a
      }
    }
    return pk
  }
  const pushTarget = (idx: number, val: number): void => {
    while (dqVal.length > dqHead && dqVal[dqVal.length - 1]! >= val) { dqVal.pop(); dqIdx.pop() }
    dqIdx.push(idx); dqVal.push(val)
  }
  const trimDeque = (minIdx: number): void => {
    while (dqIdx.length > dqHead && dqIdx[dqHead]! < minIdx) dqHead++
    if (dqHead > 2048) { dqIdx.splice(0, dqHead); dqVal.splice(0, dqHead); dqHead = 0 }
  }
  return {
    id: "stock.limiter", type: "stock.limiter", params: p,
    reset() {
      ringL.fill(0); ringR.fill(0); dqIdx.length = 0; dqVal.length = 0
      dqHead = 0; nAbs = 0; gEnv = 1; gr = 0; grPeak = 0; trigC = -1
      if (limHeap.k) {
        const keepGb = limSt[ll.gb]!
        for (let j = 0; j < 32; j++) { } // kernels/gb preserved below via saved copies
        const k1 = limSt.slice(ll.k1, ll.k1 + 32), k2 = limSt.slice(ll.k2, ll.k2 + 32), k3 = limSt.slice(ll.k3, ll.k3 + 32)
        limSt.fill(0)
        limSt[ll.gb] = keepGb
        limSt.set(k1, ll.k1); limSt.set(k2, ll.k2); limSt.set(k3, ll.k3)
        limSt[ll.st] = 1; limSt[ll.st + 2] = -1
      }
    },
    get latency(): number { return Math.round((clamp(num(p, "lookaheadMs", 4), 0, 10) * sr) / 1000) },
    process(l, r, { meter } = {}) {
      const inG = db(num(p, "inputGainDb", 0))
      const look = clamp(Math.round((num(p, "lookaheadMs", 4) * sr) / 1000), 0, maxLook)
      // lookaheadMs 0 is a causal sample-peak limiter only (documented limit:
      // without future samples it cannot see inter-sample peaks). look >= 1 ms
      // (>= 48 frames at 48 kHz, more than the 31 the detector needs) sees the full true-peak support ahead.
      // 0.03 dB internal margin: per-sample gain application through the shared
      // 128-tap interpolator leaves ~0.01 dB worst-case residual on boundary steps
      // (measured across the full frequency/drive/lookahead sweep). Target the
      // margin so exported true peak stays at or below the requested ceiling.
      const ceiling = db(num(p, "ceilingDbtp", -1) - 0.03)
      const relC = coef(num(p, "releaseMs", 100), sr)
      // Detector centre m+16 needs input m+31 (128-tap support: 16 behind, 15
      // ahead); a lookahead of at least TRUE_PEAK_TAPS-1 frames observes the
      // full inter-sample support for every exported sample. The attack
      // coefficient converges over that lead so trimmed-window gain is settled.
      const lead = look - (TRUE_PEAK_TAPS - 1)
      const atkC = look === 0 || lead <= 0 ? 1 : 1 - Math.exp(-8 / lead)
      let blockGr = 0
      const base = nAbs
      if (limHeap.k) {
        const k = limHeap.k
        for (let o = 0; o < l.length; o += LIM_CH) {
          const n = Math.min(LIM_CH, l.length - o)
          limL.set(l.subarray(o, o + n)); limR.set(r.subarray(o, o + n))
          const chunkGr = k.lim(ptr(limSt), ptr(limL), ptr(limR), ptr(limDqI), ptr(limDqV), n, size, look, inG, ceiling, atkC, relC, ptr(limRed), ptr(limTrig))
          l.subarray(o, o + n).set(limL.subarray(0, n)); r.subarray(o, o + n).set(limR.subarray(0, n))
          // TS blockGr semantics: peak red over meter window-or-all, tracked per chunk.
          if (meter) {
            for (let i = Math.max(o, meter.from); i < Math.min(o + n, meter.until); i++) {
              const red = limRed[i - o]!
              if (red > blockGr) blockGr = red
              const rd = meter.reduction
              if (rd && red > 0) rd(red, i, limTrig[i - o]! - base)
            }
          } else if (chunkGr > blockGr) blockGr = chunkGr
        }
        nAbs = limSt[ll.st + 1]!
        gEnv = limSt[ll.st]!
        trigC = limSt[ll.st + 2]!
        gr = blockGr
        if (meter) meter.values.gainReductionDb = meter.values.peakGainReductionDb =
          Math.max(meter.values.gainReductionDb ?? 0, gr)
        if (blockGr > grPeak) grPeak = blockGr
        return
      }
      for (let i = 0; i < l.length; i++) {
        const xL = l[i]! * inG; const xR = r[i]! * inG
        const slot = nAbs % size
        ringL[slot] = xL; ringR[slot] = xR
        if (look > 0) {
          // Newly complete meter centre i = nAbs - 15 (samples i-16..i+15 known).
          const iNew = nAbs - (half - 1)
          if (iNew >= 0) {
            const pk = centredPeak(iNew, ceiling)
            const need = pk > ceiling ? ceiling / pk : 1
            pushTarget(iNew, need)
          }
          const m = nAbs - look
          // Constraints covering sample m are centres m-(half-1)..m+half;
          // the deque spans the known lookahead window and holds the min.
          trimDeque(m - (half - 1))
          const active = dqVal.length > dqHead ? dqVal[dqHead]! : 1
          if (active < gEnv) { gEnv += (active - gEnv) * atkC; trigC = dqIdx[dqHead]! }
          else if (active > gEnv) gEnv += (active - gEnv) * relC
          if (gEnv < 0) gEnv = 0
          if (gEnv > 1) gEnv = 1
          if (m >= 0) {
            l[i] = sampleAt(ringL, m) * gEnv
            r[i] = sampleAt(ringR, m) * gEnv
            const red = gEnv < 0.999999 ? Math.max(0, -20 * Math.log10(Math.max(gEnv, 1e-6))) : 0
            if (red > blockGr && (!meter || (i >= meter.from && i < meter.until))) blockGr = red
            const rd = meter?.reduction
            if (rd && red > 0 && i >= meter.from && i < meter.until) rd(red, i, trigC - base)
          } else {
            l[i] = 0; r[i] = 0
          }
        } else {
          // 0 ms: instantaneous sample-peak limiting (inter-sample peaks can
          // exceed the ceiling and are reported as a documented limitation).
          const pk = Math.max(Math.abs(xL), Math.abs(xR))
          const target = pk > ceiling ? ceiling / pk : 1
          if (target < gEnv) gEnv = target
          else if (target > gEnv) gEnv += (target - gEnv) * relC
          l[i] = xL * gEnv
          r[i] = xR * gEnv
          const red = gEnv < 0.999999 ? Math.max(0, -20 * Math.log10(Math.max(gEnv, 1e-6))) : 0
          if (red > blockGr && (!meter || (i >= meter.from && i < meter.until))) blockGr = red
          const rd = meter?.reduction
          if (rd && red > 0 && i >= meter.from && i < meter.until) rd(red, i, i)
        }
        nAbs++
      }
      gr = blockGr
      if (meter) meter.values.gainReductionDb = meter.values.peakGainReductionDb =
        Math.max(meter.values.gainReductionDb ?? 0, gr)
      if (blockGr > grPeak) grPeak = blockGr
    },
    telemetry: () => ({ gainReductionDb: gr, peakGainReductionDb: grPeak, ceilingDbtp: num(p, "ceilingDbtp", -1) }),
    dispose: () => limHeap.dispose(),
  }
}

interface SynthVoice extends Gesture, AllocatedVoice {
  start: number; age: number; life: number
  dur: number; amp: number; velNorm: number
  f0: number; fg: number; tau: number
  aF: number; dF: number; sus: number; rF: number
  fA: number; fD: number; fSus: number; fR: number
  ph1: Float64Array; ph2: Float64Array; phSub: number
  detune: Float64Array; panL: Float64Array; panR: Float64Array
  lfoPhase: number; lfoHold: number; lfoSeed: number
  filtL: Biq; filtR: Biq
  /** 2x half-band filter-drive state; allocated lazily per voice and kept for the voice's life (item 95). */
  hb?: { upL: HbUp; upR: HbUp; dnL: HbDown; dnR: HbDown; fade: number; warm: boolean }
  /** Recent pre-drive samples, kept while oversampling is enabled so a mid-note HB engagement can prime its FIR history. */
  hbHist?: { l: Float64Array; r: Float64Array; w: number; n: number }
  /** Velocity cutoff factor (velCutoff is per-voice constant): target = device cutoff x factor. */
  velFactor: number
  /** Last coefficients actually applied to the per-voice filters. */
  lastCut: number
  lastQ: number
  lastStage: string
  lastLp24: boolean
  /** Log-domain smoothers: log2(cutoffHz), log2(q). */
  cutSm: Smoother
  qSm: Smoother
  /** Note expression (P1): key addresses events; tune in semitones; gl/gr per-note pan gains. */
  key: number; tune: number; gl: number; gr: number; modPhase: number
  /** Per-note pressure (0..1, default 0) and brightness (0..1, default 0.5, DSL/CC74 centre). */
  pres: number; bright: number; presSm: Smoother; brightSm: Smoother
  /** LFO2 (free-running per voice, same law as LFO1). */
  lfo2Phase: number; lfo2Hold: number; lfo2Seed: number
  pend: { offset: number; expr: NoteExpressionKind; value: number }[]; pi: number
  // Second stage for lp24 only (cascaded 4-pole); idles when filterMode is not lp24.
  filt2L: Biq; filt2R: Biq
  /** Last emitted stereo contribution, folded into the device de-click tail on steal. */
  lastL: number; lastR: number; choking: boolean
}

/**
 * Analog ADSR curves: normalized exponential rise/fall over x in [0,1].
 * Rise charges fast then settles at 1; fall decays exponentially to 0. Both hit
 * their endpoints exactly, so segment joins stay click-free.
 */
const ENV_K = 4
const ENV_E4 = Math.exp(-ENV_K)
const envRise = (x: number): number =>
  x <= 0 ? 0 : x >= 1 ? 1 : (1 - Math.exp(-ENV_K * x)) / (1 - ENV_E4)
const envFall = (x: number): number =>
  x <= 0 ? 1 : x >= 1 ? 0 : (Math.exp(-ENV_K * x) - ENV_E4) / (1 - ENV_E4)

const synthHeld = (age: number, aF: number, dF: number, sus: number): number => {
  if (age < aF) return envRise(aF > 0 ? age / aF : 1)
  if (dF > 0 && age < aF + dF) return sus + (1 - sus) * envFall((age - aF) / dF)
  return sus
}

const synthEnvAt = (age: number, dur: number, aF: number, dF: number, sus: number, rF: number): number => {
  if (age < dur) return synthHeld(age, aF, dF, sus)
  const v = rF > 0 ? synthHeld(dur, aF, dF, sus) * envFall((age - dur) / rF) : 0
  return v < 1e-6 ? 0 : v // denormal/tail cutoff: exact silence past the release
}

/** Deterministic per-unison-voice phase offset from an integer seed (splitmix-style mix). */
const unisonPhaseOffset = (seed: number, u: number): number => {
  let h = (Math.imul((seed | 0) + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(u + 1, 0xc2b2ae35)) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  h = (h ^ (h >>> 16)) >>> 0
  return h / 4294967296
}

const synthEnv = (age: number, v: SynthVoice): number =>
  synthEnvAt(age, v.dur, v.aF, v.dF, v.sus, v.rF)

const polyBlep = (t: number, dt: number): number => {
  if (dt <= 0) return 0
  if (t < dt) { const x = t / dt; return x + x - x * x - 1 }
  if (t > 1 - dt) { const x = (t - 1) / dt; return x * x + x + x + 1 }
  return 0
}

const osc = (wave: string, ph: number, dt: number, pw: number): number => {
  switch (wave) {
    case "sine": return Math.sin(2 * Math.PI * ph)
    case "square": {
      let y = ph < 0.5 ? 1 : -1
      y += polyBlep(ph, dt)
      const p2 = ph + 0.5 >= 1 ? ph - 0.5 : ph + 0.5
      y -= polyBlep(p2, dt)
      return y
    }
    case "pulse": {
      const w = clamp(pw, 0.05, 0.95)
      let y = ph < w ? 1 : -1
      y += polyBlep(ph, dt)
      const p2 = ph + (1 - w)
      y -= polyBlep(p2 >= 1 ? p2 - 1 : p2, dt)
      return y
    }
    case "triangle": return 1 - 4 * Math.abs(Math.round(ph) - ph)
    default: return 2 * ph - 1 - polyBlep(ph, dt) // saw
  }
}

const lfoValue = (shape: string, ph: number, hold: number): number => {
  switch (shape) {
    case "tri": return 1 - 4 * Math.abs(Math.round(ph) - ph)
    case "square": return ph < 0.5 ? 1 : -1
    case "s&h": return hold
    default: return Math.sin(2 * Math.PI * ph)
  }
}

/** Unity-at-centre equal-power pan gains for per-note pan -1..1 (same law as unison spread). */
const notePanGains = (pan: number): [number, number] => {
  const a = (clamp(pan, -1, 1) + 1) * (Math.PI / 4)
  return [Math.SQRT2 * Math.cos(a), Math.SQRT2 * Math.sin(a)]
}
const applyVoiceExpr = (v: SynthVoice, expr: NoteExpressionKind, value: number, snap = false): void => {
  if (expr === "tuning") v.tune = value
  else if (expr === "pan") [v.gl, v.gr] = notePanGains(value)
  else if (expr === "pressure") { v.pres = clamp(value, 0, 1); if (snap) v.presSm.snap(v.pres) }
  else { v.bright = clamp(value, 0, 1); if (snap) v.brightSm.snap(v.bright) }
}

/** Mod-matrix destination scale (cents for log-domain targets, unit for amp/pan/pulseWidth). */
const MOD_CENTS = 4800
/** Envelope source value for the mod matrix (amp ADSR, 0..1). */
const modEnv = (v: SynthVoice, age: number): number => synthEnv(age, v)

const SYNTH_CH = 512
const WAVE_CODE: Record<string, number> = { sine: 0, saw: 1, square: 2, pulse: 3, triangle: 4 }
const synthDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const sFr = smoothFramesFor("stock.synth", options, sr)
  const fCut = sFr("cutoffHz"), fQ = sFr("resonance")
  let voices: SynthVoice[] = []
  let order = 0
  let voiceSteals = 0
  let frame = 0
  const declick = new DeClick(deClickDecay(sr))
  // WASM fast-path core: one reusable voice block + per-block controller/output scratch in a single Heap.
  const slay = new Layout()
  const sVoiceOff = slay.reserve(SYNTH_VSTRIDE * 8)
  const sIoOff = slay.reserve(2 * SYNTH_CH * 8)
  const sCtlOff = slay.reserve(4 * SYNTH_CH * 8)
  const sHeap = new Heap(slay, options.kernels)
  const sVoice = sHeap.f64(sVoiceOff, SYNTH_VSTRIDE)
  const sVoiceI = sHeap.u32(sVoiceOff, SYNTH_VSTRIDE * 2)
  const sOutL = sHeap.f64(sIoOff, SYNTH_CH); const sOutR = sHeap.f64(sIoOff + SYNTH_CH * 8, SYNTH_CH)
  const sBend = sHeap.f64(sCtlOff, SYNTH_CH)
  const sExpr = sHeap.f64(sCtlOff + SYNTH_CH * 8, SYNTH_CH)
  const sMod = sHeap.f64(sCtlOff + 2 * SYNTH_CH * 8, SYNTH_CH)
  const sSus = sHeap.f64(sCtlOff + 3 * SYNTH_CH * 8, SYNTH_CH)
  const biqSlots = (bq: Biq): number[] => { const c = bq.coeffs(); return [c[0]!, c[1]!, c[2]!, c[3]!, c[4]!, bq.x1, bq.x2, bq.y1, bq.y2] }
  const writeBiq = (base: number, bq: Biq): void => { const s = biqSlots(bq); for (let j = 0; j < 9; j++) sVoice[base + j] = s[j]! }
  const readBiq = (base: number, bq: Biq): void => { bq.x1 = sVoice[base + 5]!; bq.x2 = sVoice[base + 6]!; bq.y1 = sVoice[base + 7]!; bq.y2 = sVoice[base + 8]! }
  // Scratch for the 2x filter-drive stage: HbUp emits 2 samples, HbDown consumes a pair (item 95).
  const hbA = new Float64Array(2), hbB = new Float64Array(2)
  // Reused controller scratch (no per-block filter/sort alloc) and unison-array pool.
  const ctlScratch: (CcEvent | PitchBendEvent)[] = []
  const arrayPool: { detune: Float64Array; panL: Float64Array; panR: Float64Array; ph1: Float64Array; ph2: Float64Array }[] = []
  const takeUnisonArrays = (n: number) => {
    for (let k = arrayPool.length - 1; k >= 0; k--) {
      const a = arrayPool[k]!
      if (a.detune.length === n) { arrayPool.splice(k, 1); return a }
    }
    return { detune: new Float64Array(n), panL: new Float64Array(n), panR: new Float64Array(n), ph1: new Float64Array(n), ph2: new Float64Array(n) }
  }
  const releaseUnisonArrays = (v: SynthVoice): void => {
    if (arrayPool.length < 64) arrayPool.push({ detune: v.detune, panL: v.panL, panR: v.panR, ph1: v.ph1, ph2: v.ph2 })
  }
  // Track controllers (CC1 mod wheel, CC11 expression, CC64 sustain, pitch bend) persist across blocks.
  let exprV = 1, modV = 0, sustainOn = false, bendV = 0
  let exprA = new Float64Array(0), modA = exprA, susA = exprA, bendA = exprA
  let lastHz = 0
  let noiseSeed = 12345
  const noise = (): number => {
    noiseSeed = (Math.imul(noiseSeed, 1664525) + 1013904223) >>> 0
    return noiseSeed / 2147483648 - 1
  }
  return {
    id: "stock.synth", type: "stock.synth", params: p, latency: 0,
    reset() {
      for (const v of voices) releaseUnisonArrays(v)
      voices = []; order = 0; voiceSteals = 0; frame = 0; declick.reset()
      exprV = 1; modV = 0; sustainOn = false; bendV = 0; lastHz = 0; noiseSeed = 12345
      exprA = new Float64Array(0); modA = exprA; susA = exprA; bendA = exprA
      ctlScratch.length = 0
    },
    process(l, r, ctx = {}) {
      const wave = str(p, "waveform", "sine")
      const cutoff = clamp(num(p, "cutoffHz", 4000), 20, sr * 0.49)
      const q = 0.707 + clamp(num(p, "resonance", 0.2), 0, 1.5)
      const filterMode = str(p, "filterMode", "lp")
      const lp24 = filterMode === "lp24"
      const stageType = lp24 ? "lp" : filterMode
      const filterDriveDb = clamp(num(p, "filterDriveDb", 0), 0, 24)
      const filterDrive = db(filterDriveDb)
      const filterDriveNorm = Math.tanh(Math.min(filterDrive, 4))
      // 2x half-band oversampling of the drive tanh (item 95); oversample 1 keeps the P0 per-sample path.
      // Once a voice allocates HB state it stays on that path (driveSat at 0 dB is exact unity),
      // so mid-note drive automation never jumps phase or replays stale history.
      const osEnabled = num(p, "filterOversample", 2) >= 1.5
      const driveOs2 = filterDriveDb > 0 && osEnabled
      const HB_FADE = Math.max(1, Math.round(0.002 * sr)) // 2 ms engagement crossfade
      const tau = (num(p, "glideMs", 0) / 1000) * sr
      const osc2Wave = str(p, "osc2Wave", "off")
      const osc2Detune = num(p, "osc2DetuneCents", 0)
      const osc2Level = clamp(num(p, "osc2Level", 0), 0, 1)
      const unison = clamp(Math.round(num(p, "unisonVoices", 1)), 1, 7)
      const unisonDetune = num(p, "unisonDetuneCents", 12)
      const unisonSpread = clamp(num(p, "unisonSpread", 0), 0, 1)
      const unisonPhaseSeed = num(p, "unisonPhaseSeed", 0)
      const subLevel = clamp(num(p, "subLevel", 0), 0, 1)
      const noiseLevel = clamp(num(p, "noiseLevel", 0), 0, 1)
      const pulseWidth = clamp(num(p, "pulseWidth", 0.5), 0.05, 0.95)
      const filterEnvAmount = num(p, "filterEnvAmount", 0)
      const lfoDest = str(p, "lfoDest", "off")
      const lfoShape = str(p, "lfoShape", "sine")
      const lfoAmount = num(p, "lfoAmount", 0)
      const lfoRateParam = p.lfoRate
      let lfoRate = 5
      if (typeof lfoRateParam === "string") {
        const ms = divisionMs(lfoRateParam, ctx.bpm ?? 120)
        lfoRate = ms > 0 ? 1000 / ms : 5
      } else if (typeof lfoRateParam === "number" && Number.isFinite(lfoRateParam)) lfoRate = lfoRateParam
      const lfo2Dest = str(p, "lfo2Dest", "off")
      const lfo2Shape = str(p, "lfo2Shape", "sine")
      const lfo2Depth = num(p, "lfo2Depth", 0)
      const lfo2RateParam = p.lfo2Rate
      let lfo2Rate = 5
      if (typeof lfo2RateParam === "string") {
        const ms = divisionMs(lfo2RateParam, ctx.bpm ?? 120)
        lfo2Rate = ms > 0 ? 1000 / ms : 5
      } else if (typeof lfo2RateParam === "number" && Number.isFinite(lfo2RateParam)) lfo2Rate = lfo2RateParam
      // Per-sample tempo ramp for division-synced LFOs only. bpmEnd === bpm (or
      // absent) keeps the legacy block-constant rate bit-identical.
      const frames = l.length
      const bpm0 = ctx.bpm ?? 120
      const bpm1 = typeof ctx.bpmEnd === "number" && ctx.bpmEnd > 0 ? ctx.bpmEnd : bpm0
      const tempoRamp = bpm1 !== bpm0 && frames > 0
      // ponytail: tempoAt is a linear whole-block approximation; upgrade to the
      // exact renderTempo curve per sample if a tempo segment boundary inside a
      // 256-frame block ever needs sub-block exactness.
      const tempoAt = (i: number): number => bpm0 + (bpm1 - bpm0) * ((i + 0.5) / frames)
      const syncedRate = (param: unknown, fallback: number, i: number): number => {
        if (typeof param !== "string") return fallback
        const ms = divisionMs(param, tempoAt(i))
        return ms > 0 ? 1000 / ms : 5
      }
      // Fixed mod matrix: pre-decoded per block (enum strings + amounts).
      const modSrc: string[] = [], modDst: string[] = [], modAmt: number[] = []
      let anyMod = false
      for (let m = 1; m <= 4; m++) {
        const src = str(p, `mod${m}Src`, "none"), dst = str(p, `mod${m}Dst`, "none"), amt = num(p, `mod${m}Amt`, 0)
        modSrc.push(src); modDst.push(dst); modAmt.push(amt)
        if (amt !== 0 && src !== "none" && dst !== "none") anyMod = true
      }
      const modUses = (src: string): boolean => modSrc.some((s, k) => s === src && modAmt[k] !== 0 && modDst[k] !== "none")
      const lfo1Active = (lfoDest !== "off" && lfoAmount !== 0) || modUses("lfo1")
      const presGlide = options.smooth === "none" ? 0 : Math.max(1, Math.round(0.005 * sr))
      const velCutoff = num(p, "velCutoff", 0)
      const pitchEnvAmount = num(p, "pitchEnvAmount", 0)
      const pitchEnvDecayF = Math.max(1, (num(p, "pitchEnvDecayMs", 100) * sr) / 1000)
      const osc2Ratio = 2 ** (osc2Detune / 1200)
      // Sample-accurate controller timelines for this block.
      const allocator = new VoiceAllocator(voiceCap(p, 64))
      if (exprA.length < frames) { exprA = new Float64Array(frames); modA = new Float64Array(frames); susA = new Float64Array(frames); bendA = new Float64Array(frames) }
      ctlScratch.length = 0
      let ctlSorted = true
      let ctlPrev = -Infinity
      for (const ev of ctx.events ?? []) {
        if (!("cc" in ev || "pitchBend" in ev)) continue
        if (ev.offset < ctlPrev) ctlSorted = false
        ctlPrev = ev.offset
        ctlScratch.push(ev)
      }
      if (!ctlSorted) ctlScratch.sort((a, b) => a.offset - b.offset)
      const ctl = ctlScratch
      for (let i = 0, k = 0; i < frames; i++) {
        for (; k < ctl.length && Math.round(ctl[k]!.offset) <= i; k++) {
          const c = ctl[k]!
          if ("pitchBend" in c) bendV = clamp(c.pitchBend, -12, 12)
          else if ("cc" in c) {
            if (c.cc === 1) modV = clamp(c.value, 0, 127) / 127
            else if (c.cc === 11) exprV = clamp(c.value, 0, 127) / 127
            else if (c.cc === 64) sustainOn = c.value >= 64
          }
        }
        exprA[i] = exprV; modA[i] = modV; susA[i] = sustainOn ? 1 : 0; bendA[i] = bendV
      }
      const applyExpr = (ev: Extract<DeviceEvent, { expr: NoteExpressionKind }>): void => {
        for (let k = voices.length - 1; k >= 0; k--) {
          const v = voices[k]!
          if (v.key !== ev.key || v.start > ev.offset) continue
          if (ev.offset <= v.start) applyVoiceExpr(v, ev.expr, ev.value, true)
          else v.pend.push({ offset: Math.round(ev.offset), expr: ev.expr, value: ev.value })
          break
        }
      }
      const pruneDead = (): void => {
        const keep: SynthVoice[] = []
        for (const v of voices) { if (v.age < v.life) keep.push(v); else releaseUnisonArrays(v) }
        voices = keep
      }
      // WASM fast path (common patches): whole per-voice loop in the synth kernel; eligibility is
      // evaluated per voice per segment, everything else falls through to the TS loop below bit-identically.
      const synthFastOk = (v: SynthVoice): boolean =>
        !!sHeap.k && !anyMod && !lfo1Active && !(lfo2Dest !== "off" && lfo2Depth !== 0) && filterEnvAmount === 0 &&
        !(filterDriveDb > 0 && osEnabled) && !tempoRamp && !v.hb && !v.bendCents && !v.expression &&
        v.pi >= v.pend.length && !v.cutSm.active && !v.qSm.active && !v.presSm.active && !v.brightSm.active &&
        v.pend.length === 0 &&
        // Filter retargeting runs only in the TS loop: stay on TS whenever the
        // block's smoothed target differs from the voice's live coefficients
        // (covers setTarget-not-yet-called, in-flight smoothing, and smooth:"none").
        clamp(cutoff * v.velFactor, 20, sr * 0.49) === v.lastCut && clamp(q, 0.05, 40) === v.lastQ &&
        stageType === v.lastStage && lp24 === v.lastLp24
      const renderFast = (v: SynthVoice, a: number, b: number): boolean => {
        if (!synthFastOk(v)) return false
        const start = Math.max(a, v.start)
        const segN = b - start
        if (segN <= 0) return true
        if (segN > SYNTH_CH) return false // scratch bound; TS path renders the segment
        const O = SYNTH_OFF
        const sv = sVoice
        sv.fill(0)
        sv[O.f0] = v.f0; sv[O.fg] = v.fg; sv[O.tau] = v.tau; sv[O.amp] = v.amp
        sv[O.gl] = v.gl; sv[O.gr] = v.gr
        sv[O.aF] = v.aF; sv[O.dF] = v.dF; sv[O.sus] = v.sus; sv[O.rF] = v.rF
        sv[O.dur] = v.dur; sv[O.life] = v.life; sv[O.age] = v.age
        sv[O.tuneSemis] = v.tune; sv[O.pw] = pulseWidth
        sv[O.pitchEnvAmt] = pitchEnvAmount; sv[O.pitchEnvDecayF] = pitchEnvDecayF
        sv[O.driveGain] = filterDrive; sv[O.driveNorm] = filterDriveNorm; sv[O.driveDb] = filterDriveDb
        sv[O.subLevel] = subLevel; sv[O.noiseLevel] = noiseLevel
        sv[O.osc2Ratio] = osc2Ratio; sv[O.osc2Level] = osc2Level
        sv[O.unisonNorm] = v.ph1.length > 1 ? 1 / Math.sqrt(v.ph1.length) : 1
        sv[O.lfoRate] = lfoRate
        sv[O.wave] = WAVE_CODE[wave] ?? 0
        sv[O.osc2Wave] = osc2Wave === "off" ? 0 : (WAVE_CODE[osc2Wave] ?? 0) + 1
        sv[O.unisonN] = v.ph1.length; sv[O.lp24] = lp24 ? 1 : 0
        sv[O.driveMode] = filterDriveDb > 0 ? 1 : 0
        sv[O.startI] = 0 // scratch arrays are segment-relative
        sv[O.hbOn] = osEnabled ? 1 : 0
        // Keep HB history alive across fast blocks so a mid-note drive
        // engagement replays the same warm-up as the TS path (B2).
        if (osEnabled && !v.hbHist) v.hbHist = { l: new Float64Array(64), r: new Float64Array(64), w: 0, n: 0 }
        for (let u = 0; u < v.ph1.length; u++) {
          sv[O.ph1 + u] = v.ph1[u]!; sv[O.ph2 + u] = v.ph2[u]!
          sv[O.detune + u] = v.detune[u]!; sv[O.panL + u] = v.panL[u]!; sv[O.panR + u] = v.panR[u]!
        }
        sv[O.phSub] = v.phSub; sv[O.modPhase] = v.modPhase
        sVoiceI[O.noiseSeed * 2] = noiseSeed >>> 0 // u32 bit pattern read as i32 by the kernel
        if (v.hbHist) { sv.set(v.hbHist.l, O.hbL); sv.set(v.hbHist.r, O.hbR); sv[O.hbW] = v.hbHist.w; sv[O.hbN] = v.hbHist.n }
        writeBiq(O.fL0, v.filtL); writeBiq(O.fR0, v.filtR); writeBiq(O.f2L0, v.filt2L); writeBiq(O.f2R0, v.filt2R)
        // Controller/output scratch for this segment (frame-absolute indices).
        sOutL.fill(0); sOutR.fill(0)
        sBend.set(bendA.subarray(start, b)); sExpr.set(exprA.subarray(start, b))
        sMod.set(modA.subarray(start, b)); sSus.set(susA.subarray(start, b))
        sHeap.k!.synth(ptr(sv), ptr(sOutL), ptr(sOutR), segN, sr, ptr(sBend), ptr(sExpr), ptr(sMod), ptr(sSus))
        for (let i = 0; i < segN; i++) { l[start + i] += sOutL[i]!; r[start + i] += sOutR[i]! }
        for (let u = 0; u < v.ph1.length; u++) { v.ph1[u] = sv[O.ph1 + u]!; v.ph2[u] = sv[O.ph2 + u]! }
        v.phSub = sv[O.phSub]!; v.modPhase = sv[O.modPhase]!
        v.dur = sv[O.dur]!; v.life = sv[O.life]!
        v.age = sv[O.ageOut]!
        v.level = sv[O.level]!; v.releasing = sv[O.releasing] !== 0
        v.lastL = sv[O.lastL]!; v.lastR = sv[O.lastR]!
        noiseSeed = sVoiceI[O.noiseSeed * 2]! | 0
        if (v.hbHist) { v.hbHist.l.set(sv.subarray(O.hbL, O.hbL + 64)); v.hbHist.r.set(sv.subarray(O.hbR, O.hbR + 64)); v.hbHist.w = sv[O.hbW]!; v.hbHist.n = sv[O.hbN]! }
        readBiq(O.fL0, v.filtL); readBiq(O.fR0, v.filtR); readBiq(O.f2L0, v.filt2L); readBiq(O.f2R0, v.filt2R)
        v.start = 0
        return true
      }
      const render = (a: number, b: number): void => {
        for (const v of voices) {
          if (renderFast(v, a, b)) continue
          const voiceUnison = v.ph1.length
          const unisonNorm = voiceUnison > 1 ? 1 / Math.sqrt(voiceUnison) : 1
          // Half-band drive state lives on the voice: allocated on first engaged sample, cleared with it.
          let age = v.age
          if (osEnabled && !v.hbHist) v.hbHist = { l: new Float64Array(64), r: new Float64Array(64), w: 0, n: 0 }
          const hb = (osEnabled && (driveOs2 || v.hb)) ? (v.hb ??= { upL: new HbUp(), upR: new HbUp(), dnL: new HbDown(), dnR: new HbDown(), fade: 0, warm: false }) : undefined
          for (let i = Math.max(a, v.start); i < b; i++, age++) {
          // CC64: a note reaching note-off with the pedal down keeps sounding until the pedal lifts.
          if (susA[i] && age + 1 >= v.dur && age <= v.dur + 1) {
            v.dur = age + 2
            v.life = v.dur + Math.max(v.rF, filterEnvAmount !== 0 ? v.fR : 0)
          }
          while (v.pi < v.pend.length && v.pend[v.pi]!.offset <= i) { const e = v.pend[v.pi++]!; applyVoiceExpr(v, e.expr, e.value) }
          // Per-note pressure/brightness glide: 5 ms linear at the device rate; 0 frames (= snap) under smooth:"none".
          v.presSm.setTarget(v.pres, presGlide)
          v.brightSm.setTarget(v.bright, presGlide)
          if (age >= v.life) break
          let baseF = v.tau > 0 ? v.f0 + (v.fg - v.f0) * Math.exp(-age / v.tau) : v.f0
          baseF *= tuning(v, age)
          if (pitchEnvAmount !== 0) baseF *= 2 ** ((pitchEnvAmount * Math.exp(-age / pitchEnvDecayF)) / 12)
          // LFOs: phase advances once per sample (block-split invariant); division
          // rates interpolate bpm per sample when the block straddles a tempo ramp.
          const r1 = tempoRamp ? syncedRate(lfoRateParam, lfoRate, i) : lfoRate
          const r2 = tempoRamp ? syncedRate(lfo2RateParam, lfo2Rate, i) : lfo2Rate
          let lfo = 0, lfo2 = 0
          if (lfo1Active) {
            v.lfoPhase += r1 / sr
            if (v.lfoPhase >= 1) {
              v.lfoPhase -= Math.floor(v.lfoPhase)
              v.lfoSeed = (Math.imul(v.lfoSeed, 1664525) + 1013904223) >>> 0
              v.lfoHold = v.lfoSeed / 2147483648 - 1
            }
            lfo = lfoValue(lfoShape, v.lfoPhase, v.lfoHold)
          }
          if ((lfo2Dest !== "off" && lfo2Depth !== 0) || modUses("lfo2")) {
            v.lfo2Phase += r2 / sr
            if (v.lfo2Phase >= 1) {
              v.lfo2Phase -= Math.floor(v.lfo2Phase)
              v.lfo2Seed = (Math.imul(v.lfo2Seed, 1664525) + 1013904223) >>> 0
              v.lfo2Hold = v.lfo2Seed / 2147483648 - 1
            }
            lfo2 = lfoValue(lfo2Shape, v.lfo2Phase, v.lfo2Hold)
          }
          // Fixed mod matrix: zero-overhead short-circuit when no slot is live.
          let mCut = 0, mRes = 0, mAmp = 0, mPitch = 0, mPan = 0, mPw = 0, mLfo1 = 0
          if (anyMod) {
            const pres = v.presSm.next(), bright = v.brightSm.next()
            for (let m = 0; m < 4; m++) {
              const amt = modAmt[m]!
              if (amt === 0) continue
              const src = modSrc[m]!, dst = modDst[m]!
              let sv = 0
              if (src === "lfo1") sv = lfo
              else if (src === "lfo2") sv = lfo2
              else if (src === "env") sv = modEnv(v, age)
              else if (src === "velocity") sv = v.velNorm
              else if (src === "pressure") sv = pres
              else if (src === "brightness") sv = bright
              else if (src === "modWheel") sv = modA[i]!
              const c = sv * amt
              if (dst === "cutoff") mCut += c
              else if (dst === "resonance") mRes += c
              else if (dst === "amp") mAmp += c
              else if (dst === "pitch") mPitch += c
              else if (dst === "pan") mPan += c
              else if (dst === "pulseWidth") mPw += c
              else if (dst === "lfo1Depth") mLfo1 += c
            }
          } else { v.presSm.next(); v.brightSm.next() }
          const effLfoAmount = lfoAmount * (1 + mLfo1)
          let pitchMul = 1
          const semis = bendA[i]! + v.tune
          if (semis !== 0) pitchMul *= 2 ** (semis / 12)
          if (modA[i]! > 0) { // mod wheel: up to ±50 cents of vibrato at the LFO rate
            v.modPhase = (v.modPhase + r1 / sr) % 1
            pitchMul *= 2 ** ((Math.sin(2 * Math.PI * v.modPhase) * modA[i]! * 50) / 1200)
          }
          if (mPitch !== 0) pitchMul *= 2 ** ((mPitch * MOD_CENTS) / 1200)
          if (lfoDest === "pitch" && lfoAmount !== 0) pitchMul *= 2 ** ((lfo * effLfoAmount) / 1200)
          if (lfo2Dest === "pitch" && lfo2Depth !== 0) pitchMul *= 2 ** ((lfo2 * lfo2Depth) / 1200)
          let ampMod = 1
          if (lfoDest === "amp" && lfoAmount !== 0) {
            const depth = clamp(effLfoAmount / 1200, 0, 1)
            ampMod = 1 - depth * (0.5 - 0.5 * lfo)
          }
          if (lfo2Dest === "amp" && lfo2Depth !== 0) {
            const depth2 = clamp(lfo2Depth / 1200, 0, 1)
            ampMod *= 1 - depth2 * (0.5 - 0.5 * lfo2)
          }
          if (mAmp !== 0) ampMod *= Math.max(0, 1 + mAmp)
          let pw = pulseWidth
          if (lfoDest === "pulseWidth" && lfoAmount !== 0)
            pw = clamp(pulseWidth + (effLfoAmount / 1200) * lfo * 0.45, 0.05, 0.95)
          if (lfo2Dest === "pulseWidth" && lfo2Depth !== 0)
            pw = clamp(pw + (lfo2Depth / 1200) * lfo2 * 0.45, 0.05, 0.95)
          if (mPw !== 0) pw = clamp(pw + mPw * 0.45, 0.05, 0.95)
          // Matrix pan composes with per-note pan gains (unity at mPan 0).
          let pgl = 1, pgr = 1
          if (mPan !== 0) [pgl, pgr] = notePanGains(clamp(mPan, -1, 1))
          // Filter: per-sample smoothed cutoff/resonance (device cutoff x velocity
          // factor, modulated by filter env / cutoff LFO); retune only when the
          // smoothed value actually moved, so steady voices cost no trig.
          {
            let cutT = clamp(cutoff * v.velFactor, 20, sr * 0.49)
            if (lfoDest === "cutoff" && lfoAmount !== 0) cutT *= 2 ** ((lfo * effLfoAmount) / 1200)
            if (lfo2Dest === "cutoff" && lfo2Depth !== 0) cutT *= 2 ** ((lfo2 * lfo2Depth) / 1200)
            if (mCut !== 0) cutT *= 2 ** ((mCut * MOD_CENTS) / 1200)
            if (filterEnvAmount !== 0) {
              const fenv = synthEnvAt(age, v.dur, v.fA, v.fD, v.fSus, v.fR)
              cutT += filterEnvAmount * fenv
            }
            cutT = clamp(cutT, 20, sr * 0.49)
            const qT = clamp(q * (mRes !== 0 ? 2 ** ((mRes * MOD_CENTS) / 1200) : 1), 0.05, 40)
            v.cutSm.setTarget(Math.log2(cutT), fCut)
            v.qSm.setTarget(Math.log2(qT), fQ)
            const cutCur = 2 ** v.cutSm.next()
            const qCur = 2 ** v.qSm.next()
            if (cutCur !== v.lastCut || qCur !== v.lastQ || stageType !== v.lastStage || lp24 !== v.lastLp24) {
              v.lastCut = cutCur; v.lastQ = qCur; v.lastStage = stageType; v.lastLp24 = lp24
              v.filtL.set(stageType, cutCur, qCur, 0, sr)
              v.filtR.copyCoeffsFrom(v.filtL)
              if (lp24) { v.filt2L.set("lp", cutCur, qCur, 0, sr); v.filt2R.copyCoeffsFrom(v.filt2L) }
            }
          }
          let rawL = 0; let rawR = 0
          const subInc = (baseF * 0.5 * pitchMul) / sr
          v.phSub = (v.phSub + subInc) % 1
          const subSig = subLevel !== 0 ? Math.sin(2 * Math.PI * v.phSub) * subLevel : 0
          for (let u = 0; u < voiceUnison; u++) {
            const freq = baseF * pitchMul * v.detune[u]!
            const dt = clamp(freq / sr, 1e-9, 0.4999)
            v.ph1[u] = (v.ph1[u]! + dt) % 1
            let sig = osc(wave, v.ph1[u]!, dt, pw)
            if (osc2Wave !== "off") {
              const dt2 = clamp((freq * osc2Ratio) / sr, 1e-9, 0.4999)
              v.ph2[u] = (v.ph2[u]! + dt2) % 1
              sig += osc2Wave === "pulse" ? osc("pulse", v.ph2[u]!, dt2, pw) * osc2Level
                : osc(osc2Wave, v.ph2[u]!, dt2, pw) * osc2Level
            }
            rawL += sig * v.panL[u]!
            rawR += sig * v.panR[u]!
          }
          if (subLevel !== 0) { rawL += subSig; rawR += subSig }
          if (noiseLevel !== 0) {
            const n = noise() * noiseLevel
            rawL += n; rawR += n
          }
          rawL *= unisonNorm; rawR *= unisonNorm
          if (v.hbHist) { const hh = v.hbHist; hh.l[hh.w] = rawL; hh.r[hh.w] = rawR; hh.w = (hh.w + 1) & 63; hh.n = Math.min(64, hh.n + 1) }
          if (hb) {
            // 2x rate: upsample L/R, saturate both half-band samples, decimate. The pair's group
            // delay (SAT_HALFBAND_M frames) is internal to the generator; device latency stays 0.
            // driveSat applies the N9 0..3 dB unity crossfade per 2x sample inside the
            // oversampled path, so both filterOversample modes are click-free at 0 dB.
            const dryL = rawL, dryR = rawR
            if (!hb.warm) {
              hb.warm = true
              // Mid-note engagement: replay recent dry history through the pair (outputs
              // discarded) so its FIR state matches steady streaming instead of ringing up
              // from zero. At note start the history is empty: zero-init, no plateau/freeze.
              const hh = v.hbHist
              if (hh) {
                const hk = Math.min(hh.n - 1, 32) // excludes the current sample, pushed below
                for (let k = hk; k >= 1; k--) {
                  const idx = (hh.w - 1 - k) & 63
                  hb.upL.push(hh.l[idx]!, hbA, 0)
                  hb.dnL.push(driveSat(hbA[0]!, filterDrive, filterDriveNorm, filterDriveDb), driveSat(hbA[1]!, filterDrive, filterDriveNorm, filterDriveDb))
                  if (voiceUnison > 1) {
                    hb.upR.push(hh.r[idx]!, hbB, 0)
                    hb.dnR.push(driveSat(hbB[0]!, filterDrive, filterDriveNorm, filterDriveDb), driveSat(hbB[1]!, filterDrive, filterDriveNorm, filterDriveDb))
                  }
                }
              }
            }
            // A single oscillator has unity L/R gains for the voice's lifetime.
            // Its pre-drive history is mono; stereo note panning happens below.
            hb.upL.push(rawL, hbA, 0)
            rawL = hb.dnL.push(driveSat(hbA[0]!, filterDrive, filterDriveNorm, filterDriveDb), driveSat(hbA[1]!, filterDrive, filterDriveNorm, filterDriveDb))
            if (voiceUnison === 1) rawR = rawL
            else {
              hb.upR.push(rawR, hbB, 0)
              rawR = hb.dnR.push(driveSat(hbB[0]!, filterDrive, filterDriveNorm, filterDriveDb), driveSat(hbB[1]!, filterDrive, filterDriveNorm, filterDriveDb))
            }
            // Engagement crossfade: the HB pair carries ~24 samples of group delay, so blend
            // from the un-delayed dry signal over ~1 ms instead of jumping phase (or freezing).
            if (hb.fade < HB_FADE) {
              const t = Math.min(1, (hb.fade + 1) / HB_FADE) ** 2 * (3 - 2 * Math.min(1, (hb.fade + 1) / HB_FADE))
              rawL = dryL + (rawL - dryL) * t; rawR = dryR + (rawR - dryR) * t
              hb.fade++
            }
          } else if (filterDriveDb > 0) {
            rawL = driveSat(rawL, filterDrive, filterDriveNorm, filterDriveDb)
            rawR = driveSat(rawR, filterDrive, filterDriveNorm, filterDriveDb)
          }
          const fl = v.filtL.run(rawL); const fr = v.filtR.run(rawR)
          v.releasing = age >= v.dur
          const env = synthEnv(age, v) * v.amp * ampMod * exprA[i]! * expression(v, age)
          v.level = env
          const outL = (lp24 ? v.filt2L.run(fl) : fl) * env * v.gl * pgl
          const outR = (lp24 ? v.filt2R.run(fr) : fr) * env * v.gr * pgr
          v.lastL = outL; v.lastR = outR
          l[i] += outL; r[i] += outR
          }
          v.age = age; v.start = 0
          if (v.pi > 0) { v.pend = v.pend.slice(v.pi); v.pi = 0 }
        }
        for (let i = a; i < b; i++) declick.apply(frame, i, l, r)
        pruneDead()
      }
      const spawnSynth = (ev: NoteEvent): void => {
        const start = Math.round(ev.offset)
        if (start >= l.length) return
        const dur = Math.max(0, Math.round(ev.durationFrames))
        const age = Math.max(0, -start)
        const f0 = noteHz(ev.pitch)
        const velNorm = clamp(ev.velocity, 1, 127) / 127
        const ua = takeUnisonArrays(unison)
        const { detune, panL, panR, ph1, ph2 } = ua
        for (let u = 0; u < unison; u++) {
          const pos = unison > 1 ? (u / (unison - 1)) * 2 - 1 : 0
          detune[u] = unison > 1 ? 2 ** ((((u / (unison - 1)) - 0.5) * unisonDetune) / 1200) : 1
          if (unisonSpread > 0 && unison > 1) {
            const angle = ((pos * unisonSpread) + 1) * (Math.PI / 4)
            panL[u] = Math.SQRT2 * Math.cos(angle)
            panR[u] = Math.SQRT2 * Math.sin(angle)
          } else { panL[u] = 1; panR[u] = 1 }
          const phaseOff = unisonPhaseOffset(unisonPhaseSeed, u)
          ph1[u] = ((age * f0 * detune[u]!) / sr + phaseOff) % 1
          ph2[u] = ((age * f0 * detune[u]! * osc2Ratio) / sr + phaseOff) % 1
        }
        const aF = Math.max(0, num(p, "attackS", 0.01) * sr)
        const dF = Math.max(0, num(p, "decayS", 0.1) * sr)
        const sus = clamp(num(p, "sustain", 0.7), 0, 1)
        const rF = Math.max(0, num(p, "releaseS", 0.3) * sr)
        const fA = Math.max(0, num(p, "filterAttackS", 0) * sr)
        const fD = Math.max(0, num(p, "filterDecayS", 0.1) * sr)
        const fSus = clamp(num(p, "filterSustain", 0), 0, 1)
        const fR = Math.max(0, num(p, "filterReleaseS", 0.2) * sr)
        let legatoFrom: SynthVoice | undefined
        if (ev.legato) {
          for (let k = voices.length - 1; k >= 0; k--) {
            const pv = voices[k]!
            const pvAge = pv.age
            if (pvAge < pv.dur) { legatoFrom = pv; pv.dur = Math.max(0, pvAge); pv.rF = Math.min(pv.rF, 0.005 * sr); pv.life = pv.dur + pv.rF; break }
          }
        }
        const velFactor = velCutoff !== 0 ? 2 ** ((velCutoff * (velNorm - 1)) / 1200) : 1
        const velCut = clamp(cutoff * velFactor, 20, sr * 0.49)
        const glideTau = legatoFrom ? Math.max(tau, 0.03 * sr) : tau
        const v: SynthVoice = {
          bendCents: ev.bendCents, expression: ev.expression,
          start, age, life: 0, dur, amp: velNorm ** 2, velNorm, f0,
          fg: glideTau >= 1 && lastHz > 0 ? lastHz : f0, tau: glideTau >= 1 ? glideTau : 0,
          aF: legatoFrom ? 0 : aF, dF: legatoFrom ? 0 : dF, sus, rF, fA, fD, fSus, fR,
          ph1, ph2, phSub: ((age * f0 * 0.5) / sr) % 1, detune, panL, panR,
          lfoPhase: 0, lfoSeed: (0x9e3779b9 ^ (frame + start + 1)) >>> 0,
          lfoHold: ((0x9e3779b9 ^ (frame + start + 1)) >>> 0) / 2147483648 - 1,
          filtL: new Biq(stageType, velCut, q, 0, sr), filtR: new Biq(stageType, velCut, q, 0, sr),
          filt2L: new Biq("lp", velCut, q, 0, sr), filt2R: new Biq("lp", velCut, q, 0, sr),
          velFactor, lastCut: velCut, lastQ: q, lastStage: stageType, lastLp24: lp24,
          cutSm: new Smoother(Math.log2(velCut)), qSm: new Smoother(Math.log2(q)),
          key: ev.pitch, tune: 0, gl: 1, gr: 1, modPhase: 0, pend: [], pi: 0,
          pres: 0, bright: 0.5, presSm: new Smoother(0), brightSm: new Smoother(0.5),
          lfo2Phase: 0, lfo2Seed: (0x85ebca6b ^ (frame + start + 1)) >>> 0,
          lfo2Hold: ((0x85ebca6b ^ (frame + start + 1)) >>> 0) / 2147483648 - 1,
          born: frame + start, order: order++, level: 0, releasing: false,
          lastL: 0, lastR: 0, choking: false,
        }
        v.life = Math.max(1, v.dur + Math.max(v.rF, filterEnvAmount !== 0 ? v.fR : 0))
        const victim = allocator.steal(voices, undefined, v.born)
        if (victim) {
          declick.fold(victim.lastL, victim.lastR, frame + start)
          voices.splice(voices.indexOf(victim), 1)
          releaseUnisonArrays(victim)
          voiceSteals++
        }
        voices.push(v)
        lastHz = f0
      }
      let cur = 0
      const segEvs: DeviceEvent[] = []
      let segSorted = true, segPrev = -Infinity
      for (const ev of ctx.events ?? []) {
        if (!isNoteEvent(ev) && !("expr" in ev)) continue
        if (ev.offset < segPrev) segSorted = false
        segPrev = ev.offset
        segEvs.push(ev)
      }
      if (!segSorted) segEvs.sort((a, b) => a.offset - b.offset)
      for (const ev of segEvs) {
        const off = Math.max(0, Math.min(l.length, Math.round(ev.offset)))
        if (off > cur) { render(cur, off); cur = off }
        if (isNoteEvent(ev)) spawnSynth(ev)
        else if ("expr" in ev) applyExpr(ev)
      }
      render(cur, l.length)
      pruneDead()
      for (const v of voices) { v.filtL.flushDenormals(); v.filtR.flushDenormals(); v.filt2L.flushDenormals(); v.filt2R.flushDenormals(); v.hb?.upL.flushDenormals(); v.hb?.upR.flushDenormals(); v.hb?.dnL.flushDenormals(); v.hb?.dnR.flushDenormals() }
      frame += frames
    },
    telemetry: () => ({ voices: voices.length, voiceSteals }),
    dispose: () => sHeap.dispose(),
  }
}

interface DrumVoice extends Gesture, AllocatedVoice {
  start: number; age: number; life: number; f0: number; amp: number; ph: number
  mode: string; phases: Float64Array | null; tone: Biq | null; velNorm: number; noiseSeed: number
  lastL: number; lastR: number
}

const DRUM_HAT_RATIOS = [2, 3.01, 4.17, 5.43, 6.79, 8.21]
const DRUM_CLAP_BURSTS = [0, 0.009, 0.019, 0.030]

const drumDevice = (p: Params, sr: number): Built => {
  let voices: DrumVoice[] = []
  let order = 0
  let voiceSteals = 0
  let frame = 0
  const declick = new DeClick(deClickDecay(sr))
  // Seed by hit order, then advance independently of other voices' block sizes.
  let nextSeed = 7
  return {
    id: "stock.drum", type: "stock.drum", params: p, latency: 0,
    reset() { voices = []; order = 0; voiceSteals = 0; frame = 0; declick.reset(); nextSeed = 7 },
    process(l, r, ctx = {}) {
      const pdF = Math.max(1, (num(p, "pitchDecayMs", 40) * sr) / 1000)
      const bodyF = Math.max(1, (num(p, "bodyDecayMs", 80) * sr) / 1000)
      const ndF = Math.max(1, (num(p, "noiseDecayMs", 80) * sr) / 1000)
      const noiseAmt = clamp(num(p, "noise", 0.3), 0, 1)
      const toneHz = clamp(num(p, "toneHz", 0), 0, 20000)
      const velPitch = num(p, "velPitch", 0)
      const velDecay = num(p, "velDecay", 0)
      const dec = Math.max(pdF, bodyF, ndF)
      const life = Math.max(8, Math.ceil(3 * dec)) + 1
      const allocator = new VoiceAllocator(voiceCap(p, 64))
      const clapTau = Math.max(1, 0.008 * sr)
      const spawnDrum = (ev: NoteEvent): void => {
        const start = Math.round(ev.offset)
        if (start >= l.length) return
        const age = Math.max(0, -start)
        const velNorm = clamp(ev.velocity, 1, 127) / 127
        const mode = str(p, "mode", "kick")
        let f0 = num(p, "pitchHz", 60) * 2 ** ((clamp(ev.pitch, 0, 127) - 36) / 12)
        if (velPitch !== 0) f0 *= 2 ** ((velPitch * (velNorm - 1)) / 12)
        const phases = mode === "hat" ? new Float64Array(DRUM_HAT_RATIOS.length) : null
        if (phases) {
          const base = f0 * 3
          for (let k = 0; k < phases.length; k++)
            phases[k] = ((age * base * DRUM_HAT_RATIOS[k]!) / sr) % 1
        }
        const tone = toneHz > 0 ? new Biq("bp", toneHz, 1.2, 0, sr) : null
        const nv: DrumVoice = {
          start, age, life, f0, amp: velNorm, ph: ((age * f0) / sr) % 1,
          bendCents: ev.bendCents, expression: ev.expression,
          mode, phases, tone, velNorm, noiseSeed: nextSeed,
          born: frame + start, order: order++, level: 0, releasing: false, lastL: 0, lastR: 0,
        }
        const victim = allocator.steal(voices, undefined, nv.born)
        if (victim) {
          declick.fold(victim.lastL, victim.lastR, frame + start)
          voices.splice(voices.indexOf(victim), 1)
          voiceSteals++
        }
        voices.push(nv)
        nextSeed = (nextSeed + 0x9e3779b9) >>> 0
      }
      const render = (a: number, b: number): void => {
      for (const v of voices) {
        let age = v.age
        const decayScale = velDecay !== 0 ? Math.max(0.05, 1 + velDecay * (v.velNorm - 1)) : 1
        const bF = bodyF * decayScale
        const nF = ndF * decayScale
        for (let i = Math.max(a, v.start); i < b; i++, age++) {
          if (age >= v.life) break
          v.noiseSeed = (Math.imul(v.noiseSeed, 1664525) + 1013904223) >>> 0
          const n = v.noiseSeed / 2147483648 - 1
          let s = 0
          if (v.mode === "clap") {
            let env = 0
            for (let k = 0; k < DRUM_CLAP_BURSTS.length; k++) {
              const t = DRUM_CLAP_BURSTS[k]! * sr
              if (age >= t) env += (1 - k * 0.15) * Math.exp(-(age - t) / clapTau)
            }
            const fn = v.tone ? v.tone.run(n) : n
            s = noiseAmt * fn * env
          } else if (v.mode === "hat") {
            const base = v.f0 * 3 * tuning(v, age)
            let metal = 0
            const phases = v.phases!
            for (let k = 0; k < phases.length; k++) {
              const ph = phases[k]! + (base * DRUM_HAT_RATIOS[k]!) / sr
              phases[k] = ph >= 1 ? ph - Math.floor(ph) : ph
              metal += phases[k]! < 0.5 ? 1 : -1
            }
            metal /= phases.length
            const fn = v.tone ? v.tone.run(n) : n
            s = (metal * 0.7 + noiseAmt * fn) * Math.exp((-3 * age) / nF)
          } else {
            const sweep = v.mode === "snare" ? 0.4 : v.mode === "tom" ? 0.5 : 1
            const f = v.f0 * (1 + sweep * Math.exp(-age / pdF)) * tuning(v, age)
            v.ph = (v.ph + f / sr) % 1
            const bodyDecay = v.mode === "snare" ? bF * 0.6 : bF
            const fn = v.tone ? v.tone.run(n) : n
            s = Math.sin(2 * Math.PI * v.ph) * Math.exp((-3 * age) / bodyDecay)
              + noiseAmt * fn * Math.exp((-3 * age) / nF)
          }
          s *= v.amp * expression(v, age)
          v.level = Math.abs(s)
          v.lastL = s; v.lastR = s
          l[i] += s; r[i] += s
          }
        v.age = age; v.start = 0
      }
      for (let i = a; i < b; i++) declick.apply(frame, i, l, r)
      voices = voices.filter((v) => v.age < v.life)
      }
      let cur = 0
      const evs = sortedNoteEvents(ctx.events)
      for (const ev of evs) {
        const off = Math.max(0, Math.min(l.length, Math.round(ev.offset)))
        if (off > cur) { render(cur, off); cur = off }
        spawnDrum(ev)
      }
      render(cur, l.length)
      voices = voices.filter((v) => v.age < v.life)
      for (const v of voices) v.tone?.flushDenormals()
      frame += l.length
    },
    telemetry: () => ({ voices: voices.length, voiceSteals }),
  }
}

interface SamplerVoice extends Gesture, AllocatedVoice {
  start: number; age: number; life: number; pos: number; speed: number; amp: number
  aF: number; dur: number; rF: number; dir: number; loop: boolean
  loopStart: number; loopEnd: number; startFrame: number; endFrame: number; gain: number
  enteredLoop: boolean
  lastL: number; lastR: number
}

const samplerDevice = (p: Params, sr: number): Built => {
  let voices: SamplerVoice[] = []
  let order = 0
  let voiceSteals = 0
  let frame = 0
  const declick = new DeClick(deClickDecay(sr))
  return {
    id: "stock.sampler", type: "stock.sampler", params: p, latency: 0,
    reset() { voices = []; order = 0; voiceSteals = 0; frame = 0; declick.reset() },
    process(l, r, ctx = {}) {
      const buf = ctx.sample?.[0]
      const right = ctx.sample?.[1] ?? buf
      const tuningSt = num(p, "tuningSt", 0)
      const rootPitch = clamp(num(p, "rootPitch", 60), 0, 127)
      const aF = Math.max(0, (num(p, "attackMs", 0) * sr) / 1000)
      const rF = Math.max(0, (num(p, "releaseMs", 200) * sr) / 1000)
      const group = num(p, "chokeGroup", 0)
      const startMs = Math.max(0, num(p, "startMs", 0))
      const endMs = Math.max(0, num(p, "endMs", 0))
      const loop = bool(p, "loop", false)
      const loopStartMs = Math.max(0, num(p, "loopStartMs", 0))
      const reverse = bool(p, "reverse", false)
      const gain = db(num(p, "gainDb", 0))
      const curve = clamp(num(p, "velocityCurve", 1), 0.01, 8)
      const allocator = new VoiceAllocator(voiceCap(p, 64))
      const n0 = voices.length
      let startFrame = 0
      let endFrame = buf ? buf.length : 0
      if (buf && buf.length > 0) {
        startFrame = clamp(Math.round((startMs * sr) / 1000), 0, buf.length - 1)
        endFrame = endMs > 0
          ? clamp(Math.round((endMs * sr) / 1000), startFrame + 1, buf.length)
          : buf.length
      }
      const loopEnd = endFrame
      const loopStart = clamp(Math.round((loopStartMs * sr) / 1000), startFrame, Math.max(startFrame, loopEnd - 1))
      const loopLen = loopEnd - loopStart
      const mod = (v: number, m: number): number => ((v % m) + m) % m
      const spawnSampler = (ev: NoteEvent): void => {
        const start = Math.round(ev.offset)
        if (start >= l.length) return
        if (group > 0) for (const w of voices)
          w.life = Math.min(w.life, w.age)
        const age = Math.max(0, -start)
        const speed = 2 ** ((clamp(ev.pitch, 0, 127) - rootPitch + tuningSt) / 12)
        const vel = clamp(ev.velocity, 1, 127) / 127
        const amp = curve === 1 ? vel : vel ** curve
        const dir = reverse ? -1 : 1
        const initial = dir < 0 ? endFrame - 1 : startFrame
        let pos = initial + dir * age * speed
        let enteredLoop = false
        if (loop && loopLen > 1) {
          if (dir > 0) {
            // Play startFrame..loopEnd once, then wrap at loop end to loopStart.
            if (pos >= loopEnd) {
              pos = loopStart + mod(pos - loopEnd, loopLen)
              enteredLoop = true
            }
          } else if (pos < startFrame) {
            // Reverse plays endFrame-1..startFrame once ("attack" included),
            // then loops backwards loopEnd-1..loopStart.
            const wrapped = loopEnd + (pos - startFrame)
            pos = loopStart + mod(wrapped - loopStart, loopLen)
            enteredLoop = true
          }
        }
        let life: number
        if (buf && buf.length > 1 && ((loop && loopLen > 1) || ev.bendCents)) {
          life = Math.max(1, Math.max(0, Math.round(ev.durationFrames)) + rF)
        } else if (buf && buf.length > 1) {
          const bound = dir < 0
            ? Math.floor(Math.max(0, initial - startFrame) / Math.max(speed, 1e-6)) + 1
            : (endFrame - startFrame) / Math.max(speed, 1e-6)
          life = Math.min(Math.max(1, Math.max(0, Math.round(ev.durationFrames)) + rF), Math.max(1, bound))
        } else {
          life = 1
        }
        const nv: SamplerVoice = {
          start, age, life, pos, speed, amp, aF,
          bendCents: ev.bendCents, expression: ev.expression,
          dur: Math.max(0, Math.round(ev.durationFrames)), rF, dir, loop,
          loopStart, loopEnd, startFrame, endFrame, gain, enteredLoop,
          born: frame + start, order: order++, level: 0, releasing: false, lastL: 0, lastR: 0,
        }
        const victim = allocator.steal(voices, undefined, nv.born)
        if (victim) {
          declick.fold(victim.lastL, victim.lastR, frame + start)
          voices.splice(voices.indexOf(victim), 1)
          voiceSteals++
        }
        voices.push(nv)
      }
      if (!buf || buf.length === 0) {
        // No sample: in-flight voices age by the whole block; new spawns discarded.
        for (const v of voices.slice(0, n0)) v.age += l.length
        let cur = 0
        for (const ev of sortedNoteEvents(ctx.events)) {
          const off = Math.max(0, Math.min(l.length, Math.round(ev.offset)))
          if (off > cur) { for (let i = cur; i < off; i++) declick.apply(frame, i, l, r); cur = off }
          spawnSampler(ev)
        }
        for (let i = cur; i < l.length; i++) declick.apply(frame, i, l, r)
        voices = voices.slice(0, n0).filter((v) => v.age < v.life)
        frame += l.length
        return
      }
      const rbuf = right ?? buf
      const render = (a: number, b: number): void => {
      for (const v of voices) {
        let age = v.age
        const len = v.loopEnd - v.loopStart
        for (let i = Math.max(a, v.start); i < b; i++, age++) {
          if (age >= v.life) break
          if (v.loop && len > 1) {
            if (v.dir > 0) {
              if (v.pos >= v.loopEnd) {
                v.pos = v.loopStart + (((v.pos - v.loopEnd) % len) + len) % len
                v.enteredLoop = true
              }
            } else if (!v.enteredLoop) {
              if (v.pos < v.startFrame) {
                const wrapped = v.loopEnd + (v.pos - v.startFrame)
                v.pos = v.loopStart + (((wrapped - v.loopStart) % len) + len) % len
                v.enteredLoop = true
              }
            } else if (v.pos < v.loopStart) {
              v.pos = v.loopStart + (((v.pos - v.loopStart) % len) + len) % len
            }
          }
          let idx = Math.floor(v.pos)
          if (!v.loop) {
            if (v.dir > 0) {
              if (idx >= v.endFrame) { v.life = age; break } // sample exhausted
            } else if (idx < v.startFrame) {
              v.life = age; break
            }
          } else if (idx < 0 || idx >= buf.length - 1) {
            idx = clamp(idx, 0, buf.length - 2)
          }
          if (idx < 0 || idx > buf.length - 1) break
          const next = Math.min(buf.length - 1, idx + 1)
          const frac = v.pos - idx
          const attack = v.aF > 0 ? Math.min(1, Math.min(age, v.dur) / v.aF) : 1
          const release = age < v.dur ? 1 : v.rF > 0 ? 1 - (age - v.dur) / v.rF : 0
          const g = v.amp * attack * release * v.gain * expression(v, age)
          v.releasing = age >= v.dur
          v.level = Math.abs(g)
          const outL = (buf[idx]! * (1 - frac) + buf[next]! * frac) * g
          const outR = (rbuf[idx]! * (1 - frac) + rbuf[next]! * frac) * g
          v.lastL = outL; v.lastR = outR
          l[i] += outL; r[i] += outR
          v.pos += v.dir * v.speed * tuning(v, age)
          }
        v.age = age; v.start = 0
      }
      for (let i = a; i < b; i++) declick.apply(frame, i, l, r)
      voices = voices.filter((v) => v.age < v.life)
      }
      let cur = 0
      const evs = sortedNoteEvents(ctx.events)
      for (const ev of evs) {
        const off = Math.max(0, Math.min(l.length, Math.round(ev.offset)))
        if (off > cur) { render(cur, off); cur = off }
        spawnSampler(ev)
      }
      render(cur, l.length)
      voices = voices.filter((v) => v.age < v.life)
      frame += l.length
    },
    telemetry: () => ({ voices: voices.length, voiceSteals }),
  }
}

const gateDevice = (p: Params, sr: number): Built => {
  let env = 0
  let hold = 0
  let gr = 0 // last block peak reduction, positive dB
  let grPeak = 0 // device lifetime peak reduction, positive dB
  return {
    id: "stock.gate", type: "stock.gate", params: p, latency: 0,
    captureState: () => Float64Array.of(env, hold, gr, grPeak),
    restoreState: (s) => {
      if (s.length !== 4) throw new Error("stock.gate: invalid state snapshot")
      env = s[0]!; hold = s[1]!; gr = s[2]!; grPeak = s[3]!
    },
    reset() { env = 0; hold = 0; gr = 0; grPeak = 0 },
    process(l, r, ctx = {}) {
      const thr = num(p, "thresholdDbfs", -40)
      const atkC = coef(num(p, "attackMs", 1), sr)
      const relC = coef(num(p, "releaseMs", 100), sr)
      const holdFrames = Math.max(0, Math.round((num(p, "holdMs", 50) * sr) / 1000))
      const closed = db(clamp(num(p, "rangeDb", -80), -100, 0))
      const keyL = ctx.sidechain?.[0] ?? l
      const keyR = ctx.sidechain?.[1] ?? r
      let blockGr = 0
      for (let i = 0; i < l.length; i++) {
        const a = Math.max(Math.abs(keyL[i]!), Math.abs(keyR[i]!))
        const detDb = 20 * Math.log10(Math.max(a, 1e-6))
        let target: number
        if (detDb >= thr) { hold = holdFrames; target = 1 }
        else if (hold > 0) { hold--; target = 1 }
        else target = 0
        env += (target - env) * (target > env ? atkC : relC)
        const g = closed + (1 - closed) * env
        l[i] = l[i]! * g
        r[i] = r[i]! * g
        const red = Math.max(0, -20 * Math.log10(Math.max(g, 1e-6)))
        if (red > blockGr && (!ctx.meter || (i >= ctx.meter.from && i < ctx.meter.until))) blockGr = red
      }
      gr = blockGr
      if (ctx.meter) ctx.meter.values.gainReductionDb = ctx.meter.values.peakGainReductionDb =
        Math.max(ctx.meter.values.gainReductionDb ?? 0, gr)
      if (blockGr > grPeak) grPeak = blockGr
    },
    telemetry: () => ({ gainReductionDb: gr, peakGainReductionDb: grPeak }),
  }
}

const chorusRead = (buf: Float32Array, pos: number): number => {
  const size = buf.length
  let q = pos % size
  if (q < 0) q += size
  // Adding size to a tiny negative remainder can round up to size itself.
  if (q === size) q = 0
  const i0 = Math.floor(q)
  const i1 = (i0 + 1) % size
  const f = q - i0
  return buf[i0]! * (1 - f) + buf[i1]! * f
}

const chorusDevice = (p: Params, sr: number): Built => {
  const size = Math.ceil((42 * sr) / 1000) + 8 // 2 ms base + 2 * 20 ms max depth
  const bufL = new Float32Array(size)
  const bufR = new Float32Array(size)
  let wp = 0
  let ph = 0
  return {
    id: "stock.chorus", type: "stock.chorus", params: p, latency: 0,
    reset() { bufL.fill(0); bufR.fill(0); wp = 0; ph = 0 },
    process(l, r) {
      const rate = clamp(num(p, "rateHz", 0.5), 0.05, 10)
      const depth = clamp(num(p, "depthMs", 3), 0, 20)
      const voices = clamp(Math.round(num(p, "voices", 2)), 1, 4)
      const mix = clamp(num(p, "mix", 0.5), 0, 1)
      const stereo = bool(p, "stereo", true)
      const baseMs = 2 + depth
      for (let i = 0; i < l.length; i++) {
        const dryL = l[i]!; const dryR = r[i]!
        bufL[wp] = dryL; bufR[wp] = dryR
        let wL = 0; let wR = 0
        for (let v = 0; v < voices; v++) {
          const off = v / voices
          const phL = ph + off
          const phR = ph + off + (stereo ? 0.25 : 0)
          const dL = clamp((baseMs + depth * Math.sin(2 * Math.PI * phL)) * sr / 1000, 0.1, size - 2)
          const dR = clamp((baseMs + depth * Math.sin(2 * Math.PI * phR)) * sr / 1000, 0.1, size - 2)
          wL += chorusRead(bufL, wp - dL)
          wR += chorusRead(bufR, wp - dR)
        }
        wL /= voices; wR /= voices
        l[i] = dryL * (1 - mix) + wL * mix
        r[i] = dryR * (1 - mix) + wR * mix
        ph += rate / sr
        if (ph >= 1) ph -= Math.floor(ph)
        wp = (wp + 1) % size
      }
    },
    telemetry: () => ({}),
  }
}

const tapeDevice = (p: Params, sr: number, options?: DeviceBuildOptions): Built => {
  const size = Math.ceil((32 * sr) / 1000) + 8 // 2 + 2 * (10 + 3) ms max
  const bufL = new Float32Array(size)
  const bufR = new Float32Array(size)
  let wp = 0
  let wowPh = 0
  let flutPh = 0
  let lpL = 0; let lpR = 0
  let seedL = 0x1234567
  let seedR = 0x89abcdef
  return {
    id: "stock.tape", type: "stock.tape", params: p,
    reset() {
      bufL.fill(0); bufR.fill(0); wp = 0; wowPh = 0; flutPh = 0; lpL = 0; lpR = 0
      seedL = 0x1234567; seedR = 0x89abcdef
    },
    get latency() {
      const ms = options?.tapeLatencyMs ?? tapeLatencyMs(p)
      return Math.round((ms * sr) / 1000)
    },
    process(l, r) {
      const driveDb = clamp(num(p, "driveDb", 0), 0, 36)
      const drive = db(driveDb)
      const norm = Math.tanh(Math.min(drive, 4))
      const wowDepth = clamp(num(p, "wowDepthMs", 0), 0, 10)
      const wowRate = clamp(num(p, "wowRateHz", 0.5), 0.05, 10)
      const flutDepth = clamp(num(p, "flutterDepthMs", 0), 0, 3)
      const flutRate = clamp(num(p, "flutterRateHz", 8), 1, 20)
      const hissLevel = clamp(num(p, "hissLevel", 0), 0, 1)
      const toneHz = clamp(num(p, "toneHz", 20000), 500, 20000)
      const tk = 1 - Math.exp((-2 * Math.PI * toneHz) / sr)
      // The graph compensates one fixed frame count for the whole render.
      // Modulation moves around this centre even on a zero-depth plateau.
      const baseMs = Math.round((options?.tapeLatencyMs ?? tapeLatencyMs(p)) * sr / 1000) * 1000 / sr
      const idle = baseMs === 0
      for (let i = 0; i < l.length; i++) {
        let xL = l[i]!; let xR = r[i]!
        if (driveDb > 0) {
          xL = driveSat(xL, drive, norm, driveDb)
          xR = driveSat(xR, drive, norm, driveDb)
        }
        if (idle) {
          // Keep delay history/phase coherent for later automation, but output without the fixed delay.
          bufL[wp] = xL; bufR[wp] = xR
          lpL += tk * (xL - lpL); lpR += tk * (xR - lpR)
          if (toneHz >= 20000) { l[i] = xL; r[i] = xR } else { l[i] = lpL; r[i] = lpR }
          wp = (wp + 1) % size
          continue
        }
        bufL[wp] = xL; bufR[wp] = xR
        const wow = wowDepth !== 0 ? Math.sin(2 * Math.PI * wowPh) * wowDepth : 0
        const flutter = flutDepth !== 0 ? Math.sin(2 * Math.PI * flutPh) * flutDepth : 0
        const delayL = clamp((baseMs + wow + flutter) * sr / 1000, 0.1, size - 2)
        const delayRPh = wowDepth !== 0 || flutDepth !== 0
          ? clamp((baseMs + (wowDepth !== 0 ? Math.sin(2 * Math.PI * (wowPh + 0.13)) * wowDepth : 0)
            + (flutDepth !== 0 ? Math.sin(2 * Math.PI * (flutPh + 0.17)) * flutDepth : 0)) * sr / 1000, 0.1, size - 2)
          : delayL
        let yL = chorusRead(bufL, wp - delayL)
        let yR = chorusRead(bufR, wp - delayRPh)
        lpL += tk * (yL - lpL); lpR += tk * (yR - lpR)
        if (hissLevel !== 0) {
          seedL = (Math.imul(seedL, 1664525) + 1013904223) >>> 0
          seedR = (Math.imul(seedR, 1664525) + 1013904223) >>> 0
          l[i] = lpL + (seedL / 2147483648 - 1) * hissLevel
          r[i] = lpR + (seedR / 2147483648 - 1) * hissLevel
        } else { l[i] = lpL; r[i] = lpR }
        wowPh += wowRate / sr; if (wowPh >= 1) wowPh -= Math.floor(wowPh)
        flutPh += flutRate / sr; if (flutPh >= 1) flutPh -= Math.floor(flutPh)
        wp = (wp + 1) % size
      }
    },
    telemetry: () => ({}),
  }
}

// ---- stock.convolver: uniform partitioned FFT overlap-save -----------------
// Deterministic IR generation (seeded LCG velvet noise + analytic early reflections),
// zero-DC (demeaned per channel), so legacy probes/bounces stay bit-stable.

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

interface IrSpec { frames: number; rt60: number; early: number[]; dampHz: number; velvet: number }
/** Preset geometry in seconds at any rate (frames/resampled by generation). */
const IR_PRESETS: Record<string, IrSpec> = {
  studio_room: { frames: 1.8, rt60: 0.9, early: [0.011, 0.019, 0.027, 0.041, 0.063, 0.089], dampHz: 6000, velvet: 180 },
  warm_plate: { frames: 2.4, rt60: 1.4, early: [0.007, 0.013, 0.021, 0.034, 0.052], dampHz: 3500, velvet: 120 },
  concert_hall: { frames: 3.8, rt60: 2.2, early: [0.017, 0.029, 0.043, 0.067, 0.098, 0.141, 0.203], dampHz: 4500, velvet: 260 },
  tight_chamber: { frames: 0.7, rt60: 0.35, early: [0.005, 0.009, 0.015, 0.023], dampHz: 9000, velvet: 320 },
}

function syntheticIr(preset: string, sr: number, trim: number): [Float64Array, Float64Array] {
  const spec = IR_PRESETS[preset] ?? IR_PRESETS.studio_room!
  const frames = Math.max(16, Math.min(Math.round(spec.frames * trim * sr), 30 * sr))
  const rt = Math.max(0.05, spec.rt60 * trim)
  const rand = mulberry32(0x5eed_1234 ^ (preset.length * 7919) ^ Math.round(sr))
  const mk = (seedOff: number, earlySign: number): Float64Array => {
    const r = mulberry32((0x5eed_1234 ^ (preset.length * 7919) ^ Math.round(sr) ^ seedOff) >>> 0)
    const ir = new Float64Array(frames)
    void rand
    // diffuse velvet tail: sparse impulses, exponential decay (RT60), frequency-dependent damping via 1-pole LP
    const lp = 1 - Math.exp((-2 * Math.PI * spec.dampHz) / sr)
    let lpState = 0
    const dense = new Float64Array(frames)
    for (let i = 0; i < frames; i++) {
      const decay = 10 ** ((-3 * (i / sr)) / rt)
      dense[i] = (r() * 2 - 1) * decay * 0.35
    }
    // velvet sparsification: keep one signed pulse per (frames/velvet) window
    const win = Math.max(1, Math.floor(frames / spec.velvet))
    for (let w = 0; w < frames; w += win) {
      const pos = Math.min(frames - 1, w + Math.floor(r() * win))
      const sign = r() < 0.5 ? -1 : 1
      const decay = 10 ** ((-3 * (pos / sr)) / rt)
      ir[pos] += sign * decay * 0.9
      const smooth = 0.3 * decay
      if (pos + 1 < frames) ir[pos + 1] += sign * smooth
    }
    for (let i = 0; i < frames; i++) ir[i] += dense[i]
    // early reflections: discrete taps with alternating sign, LP'd lightly
    for (let k = 0; k < spec.early.length; k++) {
      const at = Math.round(spec.early[k]! * sr)
      if (at >= frames) continue
      const amp = earlySign * (k % 2 === 0 ? 1 : -0.7) * 0.28 * 10 ** ((-3 * (at / sr)) / rt)
      ir[at] += amp
      if (at + 1 < frames) ir[at + 1] += amp * 0.35
    }
    for (let i = 0; i < frames; i++) { lpState += lp * (ir[i]! - lpState); ir[i] = lpState }
    // normalize energy, then demean (zero DC)
    let e = 0
    for (let i = 0; i < frames; i++) e += ir[i]! * ir[i]!
    const n = e > 0 ? 1 / Math.sqrt(e) : 0
    let sum = 0
    for (let i = 0; i < frames; i++) { ir[i] = ir[i]! * n; sum += ir[i]! }
    const mean = sum / frames
    for (let i = 0; i < frames; i++) ir[i] -= mean
    windowDemean(ir)
    return ir
  }
  return [mk(0, 1), mk(1, -1)]
}
function windowDemean(x: Float64Array): void {
  // remove residual low-frequency drift in 100 ms windows (keeps DC ~0)
  const w = 4800
  for (let s = 0; s < x.length; s += w) {
    const end = Math.min(x.length, s + w)
    let sum = 0
    for (let i = s; i < end; i++) sum += x[i]!
    const m = sum / Math.max(1, end - s)
    for (let i = s; i < end; i++) x[i] -= m
  }
}

function loadIrAsset(hash: string, projectDir: string | undefined, sr: number): [Float32Array, Float32Array] {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("stock.convolver: invalid asset hash " + hash)
  let bytes: Uint8Array | undefined
  if (projectDir) {
    const file = join(projectDir, "assets", hash)
    if (!existsSync(file)) throw new Error("stock.convolver: missing asset " + hash)
    bytes = readFileSync(file)
  }
  if (!bytes) throw new Error("stock.convolver: asset " + hash + " not resolvable: pass decoded IR channels (library.renderInputs → irAssets) or projectDir")
  const wav = decodeWav(bytes)
  if (wav.sampleRate !== sr) throw new Error("stock.convolver: IR asset is " + wav.sampleRate + " Hz, expected " + sr + " Hz")
  const l = wav.channels[0]!
  const r = wav.channels[1] ?? l
  return [l, r]
}

// FFT plan (power-of-two, cached twiddles) — same scheme as perception.ts
interface Fft2Plan { rev: Uint32Array; cos: Float64Array; sin: Float64Array }
const fft2Plans = new Map<number, Fft2Plan>()
function fft2Plan(n: number): Fft2Plan {
  let p = fft2Plans.get(n)
  if (p) return p
  const rev = new Uint32Array(n)
  const bits = Math.round(Math.log2(n))
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1); rev[i] = r }
  const half = n >> 1
  const cos = new Float64Array(half), sin = new Float64Array(half)
  for (let k = 0; k < half; k++) { const a = (-2 * Math.PI * k) / n; cos[k] = Math.cos(a); sin[k] = Math.sin(a) }
  p = { rev, cos, sin }; fft2Plans.set(n, p); return p
}
function fft2(re: Float64Array, im: Float64Array, plan: Fft2Plan, inverse: boolean): void {
  const n = re.length, rev = plan.rev, cos = plan.cos, sin = plan.sin
  for (let i = 0; i < n; i++) {
    const j = rev[i]!
    if (i < j) { const tr = re[i]!; re[i] = re[j]!; re[j] = tr; const ti = im[i]!; im[i] = im[j]!; im[j] = ti }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size
    for (let i = 0; i < n; i += size) {
      for (let k = 0, tw = 0; k < half; k++, tw += step) {
        const wr = cos[tw]!, wi = (inverse ? -sin[tw]! : sin[tw]!)
        const a = i + k, b = a + half
        const xr = re[b]! * wr - im[b]! * wi, xi = re[b]! * wi + im[b]! * wr
        const ur = re[a]!, ui = im[a]!
        re[a] = ur + xr; im[a] = ui + xi; re[b] = ur - xr; im[b] = ui - xi
      }
    }
  }
  if (inverse) { const s = 1 / n; for (let i = 0; i < n; i++) { re[i] = re[i]! * s; im[i] = im[i]! * s } }
}

const PART = CONVOLVER_PART // partition size (frames); FFT size = 2*PART (overlap-save, linear conv per partition)

/** Spectral heap bytes for a `irFrames`-frame IR: twiddles + block/acc scratch + partitioned
 *  spectra and input history (the PartitionedConvolver Layout, 8-aligned, header included).
 *  Unknown IR length (projectDir resolution at build time) plans the minimum one partition. */
export const convolverAllocationBytes = (irFrames: number): number => {
  const sz = PART * 2
  const big = Math.max(1, Math.ceil(Math.max(0, irFrames) / PART)) * sz * 2
  return 8 + 44 * sz + 32 * big
}

class PartitionedConvolver {
  readonly nParts: number
  readonly irFrames: number
  private readonly size = PART * 2
  private readonly plan = fft2Plan(this.size)
  // All spectral state lives in one Heap so the wasm kernels and the TS reference share the exact layout.
  private readonly heap: Heap
  // H[partition][bin] complex spectra, per output channel (2): [part*size + bin*2 + (0=re,1=im)]
  private readonly spec: Float64Array[]
  private readonly inHist: Float64Array[] // per input channel ring of past spectra blocks
  private readonly blockRe: Float64Array
  private readonly blockIm: Float64Array
  private readonly accRe: Float64Array
  private readonly accIm: Float64Array
  private readonly rev: Uint32Array
  private readonly cos: Float64Array
  private readonly sin: Float64Array
  private histPos = 0
  private histFilled = 0
  tailFrames = 0

  constructor(irL: Float64Array | Float32Array, irR: Float64Array | Float32Array, mode?: KernelMode) {
    this.irFrames = Math.max(1, irL.length)
    this.nParts = Math.ceil(this.irFrames / PART)
    this.tailFrames = Math.max(0, (this.nParts - 1) * PART + PART)
    const sz = this.size, big = this.nParts * sz * 2
    const lay = new Layout()
    const oRev = lay.reserve(sz * 4), oCos = lay.reserve(sz * 4), oSin = lay.reserve(sz * 4)
    const oBlk = lay.reserve(sz * 8 * 4), oSpec = lay.reserve(big * 8 * 2), oHist = lay.reserve(big * 8 * 2)
    this.heap = new Heap(lay, mode)
    const h = this.heap
    this.rev = h.u32(oRev, sz); this.cos = h.f64(oCos, sz / 2); this.sin = h.f64(oSin, sz / 2)
    this.rev.set(this.plan.rev); this.cos.set(this.plan.cos); this.sin.set(this.plan.sin)
    this.blockRe = h.f64(oBlk, sz); this.blockIm = h.f64(oBlk + sz * 8, sz)
    this.accRe = h.f64(oBlk + sz * 16, sz); this.accIm = h.f64(oBlk + sz * 24, sz)
    this.spec = [h.f64(oSpec, big), h.f64(oSpec + big * 8, big)]
    this.inHist = [h.f64(oHist, big), h.f64(oHist + big * 8, big)]
    this.fillSpectrum(0, irL)
    this.fillSpectrum(1, irR)
  }
  dispose(): void { this.heap.dispose() }
  reset(): void {
    this.prevL.fill(0); this.prevR.fill(0)
    for (const h of this.inHist) h.fill(0)
    this.blockRe.fill(0); this.blockIm.fill(0); this.accRe.fill(0); this.accIm.fill(0)
    this.histPos = 0; this.histFilled = 0
  }
  /** In-place FFT of (re, im): wasm kernel, or the pure-TS reference with identical twiddles. */
  private fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
    const k = this.heap.k
    if (k) k.fft(ptr(re), ptr(im), ptr(this.rev), ptr(this.cos), ptr(this.sin), this.size, inverse ? 1 : 0)
    else fft2(re, im, this.plan, inverse)
  }
  private fillSpectrum(out: number, ir: Float64Array | Float32Array): void {
    const re = this.blockRe, im = this.blockIm
    for (let part = 0; part < this.nParts; part++) {
      re.fill(0); im.fill(0)
      const start = part * PART
      for (let i = 0; i < PART && start + i < ir.length; i++) re[i] = ir[start + i]!
      this.fft(re, im, false)
      const dst = this.spec[out]!
      for (let b = 0; b < this.size; b++) { dst[(part * this.size + b) * 2] = re[b]!; dst[(part * this.size + b) * 2 + 1] = im[b]! }
    }
  }
  /** Spectral multiply-accumulate of the input-spectrum history against the IR partitions into accRe/accIm. */
  private mac(out: number): void {
    const k = this.heap.k
    if (k) { k.mac(ptr(this.inHist[out]!), ptr(this.spec[out]!), ptr(this.accRe), ptr(this.accIm), this.size, this.nParts, this.histPos, this.histFilled); return }
    this.accRe.fill(0); this.accIm.fill(0)
    const hist = this.inHist[out]!
    const sp = this.spec[out]!
    for (let lag = 0; lag < this.histFilled; lag++) {
      const hi = ((this.histPos - 1 - lag) % this.nParts + this.nParts) % this.nParts
      const baseH = hi * this.size * 2, baseS = lag * this.size * 2
      for (let b = 0; b < this.size; b++) {
        const hr = hist[baseH + b * 2]!, hi2 = hist[baseH + b * 2 + 1]!
        const sr2 = sp[baseS + b * 2]!, si2 = sp[baseS + b * 2 + 1]!
        this.accRe[b] = this.accRe[b]! + (hr * sr2 - hi2 * si2)
        this.accIm[b] = this.accIm[b]! + (hr * si2 + hi2 * sr2)
      }
    }
  }
  /** Push one PART-frame block (inL/inR), return wet block into outL/outR (length PART). */
  processBlock(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array): void {
    // overlap-save: FFT of [prev PART | curr PART] per input channel
    for (let ch = 0; ch < 2; ch++) {
      const src = ch === 0 ? inL : inR
      const re = this.blockRe, im = this.blockIm
      re.fill(0); im.fill(0)
      const hist = this.inHist[ch]!
      const prev = this.prevBlock(ch)
      for (let i = 0; i < PART; i++) re[i] = prev[i]!
      for (let i = 0; i < PART; i++) re[PART + i] = src[i]!
      this.fft(re, im, false)
      const pos = this.histPos
      for (let b = 0; b < this.size; b++) { hist[(pos * this.size + b) * 2] = re[b]!; hist[(pos * this.size + b) * 2 + 1] = im[b]! }
      this.setPrevBlock(ch, src)
    }
    this.histPos = (this.histPos + 1) % this.nParts
    if (this.histFilled < this.nParts) this.histFilled++
    for (let out = 0; out < 2; out++) { // L->Lp, R->Rp (mono source duplicated by caller)
      this.mac(out)
      this.fft(this.accRe, this.accIm, true)
      const dst = out === 0 ? outL : outR
      for (let i = 0; i < PART; i++) dst[i] = this.accRe[PART + i]!
    }
  }
  private readonly prevL = new Float32Array(PART)
  private readonly prevR = new Float32Array(PART)
  private prevBlock(ch: number): Float32Array { return ch === 0 ? this.prevL : this.prevR }
  private setPrevBlock(ch: number, src: Float32Array): void { this.prevBlock(ch).set(src) }
}

const convolverDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const preset = str(p, "preset", "studio_room")
  const trim = clamp(num(p, "decayTrimS", 1), 0.1, 4)
  let irL: Float64Array | Float32Array, irR: Float64Array | Float32Array
  let irFrames = 0
  const assetHash = options.irAsset ?? (typeof p.asset === "string" ? p.asset : undefined)
  if (options.irChannels) {
    [irL, irR] = options.irChannels; irFrames = irL.length
    irL = Float64Array.from(irL); irR = Float64Array.from(irR)
  } else if (assetHash) {
    const [a, b] = loadIrAsset(assetHash, options.projectDir, sr)
    irL = Float64Array.from(a); irR = Float64Array.from(b); irFrames = irL.length
  } else {
    [irL, irR] = syntheticIr(preset, sr, trim); irFrames = irL.length
  }
  // apply decayTrim for asset IRs by truncating/exp-weighting: scale tail via simple truncation + weighting
  if (assetHash || options.irChannels) {
    const target = Math.max(16, Math.round(irFrames * trim))
    const apply = (src: Float64Array): Float64Array => {
      const out = new Float64Array(Math.min(target, src.length))
      for (let i = 0; i < out.length; i++) out[i] = src[i]!
      const trimmed = out.length < src.length
      const fadeLen = trimmed ? Math.max(1, Math.round(out.length * 0.2)) : 0
      const expK = trimmed ? 3 * (1 / trim - 1) : 0
      const fade = (i: number): number => {
        const k = i - (out.length - fadeLen)
        if (k < 0) return 1
        return 0.5 * (1 + Math.cos(Math.PI * (fadeLen <= 1 ? 1 : k / (fadeLen - 1))))
      }
      if (trimmed) for (let i = 0; i < out.length; i++) out[i] = out[i]! * Math.exp((-expK * i) / out.length) * fade(i)
      let e = 0; for (let i = 0; i < out.length; i++) e += out[i]! * out[i]!
      const n = e > 0 ? 1 / Math.sqrt(e) : 0
      let sum = 0; for (let i = 0; i < out.length; i++) { out[i] = out[i]! * n; sum += out[i]! }
      const m = sum / out.length; for (let i = 0; i < out.length; i++) out[i] -= m
      if (trimmed) for (let i = out.length - fadeLen; i < out.length; i++) out[i] = out[i]! * fade(i)
      return out
    }
    irL = apply(irL as Float64Array); irR = apply(irR as Float64Array); irFrames = irL.length
  }
  const conv = new PartitionedConvolver(irL, irR, options.kernels)
  const hp = [new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)]
  const lp = [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]
  const maxPre = Math.max(2, Math.round((500 * sr) / 1000) + 2)
  const preL = new Float32Array(maxPre); const preR = new Float32Array(maxPre)
  let preWp = 0
  const inL = new Float32Array(PART); const inR = new Float32Array(PART)
  const wetL = new Float32Array(PART); const wetR = new Float32Array(PART)
  // The wet path is uniformly delayed by PART (overlap-save read-after-block). Delay dry by the same
  // PART so dry/wet stay aligned internally; Device.latency/mixer latencyOf=PART let bounce trim it.
  const dryLatL = new Float32Array(PART); const dryLatR = new Float32Array(PART)
  let dryLatPos = 0
  let fill = 0
  let wetPos = 0
  let peak = 0
  return {
    id: "stock.convolver", type: "stock.convolver", params: p, latency: PART,
    reset() {
      conv.reset(); hp[0].reset(); hp[1].reset(); lp[0].reset(); lp[1].reset()
      preL.fill(0); preR.fill(0); preWp = 0
      inL.fill(0); inR.fill(0); wetL.fill(0); wetR.fill(0)
      dryLatL.fill(0); dryLatR.fill(0); dryLatPos = 0; fill = 0; wetPos = 0; peak = 0
    },
    process(l, r) {
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const width = clamp(num(p, "width", 1), 0, 2)
      const outG = db(num(p, "outputGainDb", 0))
      const pre = clamp(Math.round((num(p, "preDelayMs", 10) * sr) / 1000), 0, maxPre - 2)
      hp[0].set("hp", clamp(num(p, "hpHz", 20), 20, 20000), 0.707, 0, sr)
      hp[1].set("hp", clamp(num(p, "hpHz", 20), 20, 20000), 0.707, 0, sr)
      lp[0].set("lp", clamp(num(p, "lpHz", 20000), 20, 20000), 0.707, 0, sr)
      lp[1].set("lp", clamp(num(p, "lpHz", 20000), 20, 20000), 0.707, 0, sr)
      for (let i = 0; i < l.length; i++) {
        const xInL = l[i]!; const xInR = r[i]!
        const dryL = dryLatL[dryLatPos]!; const dryR = dryLatR[dryLatPos]!
        dryLatL[dryLatPos] = xInL; dryLatR[dryLatPos] = xInR
        if (++dryLatPos === PART) dryLatPos = 0
        preL[preWp] = xInL; preR[preWp] = xInR
        const rp = (((preWp - pre) % maxPre) + maxPre) % maxPre
        let xL = preL[rp]!; let xR = preR[rp]!
        preWp = (preWp + 1) % maxPre
        xL = lp[0].run(hp[0].run(xL)); xR = lp[1].run(hp[1].run(xR))
        inL[fill] = xL; inR[fill] = xR; fill++
        const wp = wetPos % PART
        wetPos++
        const wL = wetL[wp]!, wR = wetR[wp]!
        const m = (wL + wR) / 2, s = ((wL - wR) / 2) * width
        const oL = (dryL * (1 - mix) + mix * (m + s)) * outG
        const oR = (dryR * (1 - mix) + mix * (m - s)) * outG
        l[i] = oL; r[i] = oR
        const a = Math.max(Math.abs(oL), Math.abs(oR))
        if (a > peak) peak = a
        // Swap the wet block only after this sample was read: every output sample then comes from the same
        // (previous) block, a uniform PART-frame delay. Doing it before the read made each 512th sample come
        // from the new block, a 93.75 Hz seam impulse train that read as broadband hiss.
        if (fill === PART) {
          conv.processBlock(inL, inR, wetL, wetR)
          fill = 0
          inL.fill(0); inR.fill(0)
        }
      }
      for (const f of [...hp, ...lp]) f.flushDenormals()
    },
    telemetry: () => ({ tailMs: num(p, "preDelayMs", 10) + irFrames * 1000 / sr, peak }),
    dispose: () => conv.dispose(),
  }
}

const bitcrusherDevice = (p: Params, sr: number): Built => {
  void sr
  let holdL = 0; let holdR = 0; let count = 0
  return {
    id: "stock.bitcrusher", type: "stock.bitcrusher", params: p, latency: 0,
    reset() { holdL = 0; holdR = 0; count = 0 },
    captureState: () => Float64Array.of(holdL, holdR, count),
    restoreState: (s) => {
      if (s.length !== 3) throw new Error("stock.bitcrusher: invalid state snapshot")
      holdL = s[0]!; holdR = s[1]!; count = s[2]!
    },
    process(l, r) {
      const bits = clamp(Math.round(num(p, "bits", 8)), 1, 16)
      const ds = clamp(Math.round(num(p, "downsample", 1)), 1, 64)
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const levels = 2 ** (bits - 1)
      const q = (x: number): number => Math.round(clamp(x, -1, 1) * levels) / levels
      for (let i = 0; i < l.length; i++) {
        if (count % ds === 0) { holdL = q(l[i]!); holdR = q(r[i]!) }
        count++
        l[i] = l[i]! * (1 - mix) + holdL * mix
        r[i] = r[i]! * (1 - mix) + holdR * mix
      }
    },
    telemetry: () => ({}),
  }
}

const filterDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  const sFr = smoothFramesFor("stock.filter", options, sr)
  // Parameter-space smoothers: log2(cutoff), log2(q), driveDb, mix (init snapped).
  const smCut = new Smoother(Math.log2(clamp(num(p, "cutoffHz", 1000), 20, sr * 0.49)))
  const smQ = new Smoother(Math.log2(clamp(num(p, "q", 0.707), 0.05, 10)))
  const smDrive = new Smoother(clamp(num(p, "driveDb", 0), 0, 24))
  const smMix = new Smoother(clamp(num(p, "mix", 1), 0, 1))
  const fCut = sFr("cutoffHz"), fQ = sFr("q"), fDrive = sFr("driveDb"), fMix = sFr("mix")
  // Last design actually applied to the biquads (NaN = none yet): steady-state
  // samples skip Biq.set() entirely (N8); retunes set L and copy coeffs to R.
  let appliedCut = NaN
  let appliedQ = NaN
  let appliedMode = ""
  let appliedLp24 = false
  // Per-channel resonant biquad (lp/hp/bp/notch); lp24 cascades a second lp
  // stage for a 4-pole 24 dB/oct slope. driveDb pre-gains into a normalized
  // tanh (0 dB = transparent); lfoRateHz/lfoDepth sweep the cutoff ±depth
  // octaves with one shared phase (deterministic stereo).
  const bL = [new Biq("lp", 1000, 0.707, 0, sr), new Biq("lp", 1000, 0.707, 0, sr)]
  const bR = [new Biq("lp", 1000, 0.707, 0, sr), new Biq("lp", 1000, 0.707, 0, sr)]
  let lfoPh = 0
  return {
    id: "stock.filter", type: "stock.filter", params: p, latency: 0,
    reset() {
      for (const b of [bL[0]!, bL[1]!, bR[0]!, bR[1]!]) b.reset(); lfoPh = 0
      for (const sm of [smCut, smQ, smDrive, smMix]) sm.snap(sm.tgt)
      appliedCut = NaN; appliedQ = NaN; appliedMode = ""; appliedLp24 = false
    },
    captureState() {
      const out = new Float64Array(4 * BIQ_STATE_LEN + 4 * 4 + 1)
      let o = 0
      for (const b of [bL[0]!, bL[1]!, bR[0]!, bR[1]!]) o = b.writeState(out, o)
      o = smCut.writeTo(out, o); o = smQ.writeTo(out, o); o = smDrive.writeTo(out, o); o = smMix.writeTo(out, o)
      out[o] = lfoPh
      return out
    },
    restoreState(s) {
      if (s.length !== 4 * BIQ_STATE_LEN + 4 * 4 + 1) throw new Error("stock.filter: invalid state snapshot")
      let o = 0
      for (const b of [bL[0]!, bL[1]!, bR[0]!, bR[1]!]) o = b.readState(s, o)
      o = smCut.readFrom(s, o); o = smQ.readFrom(s, o); o = smDrive.readFrom(s, o); o = smMix.readFrom(s, o)
      lfoPh = s[o]!
      appliedCut = NaN; appliedQ = NaN; appliedMode = ""; appliedLp24 = false // force one re-derive from restored smoothers
    },
    process(l, r) {
      const mode = str(p, "mode", "lp")
      const lp24 = mode === "lp24"
      const stageType = lp24 ? "lp" : mode
      const cutoffT = clamp(num(p, "cutoffHz", 1000), 20, sr * 0.49)
      const qT = clamp(num(p, "q", 0.707), 0.05, 10)
      const driveDbT = clamp(num(p, "driveDb", 0), 0, 24)
      const mixT = clamp(num(p, "mix", 1), 0, 1)
      smCut.setTarget(Math.log2(cutoffT), fCut); smQ.setTarget(Math.log2(qT), fQ)
      smDrive.setTarget(driveDbT, fDrive); smMix.setTarget(mixT, fMix)
      const rate = clamp(num(p, "lfoRateHz", 1), 0.05, 40)
      const depth = clamp(num(p, "lfoDepth", 0), 0, 1)
      for (let i = 0; i < l.length; i++) {
        const dryL = l[i]!; const dryR = r[i]!
        const cutoff = 2 ** smCut.next()
        const q = 2 ** smQ.next()
        const driveDb = smDrive.next()
        const mix = smMix.next()
        let xL = dryL; let xR = dryR
        if (driveDb > 0) {
          const drive = db(driveDb)
          const driveNorm = Math.tanh(Math.min(drive, 4))
          xL = driveSat(xL, drive, driveNorm, driveDb)
          xR = driveSat(xR, drive, driveNorm, driveDb)
        }
        const lfo = depth > 0 ? Math.sin(2 * Math.PI * lfoPh) : 0
        const cut = clamp(cutoff * 2 ** (depth * lfo), 20, sr * 0.49)
        // N8: no trig retune when nothing moved (steady state, depth 0); L set once, R copies.
        if (cut !== appliedCut || q !== appliedQ || stageType !== appliedMode || lp24 !== appliedLp24) {
          appliedCut = cut; appliedQ = q; appliedMode = stageType; appliedLp24 = lp24
          bL[0]!.set(stageType, cut, q, 0, sr); bR[0]!.copyCoeffsFrom(bL[0]!)
          if (lp24) { bL[1]!.set("lp", cut, q, 0, sr); bR[1]!.copyCoeffsFrom(bL[1]!) }
        }
        let wL = bL[0]!.run(xL); let wR = bR[0]!.run(xR)
        if (lp24) { wL = bL[1]!.run(wL); wR = bR[1]!.run(wR) }
        l[i] = dryL * (1 - mix) + wL * mix
        r[i] = dryR * (1 - mix) + wR * mix
        lfoPh += rate / sr
        if (lfoPh >= 1) lfoPh -= Math.floor(lfoPh)
      }
      for (const b of [bL[0]!, bL[1]!, bR[0]!, bR[1]!]) b.flushDenormals()
    },
    telemetry: () => ({}),
  }
}

const flangerDevice = (p: Params, sr: number): Built => {
  // Modulated short delay with a feedback comb. The right channel's LFO is
  // offset by stereoPhase (fraction of a cycle), so a mono input still widens
  // deterministically. Allocation bound: schema maxima (20 ms delay + 10 ms
  // depth) plus margin.
  const size = Math.ceil(32 * sr / 1000) + 8
  const bufL = new Float32Array(size)
  const bufR = new Float32Array(size)
  let wp = 0
  let ph = 0
  return {
    id: "stock.flanger", type: "stock.flanger", params: p, latency: 0,
    reset() { bufL.fill(0); bufR.fill(0); wp = 0; ph = 0 },
    process(l, r) {
      const rate = clamp(num(p, "rateHz", 0.5), 0.05, 10)
      const depth = clamp(num(p, "depthMs", 3), 0, 10)
      const base = clamp(num(p, "delayMs", 5), 0, 20)
      const fb = clamp(num(p, "feedback", 0.4), 0, 0.95)
      const stPh = clamp(num(p, "stereoPhase", 0.25), 0, 1)
      const mix = clamp(num(p, "mix", 0.5), 0, 1)
      for (let i = 0; i < l.length; i++) {
        const dryL = l[i]!; const dryR = r[i]!
        const dL = clamp((base + depth * Math.sin(2 * Math.PI * ph)) * sr / 1000, 1, size - 2)
        const dR = clamp((base + depth * Math.sin(2 * Math.PI * (ph + stPh))) * sr / 1000, 1, size - 2)
        const wetL = chorusRead(bufL, wp - dL)
        const wetR = chorusRead(bufR, wp - dR)
        bufL[wp] = dryL + fb * wetL
        bufR[wp] = dryR + fb * wetR
        l[i] = dryL * (1 - mix) + wetL * mix
        r[i] = dryR * (1 - mix) + wetR * mix
        ph += rate / sr
        if (ph >= 1) ph -= Math.floor(ph)
        wp = (wp + 1) % size
      }
    },
    telemetry: () => ({}),
  }
}

const phaserDevice = (p: Params, sr: number): Built => {
  // Cascade of first-order allpass sections. Stage corners are geometrically
  // staggered (2^(k/4)) and LFO-modulated with a per-stage phase stagger; the
  // right channel adds stereoPhase to the LFO, decorrelating the notches.
  // Feedback (previous wet) feeds the chain input.
  const MAX_STAGES = 8
  const stX = new Float64Array(MAX_STAGES * 2)
  const stY = new Float64Array(MAX_STAGES * 2)
  let wetL = 0; let wetR = 0
  let ph = 0
  return {
    id: "stock.phaser", type: "stock.phaser", params: p, latency: 0,
    reset() { stX.fill(0); stY.fill(0); wetL = 0; wetR = 0; ph = 0 },
    process(l, r) {
      const rate = clamp(num(p, "rateHz", 0.5), 0.05, 10)
      const depth = clamp(num(p, "depth", 0.5), 0, 1)
      const center = clamp(num(p, "centerHz", 800), 20, sr * 0.49)
      const fb = clamp(num(p, "feedback", 0.4), 0, 0.95)
      const stagesRaw = typeof p.stages === "string" ? Number(p.stages) : num(p, "stages", 4)
      const n = clamp(Math.round(stagesRaw), 1, MAX_STAGES)
      const stPh = clamp(num(p, "stereoPhase", 0.25), 0, 1)
      const mix = clamp(num(p, "mix", 0.5), 0, 1)
      const stag = 0.5 / n
      for (let i = 0; i < l.length; i++) {
        const dryL = l[i]!; const dryR = r[i]!
        let wL = dryL + fb * wetL
        let wR = dryR + fb * wetR
        for (let k = 0; k < n; k++) {
          const fL = clamp(center * 2 ** (k / 4) * 2 ** (depth * Math.sin(2 * Math.PI * (ph + k * stag))), 20, sr * 0.49)
          const fR = clamp(center * 2 ** (k / 4) * 2 ** (depth * Math.sin(2 * Math.PI * (ph + stPh + k * stag))), 20, sr * 0.49)
          const tL = Math.tan(Math.PI * fL / sr); const aL = (1 - tL) / (1 + tL)
          const tR = Math.tan(Math.PI * fR / sr); const aR = (1 - tR) / (1 + tR)
          const ix = k * 2
          const yL = aL * wL + stX[ix]! - aL * stY[ix]!
          stX[ix] = wL; stY[ix] = yL
          const yR = aR * wR + stX[ix + 1]! - aR * stY[ix + 1]!
          stX[ix + 1] = wR; stY[ix + 1] = yR
          wL = yL; wR = yR
        }
        wetL = wL; wetR = wR
        l[i] = dryL * (1 - mix) + wL * mix
        r[i] = dryR * (1 - mix) + wR * mix
        ph += rate / sr
        if (ph >= 1) ph -= Math.floor(ph)
      }
    },
    telemetry: () => ({}),
  }
}

// ---- pro mixing dynamics ----------------------------------------------------

/** Linkwitz-Riley 4th order (two cascaded 12 dB Butterworth stages) low/high pair for one channel. */
class Lr4 {
  private lo = [new Biq("lp", 1000, Math.SQRT1_2, 0, 48000), new Biq("lp", 1000, Math.SQRT1_2, 0, 48000)]
  private hi = [new Biq("hp", 1000, Math.SQRT1_2, 0, 48000), new Biq("hp", 1000, Math.SQRT1_2, 0, 48000)]
  coeffs(): { lo: number[]; hi: number[] } { return { lo: this.lo[0]!.coeffs(), hi: this.hi[0]!.coeffs() } }
  set(hz: number, sr: number): void {
    for (const f of this.lo) f.set("lp", hz, Math.SQRT1_2, 0, sr)
    for (const f of this.hi) f.set("hp", hz, Math.SQRT1_2, 0, sr)
  }
  low(x: number): number { return this.lo[1]!.run(this.lo[0]!.run(x)) }
  high(x: number): number { return this.hi[1]!.run(this.hi[0]!.run(x)) }
  /** low + high of the same input: LR4 sums to an all-pass (flat magnitude). */
  allpass(x: number): number { return this.low(x) + this.high(x) }
  reset(): void { for (const f of [...this.lo, ...this.hi]) f.reset() }
  flushDenormals(): void { for (const f of [...this.lo, ...this.hi]) f.flushDenormals() }
}

const MB_CH = 512 // frames per multiband kernel call

/** MultibandCore heap bytes: biquad/envelope state + stereo IO scratch (Layout, header included). */
export const multibandAllocationBytes = (): number => 8 + MB_STATE_BYTES + 3 * MB_CH * 8

/** Wasm multiband: biquad/envelope state lives in a Heap; coefficients come from the same Biq.set design as the TS reference. */
class MultibandCore {
  private readonly heap: Heap
  private readonly st: Float64Array
  private readonly l: Float64Array; private readonly r: Float64Array; readonly worst: Float64Array
  private readonly probe = new Lr4()
  constructor(mode?: KernelMode) {
    const lay = new Layout()
    const oSt = lay.reserve(MB_STATE_BYTES), oIo = lay.reserve(3 * MB_CH * 8)
    this.heap = new Heap(lay, mode)
    this.st = this.heap.f64(oSt, MB_STATE_BYTES / 8)
    this.l = this.heap.f64(oIo, MB_CH); this.r = this.heap.f64(oIo + MB_CH * 8, MB_CH); this.worst = this.heap.f64(oIo + 2 * MB_CH * 8, MB_CH)
  }
  get active(): boolean { return this.heap.k !== null }
  reset(): void {
    // Coefficients live in the same state block; callers re-run setCrossover/setBand after reset.
    this.st.fill(0); this.l.fill(0); this.r.fill(0); this.worst.fill(0)
  }
  dispose(): void { this.heap.dispose() }
  /** Crossover j retuned (state kept): every Lr4 that uses it, on both channels. */
  setCrossover(j: number, nxo: number, hz: number, sr: number): void {
    this.probe.set(hz, sr)
    const { lo, hi } = this.probe.coeffs()
    const ids = [j, ...Array.from({ length: j }, (_, i) => mbApId(i, j))]
    for (let c = 0; c < 2; c++) for (const id of ids) for (let part = 0; part < 4; part++)
      this.st.set(part < 2 ? lo : hi, mbBiq(c, id, part))
    void nxo
  }
  setBand(i: number, thr: number, ratio: number, atkC: number, relC: number, makeup: number, live: boolean): void {
    const o = MB_BAND + i * 8
    this.st[o] = thr; this.st[o + 1] = 1 - 1 / Math.max(1, ratio); this.st[o + 2] = atkC; this.st[o + 3] = relC
    this.st[o + 5] = makeup; this.st[o + 6] = live ? 1 : 0
    this.st[o + 7] = thr > -119 ? 10 ** (thr / 20) * 0.99 : 0 // skip log10/pow when safely below threshold
  }
  red(i: number): number { return this.st[MB_RED + i]! }
  /** Process up to MB_CH frames in place; `worst` receives the per-sample max band reduction. */
  run(nb: number, l: Float32Array, r: Float32Array, off: number, n: number, mix: number): void {
    this.l.set(l.subarray(off, off + n)); this.r.set(r.subarray(off, off + n))
    const k = this.heap.k!
    ;(nb === 4 ? k.mb4 : k.mb3)(ptr(this.st), ptr(this.l), ptr(this.r), ptr(this.worst), n, mix)
    for (let i = 0; i < n; i++) { l[off + i] = this.l[i]!; r[off + i] = this.r[i]! }
  }
}

const multibandDevice = (p: Params, sr: number, options: DeviceBuildOptions = {}): Built => {
  // Serial split: band i = LP_i(HP_{i-1}...HP_0 x); lower bands then run through the all-pass of every later
  // crossover so the unity-gain sum is magnitude-flat (phase-coherent) like a single LR4 pair.
  const xo = [0, 1].map(() => [0, 1, 2].map(() => new Lr4()))
  const ap = [0, 1].map(() => [0, 1, 2].map(() => [0, 1, 2].map(() => new Lr4())))
  const bandP: Params[] = [0, 1, 2, 3].map(() => ({}))
  const comps = bandP.map((bp) => new Compressor(bp, sr))
  const red = [0, 0, 0, 0]
  const band = new Float64Array(8)
  let fKey = ""; let cKey = ""
  const mbCore = new MultibandCore(options.kernels)
  return {
    id: "stock.multiband", type: "stock.multiband", params: p, latency: 0,
    reset() {
      for (let c = 0; c < 2; c++) {
        for (let j = 0; j < 3; j++) xo[c]![j]!.reset()
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) ap[c]![i]![j]!.reset()
      }
      for (const comp of comps) comp.reset()
      red.fill(0); band.fill(0); fKey = ""; cKey = ""
      mbCore.reset()
    },
    process(l, r, ctx = {}) {
      const nb = str(p, "bands", "3") === "4" ? 4 : 3
      const xs = nb === 4 ? [num(p, "lowHz", 150), num(p, "midHz", 1000), num(p, "highHz", 5000)]
        : [num(p, "lowHz", 150), num(p, "highHz", 5000)]
      for (let j = 0; j < xs.length; j++) xs[j] = clamp(xs[j]!, j ? xs[j - 1]! * 1.2 : 20, sr * 0.45)
      const fk = `${nb}|${xs.join(",")}`
      if (fk !== fKey) {
        fKey = fk
        for (let c = 0; c < 2; c++) for (let j = 0; j < xs.length; j++) {
          xo[c]![j]!.set(xs[j]!, sr)
          for (let i = 0; i < j; i++) ap[c]![i]![j]!.set(xs[j]!, sr)
        }
        if (mbCore.active) for (let j = 0; j < xs.length; j++) mbCore.setCrossover(j, xs.length, xs[j]!, sr)
      }
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const gain = [1, 1, 1, 1]; const live = [false, false, false, false]
      const ck: string[] = []
      for (let i = 0; i < nb; i++) {
        const n = `band${i + 1}`
        bandP[i]!.thresholdDbfs = num(p, `${n}ThresholdDb`, -24)
        bandP[i]!.ratio = num(p, `${n}Ratio`, 2)
        bandP[i]!.attackMs = num(p, `${n}AttackMs`, 20)
        bandP[i]!.releaseMs = num(p, `${n}ReleaseMs`, 150)
        ck.push(`${bandP[i]!.thresholdDbfs}|${bandP[i]!.ratio}|${bandP[i]!.attackMs}|${bandP[i]!.releaseMs}`)
        live[i] = !bool(p, `${n}Bypass`, false)
      }
      const key = `${ck.join(";")}|${sr}`
      if (key !== cKey) { cKey = key; for (let i = 0; i < nb; i++) comps[i]!.refresh(bandP[i]!, sr) }
      const makeup = Array.from({ length: nb }, (_, i) => db(num(p, `band${i + 1}MakeupDb`, 0)))
      if (mbCore.active) {
        for (let i = 0; i < nb; i++) mbCore.setBand(i, bandP[i]!.thresholdDbfs as number, bandP[i]!.ratio as number,
          coef(bandP[i]!.attackMs as number, sr), coef(bandP[i]!.releaseMs as number, sr), makeup[i]!, live[i]!)
        for (let o = 0; o < l.length; o += MB_CH) {
          const n = Math.min(MB_CH, l.length - o)
          mbCore.run(nb, l, r, o, n, mix)
          const meter = ctx.meter
          if (meter) for (let s = Math.max(o, meter.from); s < Math.min(o + n, meter.until); s++)
            meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, mbCore.worst[s - o]!)
        }
        for (let i = 0; i < nb; i++) red[i] = mbCore.red(i)
        return
      }
      let worst = 0
      for (let s = 0; s < l.length; s++) {
        for (let c = 0; c < 2; c++) {
          let rest = c ? r[s]! : l[s]!
          for (let i = 0; i < nb; i++) {
            let y: number
            if (i < nb - 1) { y = xo[c]![i]!.low(rest); rest = xo[c]![i]!.high(rest) } else y = rest
            for (let j = i + 1; j < nb - 1; j++) y = ap[c]![i]![j]!.allpass(y)
            band[c * 4 + i] = y
          }
        }
        let outL = 0; let outR = 0
        for (let i = 0; i < nb; i++) {
          const bl = band[i]!; const br = band[4 + i]!
          if (live[i]) { red[i] = comps[i]!.step(bl, br); gain[i] = db(-red[i]!) * makeup[i]! } else { red[i] = 0; gain[i] = 1 }
          const g = 1 - mix + mix * gain[i]!
          outL += bl * g; outR += br * g
          if (red[i]! > worst) worst = red[i]!
        }
        l[s] = outL; r[s] = outR
        const meter = ctx.meter
        if (meter && s >= meter.from && s < meter.until)
          meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, worst)
        worst = 0
      }
      for (let c = 0; c < 2; c++) for (let j = 0; j < 3; j++) {
        xo[c]![j]!.flushDenormals()
        for (let i = 0; i < 3; i++) ap[c]![i]![j]!.flushDenormals()
      }
      for (const comp of comps) comp.flushDenormals()
    },
    telemetry: () => ({ gainReductionDb: Math.max(...red), band1Db: red[0]!, band2Db: red[1]!, band3Db: red[2]!, band4Db: red[3]! }),
    dispose: () => mbCore.dispose(),
  }
}

const deesserDevice = (p: Params, sr: number): Built => {
  const bp = [new Biq("bp", 6500, 2, 0, sr), new Biq("bp", 6500, 2, 0, sr)]
  let env = 0; let gr = 0; let fKey = ""
  return {
    id: "stock.deesser", type: "stock.deesser", params: p, latency: 0,
    reset() { bp[0].reset(); bp[1].reset(); env = 0; gr = 0; fKey = "" },
    process(l, r, ctx = {}) {
      const fk = `${num(p, "freqHz", 6500)}|${num(p, "bandwidthQ", 2)}`
      if (fk !== fKey) {
        fKey = fk
        const hz = clamp(num(p, "freqHz", 6500), 3000, sr * 0.45); const q = clamp(num(p, "bandwidthQ", 2), 0.3, 10)
        bp[0].set("bp", hz, q, 0, sr); bp[1].set("bp", hz, q, 0, sr)
      }
      const thr = num(p, "thresholdDb", -30); const ratio = Math.max(1, num(p, "ratio", 4))
      const maxRed = clamp(num(p, "maxReductionDb", 12), 0, 24)
      const atk = coef(num(p, "attackMs", 0.5), sr); const rel = coef(num(p, "releaseMs", 40), sr)
      const listen = bool(p, "listen", false); const wide = str(p, "mode", "split") === "wide"
      for (let i = 0; i < l.length; i++) {
        const bl = bp[0].run(l[i]!); const br = bp[1].run(r[i]!)
        const a = Math.max(Math.abs(bl), Math.abs(br))
        env += (a - env) * (a > env ? atk : rel)
        const over = 20 * Math.log10(Math.max(env, 1e-6)) - thr
        gr = over > 0 ? Math.min(maxRed, over * (1 - 1 / ratio)) : 0
        const g = db(-gr)
        if (listen) { l[i] = bl; r[i] = br }
        else if (wide) { l[i] *= g; r[i] *= g }
        else { l[i] += (g - 1) * bl; r[i] += (g - 1) * br } // only the sibilant band is turned down
        const meter = ctx.meter
        if (meter && i >= meter.from && i < meter.until) meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, gr)
      }
      bp[0].flushDenormals(); bp[1].flushDenormals(); env = flush(env)
    },
    telemetry: () => ({ gainReductionDb: gr }),
  }
}

const transientDevice = (p: Params, sr: number): Built => {
  // Dual envelope: fast vs slow follower. Their dB gap (>0 = onset) blends attackDb / sustainDb.
  let eF = 0; let eS = 0; let g = 1; let gDb = 0
  return {
    id: "stock.transient", type: "stock.transient", params: p, latency: 0,
    reset() { eF = 0; eS = 0; g = 1; gDb = 0 },
    process(l, r, ctx = {}) {
      const aMs = num(p, "attackMs", 10); const rMs = num(p, "releaseMs", 150)
      const fa = coef(Math.max(0.02, aMs / 10), sr); const fr = coef(Math.max(0.2, rMs / 10), sr)
      const sa = coef(aMs, sr); const sr_ = coef(rMs, sr); const sm = coef(0.5, sr)
      const atkDb = num(p, "attackDb", 0); const susDb = num(p, "sustainDb", 0)
      const out = db(num(p, "outputGainDb", 0)); const mix = clamp(num(p, "mix", 1), 0, 1)
      for (let i = 0; i < l.length; i++) {
        const a = Math.max(Math.abs(l[i]!), Math.abs(r[i]!))
        eF += (a - eF) * (a > eF ? fa : fr)
        eS += (a - eS) * (a > eS ? sa : sr_)
        const d = 20 * Math.log10(Math.max(eF, 1e-5) / Math.max(eS, 1e-5))
        const wa = clamp((d - 1.5) / 4.5, 0, 1)
        gDb = wa * atkDb + (1 - wa) * susDb
        g += (db(gDb) - g) * sm
        const k = (1 - mix + mix * g) * out
        l[i] *= k; r[i] *= k
        const meter = ctx.meter
        if (meter && i >= meter.from && i < meter.until) meter.values.gainReductionDb = Math.max(meter.values.gainReductionDb ?? 0, -gDb)
      }
      eF = flush(eF); eS = flush(eS)
    },
    telemetry: () => ({ gainDb: gDb }),
  }
}

// ---- stock.multisampler: SFZ voice engine ---------------------------------------
// Selection (layers, crossfades, round-robin, keyswitches, release triggers) is SfzTrigger from
// sfz.ts; this file renders the voices. Everything is per-sample sequential state, so output is
// identical however the host splits blocks. Cross-device choke uses a precomputed ChokeBus.

/** Group trigger frames of every multisampler in a render, by group; sorted by frame. */
export type ChokeBus = ReadonlyMap<number, readonly { frame: number; device: string }[]>
export function buildChokeBus(plans: ReadonlyMap<string, readonly { frame: number; group: number }[]>): ChokeBus {
  const bus = new Map<number, { frame: number; device: string }[]>()
  for (const [device, plan] of [...plans].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
    for (const t of plan) { let a = bus.get(t.group); if (!a) bus.set(t.group, (a = [])); a.push({ frame: t.frame, device }) }
  for (const a of bus.values()) a.sort((x, y) => x.frame - y.frame)
  return bus
}

const MS_SINC_HALF = 8
const MS_SINC_PHASES = 512
const sincTables = new Map<number, Float32Array>()
/** 16-tap windowed-sinc table, low-passed at fcIdx/32 of Nyquist (anti-aliasing for upward transposition). */
function sincTable(fcIdx: number): Float32Array {
  let t = sincTables.get(fcIdx)
  if (!t) {
    t = new Float32Array((MS_SINC_PHASES + 1) * 2 * MS_SINC_HALF)
    const row = new Float64Array(2 * MS_SINC_HALF)
    for (let p = 0; p <= MS_SINC_PHASES; p++) { sincWeights(p / MS_SINC_PHASES, (fcIdx / 32) * 0.97, MS_SINC_HALF, row); t.set(row, p * 2 * MS_SINC_HALF) }
    sincTables.set(fcIdx, t)
  }
  return t
}

interface MsVoice extends AllocatedVoice {
  r: LoadedRegion; note: number; pitch: number; start: number; pos: number; speed: number; gain: number; gl: number; gr: number
  baseSpeed: number; tune: number; pl: number; pr: number // tune: per-note semitones (detune/tuning expression); pl/pr: per-note pan gains
  delay: number; stage: 0 | 1 | 2 | 3 | 4 // attack, hold, decay, sustain, release
  env: number; hold: number; aC: number; dC: number; relMul: number
  oneShot: boolean; looping: boolean; released: boolean; choke: number; chokeStep: number
  fcIdx: number; fl: Biq | null; fr: Biq | null
  lastL: number; lastR: number
}

const ROOM_TAPS: [number, number, number][] = [[0.0071, 0.5, 0], [0.0113, 0.42, 1], [0.0191, 0.35, 0], [0.0263, 0.3, 1], [0.0389, 0.22, 0], [0.0523, 0.18, 1]]

const multisamplerDevice = (p: Params, sr: number, o: DeviceBuildOptions = {}): Built => {
  const id = o.id ?? "stock.multisampler"
  const inst = o.instrument ?? multisamplerInstrument({ id, preset: o.preset, sfz: o.sfz, pack: o.pack, asset: o.sfzAsset }, sr)
  if (inst.sampleRate !== sr) throw new Error(`device ${id}: instrument is ${inst.sampleRate} Hz, expected ${sr} Hz`)
  const trig = new SfzTrigger(inst.regions)
  const chokeGroups = new Set(inst.regions.filter((r) => r.offBy > 0).map((r) => r.offBy))
  const bus = o.chokeBus
  const busPtr = new Map<number, number>()
  let voices: MsVoice[] = []
  let frame = 0
  let seq = 0
  let order = 0
  let voiceSteals = 0
  const declick = new DeClick(deClickDecay(sr))
  let allocator = new VoiceAllocator(voiceCap(p, 128))
  // Track controllers persist across blocks: CC11 expression gain, CC64 sustain pedal, pitch bend (semitones).
  let exprV = 1, bendSemi = 0, pedal = false
  const held: { pitch: number; vel: number; start: number; note: number }[] = [] // note-offs deferred by the pedal
  const pending: { art?: string; frame: number; start: number; on: boolean; seq: number; pitch: number; vel: number; dur: number; note: number }[] = []
  const roomLen = Math.ceil(0.06 * sr) + 2
  const roomBuf = new Float64Array(roomLen)
  let roomPos = 0, roomLpL = 0, roomLpR = 0
  const roomTaps = ROOM_TAPS.map(([s, g, ch]) => ({ d: Math.round(s * sr), g, ch }))
  let wl = new Float64Array(0), wr = new Float64Array(0)

  const sampleVoice = (v: MsVoice, quality: number): [number, number] => {
    const { r } = v
    const [dl, dr] = r.data
    const len = r.loopEndF - r.loopStartF
    const idx = Math.floor(v.pos), x = v.pos - idx
    const wrap = v.looping && len > 1
    const tap = (buf: Float32Array, k: number): number => {
      if (k >= r.endF || (wrap && k >= r.loopEndF)) { if (wrap) k = r.loopStartF + ((k - r.loopStartF) % len); else return 0 }
      return k < 0 ? 0 : buf[k]!
    }
    let sl: number, sr2: number
    if (quality === 0) {
      const hermite = (buf: Float32Array): number => {
        const ym = tap(buf, idx - 1), y0 = tap(buf, idx), y1 = tap(buf, idx + 1), y2 = tap(buf, idx + 2)
        const c1 = 0.5 * (y1 - ym), c2 = ym - 2.5 * y0 + 2 * y1 - 0.5 * y2, c3 = 0.5 * (y2 - ym) + 1.5 * (y0 - y1)
        return ((c3 * x + c2) * x + c1) * x + y0
      }
      sl = hermite(dl); sr2 = dl === dr ? sl : hermite(dr)
    } else {
      const t = sincTable(v.fcIdx), base = Math.round(x * MS_SINC_PHASES) * 2 * MS_SINC_HALF
      let al = 0, ar = 0
      for (let k = 0; k < 2 * MS_SINC_HALF; k++) {
        const w = t[base + k]!, j = idx + k + 1 - MS_SINC_HALF
        al += tap(dl, j) * w
        if (dl !== dr) ar += tap(dr, j) * w
      }
      sl = al; sr2 = dl === dr ? al : ar
    }
    if (v.fl) { sl = v.fl.run(sl); sr2 = v.fr!.run(sr2) }
    return [sl, sr2]
  }
  const advanceVoice = (v: MsVoice, frames: number, quality: number): void => {
    const { r } = v
    const len = r.loopEndF - r.loopStartF
    for (let k = 0; k < frames; k++) {
      if (v.delay > 0) { v.delay--; continue }
      const eg = r.ampeg
      if (v.stage === 0) { v.env += (1.0067 - v.env) * v.aC; if (v.env >= 1) { v.env = 1; v.stage = eg.hold > 0 ? 1 : eg.decay > 0 && eg.sustain < 1 ? 2 : 3; if (v.stage === 3) v.env = eg.sustain } }
      else if (v.stage === 1) { if (--v.hold <= 0) v.stage = eg.decay > 0 && eg.sustain < 1 ? 2 : 3; if (v.stage === 3) v.env = eg.sustain }
      else if (v.stage === 2) { v.env += (eg.sustain - v.env) * v.dC; if (v.env - eg.sustain < 1e-4) { v.env = eg.sustain; v.stage = 3 } }
      else if (v.stage === 4) { v.env *= v.relMul; if (v.env < 1e-4) { v.choke = 0; break } }
      if (v.chokeStep > 0) { v.choke -= v.chokeStep; if (v.choke <= 0) { v.choke = 0; break } }
      if (v.looping && len > 1 && v.pos >= r.loopEndF) v.pos -= len * Math.ceil((v.pos - r.loopEndF + 1) / len)
      if (v.pos >= r.endF) { v.choke = 0; break }
      if (v.fl) sampleVoice(v, quality)
      v.pos += v.speed
    }
  }
  const startVoice = (r: LoadedRegion, note: number, pitch: number, vel: number, gain: number, atFrame: number, releaseTrigger: boolean, quality: number, offFrames?: number) => {
    const cents = (pitch - r.keycenter) * r.keytrack + r.tune + r.transpose * 100
    const speed = 2 ** (cents / 1200)
    const velNorm = vel / 127
    const velGain = (1 - r.ampVeltrack) + r.ampVeltrack * velNorm ** clamp(num(p, "velCurve", 1), 0.1, 4)
    const pan = (r.pan + 100) / 200
    const sustain = r.ampeg.sustain
    const eg = r.ampeg
    const aN = eg.attack * sr, dN = eg.decay * sr
    const oneShot = r.loopMode === "one_shot" || releaseTrigger
    const v: MsVoice = {
      r, note, pitch, start: atFrame, pos: r.offsetF, speed: speed * 2 ** (bendSemi / 12), baseSpeed: speed, tune: 0, pl: 1, pr: 1,
      gain: gain * velGain * db(r.volumeDb + (releaseTrigger ? num(p, "releaseVolDb", 0) : 0)),
      gl: Math.min(1, 2 * (1 - pan)), gr: Math.min(1, 2 * pan),
      delay: Math.round(eg.delay * sr), stage: aN > 0 ? 0 : eg.hold > 0 ? 1 : dN > 0 && sustain < 1 ? 2 : 3,
      env: aN > 0 ? 0 : 1, hold: Math.round(eg.hold * sr),
      aC: aN > 0 ? 1 - Math.exp(-5 / aN) : 1, dC: dN > 0 ? 1 - Math.exp(-5 / dN) : 1,
      relMul: Math.exp(-9.21 / Math.max(eg.release, 0.002) / sr),
      oneShot, looping: r.loopMode === "loop_continuous" || r.loopMode === "loop_sustain",
      released: false, choke: 1, chokeStep: 0, fcIdx: Math.max(1, Math.min(32, Math.floor(32 / Math.max(1, speed)))), fl: null, fr: null,
      born: atFrame, order: order++, level: 0, releasing: false, lastL: 0, lastR: 0,
    }
    if (r.cutoff !== undefined) {
      const type = r.filType.startsWith("lpf") ? "lp" : r.filType.startsWith("hpf") ? "hp" : r.filType.startsWith("bpf") ? "bp" : "notch"
      const q = 0.707 * 10 ** (r.resonanceDb / 20)
      v.fl = new Biq(type, r.cutoff, q, 0, sr); v.fr = new Biq(type, r.cutoff, q, 0, sr)
    }
    if (v.stage === 3 && sustain < 1 && dN <= 0) v.env = sustain
    // A note may have started in an earlier block (negative offset): advance its
    // sample position/envelope/filter to the current block start like stock.synth.
    const preroll = frame - atFrame
    if (preroll > 0) {
      if (!oneShot && offFrames !== undefined && atFrame + offFrames <= frame) {
        const before = Math.min(preroll, Math.max(0, Math.round(offFrames)))
        advanceVoice(v, before, quality)
        v.released = true; v.releasing = true; v.looping = false; v.stage = 4
        advanceVoice(v, preroll - before, quality)
      } else advanceVoice(v, preroll, quality)
    }
    // Already dead after pre-roll (ended/choked/released-out before the window): never steal a live voice for it.
    if (v.choke <= 0 || v.pos >= v.r.endF || (v.stage === 4 && v.env < 1e-4)) return
    const victim = allocator.steal(voices, (w) => w.chokeStep === 0 && w.choke > 0 && w.pos < w.r.endF && !(w.stage === 4 && w.env < 1e-4), atFrame)
    if (victim) {
      declick.fold(victim.lastL, victim.lastR, atFrame)
      voices.splice(voices.indexOf(victim), 1)
      voiceSteals++
    }
    voices.push(v)
  }
  const chokeBy = (group: number, atFrame: number) => {
    for (const w of voices) {
      if (w.r.offBy !== group || w.start >= atFrame || w.chokeStep !== 0) continue
      w.chokeStep = 1 / Math.max(1, w.r.offTime * sr)
      // A choke that fired before this window (pre-roll): advance its fade across the gap.
      if (atFrame < frame) w.choke = Math.max(0, w.choke - w.chokeStep * (frame - atFrame))
    }
  }

  const render = (a: number, b: number, quality: number) => {
    for (let i = a; i < b; i++) declick.apply(frame, i, wl, wr)
    for (const v of voices) {
      const { r } = v
      const len = r.loopEndF - r.loopStartF
      for (let i = a; i < b; i++) {
        if (v.delay > 0) { v.delay--; continue }
        // envelope (exponential segments)
        const eg = r.ampeg
        if (v.stage === 0) { v.env += (1.0067 - v.env) * v.aC; if (v.env >= 1) { v.env = 1; v.stage = eg.hold > 0 ? 1 : eg.decay > 0 && eg.sustain < 1 ? 2 : 3; if (v.stage === 3) v.env = eg.sustain } }
        else if (v.stage === 1) { if (--v.hold <= 0) v.stage = eg.decay > 0 && eg.sustain < 1 ? 2 : 3; if (v.stage === 3) v.env = eg.sustain }
        else if (v.stage === 2) { v.env += (eg.sustain - v.env) * v.dC; if (v.env - eg.sustain < 1e-4) { v.env = eg.sustain; v.stage = 3 } }
        else if (v.stage === 4) { v.env *= v.relMul; if (v.env < 1e-4) { v.choke = 0; break } }
        if (v.chokeStep > 0) { v.choke -= v.chokeStep; if (v.choke <= 0) { v.choke = 0; break } }
        // looping
        if (v.looping && len > 1 && v.pos >= r.loopEndF) v.pos -= len * Math.ceil((v.pos - r.loopEndF + 1) / len)
        if (v.pos >= r.endF) { v.choke = 0; break }
        const [sl, sr2] = sampleVoice(v, quality)
        v.releasing = v.released || v.stage === 4
        v.level = Math.abs(v.gain * v.env * v.choke * exprV)
        let g = v.gain * v.env * v.choke * exprV
        if (!v.looping && r.endF - v.pos < 64) g *= (r.endF - v.pos) / 64
        const outL = sl * g * v.gl * v.pl
        const outR = sr2 * g * v.gr * v.pr
        v.lastL = outL; v.lastR = outR
        wl[i] += outL; wr[i] += outR
        v.pos += v.speed
      }
    }
  }

  return {
    id: "stock.multisampler", type: "stock.multisampler", params: p, latency: 0,
    reset() {
      voices = []; frame = 0; seq = 0; order = 0; voiceSteals = 0; declick.reset()
      exprV = 1; bendSemi = 0; pedal = false
      held.length = 0; pending.length = 0; busPtr.clear()
      roomBuf.fill(0); roomPos = 0; roomLpL = 0; roomLpR = 0
      wl = new Float64Array(0); wr = new Float64Array(0); trig.reset()
    },
    process(l, r, ctx = {}) {
      const n = l.length
      if (wl.length < n) { wl = new Float64Array(n); wr = new Float64Array(n) }
      wl.fill(0, 0, n); wr.fill(0, 0, n)
      const quality = str(p, "quality", "hermite") === "sinc" ? 1 : 0
      allocator = new VoiceAllocator(voiceCap(p, 128))
      const ctl: { frame: number; ev: DeviceEvent }[] = []
      const firstBlock = frame === 0
      for (const ev of ctx.events ?? []) {
        const offF = Math.round(ev.offset)
        const at = frame + (isNoteEvent(ev) ? Math.min(n - 1, offF) : Math.max(0, Math.min(n - 1, offF)))
        if (!isNoteEvent(ev)) { ctl.push({ frame: at, ev }); continue }
        const dur = Math.max(0, Math.round(ev.durationFrames))
        const note = seq++
        const vel = clamp(Math.round(ev.velocity), 1, 127)
        pending.push({ frame: at, start: at, on: true, seq: note, pitch: ev.pitch, vel, dur, note, art: ev.articulation })
        pending.push({ frame: at + dur, start: at, on: false, seq: note, pitch: ev.pitch, vel, dur, note })
      }
      const end = frame + n
      const due: typeof pending = []
      for (let k = pending.length - 1; k >= 0; k--) if (pending[k]!.frame < end) due.push(...pending.splice(k, 1))
      due.sort((x, y) => x.frame - y.frame || Number(x.on) - Number(y.on) || x.seq - y.seq)
      type Item = { frame: number; kind: "evt" | "bus" | "ctl"; e?: (typeof due)[number]; group?: number; ev?: DeviceEvent }
      const items: Item[] = due.map((e) => ({ frame: e.frame, kind: "evt" as const, e }))
      if (bus) for (const g of chokeGroups) {
        const list = bus.get(g)
        if (!list) continue
        let k = busPtr.get(g) ?? 0
        while (k < list.length && list[k]!.frame < end) {
          if (list[k]!.frame >= frame && list[k]!.device !== id) items.push({ frame: list[k]!.frame, kind: "bus", group: g })
          k++
        }
        busPtr.set(g, k)
      }
      for (const c of ctl) items.push({ frame: c.frame, kind: "ctl", ev: c.ev }) // after notes: a note's own tuning/pan lands on its voice
      items.sort((x, y) => x.frame - y.frame)
      const retune = (w: MsVoice) => { w.speed = w.baseSpeed * 2 ** ((w.tune + bendSemi) / 12) }
      const release = (e: { pitch: number; vel: number; start: number; note: number; dur?: number }, atFrame: number) => {
        for (const w of voices) if (w.note === e.note && !w.released && !w.oneShot && w.chokeStep === 0) {
          w.released = true; w.releasing = true; w.looping = false; w.stage = 4
        }
        for (const h of trig.noteOff(e.pitch, e.vel, (atFrame - e.start) / sr)) {
          if (h.region.group > 0) chokeBy(h.region.group, atFrame)
          // Block-0 guard (P1-review R2): a note that started in the pre-roll
          // gap before frame 0 was never attacked in-window, so its release
          // trigger is already spent — never spawn it at block 0.
          if (firstBlock && e.start < frame) continue
          startVoice(h.region, e.note, e.pitch, e.vel, h.gain, atFrame, true, quality)
        }
      }
      let pos = 0
      for (const it of items) {
        const off = it.frame - frame
        if (off > pos) { render(pos, off, quality); pos = off }
        if (it.kind === "bus") { chokeBy(it.group!, it.frame); continue }
        if (it.kind === "ctl") {
          const c = it.ev!
          if ("pitchBend" in c) { bendSemi = clamp(c.pitchBend, -12, 12); for (const w of voices) retune(w) }
          else if ("cc" in c) {
            if (c.cc === 11) exprV = clamp(c.value, 0, 127) / 127
            else if (c.cc === 64) {
              const down = c.value >= 64
              if (pedal && !down) for (const h of held.splice(0)) release(h, it.frame)
              pedal = down
            }
          } else if ("expr" in c && (c.expr === "tuning" || c.expr === "pan")) {
            // addressed to the most recent sounding note of that pitch
            let id = -1
            for (const w of voices) if (w.pitch === c.key && w.note > id) id = w.note
            for (const w of voices) if (w.note === id) {
              if (c.expr === "tuning") { w.tune = c.value; retune(w) } else [w.pl, w.pr] = notePanGains(c.value)
            }
          }
          continue
        }
        const e = it.e!
        if (e.on) {
          if (e.art) trig.articulate(e.art)
          for (const h of trig.noteOn(e.pitch, e.vel)) {
            if (h.region.group > 0) chokeBy(h.region.group, it.frame)
            startVoice(h.region, e.note, e.pitch, e.vel, h.gain, it.frame, false, quality, e.dur)
          }
        } else if (pedal) held.push(e)
        else release(e, it.frame)
      }
      render(pos, n, quality)
      voices = voices.filter((v) => v.choke > 0 && v.pos < v.r.endF + 1)
      for (const v of voices) { v.fl?.flushDenormals(); v.fr?.flushDenormals() }
      // output stage: width, room mic, output gain (all per-sample recurrences)
      const width = clamp(num(p, "width", 1), 0, 2)
      const roomG = num(p, "roomMicDb", -60) <= -59.9 ? 0 : db(num(p, "roomMicDb", -60))
      const out = db(num(p, "outputGainDb", 0))
      for (let i = 0; i < n; i++) {
        const m = (wl[i]! + wr[i]!) / 2, s = ((wl[i]! - wr[i]!) / 2) * width
        let L = m + s, R = m - s
        roomBuf[roomPos] = m
        let rl = 0, rr = 0
        for (const t of roomTaps) { const v = roomBuf[(roomPos - t.d + roomLen) % roomLen]! * t.g; if (t.ch === 0) rl += v; else rr += v }
        roomLpL += (rl - roomLpL) * 0.35; roomLpR += (rr - roomLpR) * 0.35
        roomPos = (roomPos + 1) % roomLen
        L += roomG * roomLpL; R += roomG * roomLpR
        l[i] += L * out; r[i] += R * out
      }
      frame = end
    },
    telemetry: () => ({ voices: voices.length, voiceSteals }),
  }
}

const BUILDERS: Record<string, (p: Params, sr: number, options?: DeviceBuildOptions) => Built> = {
  "stock.gain": p => gainDevice(p),
  "stock.eq": eqDevice,
  "stock.compressor": compDevice,
  "stock.delay": delayDevice,
  "stock.reverb": reverbDevice,
  "stock.convolver": convolverDevice,
  "stock.saturation": satDevice,
  "stock.limiter": limiterDevice,
  "stock.synth": synthDevice,
  "stock.drum": drumDevice,
  "stock.sampler": samplerDevice,
  "stock.multisampler": multisamplerDevice,
  "stock.gate": gateDevice,
  "stock.filter": filterDevice,
  "stock.chorus": chorusDevice,
  "stock.tape": tapeDevice,
  "stock.bitcrusher": bitcrusherDevice,
  "stock.flanger": flangerDevice,
  "stock.phaser": phaserDevice,
  "stock.multiband": multibandDevice,
  "stock.deesser": deesserDevice,
  "stock.transient": transientDevice,
}

function setSpecParam(spec: DeviceDescriptor, p: Params, name: string, value: number): void {
  const s = spec.params.find((x) => x.name === name)
  if (!s) throw new Error(`${spec.id}: unknown param ${name}`)
  if (!Number.isFinite(value)) throw new Error(`${spec.id}: ${name} must be a finite number`)
  if (s.unit === "bool") p[name] = value !== 0
  else if (isEnum(s)) p[name] = s.unit.split("|")[clamp(Math.round(value), 0, s.unit.split("|").length - 1)]
  else p[name] = clamp(value, s.min, s.max)
}

/**
 * Build a stock device. Unknown type throws; sampleRate <= 0 throws.
 * Defaults come from the mixer schema via resolveParams (invalid values fall
 * back to schema default); DSP code clamps its own allocation sizes.
 * setParam validates against the schema and mutates the live params object
 * without rebuilding DSP state.
 */
export function createDevice(type: string, params: Params, sampleRate: number, options: DeviceBuildOptions = {}): Device {
  if (!(sampleRate > 0)) throw new Error(`invalid sample rate: ${sampleRate}`)
  if (type === "dsl") {
    let resolved: string | undefined
    try { resolved = resolveDeviceSource(options.source, options.patch) }
    catch (e) { throw new Error(`device ${options.id ?? "dsl"}: ${e instanceof Error ? e.message : String(e)}`) }
    if (typeof resolved !== "string" || !resolved.trim())
      throw new Error(`device ${options.id ?? "dsl"}: dsl source must be a non-empty string (or patch: "<name>" for a built-in patch)`)
    options = { ...options, source: normalizeNewlines(resolved) }
    const numeric: Record<string, number> = {}
    for (const [k, v] of Object.entries(params ?? {})) {
      if (typeof v !== "number" || !Number.isFinite(v))
        throw new Error(`device ${options.id ?? "dsl"}: ${k} must be a finite number`)
      numeric[k] = v
    }
    return createDslDevice({ source: options.source!, params: numeric, id: options.id ?? "dsl", tables: options.tables }, sampleRate)
  }
  if (type === "plugin") {
    if (typeof options.plugin !== "string" || !options.plugin.trim())
      throw new Error(`device ${options.id ?? "plugin"}: plugin id is required`)
    const deviceId = options.id ?? options.plugin
    const entry = requirePluginEntry(deviceId, options.plugin, options.plugins?.inventory, options.binaryDigest)
    const numeric: Record<string, number> = {}
    for (const [k, v] of Object.entries(params ?? {})) {
      if (typeof v !== "number" || !Number.isFinite(v))
        throw new Error(`device ${deviceId}: param ${k} must be a finite number`)
      numeric[k] = v
    }
    const state = options.state !== undefined
      ? readStateObjectSync(options.plugins?.objectsDir, options.state)
      : undefined
    return createPluginDevice(entry, numeric, sampleRate, {
      deviceId, hostPath: options.plugins?.hostPath, state,
      inventory: options.plugins?.inventory, trustedRoots: options.plugins?.trustedRoots, pinnedDigest: options.binaryDigest,
    })
  }
  const build = BUILDERS[type]
  if (!build) throw new Error(`unknown device type: ${type}`)
  const spec = describe(type)
  if (!spec) throw new Error(`unknown device type: ${type}`)
  const p = resolveParams(type, params)
  const dev = build(p, sampleRate, options)
  return Object.assign(dev, {
    setParam(name: string, value: number): void { setSpecParam(spec, p, name, value) },
  })
}

/** Build any score device (stock, dsl or plugin) for bounce. */
export function createScoreDevice(
  def: ScoreDevice,
  sampleRate: number,
  plugins?: PluginRuntimeOptions,
  options: Pick<DeviceBuildOptions, "maxDelayMs" | "tapeLatencyMs" | "projectDir" | "irChannels" | "instrument" | "chokeBus" | "tables"> = {},
): Device {
  return createDevice(def.type, def.params, sampleRate, {
    instrument: options.instrument, chokeBus: options.chokeBus, tables: options.tables ?? def.tables,
    preset: def.preset, sfz: def.sfz, pack: def.pack, sfzAsset: def.type === "stock.multisampler" ? def.asset : undefined,
    id: def.id, source: def.source, patch: def.patch, plugin: def.plugin, state: def.state, binaryDigest: def.binaryDigest, plugins,
    maxDelayMs: options.maxDelayMs,
    tapeLatencyMs: options.tapeLatencyMs,
    irAsset: def.type === "stock.convolver" ? def.asset : undefined,
    projectDir: options.projectDir,
    irChannels: def.type === "stock.convolver" ? options.irChannels : undefined,
  })
}
