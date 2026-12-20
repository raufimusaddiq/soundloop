// studio/bounce.ts — full native-Bun stock multitrack graph offline bounce.
// Score → compileGraph order → createDevice DSP, rendered in 256-frame blocks
// with device state kept across blocks. The render always starts at frame 0 so
// taps and sub-range outputs carry history; the output window is
// [fromFrame, untilFrame). No playback: returns a planar Float32 pair, or
// `bounceToWav` streams the blocks straight to a WAV file on disk.
//
// HOST INTEGRATION (G5 render memory):
// - `mix`: call `analyzeTapMetrics(score, options, ids)` → `{ taps, telemetry, plan }`.
//   It streams every tap blockwise into per-tap metric accumulators in ONE graph
//   pass and retains no per-tap output arrays (mix only needs metrics/telemetry).
// - `timbre`: call `analyzeEachTap(score, options, ids, async (id, channels, plan) => ...)`
//   to render one tap at a time and drop its channels after the callback (suits
//   whole-signal `timbreFingerprint`; requires deterministic live plugins).
//   If/when timbre gets a streaming accumulator, use `analyzeTaps(score, options,
//   ids, consumer)` directly: blocks are views valid only during the callback,
//   single graph pass covers all taps.
// - `master`/small multi-tap reads can keep using `bounceDetailed`, which now
//   rejects with code RENDER_MEMORY when aggregate retained outputs exceed budget.
//   Long renders past that budget go through `bounceToWav`: blocks stream to
//   disk (StreamingWavWriter) and TapMetrics accumulate blockwise, so no
//   full-window output arrays are ever allocated.
import { buildChokeBus, convolverAllocationBytes, createDevice, createScoreDevice, multibandAllocationBytes, reverbAllocationBytes, type BlockTransport, type Device, type DeviceContext, type DeviceEvent, type FrameRamp, type NoteEvent, type NoteExpressionKind, type ParamEvent } from "./devices.ts"
import { closeSync, openSync } from "node:fs"
import { automatedMax, compileGraph, describe, deviceDescriptor, deviceKind, divisionMs, graphLevels, paramError, resolveParams, slowestBpm, validateMix, type CompiledGraph, type GraphEdge, type GraphNode, type ParamSpec } from "./mixer.ts"
import { compileDsl, normalizeNewlines } from "./dsp/compiler.ts"
import { resolveDeviceSource } from "./dsp/device.ts"
import { requirePluginDevice, requirePluginEntry, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import type { PluginDevice } from "./plugins/client.ts"
import { MAX_OUT_BUSES, SAB_BYTES } from "./plugins/protocol.ts"
import { kWeightingCoefficients, lraFromPowers, tapMetrics, truePeakAmplitude, TruePeakMeter, TRUE_PEAK_AHEAD, TRUE_PEAK_BEHIND, TRUE_PEAK_GAIN_BOUND, TRUE_PEAK_METHOD, TRUE_PEAK_PHASES, TRUE_PEAK_TAPS, TONE_WIN, type KWeightingCoefficients, type Measure, type TapMetrics } from "./perception.ts"
import { renderTempo, barAtTick, barStartTick, bpmAtTick, CONTROL_SPEC, controlValue, expandScore, isTrackControl, meterAtTick, scoreFrameToTick, scoreTickToFrame, scoreTickToSeconds, tickToFrame, type ExpandedNote, type TimingLike } from "./score.ts"
import { isNoteRamp, keyNodeId, type NoteExpression, type NoteRamp, type OnNonFinite, type Score, type Track } from "./types.ts"
import { StemCache, stemKeys } from "./cache.ts"
import {
  BLOCK_CACHE_FRAMES, BLOCK_CACHE_MIN_BLOCK_BYTES, BLOCK_CACHE_SAMPLE_BYTES, BLOCK_CACHE_TRANSIENT_BYTES, BlockCache,
  blockCacheScope, blockConfigDigest, blockSourceDigest, nextBlockPrefix,
  type BlockOutputEntry, type BlockStateEntry, type BlockTelemetryAcc, type BlockTelemetryTrack,
} from "./block-cache.ts"
import type { TableBinding } from "./dsp/tables.ts"
import { audioKey, audioTrackEnd, clipSpan, createAudioTrackStreamer, type AudioPcm, type AudioTrackStreamer } from "./audioclip.ts"
import { MonoToneMeter } from "./mono-tones.ts"
import { BandMeter } from "./spectral.ts"
import { multisamplerInstrument, planTriggers, type Instrument } from "./sfz.ts"
import { DynamicsWindows, dynamicsPlan, type DynamicsTelemetry } from "./dynamics.ts"
import { StreamingWavWriter, type WavFormat } from "./wav.ts"

export const BLOCK_FRAMES = 256
const DEFAULT_SAMPLE_RATE = 48000
// ponytail: default safety bound on the render window, not a memory guard —
// planRenderMemory/planMemory stay the real bound on retained taps.
const DEFAULT_MAX_SECONDS = 7200
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024 // aggregate render memory budget (outputs + cache + delays)
const YIELD_MS = 16 // yield by wall time (~16 ms), not block count: Windows setTimeout(0) costs ~1.5 ms

const db = (d: number): number => 10 ** (d / 20)
const msToFrames = (ms: number, sr: number): number => Math.max(0, Math.round((ms * sr) / 1000))

type Lane = NonNullable<Score["automation"]>[number]

/** Residual past a device's declared tail exceeding -80 dBFS (item 105). */
export interface TailFinding {
  node: string
  device: string
  declaredTailS: number
  residualPeakDbfs: number
  residualRmsDbfs: number
}

/** Opt-in post-tail silence verification accumulator (item 105). */
export class TailVerifier {
  private readonly acc = new Map<string, { node: string; device: string; declaredTailS: number; peak: number; sumSq: number; count: number }>()
  constructor(
    private readonly plan: BouncePlan,
    private readonly graph: CompiledGraph,
    private readonly sr: number,
  ) {}
  /** Frame window [from, until) past scoreEnd+tailFrames (post-tail), in the
   *  latency-aligned output (plan) timeline: `frame` is the aligned song frame
   *  of l[0]. Latency-bearing devices (e.g. linear-phase EQ, 1536 frames) must
   *  not leak their delayed-but-in-tail audio into the post-tail window. */
  push(nodeId: string, deviceId: string, deviceType: string, frame: number, l: Float32Array, r: Float32Array): void {
    void deviceType
    const start = this.plan.scoreEndFrame + this.plan.tailFrames
    const lo = Math.max(0, start - frame)
    const hi = Math.min(l.length, start + 2 * this.sr - frame)
    if (lo >= hi) return
    const node = this.graph.nodes.find((n) => n.id === nodeId)!
    const gd = node?.inserts.find((g) => g.id === deviceId)
    const declaredTailS = gd ? gd.tailMs / 1000 : 0
    const key = `${nodeId}\u0000${deviceId}`
    let a = this.acc.get(key)
    if (!a) { a = { node: nodeId, device: deviceId, declaredTailS, peak: 0, sumSq: 0, count: 0 }; this.acc.set(key, a) }
    for (let i = lo; i < hi; i++) {
      const x = l[i]!, y = r[i]!
      const p = Math.max(Math.abs(x), Math.abs(y))
      if (p > a.peak) a.peak = p
      a.sumSq += x * x + y * y; a.count += 2
    }
  }
  findings(): TailFinding[] {
    const out: TailFinding[] = []
    for (const a of this.acc.values()) {
      if (a.count === 0) continue
      const peakDb = a.peak > 0 ? 20 * Math.log10(a.peak) : -Infinity
      if (peakDb > -80) {
        const rms = Math.sqrt(a.sumSq / a.count)
        out.push({
          node: a.node, device: a.device, declaredTailS: a.declaredTailS,
          residualPeakDbfs: +peakDb.toFixed(3),
          residualRmsDbfs: rms > 0 ? +((20 * Math.log10(rms))).toFixed(3) : -Infinity,
        })
      }
    }
    return out
  }
}

export interface BounceOptions {
  sampleRate?: number // integer 1..384000; default 48000
  /** Opt-in: measure residual energy 2 s past declared tail; findings on BounceDetailed/findings helpers. Default false = zero overhead. */
  verifyTails?: boolean
  fromFrame?: number // output window start; the render still starts at 0 (history)
  untilFrame?: number // output window end, exclusive; default last note end + tails
  tap?: string // node id to capture; default "master"
  omitAudioFrom?: string // diagnostic A/B: silence outgoing audio, preserve key routing
  signal?: AbortSignal
  cache?: StemCache
  /** Stateful block cache: reuses prefix blocks of supported audio-clip stock FX chains across edits. */
  blockCache?: BlockCache
  samples?: Map<string, [Float32Array, Float32Array]> // sampler PCM by track id, then device id
  irAssets?: Map<string, [Float32Array, Float32Array]> // stock.convolver IR PCM by device id
  instruments?: Map<string, Instrument> // stock.multisampler decoded packs/SFZ assets by device id (built-in presets and inline SFZ need none)
  tables?: Map<string, Record<string, TableBinding>> // dsl wavetables by device id (library.tableInputs); built-in and literal tables need none
  plugins?: PluginRuntimeOptions // inventory/host/objects for plugin devices (from host)
  /** Non-finite output policy: "abort" throws NON_FINITE_AUDIO (default, legacy); "contain" zeroes the
   *  offending block, resets the device, records a finding and keeps rendering. */
  onNonFinite?: OnNonFinite
  /** Render-window bound in seconds (default 7200). untilFrame may not exceed it;
   *  planRenderMemory remains the real guard on in-memory retained taps. */
  maxSeconds?: number
  /** Output streams blockwise (disk/consumer) instead of retained RAM: the
   *  retained-output budget then bounds fixed memory only, not the window. */
  streamOutput?: boolean
  /** Dependency-level parallel track rendering: false = serial (default);
   *  true = auto worker count when >=4 independent tracks and a long enough
   *  window; number = exact worker count (explicit request, tiny renders
   *  still bypass). Output is bit-identical to serial. */
  parallel?: boolean | number
  /** @internal telemetry meter window for worker sub-renders (B10): devices
   *  still process the full render range, but telemetry/dynamics are metered
   *  strictly over this window so they match the serial requested window. */
  meterWindow?: { fromFrame: number; untilFrame: number }
  /** @internal dynamics-int window length override (worker parity). */
  dynamicsFrames?: number
  /** @internal project assets root forwarded to workers (convolver IR lookup). */
  projectDir?: string
  /** @internal test hook: when true, parallel worker failure throws instead
   *  of silently falling back to serial (B8 non-fallback assertion). */
  strictParallel?: boolean
}

function checkPlugins(score: Score, plugins?: PluginRuntimeOptions): void {
  // Only devices wired into the live graph chains need resolving; frozen
  // originals stay in score.devices for thaw and are reported by ensure.
  const liveIds = new Set<string>()
  for (const c of score.chains ?? []) for (const id of c.order) liveIds.add(id)
  for (const d of score.devices ?? []) {
    if (d.type !== "plugin" || !liveIds.has(d.id)) continue
    requirePluginEntry(d.id, d.plugin ?? "", plugins?.inventory)
  }
}

/** Verify pinned plugin binary digests for devices in the live graph only
 *  (frozen tracks keep their original devices in score.devices but don't run). */
function checkPluginPins(score: Score, graph: CompiledGraph, plugins?: PluginRuntimeOptions): void {
  const byId = new Map((score.devices ?? []).map((d) => [d.id, d]))
  for (const node of graph.nodes) for (const gd of node.inserts) {
    if (gd.type !== "plugin") continue
    const orig = byId.get(gd.id) as { id: string; plugin?: string; binaryDigest?: string } | undefined
    requirePluginDevice(
      { id: gd.id, plugin: gd.plugin, binaryDigest: orig?.binaryDigest },
      plugins?.inventory,
    )
  }
}

// ---- pure plan (unit-tested without rendering) ----------------------------

/** Default instrument for a note track: kick → drum, everything else → synth.
 * The id decides; the name must not (Jobs caches instruments by id). */
export function defaultInstrument(id: string): "stock.drum" | "stock.synth" {
  return /kick/i.test(id) ? "stock.drum" : "stock.synth"
}

/** Note → frames. Start and end convert separately; duration is the difference.
 *  `bpm` may be a constant or a `{bpm, tempoMap}` score (tempoMap wins). */
export function noteFrames(
  note: Pick<ExpandedNote, "at" | "duration">,
  bpm: number | Pick<Score, "bpm" | "tempoMap">,
  sampleRate: number,
): { startFrame: number; durationFrames: number } {
  const to = (t: number) => typeof bpm === "number" ? tickToFrame(t, bpm, sampleRate) : scoreTickToFrame(t, bpm, sampleRate)
  const startFrame = to(note.at)
  return { startFrame, durationFrames: to(note.at + note.duration) - startFrame }
}

export interface PlanTrack {
  id: string
  name: string
  audioClips: number // unmuted audio clips on this track
  instrument: string | null // chain instrument type or the default; null without notes
  noteCount: number
  silent: boolean
  live: boolean
}
export interface PlanEdge {
  from: string
  to: string
  via: "output" | "send" | "sidechain"
  tap?: "postFader" | "postInsert"
  gainDb?: number
  alignmentFrames: number
  active: boolean
}
export interface BouncePlan {
  sampleRate: number
  bpm: number
  fromFrame: number
  untilFrame: number
  frames: number // untilFrame − fromFrame (output length)
  blockFrames: number
  blockCount: number
  historyBlocks: number
  tap: string
  tapEndTick: number // latest contributing note, before tail padding
  tapTailMs: number // longest active insert path ending at this tap
  scoreEndFrame: number // last note end
  tailFrames: number // serial path tail padding added to the default untilFrame
  latencyFrames: number // processing delay to trim from the beginning
  tracks: PlanTrack[]
  edges: PlanEdge[]
}

export function bouncePlan(score: Score, options: BounceOptions = {}): BouncePlan {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 384000)
    throw new RangeError(`sampleRate must be an integer in 1..384000, got ${String(sampleRate)}`)
  const expanded = expandScore(score) // validates notation
  const pluginOpts = { ...options.plugins, sampleRate }
  const errors = validateMix(score, pluginOpts)
  if (errors.length) throw new Error(errors.join("; "))
  checkPlugins(score, pluginOpts)
  const graph = compileGraph(score, pluginOpts, options.irAssets)
  checkPluginPins(score, graph, pluginOpts)
  const tap = options.tap ?? "master"
  if (!graph.nodes.some((n) => n.id === tap)) throw new Error(`tap: missing node ${tap}`)
  const nodeById = new Map(graph.nodes.map((n): [string, GraphNode] => [n.id, n]))
  const trackById = new Map(score.tracks.map((t): [string, Track] => [t.id, t]))

  let scoreEnd = 0
  const tracks: PlanTrack[] = []
  const implicitTail = new Map<string, number>()
  const endTicks = new Map<string, number>()
  const patterns = new Map(score.patterns.map(p => [p.id, p]))
  for (const et of expanded) {
    const node = nodeById.get(et.id)!
    const track = trackById.get(et.id)!
    const frozen = track.frozen
    let endTick = 0
    if (frozen?.endTick !== undefined) {
      // Only the synthetic playback note contains a baked tail. Other clips
      // (including later edits) retain their actual placement and duration.
      for (const clip of track.clips) {
        const pattern = patterns.get(clip.pattern)!
        const start = clip.at + (clip.repeats - 1) * pattern.length
        for (const note of pattern.notes) {
          const end = note.at + note.duration
          endTick = Math.max(endTick, start + (clip.pattern === frozen.pattern ? Math.min(end, frozen.endTick) : end))
        }
      }
    } else {
      for (const n of et.notes) endTick = Math.max(endTick, n.at + n.duration)
    }
    const audioEnd = audioTrackEnd(score, track, sampleRate, (asset) => audioInfo(options.samples, asset, sampleRate, track.id))
    if (audioEnd > 0) endTick = Math.max(endTick, scoreFrameToTick(audioEnd, score, sampleRate))
    endTicks.set(track.id, endTick)
    scoreEnd = Math.max(scoreEnd, scoreTickToFrame(endTick, score, sampleRate), audioEnd)
    const chainInst = chainInstrument(track, score, pluginOpts)
    const instrument = chainInst ?? (et.notes.length ? defaultInstrument(et.id) : null)
    if (chainInst === null && instrument !== null) implicitTail.set(et.id, instrument === "stock.drum" ? 240 : 300)
    tracks.push({ id: et.id, name: track.name, audioClips: track.audioClips?.filter((c) => !c.muted).length ?? 0, instrument, noteCount: et.notes.length, silent: node.silent, live: node.live })
  }

  // Propagate note ends and tail lengths independently in graph order.
  // Freeze needs exactly the portion through the capture tap, including
  // incoming sends but excluding downstream processing and sidechain keys.
  const outEdges = new Map<string, GraphEdge[]>()
  for (const e of graph.edges)
    if (e.via !== "sidechain") {
      const a = outEdges.get(e.from)
      if (a) a.push(e)
      else outEdges.set(e.from, [e])
    }
  const tails = new Map<string, number>()
  let tailMs = 0
  for (const id of graph.order) {
    const n = nodeById.get(id)!
    if (!n.live) continue
    const baked = trackById.get(id)?.frozen?.bakedTailMs ?? 0
    const total = n.tailMs + Math.max(baked, (tails.get(id) ?? 0) + (implicitTail.get(id) ?? 0))
    tails.set(id, total)
    tailMs = Math.max(tailMs, total)
    for (const e of outEdges.get(id) ?? []) {
      if (!e.active) continue
      tails.set(e.to, Math.max(tails.get(e.to) ?? 0, total))
      endTicks.set(e.to, Math.max(endTicks.get(e.to) ?? 0, endTicks.get(id) ?? 0))
    }
  }
  const tailFrames = msToFrames(tailMs, sampleRate)

  // Flush latency internally so all exported taps have the same time origin.
  const latencyFrames = msToFrames(nodeById.get(tap)!.pathMs, sampleRate)

  const fromFrame = options.fromFrame ?? 0
  // verifyTails extends the default window by the 2 s measurement window (item 105); explicit windows never grow.
  let untilFrame = options.untilFrame ?? scoreEnd + tailFrames
  if (options.verifyTails && options.untilFrame === undefined) untilFrame += 2 * sampleRate
  if (!Number.isInteger(fromFrame) || fromFrame < 0)
    throw new RangeError(`fromFrame must be a non-negative integer, got ${String(fromFrame)}`)
  if (!Number.isInteger(untilFrame) || untilFrame < 0)
    throw new RangeError(`untilFrame must be a non-negative integer, got ${String(untilFrame)}`)
  if (fromFrame > untilFrame) throw new RangeError(`fromFrame ${fromFrame} exceeds untilFrame ${untilFrame}`)
  const maxSeconds = options.maxSeconds ?? DEFAULT_MAX_SECONDS
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0)
    throw new RangeError(`maxSeconds must be a finite number > 0, got ${String(maxSeconds)}`)
  if (untilFrame > maxSeconds * sampleRate)
    throw new RangeError(`untilFrame ${untilFrame} exceeds the ${maxSeconds}s maxSeconds bound`)
  const frames = untilFrame - fromFrame
  // Retained-output budget: only retained paths pay it; streamOutput writes
  // blocks past RAM, so planRenderMemory's fixed-memory check guards instead.
  if (frames * 8 > MAX_OUTPUT_BYTES && !options.streamOutput)
    throw renderMemoryError(`output ${frames} frames exceeds the ${MAX_OUTPUT_BYTES / 1024 / 1024} MB stereo budget`)

  return {
    sampleRate,
    bpm: score.bpm,
    fromFrame,
    untilFrame,
    frames,
    blockFrames: BLOCK_FRAMES,
    blockCount: Math.ceil((untilFrame + latencyFrames) / BLOCK_FRAMES),
    historyBlocks: Math.floor(fromFrame / BLOCK_FRAMES),
    tap,
    tapEndTick: endTicks.get(tap) ?? 0,
    tapTailMs: tails.get(tap) ?? 0,
    scoreEndFrame: scoreEnd,
    tailFrames,
    latencyFrames,
    tracks,
    edges: graph.edges.map((e): PlanEdge => ({
      from: e.from,
      to: e.to,
      via: e.via,
      tap: e.tap,
      gainDb: e.gainDb,
      alignmentFrames: msToFrames(e.alignmentMs, sampleRate),
      active: e.active,
    })),
  }
}

/** Session-rate length and native rate of a clip's decoded asset; missing PCM is an error, not silence. */
function audioInfo(samples: BounceOptions["samples"], asset: string, sr: number, track: string): { frames: number; rate: number } {
  const pcm = samples?.get(audioKey(asset)) as AudioPcm | undefined
  if (pcm === undefined) throw new Error(`Missing audio asset ${asset} on track ${track}`)
  return { frames: pcm[0].length, rate: pcm.sourceRate ?? sr }
}

function chainInstrument(track: Track, score: Score, plugins?: PluginRuntimeOptions): string | null {
  const chain = score.chains?.find((c) => c.owner === track.id)
  if (chain === undefined) return null
  for (const id of chain.order) {
    const d = score.devices?.find((x) => x.id === id)
    if (d !== undefined && deviceKind(d, plugins) === "instrument") return d.type
  }
  return null
}

// ---- render ---------------------------------------------------------------

/** Shared silence for configured keys with no active edge. */
const ZERO = new Float32Array(BLOCK_FRAMES)

/** Integer-frame stereo delay with zero-filled history. push() writes the
 * current sample and exposes the sample `frames` ago via outL/outR. */
class StereoDelay {
  private readonly bufL: Float32Array
  private readonly bufR: Float32Array
  private wp = 0
  outL = 0
  outR = 0
  constructor(private readonly frames: number) {
    this.bufL = new Float32Array(frames)
    this.bufR = new Float32Array(frames)
  }
  push(x: number, y: number): void {
    this.outL = this.bufL[this.wp]
    this.outR = this.bufR[this.wp]
    this.bufL[this.wp] = x
    this.bufR[this.wp] = y
    this.wp = (this.wp + 1) % this.frames
  }
}

interface LaneState {
  lane: Lane
  spec: ParamSpec
  frames: number[]
  cursor: number
}
const laneFrames = (score: Score, pts: Lane["points"], sr: number) => pts.map((pt) => scoreTickToFrame(pt.tick, score, sr))
function targetLanes(score: Score, _bpm: number, sr: number, kind: string, id: string): LaneState[] {
  const out: LaneState[] = []
  for (const lane of score.automation ?? []) {
    const t = lane.target
    if (t === undefined || t.kind !== kind || t.id !== id || isTrackControl(t.parameter)) continue
    const isGain = t.parameter === "gainDb"
    const spec: ParamSpec = {
      name: t.parameter, unit: isGain ? "dB" : "pan",
      min: isGain ? -96 : -1, max: isGain ? 24 : 1, def: 0, auto: true,
    }
    out.push({ lane, spec, frames: laneFrames(score, lane.points, sr), cursor: 0 })
  }
  return out
}
/** Track cc1/cc11/cc64/pitchBend lanes: sampled at control rate into controller events for the source instrument. */
function controlLanes(score: Score, sr: number, id: string): CtrlLane[] {
  const out: CtrlLane[] = []
  for (const lane of score.automation ?? []) {
    const t = lane.target
    if (t?.kind !== "track" || t.id !== id || !isTrackControl(t.parameter)) continue
    const c = CONTROL_SPEC[t.parameter]
    const spec: ParamSpec = { name: t.parameter, unit: c.unit, min: c.min, max: c.max, def: c.def, auto: true }
    out.push({ ls: { lane, spec, frames: laneFrames(score, lane.points, sr), cursor: 0 }, parameter: t.parameter, last: undefined })
  }
  return out
}
function sendLaneMap(score: Score, _bpm: number, sr: number): Map<string, LaneState[]> {
  const byId = new Map<string, ReturnType<typeof targetLanes>>()
  for (const lane of score.automation ?? []) {
    if (lane.target?.kind !== "send" || lane.target.parameter !== "gainDb") continue
    const spec: ParamSpec = { name: "gainDb", unit: "dB", min: -96, max: 24, def: 0, auto: true }
    const ls: LaneState = { lane, spec, frames: laneFrames(score, lane.points, sr), cursor: 0 }
    const a = byId.get(lane.target.id)
    if (a) a.push(ls)
    else byId.set(lane.target.id, [ls])
  }
  return byId
}
interface SidechainState {
  keyNode: string
  tap: "postInsert" | "postFader"
  active: boolean
  delay: StereoDelay | null
}
interface PipelineEntry {
  dev: Device
  deviceId: string // graph device id (or node fallback) for telemetry keys
  isSource: boolean // consumes note events
  detOnly: boolean // renders into the detector buffer, not the audible one
  detectorEffect?: Device
  aux?: Map<number, [Float32Array, Float32Array]> // requested CLAP output buses (aux taps)
  lanes: LaneState[]
  laneOffsetFrames: number
  sidechain?: SidechainState
}
interface ScheduledNote extends Pick<NoteEvent, "bendCents" | "expression"> {
  start: number
  dur: number
  pitch: number
  velocity: number
  legato?: boolean
  articulation?: string
  detune?: number // semitones
  pan?: number
  curves?: NoteCurve[]
}
interface CtrlLane { ls: LaneState; parameter: "cc1" | "cc11" | "cc64" | "pitchBend"; last: number | undefined }
interface NoteCurve { kind: NoteExpressionKind; pts: { frame: number; value: number }[] }
interface NodeState {
  inEdges: GraphEdge[]
  edgeDelays: Map<GraphEdge, StereoDelay>
  sendLanes: Map<GraphEdge, LaneState[]>
  nodeLanes: LaneState[]
  baseGainDb: number
  basePan: number
  pipeline: PipelineEntry[]
  detSrc: boolean // exposes detL/detR as its sidechain key signal
  notes: ScheduledNote[]
  notePtr: number
  ctrl: CtrlLane[]
  exprNotes: ScheduledNote[] // notes carrying expression curves, in start order
  exprLo: number
  sourceDelay: number
  pathFrames: number
  sample: [Float32Array, Float32Array] | undefined
  audio: AudioTrackStreamer | undefined // rendered AudioClip layer (lazy per-block), delay-aligned
  bufL: Float32Array
  bufR: Float32Array // working buffer; post-insert signal after the pipeline
  postL: Float32Array
  postR: Float32Array // post-fader signal
  detL: Float32Array // detector-only local contribution (soloed-out key tracks)
  detR: Float32Array
  scL: Float32Array
  scR: Float32Array // sidechain scratch
  faderL: number
  faderR: number
}

// Stereo balance: preserve the level of the channel panned toward.
function panGains(pan: number): [number, number] {
  const p = Math.min(1, Math.max(-1, pan))
  return [Math.min(1, 1 - p), Math.min(1, 1 + p)]
}

/** Lane value at a frame. undefined = the patch holds (before the first point).
 *  Cursor advances monotonically in render order; backward probes resync. */
function evalLane(ls: LaneState, frame: number): number | undefined {
  const { lane, frames } = ls
  const pts = lane.points
  if (pts.length === 0) return undefined
  if (frame < frames[0]) { ls.cursor = 0; return undefined }
  if (frame >= frames[frames.length - 1]) { ls.cursor = pts.length - 1; return pts[pts.length - 1].value }
  let k = ls.cursor
  if (k < 0 || k >= frames.length - 1 || frame < frames[k] || frame >= frames[k + 1]) {
    k = 0
    while (k + 1 < frames.length && frame >= frames[k + 1]) k++
  }
  ls.cursor = k
  const curve = lane.curve as string
  if (curve === "step" || curve === "hold") return pts[k].value
  const fa = frames[k]
  const fb = frames[k + 1]
  const t = fb > fa ? (frame - fa) / (fb - fa) : 1
  let u = t
  if (curve === "scurve") u = t * t * (3 - 2 * t)
  else if (curve === "exp") u = (Math.exp(4 * t) - 1) / (Math.exp(4) - 1)
  else if (curve === "log") u = Math.log1p(15 * t) / Math.log(16)
  return pts[k].value + (pts[k + 1].value - pts[k].value) * u
}

function mapLaneValue(ls: LaneState, value: number): number {
  const { lane, spec } = ls
  const enumParam = spec.unit.includes("|") && spec.min === 0 && spec.max === 0
  if (lane.unit !== "normalized") {
    if (spec.auto === "step" && spec.unit !== "bool" && !enumParam) return Math.round(value)
    return value
  }
  if (enumParam) return Math.round(value * (spec.unit.split("|").length - 1)) // enum → choice index
  let v = spec.min + value * (spec.max - spec.min)
  if (spec.auto === "step" && spec.unit !== "bool") v = Math.round(v)
  return v
}

const CONTROL_FRAMES = 128 // controller / expression-curve update interval (~2.7 ms at 48 kHz)

/** Frames in [from, to) at the control grid plus the given breakpoints, ascending and unique. */
function controlFrames(from: number, to: number, breakpoints: readonly number[]): number[] {
  const set = new Set<number>()
  for (let f = Math.ceil(from / CONTROL_FRAMES) * CONTROL_FRAMES; f < to; f += CONTROL_FRAMES) set.add(f)
  for (const f of breakpoints) if (f >= from && f < to) set.add(f)
  return [...set].sort((a, b) => a - b)
}

/** Notes starting in this block (plus their legato/detune/pan), expression-curve samples and
 *  track controller changes, ordered by offset with each note ahead of its own expression. */
function collectEvents(st: NodeState, blockStart: number, n: number): DeviceEvent[] {
  const events: DeviceEvent[] = []
  const end = blockStart + n
  while (st.notePtr < st.notes.length && st.notes[st.notePtr].start < end) {
    const note = st.notes[st.notePtr++]
    if (note.start < blockStart) continue
    const offset = note.start - blockStart
    events.push({ offset, pitch: note.pitch, velocity: note.velocity, durationFrames: note.dur, ...(note.legato ? { legato: true } : {}), ...(note.articulation ? { articulation: note.articulation } : {}),
      ...(note.bendCents ? { bendCents: note.bendCents } : {}), ...(note.expression ? { expression: note.expression } : {}) })
    if (note.detune) events.push({ offset, expr: "tuning", key: note.pitch, value: note.detune })
    if (note.pan) events.push({ offset, expr: "pan", key: note.pitch, value: note.pan })
  }
  while (st.exprLo < st.exprNotes.length && noteCurveEnd(st.exprNotes[st.exprLo]!) < blockStart) st.exprLo++
  for (let j = st.exprLo; j < st.exprNotes.length && st.exprNotes[j]!.start < end; j++) {
    const note = st.exprNotes[j]!
    for (const c of note.curves!) {
      const pts = c.pts
      const frames = controlFrames(Math.max(blockStart, pts[0]!.frame), Math.min(end, pts[pts.length - 1]!.frame + 1), pts.map(p => p.frame))
      let k = 0
      for (const f of frames) {
        while (k + 1 < pts.length && pts[k + 1]!.frame <= f) k++
        const a = pts[k]!, b = pts[k + 1]
        const value = b && b.frame > a.frame ? a.value + (b.value - a.value) * ((f - a.frame) / (b.frame - a.frame)) : a.value
        events.push({ offset: f - blockStart, expr: c.kind, key: note.pitch, value })
      }
    }
  }
  for (const cl of st.ctrl) {
    const { ls, parameter } = cl
    const shift = st.sourceDelay
    const frames = controlFrames(blockStart, end, ls.frames.map(f => f + shift))
    for (const f of frames) {
      const raw = evalLane(ls, f - shift)
      if (raw === undefined) continue
      const v = controlValue(parameter, ls.lane.unit, raw)
      const q = parameter === "pitchBend" ? Math.round(v * 1000) / 1000 : Math.round(v)
      if (q === cl.last) continue
      cl.last = q
      const offset = f - blockStart
      if (parameter === "pitchBend") events.push({ offset, pitchBend: q })
      else events.push({ offset, cc: parameter === "cc1" ? 1 : parameter === "cc11" ? 11 : 64, value: q })
    }
  }
  if (events.length > 1) events.sort((a, b) => a.offset - b.offset)
  return events
}
const noteCurveEnd = (n: ScheduledNote): number =>
  Math.max(...n.curves!.map(c => c.pts[c.pts.length - 1]!.frame))

/** Expression curves of a note as absolute-frame sample points (bend folds in detune). */
function noteCurves(n: ExpandedNote, startTick: number, shift: number, score: Score, sr: number): NoteCurve[] {
  const x = isNoteRamp(n.expression) ? undefined : n.expression
  if (!x) return []
  const frame = (off: number): number => scoreTickToFrame(startTick + off, score, sr) + shift
  const base = (n.detuneCents ?? 0) / 100
  const out: NoteCurve[] = []
  if (x.bend?.length) out.push({ kind: "tuning", pts: x.bend.map(p => ({ frame: frame(p.offsetTick), value: p.semitones + base })) })
  if (x.pressure?.length) out.push({ kind: "pressure", pts: x.pressure.map(p => ({ frame: frame(p.offsetTick), value: p.value })) })
  if (x.brightness?.length) out.push({ kind: "brightness", pts: x.brightness.map(p => ({ frame: frame(p.offsetTick), value: p.value })) })
  return out
}

function resolveSample(
  nodeId: string,
  gdIds: string[],
  samples: Map<string, [Float32Array, Float32Array]> | undefined,
): [Float32Array, Float32Array] | undefined {
  if (samples === undefined || samples.size === 0) return undefined
  const byTrack = samples.get(nodeId)
  if (byTrack !== undefined) return byTrack
  for (const id of gdIds) {
    const s = samples.get(id)
    if (s !== undefined) return s
  }
  return undefined
}

// A soloed-out track still feeds its sidechain key: MIDI notes render into a detector-only buffer,
// and an audio track keeps its streamer live for the detector path (A4) — only its audible output
// stays silent. Without a key consumer the layer is dropped entirely.
function audioLayer(node: GraphNode, score: Score, sr: number, samples: BounceOptions["samples"], delay: number, feedsKey: boolean): AudioTrackStreamer | undefined {
  const track = node.kind === "track" && (!node.silent || feedsKey) ? score.tracks.find((t) => t.id === node.id) : undefined
  if (track?.audioClips?.length === undefined) return undefined
  return createAudioTrackStreamer(score, track, sr, (asset) => samples?.get(audioKey(asset)) as AudioPcm | undefined, delay)
}

function disposeDevice(dev: Device | undefined): void {
  try { dev?.dispose?.() } catch { /* best-effort cleanup */ }
}

function buildStates(
  graph: CompiledGraph,
  score: Score,
  sr: number,
  bpm: number,
  samples: Map<string, [Float32Array, Float32Array]> | undefined,
  plugins: PluginRuntimeOptions | undefined,
  register: (dev: Device) => void,
  optionsIrAssets?: Map<string, [Float32Array, Float32Array]>,
  instruments?: Map<string, Instrument>,
  tables?: Map<string, Record<string, TableBinding>>,
  projectDir?: string,
): Map<string, NodeState> {
  const notesByTrack = new Map(expandScore(score).map((et): [string, ExpandedNote[]] => [et.id, et.notes]))
  const sideByNode = new Map<string, GraphEdge[]>()
  for (const e of graph.edges)
    if (e.via === "sidechain") {
      const a = sideByNode.get(e.to)
      if (a) a.push(e)
      else sideByNode.set(e.to, [e])
    }

  const sendLanesBySend = sendLaneMap(score, bpm, sr)
  const syncBpm = slowestBpm(score)
  const states = new Map<string, NodeState>()
  const noteFramesOf = (node: CompiledGraph["nodes"][number]): ScheduledNote[] => {
    const sourceDelay = msToFrames(Math.max(0, node.pathMs - node.latencyMs), sr)
    return (notesByTrack.get(node.id) ?? []).map((n): ScheduledNote => {
      const { startFrame, durationFrames } = noteFrames(n, score, sr)
      const sn: ScheduledNote = { start: startFrame + sourceDelay, dur: durationFrames, pitch: n.pitch, velocity: n.velocity }
      // Independent ramps, in frames from the note start (tempoMap-aware).
      const noteStart = scoreTickToFrame(n.at, score, sr)
      const ramp = (r: NoteRamp | NoteExpression | undefined): FrameRamp | undefined => {
        if (!r || !isNoteRamp(r)) return
        const from = scoreTickToFrame(n.at + (r.at ?? 0), score, sr)
        return { from: r.from, to: r.to, start: from - noteStart, frames: Math.max(1, scoreTickToFrame(n.at + (r.at ?? 0) + r.ticks, score, sr) - from) }
      }
      const bend = ramp(n.bendCents), gain = ramp(n.expression)
      if (bend) sn.bendCents = bend
      if (gain) sn.expression = gain
      if (n.legato) sn.legato = true
      if (n.articulation) sn.articulation = n.articulation
      if (n.detuneCents) sn.detune = n.detuneCents / 100
      if (n.pan) sn.pan = n.pan
      const curves = noteCurves(n, n.at, sourceDelay, score, sr)
      if (curves.length) sn.curves = curves
      return sn
    })
  }
  // Cross-track choke (off_by across devices): plan every multisampler's group triggers up front so
  // the result never depends on track processing order or stem-cache hits.
  const instrumentFor = new Map<string, Instrument>()
  const chokePlans = new Map<string, { frame: number; group: number }[]>()
  for (const node of graph.nodes) {
    if (node.silent) continue
    const notes = noteFramesOf(node)
    for (const gd of node.inserts) {
      if (gd.type !== "stock.multisampler") continue
      const inst = instruments?.get(gd.id) ?? multisamplerInstrument({ id: gd.id, preset: gd.preset, sfz: gd.sfz, pack: gd.pack, asset: gd.asset }, sr)
      instrumentFor.set(gd.id, inst)
      if (notes.length && inst.regions.some((r) => r.offBy > 0 || r.group > 0))
        chokePlans.set(gd.id, planTriggers(inst.regions, notes, sr))
    }
  }
  const chokeBus = chokePlans.size > 1 ? buildChokeBus(chokePlans) : undefined
  for (const node of graph.nodes) {
    // A node's own clips must arrive at the same time as latent inputs from
    // upstream sends/returns; delay them by the upstream path latency instead
    // of shifting only the emitted tap.
    const sourceDelay = msToFrames(Math.max(0, node.pathMs - node.latencyMs), sr)
    const pathFrames = msToFrames(node.pathMs, sr)
    const notes = noteFramesOf(node)
    const hasNotes = notes.length > 0
    const chainInst = node.inserts.find((gd) => deviceKind(gd, plugins) === "instrument")
    if (chainInst?.type === "plugin" && notes.some(n => n.bendCents || n.expression))
      throw Error(`Track ${node.id}: plugin instruments do not support per-note ramps. Use a DSP or stock instrument.`)
    // A soloed-out track still feeds its sidechain key: its local notes render
    // into a detector-only buffer instead of the audible one; an audio track
    // keeps its streamer live for the detector path (A4). Without a key
    // consumer the notes are dropped entirely.
    const feedsKey = graph.edges.some((e) => e.via === "sidechain" && e.from === node.id && e.active)
    const track = node.kind === "track" ? score.tracks.find((t) => t.id === node.id) : undefined
    const hasAudio = (track?.audioClips ?? []).some((c) => !c.muted)
    const runsSource = hasNotes && (!node.silent || feedsKey)
    const detSrc = (hasNotes || hasAudio) && node.silent && feedsKey
    const pipeline: PipelineEntry[] = []
    const upstreamFrames = msToFrames(Math.max(0, node.pathMs - node.latencyMs), sr)
    let insertLatencyMs = 0
    // Note tracks without a chain instrument get the default instrument as source.
    if (runsSource && chainInst === undefined) {
      const defaultDev = createScoreDevice({ id: node.id, type: defaultInstrument(node.id), params: {} }, sr, plugins)
      register(defaultDev)
      pipeline.push({
        dev: defaultDev, deviceId: `${node.id}:default`, isSource: true, detOnly: detSrc, lanes: [],
        laneOffsetFrames: upstreamFrames,
      })
    }
    const sideEdges = sideByNode.get(node.id) ?? []
    const gdIds: string[] = []
    for (const gd of node.inserts) {
      gdIds.push(gd.id)
      const delayHint = gd.type === "stock.delay"
        ? { maxDelayMs: delayMaxMs(gd.params, syncBpm, gd.automation) }
        : gd.type === "stock.tape" ? { tapeLatencyMs: gd.latencyMs } : undefined
      const irCh = gd.type === "stock.convolver" ? (optionsIrAssets?.get(gd.id)) : undefined
      const msOpts = gd.type === "stock.multisampler" ? { instrument: instrumentFor.get(gd.id) ?? instruments?.get(gd.id), chokeBus } : undefined
      const dev = createScoreDevice(gd, sr, plugins, { ...delayHint, irChannels: irCh, ...msOpts, tables: tables?.get(gd.id), projectDir })
      register(dev)
      const kind = deviceKind(gd, plugins)
      let specs: ParamSpec[]
      if (gd.type === "plugin") {
        const pdev = dev as PluginDevice
        specs = pdev.describeParams().map((p): ParamSpec => ({
          name: p.id, unit: "", min: p.min, max: p.max, def: p.default,
          auto: p.automatable ? (p.stepped ? "step" : true) : false,
        }))
      } else {
        const spec = deviceDescriptor({ ...gd }, plugins)
        if (spec === undefined) throw new Error(`unknown device type: ${gd.type}`)
        specs = spec.params
      }
      const lanes: LaneState[] = gd.automation.map((lane): LaneState => {
        const p = specs.find((x) => x.name === lane.parameter)
        if (p === undefined || lane.parameter === undefined) throw new Error(`automation ${lane.id}: unknown parameter ${lane.parameter} on ${gd.type}`)
        return { lane, spec: p, frames: laneFrames(score, lane.points, sr), cursor: 0 }
      })
      let sidechain: SidechainState | undefined
      if (gd.key !== undefined) {
        const e = sideEdges.find((x) => x.device === gd.id)
        const delayFrames = e !== undefined ? msToFrames(e.alignmentMs, sr) : 0
        sidechain = {
          keyNode: keyNodeId(gd.key),
          tap: gd.key.tap,
          active: e?.active ?? false,
          delay: e !== undefined && delayFrames > 0 ? new StereoDelay(delayFrames) : null,
        }
      }
      const isSrc = hasNotes && gd === chainInst && runsSource
      let detectorEffect: Device | undefined
      if (detSrc && kind === "effect") {
        detectorEffect = createScoreDevice(gd, sr, plugins, { ...delayHint, irChannels: irCh, tables: tables?.get(gd.id), projectDir })
        register(detectorEffect)
      }
      pipeline.push({
        dev,
        deviceId: gd.id,
        isSource: isSrc,
        detOnly: isSrc && node.silent,
        detectorEffect,
        lanes,
        laneOffsetFrames: msToFrames(node.pathMs - node.latencyMs + insertLatencyMs, sr),
        sidechain,
      })
      insertLatencyMs += gd.latencyMs
    }

    const inEdges = graph.edges.filter((e) => e.to === node.id && e.via !== "sidechain")
    const edgeDelays = new Map<GraphEdge, StereoDelay>()
    const sendLanes = new Map<GraphEdge, LaneState[]>()
    for (const e of inEdges) {
      const d = msToFrames(e.alignmentMs, sr)
      if (d > 0) edgeDelays.set(e, new StereoDelay(d))
      if (e.sendId !== undefined) {
        const lanes = sendLanesBySend.get(e.sendId)
        if (lanes?.length) sendLanes.set(e, lanes)
      }
    }
    const nodeLanes = node.kind === "track" || node.kind === "bus" || node.kind === "return"
      ? targetLanes(score, bpm, sr, node.kind, node.id) : []
    const [pl, pr] = panGains(node.pan)
    const fader = db(node.gainDb)
    states.set(node.id, {
      inEdges,
      edgeDelays,
      sendLanes,
      nodeLanes,
      baseGainDb: node.gainDb,
      basePan: node.pan,
      pipeline,
      detSrc,
      notes,
      notePtr: 0,
      ctrl: node.kind === "track" ? controlLanes(score, sr, node.id) : [],
      exprNotes: notes.filter(x => x.curves !== undefined),
      exprLo: 0,
      sourceDelay,
      pathFrames,
      sample: resolveSample(node.id, gdIds, samples),
      audio: audioLayer(node, score, sr, samples, sourceDelay, feedsKey),
      bufL: new Float32Array(BLOCK_FRAMES),
      bufR: new Float32Array(BLOCK_FRAMES),
      postL: new Float32Array(BLOCK_FRAMES),
      postR: new Float32Array(BLOCK_FRAMES),
      detL: new Float32Array(BLOCK_FRAMES),
      detR: new Float32Array(BLOCK_FRAMES),
      scL: new Float32Array(BLOCK_FRAMES),
      scR: new Float32Array(BLOCK_FRAMES),
      faderL: fader * pl,
      faderR: fader * pr,
    })
  }
  return states
}

export interface DeviceTelemetry {
  type: string
  blocks: number
  activeBlocks: number
  activeShare: number
  max: Record<string, number>
  mean: Record<string, number>
  /** Per-window gain reduction for compressors/limiters (latency-aligned, bounded); see dynamics.ts. */
  windows?: DynamicsTelemetry
}
/** One contained non-finite device output (deduplicated per node/device, first offending frame). */
export interface NonFiniteFinding { node: string; device: string; frame: number }
export interface BounceDetailed {
  channels: [Float32Array, Float32Array]
  taps: Map<string, [Float32Array, Float32Array]>
  telemetry: Record<string, DeviceTelemetry>
  plan: BouncePlan
  nonFinite: NonFiniteFinding[]
  /** Opt-in tail findings (item 105); empty unless verifyTails. */
  tailFindings: TailFinding[]
  /** @internal per-node telemetry accumulators (parallel merge); populated by bounceDetailed. */
  nodeTelemetry?: Map<string, Map<string, TelemetryAcc>>
  /** @internal per-device dynamics windows (parallel merge); populated by bounceDetailed. */
  dynamicsWindows?: Map<string, DynamicsTelemetry>
  /** @internal raw global telemetry accumulators (parallel merge); populated by bounceDetailed. */
  telemetryAcc?: Map<string, TelemetryAcc>
}

export interface TelemetryAcc {
  type: string
  blocks: number
  activeBlocks: number
  max: Record<string, number>
  sum: Record<string, number>
}

export function newTelemetryAcc(type: string): TelemetryAcc {
  return { type, blocks: 0, activeBlocks: 0, max: {}, sum: {} }
}

/** Accumulate one block of device telemetry. Every numeric key gets its own
 *  max/mean without assuming a sign; gainReductionDb is positive dB of
 *  reduction, so a block is active when it exceeds 0.1 dB. */
export function accumulateTelemetry(acc: TelemetryAcc, t: Record<string, unknown>): void {
  acc.blocks++
  for (const [k, v] of Object.entries(t)) {
    if (typeof v !== "number" || !Number.isFinite(v)) continue
    acc.max[k] = acc.max[k] === undefined ? v : Math.max(acc.max[k]!, v)
    acc.sum[k] = (acc.sum[k] ?? 0) + v
  }
  const gr = t.gainReductionDb
  if (typeof gr === "number" && Number.isFinite(gr) && gr > 0.1) acc.activeBlocks++
}

function nodeFaderAt(st: NodeState, frame: number): [number, number] {
  if (st.nodeLanes.length === 0) return [st.faderL, st.faderR]
  let gainDb = st.baseGainDb
  let pan = st.basePan
  for (const ls of st.nodeLanes) {
    const v = evalLane(ls, frame)
    if (v === undefined) continue
    const mapped = mapLaneValue(ls, v)
    if (ls.lane.target?.parameter === "gainDb") gainDb = mapped
    else if (ls.lane.target?.parameter === "pan") pan = mapped
  }
  const f = db(gainDb)
  const [pl, pr] = panGains(pan)
  return [f * pl, f * pr]
}

/** Timed per-sample parameter events for one device in this render block.
 *  Exact per-sample values are a Tear invariant (freeze recall <1e-6), so no
 *  quantization here; the win comes from the evalLane cursor + dirty-checked
 *  refresh() in stock devices (eq/delay/reverb/compressor). */
function deviceParamEvents(
  pe: PipelineEntry, blockStart: number, n: number,
  skipParam?: (parameter: string) => boolean,
): ParamEvent[] | undefined {
  if (pe.lanes.length === 0) return undefined
  const events: ParamEvent[] = []
  for (const ls of pe.lanes) {
    const parameter = ls.lane.parameter
    if (parameter === undefined) continue
    if (skipParam?.(parameter)) continue // live override active: tweak sticks (B4)
    let prev: number | undefined
    for (let i = 0; i < n; i++) {
      const v = evalLane(ls, blockStart + i - pe.laneOffsetFrames)
      if (v === undefined) { prev = undefined; continue }
      const mapped = mapLaneValue(ls, v)
      if (prev === undefined || mapped !== prev) {
        events.push({ offset: i, parameter, value: mapped })
        prev = mapped
      }
    }
  }
  if (events.length > 1) events.sort((a, b) => a.offset - b.offset)
  return events.length > 0 ? events : undefined
}

/** Stock devices read params at process() entry: split only that device at timed
 *  parameter events and apply setParam before each segment. DSL/CLAP devices take
 *  timed events directly so they still run in whole blocks. */
function processWithParamEvents(
  dev: Device,
  left: Float32Array,
  right: Float32Array,
  ctx: DeviceContext,
  paramEvents: ParamEvent[] | undefined,
): void {
  if (paramEvents === undefined || paramEvents.length === 0 || dev.type === "dsl" || dev.type === "plugin") {
    if (paramEvents !== undefined && paramEvents.length > 0) ctx = { ...ctx, paramEvents }
    dev.process(left, right, ctx)
    return
  }
  const n = left.length
  let pos = 0
  let k = 0
  while (pos < n) {
    while (k < paramEvents.length && paramEvents[k]!.offset <= pos) {
      const ev = paramEvents[k++]!
      dev.setParam(ev.parameter, ev.value)
    }
    let next = n
    if (k < paramEvents.length) next = Math.min(n, Math.max(pos + 1, paramEvents[k]!.offset))
    const sub: DeviceContext = { ...ctx }
    // Tempo ramp endpoints follow the sub-block so per-sample interpolation stays split-safe.
    if (typeof ctx.bpm === "number" && typeof ctx.bpmEnd === "number" && n > 0) {
      sub.bpm = ctx.bpm + (ctx.bpmEnd - ctx.bpm) * (pos / n)
      sub.bpmEnd = ctx.bpm + (ctx.bpmEnd - ctx.bpm) * (next / n)
    }
    const record = ctx.meter?.reduction
    if (ctx.meter) sub.meter = {
      from: ctx.meter.from - pos, until: ctx.meter.until - pos, values: ctx.meter.values,
      reduction: record && ((db, frame, trigger) => record(db, frame + pos, trigger + pos)),
    }
    if (ctx.sidechain !== undefined) {
      sub.sidechain = [
        ctx.sidechain[0].subarray(pos, Math.min(next, ctx.sidechain[0].length)),
        ctx.sidechain[1].subarray(pos, Math.min(next, ctx.sidechain[1].length)),
      ]
    }
    if (ctx.events !== undefined && ctx.events.length > 0) {
      const evs: DeviceEvent[] = []
      for (const ev of ctx.events) {
        if (ev.offset < 0) {
          if (pos === 0) evs.push({ ...ev })
        } else if (ev.offset >= pos && ev.offset < next) {
          evs.push({ ...ev, offset: ev.offset - pos })
        }
      }
      sub.events = evs
    }
    delete sub.paramEvents
    dev.process(left.subarray(pos, next), right.subarray(pos, next), sub)
    pos = next
  }
}

export interface RenderMemoryPlan {
  budgetBytes: number
  frames: number
  end: number
  tapIds: string[]
  perTapBytes: number
  tapBytes: number
  cacheResidentBytes: number
  cachePendingBytes: number
  blockCacheResidentBytes: number
  blockCacheTransientBytes: number
  delayBytes: number
  stateBytes: number
  sampleBytes: number
  /** Streaming audio-clip state: distinct warped clip bodies the render references. */
  warpBytes: number
  streamBytes: number
  dslBytes: number
  pluginBytes: number
  effectBytes: number
  /** stock.convolver spectral heaps (IR-partitioned FFT state). */
  convolverBytes: number
  /** stock.multiband MultibandCore heaps. */
  multibandBytes: number
  /** Decoded stock.multisampler instrument samples. */
  multisamplerBytes: number
  deviceBytes: number
  dynamicsBytes: number
  fixedBytes: number
  totalBytes: number
  peakBytes: number
  batches: string[][]
  batchBytes: number[]
}

export type RenderMemoryError = RangeError & { code: "RENDER_MEMORY" }
function renderMemoryError(message: string): RenderMemoryError {
  return Object.assign(new RangeError(message), { code: "RENDER_MEMORY" as const })
}

function estimateDelayBytes(graph: CompiledGraph, sr: number): number {
  const sideByNode = new Map<string, GraphEdge[]>()
  for (const e of graph.edges)
    if (e.via === "sidechain") {
      const a = sideByNode.get(e.to)
      if (a) a.push(e)
      else sideByNode.set(e.to, [e])
    }
  let bytes = 0
  for (const node of graph.nodes) {
    for (const e of graph.edges) {
      if (e.to !== node.id || e.via === "sidechain") continue
      const d = msToFrames(e.alignmentMs, sr)
      if (d > 0) bytes += d * 8
    }
    for (const gd of node.inserts) {
      if (gd.key === undefined) continue
      const e = (sideByNode.get(node.id) ?? []).find((x) => x.device === gd.id)
      if (e === undefined) continue
      const d = msToFrames(e.alignmentMs, sr)
      if (d > 0) bytes += d * 8
    }
  }
  return bytes
}

function estimateCachePendingBytes(
  cache: StemCache | undefined,
  keys: Map<string, string>,
  end: number,
): number {
  if (!cache) return 0
  let budget = Math.max(0, cache.budget - cache.residentBytes)
  let bytes = 0
  for (const key of keys.values()) {
    if (cache.peek(key)) continue
    if (end * 8 <= budget) {
      bytes += end * 8
      budget -= end * 8
    }
  }
  return bytes
}

function estimateSampleBytes(samples: Map<string, [Float32Array, Float32Array]> | undefined): number {
  if (!samples || samples.size === 0) return 0
  const buffers = new Set<ArrayBufferLike>()
  for (const pair of samples.values())
    for (const channel of pair)
      if (channel?.buffer) buffers.add(channel.buffer)
  let bytes = 0
  for (const buffer of buffers) bytes += buffer.byteLength
  return bytes
}

/** Per-tap residency: two channel rings, FFT input windows and block powers.
 *  Trimmed taps also retain a full stereo window (frames*8 bytes each). */
function estimateTapMetricsBytes(tapCount: number, sr: number, frames: number, trimmedTapCount = 0): number {
  if (tapCount <= 0) return 0
  const lufsBlock = Math.max(1, Math.floor(0.4 * sr))
  const lufsHop = Math.max(1, Math.floor(lufsBlock / 4))
  const powers = frames >= lufsBlock ? Math.floor((frames - lufsBlock) / lufsHop) + 1 : 0
  return tapCount * (2 * (TRUE_PEAK_TAPS * 4 + lufsBlock * 8 + TONE_WIN * 4) + powers * 8) + trimmedTapCount * frames * 8
}

function delayTimeMs(value: unknown, bpm: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    try { return divisionMs(value, bpm) } catch { /* invalid falls back below */ }
  }
  return 250
}

function delayAllocationBytes(ms: number, sr: number): number {
  const frames = Math.min(10 * sr, Math.max(1, Math.round((ms * sr) / 1000)))
  return 2 * (frames + 1) * 4
}

/** Highest delay time reachable from the initial param and any `time` automation. */
function delayMaxMs(
  params: Record<string, unknown>,
  bpm: number,
  automation: readonly Lane[] = [],
): number {
  const p = resolveParams("stock.delay", params as never)
  return automatedMax("stock.delay", "time", delayTimeMs(p.time, bpm), automation)
}

function stockEffectBytes(
  type: string,
  params: Record<string, unknown>,
  sr: number,
  bpm: number,
  automation: readonly Lane[] = [],
): number {
  const num = (k: string, d: number): number =>
    typeof params[k] === "number" && Number.isFinite(params[k]) ? params[k] as number : d
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
  switch (type) {
    case "stock.delay":
      return delayAllocationBytes(delayMaxMs(params, bpm, automation), sr)
    case "stock.reverb":
      return reverbAllocationBytes(sr)
    case "stock.chorus":
      return 2 * (Math.ceil((42 * sr) / 1000) + 8) * 4
    case "stock.tape":
      return 2 * (Math.ceil((32 * sr) / 1000) + 8) * 4
    case "stock.limiter": {
      const size = Math.round((10 * sr) / 1000) + 2 * TRUE_PEAK_TAPS + 16
      return 3 * size * 4
    }
    default:
      void num
      return 0
  }
}

/** Distinct decoded sample buffers a multisampler instrument references (regions share samples).
 *  `seen` dedupes across devices too: the preset cache hands one Instrument to every same-preset device. */
function instrumentBytes(gd: { id: string; preset?: string; pack?: string; sfz?: string; asset?: string }, instruments: Map<string, Instrument> | undefined, sr: number, seen: Set<ArrayBufferLike>): number {
  const inst = instruments?.get(gd.id) ?? multisamplerInstrument({ id: gd.id, preset: gd.preset, sfz: gd.sfz, pack: gd.pack, asset: gd.asset }, sr)
  let bytes = 0
  for (const r of inst.regions)
    for (const ch of r.data)
      if (!seen.has(ch.buffer)) { seen.add(ch.buffer); bytes += ch.buffer.byteLength }
  return bytes
}

/** Streaming audio-clip state (N3): the distinct warped bodies this render references, as stereo
 *  float32. Unwarped clips are views into the sample PCM (already counted as `sampleBytes`), and
 *  identical warp requests share one warp-cache body. Tracks whose layer never builds (mute/solo-out
 *  without a key consumer) contribute nothing.
 *  ponytail: warp-marker maps that differ only in knot positions fold into one entry — add a map
 *  digest to the key if per-marker bodies ever start to matter. */
function estimateWarpBytes(score: Score, graph: CompiledGraph, samples: BounceOptions["samples"], sr: number): number {
  const anySolo = score.tracks.some((t) => t.solo)
  const seen = new Set<string>()
  let bytes = 0
  for (const track of score.tracks) {
    const silent = !!(track.mute || (anySolo && !track.solo))
    const feedsKey = graph.edges.some((e) => e.via === "sidechain" && e.from === track.id && e.active)
    if (silent && !feedsKey) continue
    for (const c of track.audioClips ?? []) {
      if (c.muted) continue
      const w = c.warp
      if (w === undefined || w.mode === "none") continue
      const span = clipSpan(score, c, sr, audioInfo(samples, c.asset, sr, track.id))
      const key = `${c.asset}|${span.srcFrom}|${span.srcTo}|${w.mode}|${span.outFrames}|${w.pitchSt ?? 0}|${w.formantPreserve ?? w.mode === "vocal"}`
      if (seen.has(key)) continue
      seen.add(key)
      bytes += Math.max(1, span.outFrames) * 8
    }
  }
  return bytes
}

function estimateDeviceMemory(
  graph: CompiledGraph,
  sr: number,
  bpm: number,
  plugins: PluginRuntimeOptions | undefined,
  irAssets?: Map<string, [Float32Array, Float32Array]>,
  instruments?: Map<string, Instrument>,
): { dslBytes: number; pluginBytes: number; effectBytes: number; deviceBytes: number; convolverBytes: number; multibandBytes: number; multisamplerBytes: number } {
  let dslBytes = 0
  let pluginBytes = 0
  let effectBytes = 0
  let convolverBytes = 0
  let multibandBytes = 0
  let multisamplerBytes = 0
  const instBuffers = new Set<ArrayBufferLike>()
  const add = (
    gd: { id: string; type: string; params: Record<string, unknown>; source?: string; patch?: string; preset?: string; pack?: string; sfz?: string; asset?: string; automation?: readonly Lane[] },
    factor: number,
  ): void => {
    if (gd.type === "dsl") {
      try {
        const r = compileDsl(normalizeNewlines(resolveDeviceSource(gd.source, gd.patch) ?? ""))
        if (r.ok) dslBytes += r.compiled.layout.pages * 65536 * factor
      } catch { /* validated elsewhere */ }
      return
    }
    if (gd.type === "plugin") {
      pluginBytes += SAB_BYTES * factor
      return
    }
    if (gd.type === "stock.convolver") {
      convolverBytes += convolverAllocationBytes(irAssets?.get(gd.id)?.[0]?.length ?? 0) * factor
      return
    }
    if (gd.type === "stock.multiband") {
      multibandBytes += multibandAllocationBytes() * factor
      return
    }
    if (gd.type === "stock.multisampler") {
      multisamplerBytes += instrumentBytes(gd, instruments, sr, instBuffers) * factor
      return
    }
    effectBytes += stockEffectBytes(gd.type, gd.params, sr, bpm, gd.automation) * factor
  }
  for (const node of graph.nodes) {
    const feedsKey = node.silent && graph.edges.some((e) => e.via === "sidechain" && e.from === node.id && e.active)
    for (const gd of node.inserts) {
      const kind = deviceKind({ ...gd }, plugins)
      add(gd, 1)
      // Silent key sources build a second detector-only effect instance.
      if (feedsKey && kind === "effect") add(gd, 1)
    }
  }
  return { dslBytes, pluginBytes, effectBytes, deviceBytes: dslBytes + pluginBytes + effectBytes, convolverBytes, multibandBytes, multisamplerBytes }
}

function planMemory(
  graph: CompiledGraph,
  plan: BouncePlan,
  tapIds: string[],
  end: number,
  keys: Map<string, string>,
  cache: StemCache | undefined,
  plugins: PluginRuntimeOptions | undefined,
  retainTaps = true,
  samples?: Map<string, [Float32Array, Float32Array]>,
  score?: Score,
  irAssets?: Map<string, [Float32Array, Float32Array]>,
  instruments?: Map<string, Instrument>,
  streamMetrics = false,
  blockCache?: BlockCache,
  blockCacheNodes = 0,
  blockCacheInserts = 0,
  syncBpm = plan.bpm,
  trimmedTapCount = 0,
): RenderMemoryPlan {
  const perTapBytes = plan.frames * 8
  const cacheResidentBytes = cache?.residentBytes ?? 0
  const cachePendingBytes = estimateCachePendingBytes(cache, keys, end)
  const blockCacheResidentBytes = blockCache?.residentBytes ?? 0
  // The live LRU can fill its whole budget while plan-held hits stay referenced
  // after eviction. Each eligible node holds one pending chunk (audio+snapshot
  // scratch) plus its per-256-frame telemetry builders until the chunk commits.
  const blockCachePendingTelemetryBytes = blockCache
    ? (BLOCK_CACHE_FRAMES / BLOCK_FRAMES) * blockCacheInserts * BLOCK_CACHE_SAMPLE_BYTES : 0
  const blockCacheTransientBytes = blockCache
    ? blockCache.budget + blockCacheNodes * BLOCK_CACHE_TRANSIENT_BYTES + blockCachePendingTelemetryBytes : 0
  const delayBytes = estimateDelayBytes(graph, plan.sampleRate)
  const stateBytes = graph.nodes.length * BLOCK_FRAMES * 4 * 8
  const sampleBytes = estimateSampleBytes(samples)
  const warpBytes = score === undefined ? 0 : estimateWarpBytes(score, graph, samples, plan.sampleRate)
  const streamBytes = streamMetrics ? estimateTapMetricsBytes(tapIds.length, plan.sampleRate, plan.frames, trimmedTapCount) : 0
  const devices = estimateDeviceMemory(graph, plan.sampleRate, syncBpm, plugins, irAssets, instruments)
  // Per-window dynamics telemetry: a few bytes per window for every compressor/limiter insert.
  const dynamicsDevices = graph.nodes.reduce((n, node) => n + node.inserts.filter(gd => gd.type === "stock.compressor" || gd.type === "stock.limiter").length, 0)
  const dynamicsBytes = dynamicsDevices * DynamicsWindows.bytes(dynamicsPlan(plan.frames, plan.sampleRate))
  const fixedBytes = cacheResidentBytes + cachePendingBytes + blockCacheResidentBytes + blockCacheTransientBytes +
    delayBytes + stateBytes + sampleBytes + warpBytes + streamBytes + devices.deviceBytes +
    devices.convolverBytes + devices.multibandBytes + devices.multisamplerBytes + dynamicsBytes
  const tapBytes = tapIds.length * perTapBytes
  const totalBytes = fixedBytes + (retainTaps ? tapBytes : 0)
  const breakdown =
    `output ${perTapBytes}, cache resident ${cacheResidentBytes} + pending ${cachePendingBytes}, ` +
    `block cache resident ${blockCacheResidentBytes} + transient ${blockCacheTransientBytes}, ` +
    `delay lines ${delayBytes}, state ${stateBytes}, samples ${sampleBytes}, warp bodies ${warpBytes}, streaming ${streamBytes}, ` +
    `dsl ${devices.dslBytes}, plugin SAB ${devices.pluginBytes}, stock effect buffers ${devices.effectBytes}, ` +
    `convolver heaps ${devices.convolverBytes}, multiband cores ${devices.multibandBytes}, multisampler instruments ${devices.multisamplerBytes}, ` +
    `dynamics windows ${dynamicsBytes}`
  if (tapIds.length > 0 && fixedBytes > MAX_OUTPUT_BYTES) {
    throw renderMemoryError(
      `render memory budget exceeded: fixed render memory ${fixedBytes} bytes (${breakdown}) > ${MAX_OUTPUT_BYTES} bytes`,
    )
  }
  if (retainTaps && tapIds.length > 0 && fixedBytes + perTapBytes > MAX_OUTPUT_BYTES) {
    throw renderMemoryError(
      `render memory budget exceeded: even one tap (${tapIds[0]}) needs ${fixedBytes + perTapBytes} bytes ` +
      `(${breakdown}) > ${MAX_OUTPUT_BYTES} bytes`,
    )
  }
  const batches: string[][] = []
  const batchBytes: number[] = []
  if (retainTaps && tapIds.length > 0 && fixedBytes <= MAX_OUTPUT_BYTES) {
    const perBatch = perTapBytes > 0
      ? Math.max(1, Math.floor((MAX_OUTPUT_BYTES - fixedBytes) / perTapBytes))
      : tapIds.length
    for (let i = 0; i < tapIds.length; i += perBatch) {
      const batch = tapIds.slice(i, i + perBatch)
      batches.push(batch)
      batchBytes.push(fixedBytes + batch.length * perTapBytes)
    }
  }
  return {
    budgetBytes: MAX_OUTPUT_BYTES,
    frames: plan.frames,
    end,
    tapIds,
    perTapBytes,
    tapBytes,
    cacheResidentBytes,
    cachePendingBytes,
    blockCacheResidentBytes,
    blockCacheTransientBytes,
    delayBytes,
    stateBytes,
    sampleBytes,
    warpBytes,
    streamBytes,
    dslBytes: devices.dslBytes,
    pluginBytes: devices.pluginBytes,
    effectBytes: devices.effectBytes,
    convolverBytes: devices.convolverBytes,
    multibandBytes: devices.multibandBytes,
    multisamplerBytes: devices.multisamplerBytes,
    deviceBytes: devices.deviceBytes,
    dynamicsBytes,
    fixedBytes,
    totalBytes,
    peakBytes: batchBytes.length ? Math.max(...batchBytes) : fixedBytes,
    batches,
    batchBytes,
  }
}

interface RenderPrep {
  score: Score
  options: BounceOptions
  basePlan: BouncePlan
  graph: CompiledGraph
  nodeById: Map<string, GraphNode>
  pluginOpts: PluginRuntimeOptions | undefined
  tapIds: string[]
  tapLatency: Map<string, number>
  maxLatency: number
  plan: BouncePlan
  firstByTap: Map<string, number>
  end: number
  keys: Map<string, string>
  memory: RenderMemoryPlan
  /** Effective block cache after memory-budget bypass (undefined when disabled). */
  blockCache?: BlockCache
  /** aux tap id -> owning node, plugin device and CLAP output bus */
  auxTaps: Map<string, { node: string; device: string; bus: number }>
}

/** Tap id of a multi-out plugin's auxiliary output bus: `aux:<deviceId>#<busIndex 1..7>`. */
export const auxTapId = (device: string, bus: number): string => `aux:${device}#${bus}`

function prepareRender(
  score: Score,
  options: BounceOptions,
  extraTaps: string[],
  retainTaps = true,
  streamMetrics = false,
): RenderPrep {
  const basePlan = bouncePlan(score, options)
  const sr = basePlan.sampleRate
  const pluginOpts = { ...options.plugins, sampleRate: sr }
  const graph = compileGraph(score, pluginOpts, options.irAssets)
  const nodeById = new Map(graph.nodes.map((n): [string, GraphNode] => [n.id, n]))
  const primary = basePlan.tap
  const tapIds = [...new Set([primary, ...extraTaps])]
  const auxTaps = new Map<string, { node: string; device: string; bus: number }>()
  for (const id of tapIds) {
    const m = /^aux:(.+)#([0-9]+)$/.exec(id)
    if (m) {
      const bus = Number(m[2])
      const node = graph.nodes.find((n) => n.inserts.some((d) => d.id === m[1] && d.type === "plugin"))
      if (!node || !Number.isInteger(bus) || bus < 1 || bus >= MAX_OUT_BUSES) throw new Error(`tap: no plugin output bus ${id}`)
      auxTaps.set(id, { node: node.id, device: m[1]!, bus })
    } else if (!nodeById.has(id)) throw new Error(`tap: missing node ${id}`)
  }
  const nodeOfTap = (id: string): GraphNode => nodeById.get(auxTaps.get(id)?.node ?? id)!
  const tapLatency = new Map(tapIds.map((id): [string, number] => [id, msToFrames(nodeOfTap(id).pathMs, sr)]))
  const maxLatency = tapIds.length ? Math.max(...tapIds.map((id) => tapLatency.get(id)!)) : 0
  const plan: BouncePlan = { ...basePlan, latencyFrames: tapLatency.get(primary)! }
  const firstByTap = new Map(tapIds.map((id): [string, number] => [id, plan.fromFrame + tapLatency.get(id)!]))
  const end = plan.untilFrame + maxLatency
  const auxBuses = new Map<string, string[]>()
  for (const [tid, a] of auxTaps) auxBuses.set(a.node, [...(auxBuses.get(a.node) ?? []), tid])
  const keys = options.cache && options.omitAudioFrom === undefined
    ? stemKeys(score, graph, sr, end, pluginOpts, plan.fromFrame, plan.untilFrame, auxBuses) : new Map<string, string>()
  // A node owning an aux tap must run its plugin live: cached stems carry only the main mix.
  for (const a of auxTaps.values()) keys.delete(a.node)
  let blockCache = options.blockCache
  let blockCacheNodes = 0
  let blockCacheInserts = 0
  if (blockCache) {
    for (const node of graph.nodes)
      if (node.kind === "track" && blockCacheScope(score, graph, node.id, sr).ok) {
        blockCacheNodes++
        blockCacheInserts += node.inserts.length
      }
    if (blockCache.budget < BLOCK_CACHE_MIN_BLOCK_BYTES) {
      blockCache.noteBypass()
      blockCache = undefined
    }
  }
  const syncBpm = slowestBpm(score)
  const memoryFor = (bc: BlockCache | undefined): RenderMemoryPlan => planMemory(
    graph, plan, tapIds, end, keys, options.cache, pluginOpts, retainTaps, options.samples, score, options.irAssets, options.instruments, streamMetrics, bc,
    blockCacheNodes, blockCacheInserts, syncBpm,
    streamMetrics && !options.streamOutput && tapIds.includes("master") && graph.nodes.some((n) => n.id === "master" && n.live && n.inserts[n.inserts.length - 1]?.type === "stock.limiter") ? 1 : 0,
  )
  const bypassBlockCache = (bc: BlockCache): RenderMemoryPlan => {
    const fallback = memoryFor(undefined)
    bc.noteBypass()
    return fallback
  }
  let memory: RenderMemoryPlan
  try {
    memory = memoryFor(blockCache)
    if (blockCache && retainTaps && memory.totalBytes > memory.budgetBytes) {
      memory = bypassBlockCache(blockCache)
      blockCache = undefined
    }
  } catch (error) {
    if (blockCache && (error as { code?: string }).code === "RENDER_MEMORY") {
      memory = bypassBlockCache(blockCache)
      blockCache = undefined
    } else throw error
  }
  return {
    score, options, basePlan, graph, nodeById, pluginOpts, tapIds, tapLatency,
    maxLatency, plan, firstByTap, end, keys, memory, ...(blockCache ? { blockCache } : {}), auxTaps,
  }
}

/** Planned render memory for the requested taps (no devices constructed). */
export function planRenderMemory(
  score: Score,
  options: BounceOptions = {},
  extraTaps: string[] = [],
): RenderMemoryPlan {
  return prepareRender(score, options, extraTaps).memory
}

export type TapBlockConsumer = (
  tap: string,
  channels: [Float32Array, Float32Array],
  offset: number,
) => void

interface NonFinitePolicy {
  mode: OnNonFinite
  report(node: string, device: string, frame: number): void
}

const MAX_NON_FINITE_FINDINGS = 256

function checkOutput(
  policy: NonFinitePolicy,
  node: string,
  device: string,
  start: number,
  n: number,
  left: Float32Array,
  right: Float32Array,
  reset?: () => void,
) {
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) {
      if (policy.mode !== "contain") {
        const channel = !Number.isFinite(left[i]) ? "left" : "right"
        throw Object.assign(Error(`Non-finite ${channel} sample at frame ${start + i} on node ${node}, device ${device}`),
          { code: "NON_FINITE_AUDIO" })
      }
      // Contain: zero the whole offending block so NaN/Inf never reaches downstream buses/master,
      // clear poisoned device state, then record the first offending frame.
      left.fill(0, 0, n)
      right.fill(0, 0, n)
      try { reset?.() } catch { /* containment must not fail the render because reset threw */ }
      policy.report(node, device, start + i)
      return
    }
  }
}

/** Musical transport at a render frame, from the score's tempoMap/meterMap. This is the
 *  value plugins read from clap_event_transport; bars are the shared score.ts bar grid. */
export function blockTransport(score: TimingLike, sampleRate: number, frame: number): BlockTransport {
  const tick = scoreFrameToTick(frame, score, sampleRate)
  const bar = barAtTick(tick, score)
  const meter = meterAtTick(tick, score)
  return {
    bpm: bpmAtTick(tick, score), songPosBeats: tick / 960, songPosSeconds: scoreTickToSeconds(tick, score),
    barStartBeats: barStartTick(bar, score) / 960, barNumber: bar - 1,
    tsigNum: meter.numerator, tsigDenom: meter.denominator, playing: true,
  }
}

interface PendingBlockTelemetryTrack {
  deviceId: string
  type: string
  keys: string[]
  columns: number[][]
  blocks: number
}
interface BlockChunkPlan {
  frames: number
  prefixBefore: string
  prefixAfter: string
  hit?: BlockOutputEntry
  restore?: BlockStateEntry
  pendingL?: Float32Array
  pendingR?: Float32Array
  samples?: Map<string, PendingBlockTelemetryTrack>
}
interface NodeBlockPlan { chunks: BlockChunkPlan[] }

interface RenderOutcome {
  telemetry: Record<string, DeviceTelemetry>
  nonFinite: NonFiniteFinding[]
  tailFindings: TailFinding[]
  nodeTelemetry?: Map<string, Map<string, TelemetryAcc>>
  dynamicsWindows?: Map<string, DynamicsTelemetry>
  /** Raw global accumulators (exact sums, before mean rounding). */
  telemetryAcc?: Map<string, TelemetryAcc>
}

/** Live-tweak hooks for the resumable render (openLiveRender): parameter
 *  overrides applied once devices exist, plus a device lookup for later
 *  tweaks. Shared across resets so a rewound render re-applies them. */
interface LiveRenderHooks {
  overrides: Map<string, [string, string, string, number]> // key -> [nodeId, deviceId, param, value]
  ready?: (getDevice: (nodeId: string, deviceId: string) => Device | undefined) => void
  /** True when an override is active for (node, device, param): automation
   *  lane events for it are skipped so the live tweak actually sticks (B4). */
  isOverridden?: (nodeId: string, deviceId: string, param: string) => boolean
}

/** The render pass bounceDetailed runs, as a resumable generator: yields after
 *  every rendered block so a live host can interleave parameter tweaks, seeks
 *  and loop wraps. Draining it to completion is exactly runRender. */
async function* renderBlocks(
  prep: RenderPrep,
  consumer?: TapBlockConsumer,
  preseed?: Preseed,
  live?: LiveRenderHooks,
): AsyncGenerator<void, RenderOutcome | undefined, void> {
  const { score, options, graph, basePlan, plan, pluginOpts, keys, end, firstByTap, tapIds, auxTaps } = prep
  const sr = basePlan.sampleRate
  const tailVerifier = options.verifyTails ? new TailVerifier(plan, graph, sr) : undefined
  const nonFinite: NonFiniteFinding[] = []
  const nonFiniteSeen = new Set<string>()
  // Nodes that ever faulted under "contain": never commit their output/state to caches,
  // so a later abort-mode render cannot replay a zeroed buffer instead of throwing.
  const faultedNodes = new Set<string>()
  const pending = new Map<string, [Float32Array, Float32Array]>()
  const nonFinitePolicy: NonFinitePolicy = {
    mode: options.onNonFinite ?? "abort",
    report(node, device, frame) {
      faultedNodes.add(node)
      pending.delete(node)
      const key = `${node}\u0000${device}`
      if (nonFiniteSeen.has(key) || nonFinite.length >= MAX_NON_FINITE_FINDINGS) return
      nonFiniteSeen.add(key)
      nonFinite.push({ node, device, frame })
    },
  }
  // Parallel preseed (Item 103): worker-rendered level-0 tracks contribute
  // buffers verbatim; their findings/counters merge before serial telemetry
  // so ordering stays graph.order. Faulted nodes stay quarantined.
  if (preseed) {
    for (const f of preseed.nonFinite) {
      faultedNodes.add(f.node)
      pending.delete(f.node)
      const key = `${f.node}\u0000${f.device}`
      if (nonFiniteSeen.has(key) || nonFinite.length >= MAX_NON_FINITE_FINDINGS) continue
      nonFiniteSeen.add(key)
      nonFinite.push(f)
    }
  }
  const bpm = score.bpm
  const tempoAt = renderTempo(score, sr)
  const disposables: Device[] = []
  const register = (dev: Device): void => { disposables.push(dev) }
  try {
    options.signal?.throwIfAborted()
    const states = buildStates(graph, score, sr, bpm, options.samples, pluginOpts, register, options.irAssets, options.instruments, options.tables, options.projectDir)
    if (live) {
      const getDevice = (nodeId: string, deviceId: string): Device | undefined => {
        const st = states.get(nodeId)
        return st?.pipeline.find((pe) => pe.deviceId === deviceId)?.dev
      }
      for (const [nodeId, deviceId, param, value] of live.overrides.values()) getDevice(nodeId, deviceId)?.setParam(param, value)
      live.ready?.(getDevice)
    }
    // Aux output buffers for multi-out plugins, one stereo block per requested bus.
    const auxBufs = new Map<string, Map<number, [Float32Array, Float32Array]>>()
    for (const a of auxTaps.values()) {
      const pe = states.get(a.node)!.pipeline.find((p) => p.deviceId === a.device)!
      pe.aux ??= new Map()
      pe.aux.set(a.bus, [new Float32Array(BLOCK_FRAMES), new Float32Array(BLOCK_FRAMES)])
      auxBufs.set(a.device, pe.aux)
    }
    const yieldToHost = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
    const cache = options.cache
    // B11: with verifyTails, cache READS are skipped so every insert runs
    // live through TailVerifier (writes below still refresh warm caches).
    const hits = new Map<string, [Float32Array, Float32Array]>()
    let budget = cache ? Math.max(0, cache.budget - cache.residentBytes) : 0
    for (const [id, key] of keys) {
      const hit = options.verifyTails ? undefined : cache!.get(key)
      if (hit) hits.set(id, hit)
      else if (end * 8 <= budget) {
        pending.set(id, [new Float32Array(end), new Float32Array(end)])
        budget -= end * 8
      }
    }
    const tapSet = new Set(tapIds)
    const telemetryAcc = new Map<string, TelemetryAcc>()
    const dynamicsPlanned = dynamicsPlan(options.dynamicsFrames ?? plan.frames, sr)
    const dynamicsById = new Map<string, DynamicsWindows>()
    const cachedWindows = new Map<string, DynamicsTelemetry>()
    const nodeTelemetryAcc = new Map<string, Map<string, TelemetryAcc>>()
    if (preseed) {
      for (const [devId, acc] of preseed.telemetryAcc) telemetryAcc.set(devId, { type: acc.type, blocks: acc.blocks, activeBlocks: acc.activeBlocks, max: { ...acc.max }, sum: { ...acc.sum } })
      for (const [nodeId, inner] of preseed.nodeTelemetry) nodeTelemetryAcc.set(nodeId, new Map(inner))
      for (const [devId, w] of preseed.dynamicsWindows) cachedWindows.set(devId, w)
    }
    const sampleTelemetry = (nodeId: string, id: string, dev: Device, values: Record<string, number>, local?: Map<string, PendingBlockTelemetryTrack>): void => {
      const t = { ...dev.telemetry(), ...values }
      let acc = telemetryAcc.get(id)
      if (!acc) {
        acc = newTelemetryAcc(dev.type)
        telemetryAcc.set(id, acc)
      }
      let nMap = nodeTelemetryAcc.get(nodeId)
      if (!nMap) { nMap = new Map(); nodeTelemetryAcc.set(nodeId, nMap) }
      let nAcc = nMap.get(id)
      if (!nAcc) {
        nAcc = newTelemetryAcc(dev.type)
        nMap.set(id, nAcc)
      }
      accumulateTelemetry(acc, t)
      accumulateTelemetry(nAcc, t)
      if (local) {
        let track = local.get(id)
        if (!track) {
          track = { deviceId: id, type: dev.type, keys: [], columns: [], blocks: 0 }
          local.set(id, track)
        }
        for (const [k, v] of Object.entries(t)) {
          if (typeof v !== "number" || !Number.isFinite(v)) continue
          let ki = track.keys.indexOf(k)
          if (ki < 0) {
            ki = track.keys.length
            track.keys.push(k)
            track.columns.push(new Array(track.blocks).fill(NaN))
          }
          track.columns[ki]![track.blocks] = v
        }
        for (const column of track.columns) if (column[track.blocks] === undefined) column[track.blocks] = NaN
        track.blocks++
      }
    }
    const finishTelemetry = (acc: TelemetryAcc, deviceId: string): DeviceTelemetry => {
      const windows = dynamicsById.get(deviceId)?.toJSON() ?? cachedWindows.get(deviceId)
      const mean: Record<string, number> = {}
      for (const [k, sum] of Object.entries(acc.sum))
        mean[k] = Math.round((sum / Math.max(1, acc.blocks)) * 1000) / 1000
      return {
        type: acc.type, blocks: acc.blocks, activeBlocks: acc.activeBlocks,
        activeShare: acc.blocks > 0 ? Math.round((acc.activeBlocks / acc.blocks) * 1000) / 1000 : 0,
        max: acc.max, mean,
        ...(windows ? { windows } : {}),
      }
    }
    // Merge cached per-stem telemetry when a node render is skipped.
    if (cache && keys.size > 0) {
      for (const [nodeId, key] of keys) {
        if (!hits.has(nodeId)) continue
        const cachedTel = cache.getTelemetry(key) as Record<string, DeviceTelemetry> | undefined
        if (!cachedTel) continue
        for (const [devId, tel] of Object.entries(cachedTel)) {
          let acc = telemetryAcc.get(devId)
          if (!acc) {
            acc = newTelemetryAcc(tel.type)
            telemetryAcc.set(devId, acc)
          }
          acc.blocks += tel.blocks
          acc.activeBlocks += tel.activeBlocks
          if (tel.windows) cachedWindows.set(devId, tel.windows)
          for (const [k, v] of Object.entries(tel.max))
            if (typeof v === "number" && Number.isFinite(v))
              acc.max[k] = acc.max[k] === undefined ? v : Math.max(acc.max[k]!, v)
          for (const [k, v] of Object.entries(tel.mean))
            if (typeof v === "number" && Number.isFinite(v))
              acc.sum[k] = (acc.sum[k] ?? 0) + v * tel.blocks
        }
      }
    }

    // Stateful block-cache plans: only eligible audio-clip stock FX tracks.
    const blockCache = prep.blockCache
    const blockWindowKey = `${plan.fromFrame}:${plan.untilFrame}`
    const blockPlans = new Map<string, NodeBlockPlan>()
    const mergeChunkTelemetry = (nodeId: string, entry: BlockOutputEntry): void => {
      let nMap = nodeTelemetryAcc.get(nodeId)
      if (!nMap) { nMap = new Map(); nodeTelemetryAcc.set(nodeId, nMap) }
      const accFor = (map: Map<string, TelemetryAcc>, id: string, type: string): TelemetryAcc => {
        let acc = map.get(id)
        if (!acc) { acc = newTelemetryAcc(type); map.set(id, acc) }
        return acc
      }
      if (entry.tracks !== undefined) {
        for (const track of entry.tracks) {
          const globalAcc = accFor(telemetryAcc, track.deviceId, track.type)
          const localAcc = accFor(nMap, track.deviceId, track.type)
          for (let i = 0; i < track.blocks; i++) {
            const t: Record<string, number> = {}
            for (let k = 0; k < track.keys.length; k++) {
              const v = track.columns[k]![i]!
              if (Number.isFinite(v)) t[track.keys[k]!] = v
            }
            accumulateTelemetry(globalAcc, t)
            accumulateTelemetry(localAcc, t)
          }
        }
        return
      }
      const add = (map: Map<string, TelemetryAcc>, id: string, src: BlockTelemetryAcc): void => {
        const acc = accFor(map, id, src.type)
        acc.blocks += src.blocks
        acc.activeBlocks += src.activeBlocks
        for (const [k, v] of Object.entries(src.max))
          if (typeof v === "number" && Number.isFinite(v))
            acc.max[k] = acc.max[k] === undefined ? v : Math.max(acc.max[k]!, v)
        for (const [k, v] of Object.entries(src.sum))
          if (typeof v === "number" && Number.isFinite(v))
            acc.sum[k] = (acc.sum[k] ?? 0) + v
      }
      for (const [devId, src] of Object.entries(entry.telemetry ?? {})) {
        add(telemetryAcc, devId, src)
        add(nMap, devId, src)
      }
    }
    if (blockCache && options.omitAudioFrom === undefined) {
      const chunkCount = Math.ceil(end / BLOCK_CACHE_FRAMES)
      // The layer streams per block, so the digest renders each chunk's slice into scratch first.
      const digestL = new Float32Array(BLOCK_CACHE_FRAMES)
      const digestR = new Float32Array(BLOCK_CACHE_FRAMES)
      for (const id of graph.order) {
        const node = graph.nodes.find((n) => n.id === id)!
        if (node.kind !== "track") continue
        if (hits.has(id)) continue
        const st = states.get(id)!
        const scope = blockCacheScope(score, graph, id, sr)
        if (!scope.ok) { blockCache.noteUnsupported(); continue }
        if (!st.pipeline.every((pe) => typeof pe.dev.captureState === "function" && typeof pe.dev.restoreState === "function")) {
          blockCache.noteUnsupported()
          continue
        }
        const chunks: BlockChunkPlan[] = []
        let prefix = blockConfigDigest(scope.config)
        for (let ci = 0; ci < chunkCount; ci++) {
          const start = ci * BLOCK_CACHE_FRAMES
          const frames = Math.min(BLOCK_CACHE_FRAMES, end - start)
          if (frames <= 0) break
          const prefixBefore = prefix
          let source: { start: number; left: Float32Array; right: Float32Array } | undefined
          if (st.audio !== undefined) {
            const dl = digestL.subarray(0, frames), dr = digestR.subarray(0, frames)
            dl.fill(0); dr.fill(0)
            st.audio.render(start, frames, dl, dr)
            source = { start, left: dl, right: dr }
          }
          prefix = nextBlockPrefix(prefix, blockSourceDigest(source, start, frames))
          const entry = blockCache.peekBlock(prefix)
          const hit = entry !== undefined && entry.windowKey === blockWindowKey ? entry : undefined
          chunks.push({ frames, prefixBefore, prefixAfter: prefix, ...(hit ? { hit } : {}) })
        }
        // A miss after any hit needs an exact state snapshot at its boundary;
        // otherwise the whole node falls back to a cold render from block 0.
        let prevHit = false
        let fallback = false
        for (let ci = 0; ci < chunks.length; ci++) {
          const ch = chunks[ci]!
          if (ch.hit !== undefined) { prevHit = true; continue }
          if (ci > 0 && prevHit) {
            const snap = blockCache.peekState(ch.prefixBefore)
            if (snap === undefined || snap.snapshots.length !== st.pipeline.length) { fallback = true; break }
            ch.restore = snap
          }
          prevHit = false
        }
        if (fallback) {
          blockCache.noteFallback()
          for (const ch of chunks) { delete ch.hit; delete ch.restore }
        } else {
          // Real hits/restores refresh both LRU queues; peek alone never did.
          for (const ch of chunks) {
            if (ch.hit !== undefined) {
              ch.hit = blockCache.getBlock(ch.prefixAfter) ?? ch.hit
              blockCache.getState(ch.prefixAfter)
            }
            if (ch.restore !== undefined) ch.restore = blockCache.getState(ch.prefixBefore) ?? ch.restore
          }
        }
        blockPlans.set(id, { chunks })
      }
    }

    let lastYield = performance.now()
    for (let blockStart = 0, bi = 0; blockStart < end; blockStart += BLOCK_FRAMES, bi++) {
      options.signal?.throwIfAborted()
      if (bi > 0) {
        const now = performance.now()
        if (now - lastYield >= YIELD_MS) { lastYield = now; await yieldToHost() }
      }
      const n = Math.min(BLOCK_FRAMES, end - blockStart)
      const chunkIndex = Math.floor(blockStart / BLOCK_CACHE_FRAMES)
      const chunkStart = chunkIndex * BLOCK_CACHE_FRAMES
      for (const id of graph.order) {
        const st = states.get(id)!
        const L = st.bufL.subarray(0, n)
        const R = st.bufR.subarray(0, n)
        const cached = hits.get(id)
        const chunk = blockPlans.get(id)?.chunks[chunkIndex]
        const chunkHit = options.verifyTails ? undefined : chunk?.hit // B11: no BlockCache reads under verifyTails
        const chunkFirst = chunk !== undefined && blockStart === chunkStart
        const chunkLast = chunk !== undefined && blockStart + n >= chunkStart + chunk.frames
        if (chunk !== undefined && chunkFirst) {
          if (chunkHit !== undefined) {
            blockCache!.noteHit(chunk.frames)
            mergeChunkTelemetry(id, chunkHit)
          } else {
            blockCache!.noteMiss()
            if (chunk.restore !== undefined) {
              for (let k = 0; k < st.pipeline.length; k++)
                st.pipeline[k]!.dev.restoreState!(chunk.restore.snapshots[k]!)
              blockCache!.noteRestore()
            }
            chunk.pendingL = new Float32Array(chunk.frames)
            chunk.pendingR = new Float32Array(chunk.frames)
            chunk.samples = new Map()
          }
        }
        const preseededBuf = preseed?.buf.get(id)
        const preseededPost = preseed?.post.get(id)
        if (cached) {
          L.set(cached[0].subarray(blockStart, blockStart + n))
          R.set(cached[1].subarray(blockStart, blockStart + n))
        } else if (preseededBuf !== undefined) {
          L.set(preseededBuf[0].subarray(blockStart, blockStart + n))
          R.set(preseededBuf[1].subarray(blockStart, blockStart + n))
        } else if (chunkHit !== undefined) {
          const off = blockStart - chunkStart
          L.set(chunkHit.pair[0].subarray(off, off + n))
          R.set(chunkHit.pair[1].subarray(off, off + n))
        } else {
          L.fill(0)
          R.fill(0)
        }
        // Worker-rendered level-0 nodes: buffers already final; skip the
        // device pipeline and take the post-fader stream verbatim. The
        // detector (detL/detR) is also seeded for silent key sources.
        if (preseededBuf !== undefined || preseededPost !== undefined) {
          if (preseededPost !== undefined) {
            st.postL.set(preseededPost[0].subarray(blockStart, blockStart + n))
            st.postR.set(preseededPost[1].subarray(blockStart, blockStart + n))
          } else if (preseededBuf !== undefined) {
            for (let i = 0; i < n; i++) { st.postL[i] = L[i]! * st.faderL; st.postR[i] = R[i]! * st.faderR }
          }
          if (!cached) {
            const target = pending.get(id)
            if (target) { target[0].set(L, blockStart); target[1].set(R, blockStart) }
          }
          if (consumer) {
            for (const [tid, a] of auxTaps) {
              if (a.node !== id) continue
              const first = firstByTap.get(tid)!
              const lo = Math.max(blockStart, first)
              const hi = Math.min(blockStart + n, first + plan.frames)
              const [al, ar] = auxBufs.get(a.device)!.get(a.bus)!
              if (lo < hi) consumer(tid, [al.subarray(lo - blockStart, hi - blockStart), ar.subarray(lo - blockStart, hi - blockStart)], lo - first)
            }
          }
          if (consumer && tapSet.has(id)) {
            const first = firstByTap.get(id)!
            const lo = Math.max(blockStart, first)
            const hi = Math.min(blockStart + n, first + plan.frames)
            if (lo < hi) {
              const a = lo - blockStart
              const b = hi - blockStart
              consumer(id, [st.postL.subarray(a, b), st.postR.subarray(a, b)], lo - first)
            }
          }
          continue
        }
        // Inputs, send gains and strip fader/pan are evaluated per sample.
        // Pipeline devices run independently on the whole block (device lanes
        // are passed as timed per-sample parameter events) so one automated
        // device never subdivides every other device in the chain.
        if (!cached && chunkHit === undefined) {
          for (const e of st.inEdges) {
            if (!e.active || e.from === options.omitAudioFrom) continue
            const src = states.get(e.from)!
            const srcL = e.tap === "postInsert" ? src.bufL : src.postL
            const srcR = e.tap === "postInsert" ? src.bufR : src.postR
            const lanes = st.sendLanes.get(e)
            const delay = st.edgeDelays.get(e)
            const baseGainDb = e.gainDb ?? 0
            if (lanes) {
              for (let i = 0; i < n; i++) {
                const sendFrame = blockStart + i - src.pathFrames
                let gainDb = baseGainDb
                for (const ls of lanes) {
                  const v = evalLane(ls, sendFrame)
                  if (v !== undefined) gainDb = mapLaneValue(ls, v)
                }
                const gain = db(gainDb)
                let x = srcL[i] * gain
                let y = srcR[i] * gain
                if (delay !== undefined) {
                  delay.push(x, y)
                  x = delay.outL
                  y = delay.outR
                }
                L[i] += x
                R[i] += y
              }
            } else {
              const gain = db(baseGainDb)
              for (let i = 0; i < n; i++) {
                let x = srcL[i] * gain
                let y = srcR[i] * gain
                if (delay !== undefined) {
                  delay.push(x, y)
                  x = delay.outL
                  y = delay.outR
                }
                L[i] += x
                R[i] += y
              }
            }
          }
          if (st.audio !== undefined && !st.detSrc) st.audio.render(blockStart, n, L, R)
          // Incoming edges and audio-clip layers can carry non-finite samples too.
          checkOutput(nonFinitePolicy, id, "input", blockStart, n, L, R)
          if (st.detSrc) {
            for (let i = 0; i < n; i++) {
              st.detL[i] = L[i]!
              st.detR[i] = R[i]!
            }
            // A4: a soloed-out audio track feeds its sidechain key through the detector buffer.
            if (st.audio !== undefined) st.audio.render(blockStart, n, st.detL, st.detR)
            // Detector carry must be finite-checked too: a NaN in a soloed-out
            // audio clip would otherwise poison downstream sidechains unchecked.
            checkOutput(nonFinitePolicy, id, "input", blockStart, n, st.detL, st.detR)
          }
          const chunkSamples = chunk !== undefined && chunkHit === undefined ? chunk.samples : undefined
          for (const pe of st.pipeline) {
            const paramEvents = deviceParamEvents(pe, blockStart, n, live ? (p) => live.isOverridden?.(id, pe.deviceId, p) ?? false : undefined)
            // Insert input time: block start minus upstream/insert latency alignment.
            const deviceFrame = Math.max(0, blockStart - pe.laneOffsetFrames)
            const ctx: DeviceContext = { bpm: tempoAt(deviceFrame), bpmEnd: tempoAt(deviceFrame + n), sample: st.sample }
            if (pe.dev.type === "plugin") ctx.transport = blockTransport(score, sr, deviceFrame)
            if (pe.aux) ctx.aux = pe.aux
            if (pe.isSource) ctx.events = collectEvents(st, blockStart, n)
            const sc = pe.sidechain
            if (sc !== undefined) {
              if (!sc.active) {
                ctx.sidechain = [ZERO, ZERO] // inactive configured key: silence, not self-detection
              } else {
                const key = states.get(sc.keyNode)!
                // A hidden key uses a separate insert chain to keep its detector
                // signal out of the audible mix.
                let kL: Float32Array
                let kR: Float32Array
                let local = false
                if (key.detSrc) {
                  local = true
                  if (sc.tap === "postFader" && key.nodeLanes.length > 0) {
                    for (let i = 0; i < n; i++) {
                      const [kfL, kfR] = nodeFaderAt(key, blockStart + i - key.pathFrames)
                      st.scL[i] = key.detL[i]! * kfL
                      st.scR[i] = key.detR[i]! * kfR
                    }
                  } else {
                    const [kfL, kfR] = sc.tap === "postFader" ? nodeFaderAt(key, blockStart - key.pathFrames) : [1, 1]
                    for (let i = 0; i < n; i++) {
                      st.scL[i] = key.detL[i]! * kfL
                      st.scR[i] = key.detR[i]! * kfR
                    }
                  }
                  kL = st.scL
                  kR = st.scR
                } else {
                  const srcL = sc.tap === "postInsert" ? key.bufL : key.postL
                  const srcR = sc.tap === "postInsert" ? key.bufR : key.postR
                  kL = srcL.subarray(0, n)
                  kR = srcR.subarray(0, n)
                }
                if (sc.delay !== null) {
                  for (let i = 0; i < n; i++) {
                    sc.delay.push(kL[i]!, kR[i]!)
                    st.scL[i] = sc.delay.outL
                    st.scR[i] = sc.delay.outR
                  }
                  ctx.sidechain = [st.scL.subarray(0, n), st.scR.subarray(0, n)]
                } else if (local) {
                  ctx.sidechain = [st.scL.subarray(0, n), st.scR.subarray(0, n)]
                } else ctx.sidechain = [kL, kR]
              }
            }
            // Run the entire prefix to preserve DSP state, but meter only
            // the requested, latency-aligned output of each insert.
            const process = (dev: Device, left: Float32Array, right: Float32Array, audible = false) => {
              const offset = pe.laneOffsetFrames + dev.latency - blockStart
              const meterFrom = options.meterWindow?.fromFrame ?? plan.fromFrame
              const meterUntil = options.meterWindow?.untilFrame ?? plan.untilFrame
              const from = Math.max(0, meterFrom + offset)
              const until = Math.min(n, meterUntil + offset)
              ctx.meter = !pe.isSource && !pe.detOnly && from < until ? { from, until, values: {} } : undefined
              if (ctx.meter && audible && (dev.type === "stock.compressor" || dev.type === "stock.limiter")) {
                // One block can cover two windows, including a partial final
                // window. Bin each reduction before discarding weaker events.
                let windows = dynamicsById.get(pe.deviceId)
                ctx.meter.reduction = (db, frame, trigger) => {
                  if (!windows) {
                    windows = new DynamicsWindows(dynamicsPlanned, pe.sidechain?.active ? pe.sidechain.keyNode : undefined)
                    dynamicsById.set(pe.deviceId, windows)
                  }
                  windows.record(db, frame - offset - meterFrom, blockStart + trigger - pe.laneOffsetFrames - meterFrom)
                }
              }
              processWithParamEvents(dev, left, right, ctx, paramEvents)
              checkOutput(nonFinitePolicy, id, pe.deviceId, blockStart, n, left, right, () => dev.reset?.())
              // Aligned song frame of left[0]: buffer index i maps to frame i - offset
              // (same `offset` as the metering window above), so index 0 is -offset.
              // Without this, a latency-bearing device (linear EQ: 1536 frames) leaks
              // its still-in-tail delayed audio into the post-tail window.
              tailVerifier?.push(id, pe.deviceId, dev.type, -offset, left, right)
              if (dev === pe.dev && pe.aux) {
                // Multi-out plugin auxiliary buses must stay finite independently of the main output.
                for (const [, [auxL, auxR]] of pe.aux)
                  checkOutput(nonFinitePolicy, id, pe.deviceId, blockStart, n, auxL, auxR, () => dev.reset?.())
              }
              if (ctx.meter) {
                sampleTelemetry(id, pe.deviceId, dev, ctx.meter.values, chunkSamples)
              }
            }
            const detector = pe.detOnly ? pe.dev : pe.detectorEffect
            if (detector !== undefined) process(detector, st.detL.subarray(0, n), st.detR.subarray(0, n))
            if (!pe.detOnly) process(pe.dev, L, R, true)
          }
        }
        if (st.nodeLanes.length > 0) {
          for (let i = 0; i < n; i++) {
            const [fl, fr] = nodeFaderAt(st, blockStart + i - st.pathFrames)
            st.postL[i] = L[i]! * fl
            st.postR[i] = R[i]! * fr
            st.faderL = fl
            st.faderR = fr
          }
        } else {
          const [fl, fr] = nodeFaderAt(st, blockStart - st.pathFrames)
          st.faderL = fl
          st.faderR = fr
          for (let i = 0; i < n; i++) {
            st.postL[i] = L[i]! * fl
            st.postR[i] = R[i]! * fr
          }
        }
        checkOutput(nonFinitePolicy, id, "fader", blockStart, n, st.postL, st.postR)
        if (!cached) {
          const target = pending.get(id)
          if (target) {
            target[0].set(L, blockStart)
            target[1].set(R, blockStart)
          }
        }
        if (chunk !== undefined && chunkHit === undefined) {
          if (!faultedNodes.has(id)) {
            chunk.pendingL!.set(L, blockStart - chunkStart)
            chunk.pendingR!.set(R, blockStart - chunkStart)
          }
          if (chunkLast) {
            if (!faultedNodes.has(id)) {
              const snapshots = st.pipeline.map((pe) => pe.dev.captureState!())
              const tracks: BlockTelemetryTrack[] = []
              for (const sample of chunk.samples?.values() ?? [])
                tracks.push({
                  deviceId: sample.deviceId, type: sample.type, keys: sample.keys,
                  columns: sample.columns.map((column) => Float64Array.from(column)), blocks: sample.blocks,
                })
              blockCache!.putState(chunk.prefixAfter, snapshots)
              blockCache!.putBlock(chunk.prefixAfter, {
                pair: [chunk.pendingL!, chunk.pendingR!], tracks, windowKey: blockWindowKey,
              })
            }
            chunk.pendingL = undefined
            chunk.pendingR = undefined
            chunk.samples = undefined
          }
        }
        if (consumer) {
          for (const [tid, a] of auxTaps) {
            if (a.node !== id) continue
            const first = firstByTap.get(tid)!
            const lo = Math.max(blockStart, first)
            const hi = Math.min(blockStart + n, first + plan.frames)
            const [al, ar] = auxBufs.get(a.device)!.get(a.bus)!
            if (lo < hi) consumer(tid, [al.subarray(lo - blockStart, hi - blockStart), ar.subarray(lo - blockStart, hi - blockStart)], lo - first)
          }
        }
        if (consumer && tapSet.has(id)) {
          const first = firstByTap.get(id)!
          const lo = Math.max(blockStart, first)
          const hi = Math.min(blockStart + n, first + plan.frames)
          if (lo < hi) {
            const a = lo - blockStart
            const b = hi - blockStart
            // Views into the node's block buffer; valid only during this call.
            consumer(id, [st.postL.subarray(a, b), st.postR.subarray(a, b)], lo - first)
          }
        }
      }
      // One full 256-frame block rendered and delivered: hand control back so a
      // live host can interleave setParam / seek / loop wraps before the next.
      yield
    }
    // Contain: downstream nodes fed by a faulted node carry the zeroed dropout;
    // propagate faultedNodes transitively along active edges and skip those.
    if (faultedNodes.size > 0) {
      const reach = new Set(faultedNodes)
      let grew = true
      while (grew) {
        grew = false
        for (const e of graph.edges) if (e.active && reach.has(e.from) && !reach.has(e.to)) { reach.add(e.to); grew = true }
      }
      for (const id of [...pending.keys()]) if (reach.has(id)) pending.delete(id)
    }
    for (const [id, pair] of pending) {
      const key = keys.get(id)!
      const nMap = nodeTelemetryAcc.get(id)
      if (cache && nMap) {
        const local: Record<string, DeviceTelemetry> = {}
        for (const [devId, acc] of nMap) local[devId] = finishTelemetry(acc, devId)
        cache.put(key, pair, local)
      } else cache?.put(key, pair)
    }
    const telemetry: Record<string, DeviceTelemetry> = {}
    for (const [id, acc] of telemetryAcc) telemetry[id] = finishTelemetry(acc, id)
    const dynamicsWindows = new Map<string, DynamicsTelemetry>()
    for (const [id, windows] of dynamicsById) dynamicsWindows.set(id, windows.toJSON())
    for (const [id, windows] of cachedWindows) if (!dynamicsWindows.has(id)) dynamicsWindows.set(id, windows)
    return { telemetry, nonFinite, tailFindings: tailVerifier ? tailVerifier.findings() : [], nodeTelemetry: nodeTelemetryAcc, dynamicsWindows, telemetryAcc }
  } finally {
    for (const dev of disposables) disposeDevice(dev)
  }
}

/** Drain the resumable render to completion: exactly the pre-P3 runRender. */
async function runRender(
  prep: RenderPrep,
  consumer?: TapBlockConsumer,
  preseed?: Preseed,
): Promise<RenderOutcome> {
  const it = renderBlocks(prep, consumer, preseed)[Symbol.asyncIterator]()
  for (;;) {
    const r = await it.next()
    if (r.done) return r.value!
  }
}

/** A resumable handle on the offline render pass (openLiveRender). */
export interface LiveRender {
  /** Plan of the render window (the plan's tap, default "master"). */
  readonly plan: BouncePlan
  /** Song frame of the first sample the consumer receives. */
  readonly firstFrame: number
  /** Render one 256-frame block, delivering tap blocks to the consumer.
   *  Resolves false when this call completes the window. */
  next(): Promise<boolean>
  /** Live parameter tweak for one device: validated against the graph and
   *  the device descriptor (unknown node/device/param, non-finite or
   *  out-of-range values, and `auto: false` structural params are rejected
   *  with false and never poison the override store). On success it is
   *  stored for the next (re)build, applied to the live device immediately
   *  when it exists, and matching automation lane events are skipped so
   *  the tweak sticks. Stock/DSL devices smooth the change internally. */
  setParam(nodeId: string, deviceId: string, param: string, value: number): boolean
  /** Rewind to fresh device state (seek / loop wrap): the next render restarts
   *  from frame 0; overrides re-apply on rebuild. */
  reset(): Promise<void>
  /** Release all device state; the handle is dead afterwards. */
  dispose(): void
}

/** Open the resumable block renderer for the live monitor: the same graph
 *  pass bounceDetailed runs, yielding after every block. Output is
 *  bit-identical to bounceDetailed for the same score/options while no live
 *  tweak is applied. Out-of-process plugin devices are the caller's fallback
 *  signal (see live-monitor.ts); this path assumes an in-process graph. */
export function openLiveRender(score: Score, options: BounceOptions, consumer: TapBlockConsumer): LiveRender {
  const prep = prepareRender(score, options, [], false)
  const tap = prep.basePlan.tap
  const overrides = new Map<string, [string, string, string, number]>()
  let getDevice: ((nodeId: string, deviceId: string) => Device | undefined) | undefined
  const live: LiveRenderHooks = {
    overrides,
    ready: (get) => { getDevice = get },
    isOverridden: (nodeId, deviceId, param) => overrides.has(`${nodeId}\u0000${deviceId}\u0000${param}`),
  }
  const deliver: TapBlockConsumer = (t, channels, offset) => { if (t === tap) consumer(t, channels, offset) }
  const open = (): AsyncGenerator<void, RenderOutcome | undefined, void> => renderBlocks(prep, deliver, undefined, live)
  let it = open()
  let disposed = false
  return {
    plan: prep.plan,
    // B3: consumer offsets are 0-based in the latency-aligned output window
    // starting at plan.fromFrame; firstByTap (fromFrame + tapLatency) would
    // shift every song-frame calculation by the master-path latency.
    firstFrame: prep.plan.fromFrame,
    async next() { return !(await it.next()).done },
    setParam(nodeId, deviceId, param, value) {
      // B4: validate BEFORE committing anything (an invalid call must not
      // poison `overrides` and explode on the next rebuild).
      const node = prep.graph.nodes.find((n) => n.id === nodeId)
      const gd = node?.inserts.find((g) => g.id === deviceId)
      if (!gd) return false
      if (!Number.isFinite(value)) return false
      const desc = deviceDescriptor({ ...gd } as unknown as Device, prep.pluginOpts)
      const spec = desc?.params.find((p) => p.name === param)
      if (desc && !spec) return false // unknown param
      if (spec?.auto === false) return false // structural (latency/topology): static only
      if (spec && paramError(spec, value, prep.plan.bpm) !== undefined) return false
      const dev = getDevice?.(nodeId, deviceId)
      if (dev) {
        try { dev.setParam(param, value) } catch { return false }
      }
      overrides.set(`${nodeId}\u0000${deviceId}\u0000${param}`, [nodeId, deviceId, param, value])
      return true
    },
    async reset() {
      if (disposed) return
      await it.return(undefined)
      getDevice = undefined
      it = open()
    },
    dispose() {
      if (disposed) return
      disposed = true
      void it.return(undefined)
    },
  }
}

export interface TapAnalysis {
  telemetry: Record<string, DeviceTelemetry>
  plan: BouncePlan
  memory: RenderMemoryPlan
  nonFinite: NonFiniteFinding[]
  tailFindings: TailFinding[]
}

/** Single-pass streaming render: all requested taps are delivered blockwise to
 *  `consumer`; views are released after the callback returns and no per-tap
 *  output arrays are retained. Telemetry excludes pre-roll blocks.
 *  Unlike bounceDetailed, this path does not apply the finished-window residual
 *  limiter-ceiling correction (it cannot revise already-streamed blocks). */
export async function analyzeTaps(
  score: Score,
  options: BounceOptions = {},
  taps: string[] = [],
  consumer: TapBlockConsumer = () => {},
): Promise<TapAnalysis> {
  options.signal?.throwIfAborted()
  const prep = prepareRender(score, options, taps, false)
  const preseed = await tryParallelPreseed(prep)
  const { telemetry, nonFinite, tailFindings } = await runRender(prep, consumer, preseed)
  return { telemetry, plan: prep.plan, memory: prep.memory, nonFinite, tailFindings }
}


/** Worker preseed for streaming consumers (analyzeTaps/bounceToWav):
 *  undefined = serial. Abort-mode faults surface exactly like serial;
 *  infra failures fall back to serial. */
async function tryParallelPreseed(prep: RenderPrep): Promise<Preseed | undefined> {
  const { options } = prep
  if (options.parallel === undefined || options.parallel === false) return undefined
  try {
    const jobs = parallelEligibleTracks(prep)
    const workers = resolveParallelWorkers(options.parallel, new Set(jobs.map((j) => j.trackId)).size, prep.end - prep.plan.fromFrame)
    if (workers <= 0 || jobs.length === 0) return undefined
    // B11: preseed buffers (2ch x per job) must fit the retained-output
    // budget — streaming callers stream serially instead of silently
    // retaining full-window RAM.
    const preseedBytes = jobs.length * prep.end * 8
    if (preseedBytes + prep.memory.fixedBytes > prep.memory.budgetBytes) return undefined
    const collected = await collectParallelResults(prep, jobs, workers)
    let complete = true
    for (const j of jobs) {
      const entry = collected.get(j.trackId)
      if (!entry?.[j.variant]) { complete = false; break }
    }
    if (!complete) {
      if (options.strictParallel) throw Object.assign(Error("parallel worker failed (strictParallel)"), { code: "PARALLEL_WORKER_FAILED" })
      return undefined
    }
    // Abort-mode parity: first fault in graph.order throws.
    if ((options.onNonFinite ?? "abort") !== "contain") {
      for (const id of prep.graph.order) {
        const entry = collected.get(id)
        if (!entry) continue
        for (const variant of ["post", "buf"] as const) {
          const data = entry[variant]
          if (data && data.nonFinite.length > 0) {
            const f = data.nonFinite[0]!
            throw Object.assign(Error(`Non-finite ${findNonFiniteChannel(data, variant)} sample at frame ${f.frame} on node ${f.node}, device ${f.device}`), { code: "NON_FINITE_AUDIO" })
          }
        }
      }
    }
    return buildPreseed(prep, collected)
  } catch (error) {
    if ((error as { code?: string }).code === "NON_FINITE_AUDIO" || (error as { code?: string }).code === "PARALLEL_WORKER_FAILED") throw error
    // ponytail: worker infra failure falls back to the serial stream.
    return undefined
  }
}

export async function bounce(score: Score, options: BounceOptions = {}): Promise<[Float32Array, Float32Array]> {
  return (await bounceDetailed(score, options)).channels
}

/**
 * One capture for cached mastering: the signal entering the master's final
 * `stock.limiter` (what `masterFinish` replays), time-aligned exactly as
 * `premaster` taps are in bounceDetailed. Every master insert before that
 * limiter (EQ, tape, compressor, ...) is rendered once here; only the limiter
 * stage is iterated. `premaster` is the true pre-rack mix (for tonal checks).
 * Returns null when the score has no master rack inserts (nothing to cache).
 */
export async function bouncePremaster(score: Score, options: BounceOptions = {}): Promise<{
  channels: [Float32Array, Float32Array]
  /** Limiter-input audio past the delivered window (the final limiter's
   *  lookahead reads it in a full bounce); pass to masterFinish as `continuation`. */
  continuation?: [Float32Array, Float32Array]
  premaster: [Float32Array, Float32Array]
  plan: BouncePlan
  telemetry: Record<string, DeviceTelemetry>
  nonFinite: NonFiniteFinding[]
} | null> {
  const devices = score.devices ?? []
  const chain = (score.chains ?? []).find((c) => c.owner === "master")
  const order = (chain?.order ?? []).filter((id) => devices.some((d) => d.id === id))
  if (!chain || order.length === 0) return null
  const lastId = chain.order[chain.order.length - 1]
  const last = devices.find((d) => d.id === lastId)
  const finalLimiter = last?.type === "stock.limiter"
  // Strip only the trailing limiter; devices before it are part of the cached signal.
  const pre = finalLimiter ? chain.order.slice(0, -1) : chain.order
  const stripped: Score = { ...score, chains: (score.chains ?? []).map((c) => c === chain ? { ...c, order: pre } : c) }
  if (!finalLimiter) {
    const rendered = await bounceDetailed(stripped, { ...options, tap: "master" }, ["master", "premaster"])
    return { channels: rendered.taps.get("master")!, premaster: rendered.taps.get("premaster")!, plan: rendered.plan, telemetry: rendered.telemetry, nonFinite: rendered.nonFinite }
  }
  // The full bounce's window (the limiter's tail may lengthen the default
  // untilFrame) plus the limiter lookahead of source beyond it, so the cached
  // finish sees exactly the input the delivered limiter sees. The lookahead
  // flush is never silently dropped: it fits the maxSeconds bound or throws.
  const full = bouncePlan(score, { ...options, tap: "master" })
  const look = limiterLatencyFrames(resolveParams("stock.limiter", last!.params).lookaheadMs, full.sampleRate)
  const bound = (options.maxSeconds ?? DEFAULT_MAX_SECONDS) * full.sampleRate
  if (full.untilFrame + look > bound)
    throw new RangeError(`limiter lookahead (${look} frames) does not fit the ${options.maxSeconds ?? DEFAULT_MAX_SECONDS}s maxSeconds bound; raise maxSeconds or trim untilFrame`)
  const rendered = await bounceDetailed(stripped,
    { ...options, tap: "master", fromFrame: full.fromFrame, untilFrame: full.untilFrame + look }, ["master", "premaster"])
  const n = full.frames
  const m = rendered.taps.get("master")!
  const p = rendered.taps.get("premaster")!
  return {
    channels: [m[0].subarray(0, n), m[1].subarray(0, n)],
    ...(look > 0 ? { continuation: [m[0].subarray(n), m[1].subarray(n)] as [Float32Array, Float32Array] } : {}),
    premaster: [p[0].subarray(0, n), p[1].subarray(0, n)],
    plan: { ...rendered.plan, untilFrame: full.untilFrame, frames: n },
    telemetry: rendered.telemetry,
    nonFinite: rendered.nonFinite,
  }
}

function limiterLatencyFrames(lookaheadMs: unknown, sr: number): number {
  const ms = typeof lookaheadMs === "number" && Number.isFinite(lookaheadMs) ? lookaheadMs : 4
  return Math.round((clampNum(ms, 0, 10) * sr) / 1000)
}

/**
 * Why `masterFinish` over a `bouncePremaster` capture cannot predict the full
 * bounce of `score` (undefined when it can). Callers fall back to full-bounce
 * measurement; either way only an authoritative bounce may decide compliance.
 */
export function masterCacheUnsupported(score: Score): string | undefined {
  const devices = new Map((score.devices ?? []).map((d) => [d.id, d]))
  const chain = (score.chains ?? []).find((c) => c.owner === "master")
  if (!chain || chain.order.length === 0) return "master rack is empty"
  const lastId = chain.order[chain.order.length - 1]!
  if (devices.get(lastId)?.type !== "stock.limiter") return "master rack does not end in stock.limiter"
  const lanes = (score.automation ?? []).filter((l) => l.device === lastId)
  if (lanes.length > 0)
    return `final limiter ${lastId} is automated (${lanes.map((l) => l.parameter).join(", ")}); the cached finish applies static parameters only`
  const prev = chain.order.length > 1 ? devices.get(chain.order[chain.order.length - 2]!) : undefined
  if (prev?.type === "stock.limiter")
    return `pre-limiter rack ends in stock.limiter ${prev.id}; its retained-window trim would alter the capture`
  return undefined
}

// ---- cached-premster finishing stage: soft clip + true-peak limiter --------
// Pure buffer transform over the one-shot premaster capture. Matches the
// stock.limiter device law (same TRUE_PEAK kernels, same 0.03 dB margin) so
// cached and full-bounce masters agree sample-for-sample up to float noise.

/** Oversampled soft-clip (2x half-sample up, tanh, average down) then peak-normalized by limiter ceiling. */
function softClipStage(l: Float32Array, r: Float32Array, driveDb: number): void {
  const drive = 10 ** (driveDb / 20)
  const norm = Math.tanh(Math.min(drive, 4))
  let hL = 0; let hR = 0
  const shape = (v: number): number => Math.tanh(v * drive) / norm
  for (let i = 0; i < l.length; i++) {
    const x0L = l[i]!, x0R = r[i]!
    const u1L = (x0L + hL) / 2, u1R = (x0R + hR) / 2
    hL = x0L; hR = x0R
    l[i] = (shape(x0L) + shape(u1L)) / 2
    r[i] = (shape(x0R) + shape(u1R)) / 2
  }
}

/** In-place true-peak limiting on a copy, reusing the stock limiter device for bit-identical gain law. */
function applyLimiterStage(l: Float32Array, r: Float32Array, sr: number, gainDb: number, ceilingDbtp: number, lookaheadMs: number, releaseMs: number, windows?: DynamicsWindows): { maxGrDb: number; meanGrDb: number } {
  const dev = createDevice("stock.limiter", { inputGainDb: gainDb, ceilingDbtp, lookaheadMs, releaseMs }, sr)
  const BLOCK = 4096
  const peakMap = new Map<number, number>()
  // Per-window dynamics, latency-aligned exactly like the streaming path in bounceDetailed.
  const meterFor = (blockStart: number, n: number): DeviceContext | undefined => windows
    ? { meter: { from: 0, until: n, values: {},
        reduction: (db, frame, trigger) => windows.record(db, blockStart + frame - dev.latency, blockStart + trigger) } }
    : undefined
  // chunked through device; telemetry peak GR from final read
  for (let s = 0; s < l.length; s += BLOCK) {
    const e = Math.min(l.length, s + BLOCK)
    const sl = l.subarray(s, e), srgt = r.subarray(s, e)
    // copy into owned buffers so device in-place semantics match bounce blocks
    const cl = Float32Array.from(sl), cr = Float32Array.from(srgt)
    dev.process(cl, cr, meterFor(s, e - s))
    l.set(cl, s); r.set(cr, s)
    const t = dev.telemetry()
    const gr = typeof t.gainReductionDb === "number" ? t.gainReductionDb : 0
    peakMap.set(s, gr)
  }
  // flush lookahead tail (device holds look samples); process trailing zeros
  const tail = Math.round((clampNum(lookaheadMs, 0, 10) * sr) / 1000) + 16
  if (tail > 0) {
    const zl = new Float32Array(tail), zr = new Float32Array(tail)
    dev.process(zl, zr, meterFor(l.length, tail))
  }
  const tel = dev.telemetry()
  const maxGr = typeof tel.peakGainReductionDb === "number" ? tel.peakGainReductionDb : 0
  let sum = 0, n = 0
  for (const v of peakMap.values()) { sum += v; n++ }
  return { maxGrDb: maxGr, meanGrDb: n ? sum / n : 0 }
}
function clampNum(v: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, v)) }

export interface MasterFinishResult {
  channels: [Float32Array, Float32Array]
  maxGainReductionDb: number
  meanGainReductionDb: number
  latencyFrames: number
  /** Peak (minimum) gain applied by the localized ceiling trim after the
   *  limiter (1 = none): the trim dips only offending true-peak windows. */
  trimGain: number
  /** Per-window gain reduction (see dynamics.ts), aligned to the premaster timeline. */
  windows?: DynamicsTelemetry
}
/** Second stage: given cached premaster, apply optional soft-clip + limiter at (gainDb, ceiling). Latency-trimmed to input length. */
export function masterFinish(premaster: [Float32Array, Float32Array], sr: number, opts: {
  gainDb: number; ceilingDbtp: number; lookaheadMs?: number; releaseMs?: number; softClipDb?: number; dynamics?: boolean
  /** Limiter input past the window (bouncePremaster `continuation`); missing frames are zeros. */
  continuation?: [Float32Array, Float32Array]
  /** Apply bounceDetailed's retained-window ceiling trim (default true). */
  retainedTrim?: boolean
}): MasterFinishResult {
  const lookaheadMs = opts.lookaheadMs ?? 4
  const releaseMs = opts.releaseMs ?? 100
  const latencyFrames = limiterLatencyFrames(lookaheadMs, sr)
  const frames = premaster[0].length
  // Window plus the lookahead the limiter reads past it: the full bounce
  // feeds real source there, so the last latencyFrames output frames come
  // from the flush, not silence.
  const total = frames + latencyFrames
  const l = new Float32Array(total), r = new Float32Array(total)
  l.set(premaster[0]); r.set(premaster[1])
  if (opts.continuation && latencyFrames > 0) {
    const k = Math.min(latencyFrames, opts.continuation[0].length)
    l.set(opts.continuation[0].subarray(0, k), frames); r.set(opts.continuation[1].subarray(0, k), frames)
  }
  // apply input gain before limiter (limiter device also applies it; we bake it here and pass 0 to device)
  const g = 10 ** (opts.gainDb / 20)
  for (let i = 0; i < total; i++) { l[i] = l[i]! * g; r[i] = r[i]! * g }
  if (opts.softClipDb !== undefined && opts.softClipDb > 0) softClipStage(l, r, opts.softClipDb)
  const windows = opts.dynamics ? new DynamicsWindows(dynamicsPlan(frames, sr)) : undefined
  const gr = applyLimiterStage(l, r, sr, 0, opts.ceilingDbtp, lookaheadMs, releaseMs, windows)
  // The device delays output by latencyFrames: output frame i is processed frame i + latency.
  const outL = l.slice(latencyFrames, latencyFrames + frames), outR = r.slice(latencyFrames, latencyFrames + frames)
  let trimGain = 1
  if ((opts.retainedTrim ?? true) && latencyFrames >= 1 && frames > 0) {
    trimGain = localCeilingTrim([outL, outR], sr, opts.ceilingDbtp).trimGain
  }
  return { channels: [outL, outR], maxGainReductionDb: gr.maxGrDb, meanGainReductionDb: gr.meanGrDb, latencyFrames, trimGain,
    ...(windows ? { windows: windows.toJSON() } : {}) }
}

/** Ceiling of the delivery master's final insert when it is a live,
 *  non-zero-lookahead stock limiter; undefined for every other tap (zero
 *  lookahead keeps its sample-only contract, and stems/premaster/buses/returns
 *  must export their exact contribution without window correction). */
function retainedLimiterCeilingDb(prep: RenderPrep, id: string): number | undefined {
  if (id !== "master") return undefined
  const node = prep.nodeById.get(id)
  if (!node?.live || node.kind !== "master" || node.inserts.length === 0) return undefined
  const last = node.inserts[node.inserts.length - 1]!
  if (last.type !== "stock.limiter") return undefined
  const params = resolveParams("stock.limiter", last.params)
  const lookaheadMs = typeof params.lookaheadMs === "number" && Number.isFinite(params.lookaheadMs)
    ? params.lookaheadMs
    : 4
  if (msToFrames(lookaheadMs, prep.basePlan.sampleRate) < 1) return undefined
  return typeof params.ceilingDbtp === "number" && Number.isFinite(params.ceilingDbtp)
    ? params.ceilingDbtp
    : -1
}

function windowGain(peak: number, ceilingDb?: number): number {
  return ceilingDb !== undefined && peak > db(ceilingDb)
    ? db(ceilingDb - 0.001) / peak // headroom for Float32 rounding
    : 1
}

/** Attack/release half-width of the localized ceiling-trim ramp (~5 ms). */
const TRIM_RAMP_MS = 5

/** Fills `need[c]` (meter centre c, 0..n inclusive — the meter zero-pads both
 *  ends, so a centre past the last sample can be the offender) with
 *  target / localPeak(c) wherever the 4x-interpolated peak exceeds `target`.
 *  Centres whose 32-sample window cannot reach target are skipped with the
 *  same l1 bound the streaming meter uses, so the exact FIR only runs for
 *  candidate centres. */
function offenderNeed(x: Float32Array, target: number, need: Float32Array): void {
  const n = x.length
  const T = TRUE_PEAK_TAPS, B = TRUE_PEAK_BEHIND
  const p1 = TRUE_PEAK_PHASES[1]!, p2 = TRUE_PEAK_PHASES[2]!, p3 = TRUE_PEAK_PHASES[3]!
  const bound = TRUE_PEAK_GAIN_BOUND
  // Aligned block maxima of |x|: a conservative window maximum for the skip.
  const nb = Math.ceil(n / T)
  const bmax = new Float32Array(nb)
  for (let b = 0; b < nb; b++) {
    let m = 0
    const end = Math.min(n, (b + 1) * T)
    for (let i = b * T; i < end; i++) { const a = Math.abs(x[i]!); if (a > m) m = a }
    bmax[b] = m
  }
  for (let c = 0; c <= n; c++) {
    const lo = Math.max(0, c - B), hi = Math.min(n - 1, c + T - 1 - B)
    let wmax = 0
    if (lo <= hi) for (let b = Math.floor(lo / T); b <= Math.floor(hi / T); b++) if (bmax[b]! > wmax) wmax = bmax[b]!
    if (wmax * bound <= target) continue
    let y1 = 0, y2 = 0, y3 = 0
    for (let j = 0; j < T; j++) {
      const idx = c + j - B
      const v = idx < 0 || idx >= n ? 0 : x[idx]!
      y1 += p1[j]! * v; y2 += p2[j]! * v; y3 += p3[j]! * v
    }
    let peak = c < n ? Math.abs(x[c]!) : 0
    const a1 = y1 < 0 ? -y1 : y1, a2 = y2 < 0 ? -y2 : y2, a3 = y3 < 0 ? -y3 : y3
    if (a1 > peak) peak = a1
    if (a2 > peak) peak = a2
    if (a3 > peak) peak = a3
    if (peak > target) need[c] = Math.min(need[c]!, target / peak)
  }
}

/** Localized ceiling trim for a retained window: instead of scaling the whole
 *  file by one scalar (which drags integrated LUFS for a single residual
 *  overshoot), attenuates only each offending true-peak window down to the
 *  ceiling through a ~5 ms raised-cosine gain envelope, leaving the rest of
 *  the programme at unity. Each dip's plateau covers the full 4x FIR support
 *  of its offending centres, so those centres scale by exactly the gain they
 *  need; runs whose ramps touch or overlap merge into one clean dip. A
 *  bounded whole-file scalar fallback re-applies while the measured true peak
 *  is still above target, so compliance is guaranteed even where ramp-edge
 *  cancellation defeats the envelope. Mutates `ch` in place; returns the
 *  per-sample gains applied (all <= 1, 1 = untouched) and their minimum (the
 *  trim gain, 1 = none). */
export function localCeilingTrim(
  ch: [Float32Array, Float32Array], sr: number, ceilingDb: number,
): { gain: Float32Array; trimGain: number } {
  const n = ch[0].length
  const gain = new Float32Array(n).fill(1)
  if (n === 0) return { gain, trimGain: 1 }
  // Trigger and landing level match windowGain: trim when the window peak is
  // above the ceiling, and bring offending centres to db(ceiling - 0.001)
  // (headroom for Float32 rounding).
  const trigger = db(ceilingDb)
  const target = db(ceilingDb - 0.001)
  if (truePeakAmplitude(ch) <= trigger) return { gain, trimGain: 1 }
  // 1. Required gain per meter centre, worst channel.
  const need = new Float32Array(n + 1).fill(1)
  for (const x of ch) offenderNeed(x, target, need)
  // 2. Contiguous offender runs -> dips covering the runs' FIR support.
  const runs: { lo: number; hi: number; gain: number }[] = []
  let c = 0
  while (c <= n) {
    if (need[c]! >= 1) { c++; continue }
    const lo = c
    let gm = need[c]!
    while (c <= n && need[c]! < 1) { if (need[c]! < gm) gm = need[c]!; c++ }
    runs.push({ lo, hi: c - 1, gain: gm })
  }
  const span = (r: { lo: number; hi: number }): [number, number] =>
    [Math.max(0, r.lo - TRUE_PEAK_BEHIND), Math.min(n - 1, r.hi + TRUE_PEAK_AHEAD)]
  const ramp = Math.max(1, Math.round((TRIM_RAMP_MS * sr) / 1000))
  // Merge runs whose ramp spans touch or overlap (overlapping/adjacent
  // offender windows become one dip).
  const merged: { lo: number; hi: number; gain: number }[] = []
  for (const r of runs) {
    const last = merged[merged.length - 1]
    if (last) {
      const [, lb] = span(last)
      const [a] = span(r)
      if (a - ramp <= lb + ramp) {
        last.hi = Math.max(last.hi, r.hi)
        last.gain = Math.min(last.gain, r.gain)
        continue
      }
    }
    merged.push({ ...r })
  }
  // 3. Paint the envelope: plateau at the dip's required gain, raised-cosine
  //    attack/release over `ramp` samples (C1 at both ends — no steps).
  let trimGain = 1
  for (const r of merged) {
    const [a, b] = span(r)
    const at = Math.max(0, a - ramp)
    // Anchor to the unclipped ramp start so a near-frame-0 dip keeps C1 slope.
    const attackStart = a - ramp
    const rel = Math.min(n - 1, b + ramp)
    for (let i = a; i <= b; i++) gain[i] = r.gain
    for (let i = at; i < a; i++)
      gain[i] = 1 - (1 - r.gain) * (0.5 - 0.5 * Math.cos((Math.PI * (i - attackStart)) / ramp))
    for (let i = b + 1; i <= rel; i++)
      gain[i] = r.gain + (1 - r.gain) * (0.5 - 0.5 * Math.cos((Math.PI * (i - b)) / ramp))
    if (r.gain < trimGain) trimGain = r.gain
  }
  // 4. Apply, then the bounded scalar fallback: ramp-edge cancellation can
  //    leave residual overshoot, so re-scale the whole window while the
  //    measured peak is still above target (and fold it into `gain`).
  for (const x of ch) for (let i = 0; i < n; i++) x[i] = x[i]! * gain[i]!
  let tp = truePeakAmplitude(ch)
  for (let k = 0; k < 4 && tp > target; k++) {
    const s = windowGain(tp, ceilingDb)
    if (s === 1) break
    for (const x of ch) for (let i = 0; i < n; i++) x[i] = x[i]! * s
    for (let i = 0; i < n; i++) gain[i] = gain[i]! * s
    trimGain *= s
    tp = truePeakAmplitude(ch)
  }
  return { gain, trimGain }
}

/** The master limiter sees source audio past untilFrame, while delivery meters
 *  zero-pad the finished window; correct only the delivery master's retained
 *  window so its measured true peak stays under the final limiter ceiling —
 *  through a localized ~5 ms envelope around each offending window, leaving
 *  the rest of the programme at unity. Every other tap keeps its unmodified
 *  contribution. */
function enforceRetainedLimiterCeiling(
  prep: RenderPrep,
  retained: Map<string, [Float32Array, Float32Array]>,
): void {
  for (const id of prep.tapIds) {
    const ceilingDb = retainedLimiterCeilingDb(prep, id)
    if (ceilingDb === undefined) continue
    const channels = retained.get(id)
    if (!channels || channels[0].length === 0) continue
    localCeilingTrim(channels, prep.basePlan.sampleRate, ceilingDb)
  }
}

/** Render once, retaining every requested tap plus per-device telemetry.
 *  Rejects with code RENDER_MEMORY if aggregate retained output exceeds budget. */
export async function bounceDetailed(
  score: Score,
  options: BounceOptions = {},
  taps: string[] = [],
): Promise<BounceDetailed> {
  options.signal?.throwIfAborted()
  const prep = prepareRender(score, options, taps, true)
  if (prep.memory.totalBytes > prep.memory.budgetBytes) {
    throw renderMemoryError(
      `render memory budget exceeded: retained outputs for ${prep.tapIds.length} taps need ` +
      `${prep.memory.totalBytes} bytes (taps ${prep.memory.tapBytes}, fixed ${prep.memory.fixedBytes}) ` +
      `> ${prep.memory.budgetBytes} bytes; use analyzeTapMetrics/analyzeTaps for streaming metrics`,
    )
  }
  if (options.parallel !== undefined && options.parallel !== false) {
    try {
      const parallel = await bounceDetailedParallel(score, options, taps, prep)
      if (parallel) return parallel
    } catch (error) {
      // Abort-mode non-finite (or any deterministic worker fault) must
      // surface exactly like serial; infra failures fall back to serial.
      if ((error as { code?: string }).code === "NON_FINITE_AUDIO" || (error as { code?: string }).code === "RENDER_MEMORY") throw error
      // ponytail: fall through to the serial render on worker infra failure.
    }
  }
  const outL = new Map<string, Float32Array>()
  const outR = new Map<string, Float32Array>()
  for (const id of prep.tapIds) {
    outL.set(id, new Float32Array(prep.plan.frames))
    outR.set(id, new Float32Array(prep.plan.frames))
  }
  const consumer: TapBlockConsumer = (id, [l, r], offset) => {
    outL.get(id)!.set(l, offset)
    outR.get(id)!.set(r, offset)
  }
  const { telemetry, nonFinite, tailFindings, nodeTelemetry, dynamicsWindows, telemetryAcc } = await runRender(prep, consumer)
  const retained = new Map<string, [Float32Array, Float32Array]>()
  for (const id of prep.tapIds) retained.set(id, [outL.get(id)!, outR.get(id)!])
  enforceRetainedLimiterCeiling(prep, retained)
  return { channels: retained.get(prep.basePlan.tap)!, taps: retained, telemetry, plan: prep.plan, nonFinite, tailFindings, nodeTelemetry, dynamicsWindows, telemetryAcc }
}

export interface BounceToWavOptions extends BounceOptions {
  /** Destination WAV file; created/truncated by this render. */
  path: string
  /** float32 (default) or pcm24. */
  format?: WavFormat
}

export interface BounceToWavResult {
  frames: number
  sampleRate: number
  /** Total file bytes: 44-byte header + frame-aligned data (+ word-align pad). */
  bytes: number
  plan: BouncePlan
  telemetry: Record<string, DeviceTelemetry>
  nonFinite: NonFiniteFinding[]
  /** Opt-in tail findings (item 105, minor #5); empty unless verifyTails. */
  tailFindings: TailFinding[]
  /** Per-tap metrics measured on the streamed window. Untrimmed: streamed
   *  blocks cannot revisit the retained-window ceiling correction, so the
   *  metrics describe the file exactly as written. */
  metrics: Record<string, TapMetrics>
}

/** Streaming render to disk: every block goes straight to a StreamingWavWriter
 *  while TapMetricsAccumulator measures each tap blockwise — no full-window
 *  outL/outR arrays, so long renders (20+ minutes) stay inside MAX_OUTPUT_BYTES.
 *  Unlike bounceDetailed, the delivered file carries no retained-window ceiling
 *  trim; a torn render (abort/error) still leaves a valid partial WAV. */
export async function bounceToWav(score: Score, options: BounceToWavOptions): Promise<BounceToWavResult> {
  options.signal?.throwIfAborted()
  const { path, format = "float32", ...rest } = options
  const prep = prepareRender(score, { ...rest, streamOutput: true }, [], false, true)
  const sr = prep.plan.sampleRate
  // Untrimmed accumulators: no trim ceiling means no retained PCM (the
  // streaming path cannot apply the localized ceiling correction anyway).
  const accumulators = new Map<string, TapMetricsAccumulator>()
  const accOf = (tap: string): TapMetricsAccumulator => {
    let acc = accumulators.get(tap)
    if (!acc) { acc = new TapMetricsAccumulator(sr); accumulators.set(tap, acc) }
    return acc
  }
  const fd = openSync(path, "w")
  let writer: StreamingWavWriter
  try {
    writer = new StreamingWavWriter(fd, 2, sr, format)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  try {
    const preseed = await tryParallelPreseed(prep)
    const { telemetry, nonFinite, tailFindings } = await runRender(prep, (tap, channels) => {
      writer.write(channels)
      accOf(tap).push(channels)
    }, preseed)
    const metrics: Record<string, TapMetrics> = {}
    for (const id of prep.tapIds) metrics[id] = accOf(id).finish()
    writer.close()
    return { frames: writer.frames, sampleRate: sr, bytes: writer.bytes, plan: prep.plan, telemetry, nonFinite, tailFindings, metrics }
  } catch (error) {
    writer.close()
    throw error
  }
}

/** Serial render returning per-node telemetry accumulators and dynamics
 *  windows alongside the stream outcome. runRender's normal return carries
 *  only the merged telemetry; the parallel path needs the per-node pieces
 *  to reproduce it exactly. */
export interface RawRenderOutcome extends RenderOutcome {
  nodeTelemetry: Map<string, Map<string, TelemetryAcc>>
  dynamicsWindows: Map<string, DynamicsTelemetry>
  telemetryAcc: Map<string, TelemetryAcc>
}

export interface BounceDetailedRawResult {
  channels: [Float32Array, Float32Array]
  plan: BouncePlan
  telemetry: Record<string, DeviceTelemetry>
  telemetryAcc: Record<string, TelemetryAcc>
  nodeTelemetry: Map<string, Map<string, TelemetryAcc>>
  dynamicsWindows: Map<string, DynamicsTelemetry>
  nonFinite: NonFiniteFinding[]
}

/** One-shot render of a single track's sub-score through the serial path,
 *  returning raw accumulators (used by render workers; tap = "master" of
 *  the sub-score, i.e. the track's post-fader stream for variant "post"). */
/** @internal diagnostics: parallel worker job outcomes (tests assert no
 *  silent serial fallback via strictParallel + these counters). */
export const parallelWorkerStats = { submitted: 0, succeeded: 0, failed: 0 }

export async function bounceDetailedRaw(
  score: Score,
  options: BounceOptions = {},
): Promise<BounceDetailedRawResult> {
  const detailed = await bounceDetailed(score, options)
  const nodeTelemetry = detailed.nodeTelemetry ?? new Map<string, Map<string, TelemetryAcc>>()
  const dynamicsWindows = detailed.dynamicsWindows ?? new Map<string, DynamicsTelemetry>()
  const telemetryAcc: Record<string, TelemetryAcc> = {}
  for (const [id, acc] of detailed.telemetryAcc ?? new Map<string, TelemetryAcc>()) telemetryAcc[id] = acc
  return {
    channels: detailed.channels, plan: detailed.plan, telemetry: detailed.telemetry,
    telemetryAcc, nodeTelemetry, dynamicsWindows, nonFinite: detailed.nonFinite,
  }
}

// ---- dependency-level parallel rendering (Item 103) ------------------------
// Level-0 tracks (no incoming edge of any kind) render independently in
// workers; everything else runs on the main thread through the serial
// path with worker buffers pre-seeded exactly where the serial loop would
// have written them. Summation into downstream nodes follows the serial
// per-edge order inside runRender, and per-node telemetry merges in
// graph.order, so output/findings/telemetry are bit-identical to serial.

type ParallelVariant = "post" | "buf"
interface ParallelJobPlan { trackId: string; variant: ParallelVariant }

const AUTO_PARALLEL_MIN_TRACKS = 4
const AUTO_PARALLEL_MIN_FRAMES = 8192 // ~171 ms @48k: amortizes spawn/transfer

function autoWorkerCount(): number {
  const hc = typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0
    ? navigator.hardwareConcurrency
    : 4
  return Math.min(Math.max(1, hc - 1), 8)
}

/** Worker count for a render, or 0 for serial. parallel:false/undefined and
 *  tiny renders return 0 so unit tests never spawn workers. */
export function resolveParallelWorkers(parallel: boolean | number | undefined, independentTracks: number, frames: number): number {
  if (parallel === undefined || parallel === false) return 0
  if (numericParallelWorkers(parallel) <= 0) return 0
  if (parallel === true) {
    if (independentTracks < AUTO_PARALLEL_MIN_TRACKS || frames < AUTO_PARALLEL_MIN_FRAMES) return 0
    return autoWorkerCount()
  }
  // explicit number: >=1 worker requested; still bypass trivial renders
  if (frames < 512) return 0
  return Math.min(8, Math.max(1, Math.floor(parallel)))
}

function numericParallelWorkers(parallel: boolean | number): number {
  return typeof parallel === "number" ? parallel : parallel ? autoWorkerCount() : 0
}

/**
 * Level-0 tracks eligible for a worker. Exclusions (exact parity):
 * plugin inserts, stem-cached, silent key sources (detector seeding), live
 * tracks with instrument overrides in options.instruments, and — when a
 * BlockCache is active — block-cache-eligible tracks (preseed skips cache
 * writes). Live tracks with postInsert outgoing edges co-render buf.
 */
function parallelEligibleTracks(prep: RenderPrep): ParallelJobPlan[] {
  const { graph, score, options } = prep
  // B11: preseeded nodes skip the device pipeline, so TailVerifier never
  // measures them. verifyTails forces a fully serial, cache-read-free render.
  if (options.verifyTails) return []
  if (options.omitAudioFrom !== undefined) return []
  const levels = graphLevels(graph)
  const level0 = new Set(levels[0] ?? [])
  const incoming = new Set(graph.edges.map((e) => e.to))
  const keyConsumed = new Set(graph.edges.filter((e) => e.via === "sidechain" && e.active).map((e) => e.from))
  const postInsertSrc = new Set(graph.edges.filter((e) => e.active && e.tap === "postInsert").map((e) => e.from))
  const jobs: ParallelJobPlan[] = []
  for (const id of graph.order) {
    if (!level0.has(id)) continue
    const node = prep.nodeById.get(id)!
    if (node.kind !== "track") continue
    if (incoming.has(id)) continue
    if (node.inserts.some((d) => d.type === "plugin")) continue
    if (prep.keys.has(id)) continue
    // Silent key sources render serially: preseed cannot seed detL/detR
    // without leaking audible audio onto the silent tap (B9).
    if (node.silent && keyConsumed.has(id)) continue
    if (!node.live && !keyConsumed.has(id)) continue
    // Host-resolved instruments are not transferable: keep serial (B11).
    if (node.inserts.some((d) => options.instruments?.has(d.id))) continue
    // postInsert outgoing edges read the pre-fader buffer, which no tap
    // exposes exactly (premaster tap is post-fader): keep serial (B9).
    if (postInsertSrc.has(id)) continue
    // BlockCache-eligible tracks must keep serial cache writes (minor #4).
    if (prep.blockCache && blockCacheScope(score, graph, id, prep.plan.sampleRate).ok) continue
    jobs.push({ trackId: id, variant: "post" })
  }
  // Main-thread eligibility guard: tracks carrying sidechain-keyed inserts
  // keep serial rendering (their keys may come from any node).
  const keyedOwners = new Set<string>()
  for (const node of graph.nodes) for (const d of node.inserts) if (d.key !== undefined) keyedOwners.add(node.id)
  return jobs.filter((j) => !keyedOwners.has(j.trackId))
}

type TrackRenderDataT = import("./render-pool.ts").TrackRenderData
type TrackRenderJobT = import("./render-pool.ts").TrackRenderJob
type TrackRenderResultT = import("./render-pool.ts").TrackRenderResult

async function collectParallelResults(
  prep: RenderPrep,
  jobs: ParallelJobPlan[],
  maxWorkers: number,
): Promise<Map<string, { post: TrackRenderDataT | null; buf: TrackRenderDataT | null }>> {
  const { runRenderJobs } = await import("./render-pool.ts")
  const { score, options, basePlan, plan } = prep
  const envKernels = process.env.SOUNDLOOP_KERNELS
  const plain: TrackRenderJobT[] = jobs.map((j) => {
    const latencyFrames = msToFrames(prep.nodeById.get(j.trackId)!.pathMs, basePlan.sampleRate)
    return {
      trackId: j.trackId, variant: j.variant,
      score: subScoreForWorker(score, j.trackId, j.variant),
      sampleRate: basePlan.sampleRate,
      // B10: render the full range [0, end-latency) so [0,from) pre-roll and
      // the [until,end) downstream lookahead tail reach workers complete;
      // telemetry is metered over the serial window via meterWindow.
      fromFrame: 0,
      untilFrame: Math.max(0, prep.end - latencyFrames),
      end: prep.end,
      latencyFrames,
      meterWindow: { fromFrame: plan.fromFrame, untilFrame: plan.untilFrame },
      dynamicsFrames: plan.frames,
      onNonFinite: options.onNonFinite ?? "abort",
      samples: samplesForWorker(prep, j.trackId),
      irAssets: irAssetsForWorker(prep, j.trackId),
      tables: tablesForWorker(prep, j.trackId),
      ...(envKernels !== undefined ? { envKernels } : {}),
      ...(options.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
      ...(options.maxSeconds !== undefined ? { maxSeconds: options.maxSeconds } : {}),
    }
  })
  parallelWorkerStats.submitted += plain.length
  const results = await runRenderJobs(plain, maxWorkers)
  const byKey = new Map<string, TrackRenderResultT>()
  for (const r of results) {
    byKey.set(`${r.trackId} ${r.variant}`, r)
    if (r.ok) parallelWorkerStats.succeeded++
    else parallelWorkerStats.failed++
  }
  const out = new Map<string, { post: TrackRenderDataT | null; buf: TrackRenderDataT | null }>()
  for (const j of jobs) {
    const entry = out.get(j.trackId) ?? { post: null, buf: null }
    const r = byKey.get(`${j.trackId} ${j.variant}`)
    if (r?.ok && r.data) entry[j.variant] = r.data
    out.set(j.trackId, entry)
  }
  return out
}

function subScoreForWorker(score: Score, trackId: string, variant: ParallelVariant): Score {
  const track = score.tracks.find((t) => t.id === trackId)!
  const chains = (score.chains ?? []).filter((c) => c.owner === trackId)
  const chainIds = new Set(chains.flatMap((c) => c.order))
  // B8: keep only automation targeting this track (gainDb/pan excluded for
  // the buf variant, whose fader is zeroed) or devices in this chain;
  // anything else references nodes the sub-score drops.
  const automation = (score.automation ?? []).filter((lane) => {
    if (lane.device !== undefined && chainIds.has(lane.device)) return true
    const tgt = lane.target
    if (!tgt || tgt.kind !== "track" || tgt.id !== trackId) return false
    if (variant === "buf" && (tgt.parameter === "gainDb" || tgt.parameter === "pan")) return false
    return true
  })
  return {
    ...score,
    tracks: [{ ...track, output: "premaster", gainDb: variant === "buf" ? 0 : track.gainDb, pan: variant === "buf" ? 0 : track.pan }],
    buses: [],
    returns: [],
    devices: (score.devices ?? []).filter((d) => chainIds.has(d.id)),
    chains,
    sends: [],
    patterns: score.patterns.filter((p) => track.clips.some((c) => c.pattern === p.id)),
    automation: automation.length ? automation : undefined,
  }
}

function samplesForWorker(prep: RenderPrep, trackId: string): Record<string, [Float32Array, Float32Array]> {
  const out: Record<string, [Float32Array, Float32Array]> = {}
  const track = prep.score.tracks.find((t) => t.id === trackId)
  if (prep.options.samples) {
    for (const c of track?.audioClips ?? []) {
      const pcm = prep.options.samples.get(audioKey(c.asset))
      if (pcm) out[audioKey(c.asset)] = pcm
    }
    // Sampler PCM keyed by track/device id.
    const byTrack = prep.options.samples.get(trackId)
    if (byTrack) out[trackId] = byTrack
    const node = prep.nodeById.get(trackId)
    for (const gd of node?.inserts ?? []) {
      const s = prep.options.samples.get(gd.id)
      if (s) out[gd.id] = s
    }
  }
  return out
}

function irAssetsForWorker(prep: RenderPrep, trackId: string): Record<string, [Float32Array, Float32Array]> {
  const out: Record<string, [Float32Array, Float32Array]> = {}
  const node = prep.nodeById.get(trackId)
  for (const gd of node?.inserts ?? []) {
    if (gd.type !== "stock.convolver") continue
    const ir = prep.options.irAssets?.get(gd.id)
    if (ir) out[gd.id] = ir
  }
  return out
}

function tablesForWorker(prep: RenderPrep, trackId: string): Record<string, Record<string, import("./dsp/tables.ts").TableBinding>> {
  const out: Record<string, Record<string, import("./dsp/tables.ts").TableBinding>> = {}
  const node = prep.nodeById.get(trackId)
  for (const gd of node?.inserts ?? []) {
    const t = prep.options.tables?.get(gd.id)
    if (t) out[gd.id] = t as Record<string, import("./dsp/tables.ts").TableBinding>
  }
  return out
}

type TrackRenderDataImport = import("./render-pool.ts").TrackRenderData
type TrackRenderJobImport = import("./render-pool.ts").TrackRenderJob
type TrackRenderResultImport = import("./render-pool.ts").TrackRenderResult

/** Finish a parallel bounce: render eligible level-0 tracks in workers,
 *  then run the serial path with those nodes pre-seeded. Falls back to
 *  the plain serial render when nothing is eligible or workers fail. */
async function bounceDetailedParallel(
  score: Score,
  options: BounceOptions,
  taps: string[],
  prep: RenderPrep,
): Promise<BounceDetailed | null> {
  const jobs = parallelEligibleTracks(prep)
  if (jobs.length === 0) return null
  const workers = resolveParallelWorkers(options.parallel, new Set(jobs.map((j) => j.trackId)).size, prep.end - prep.plan.fromFrame)
  if (workers <= 0) return null
  const collected = await collectParallelResults(prep, jobs, workers)
  // Any missing track (worker failure) → serial fallback for correctness,
  // unless strictParallel (tests) demands worker execution.
  let complete = true
  for (const j of jobs) {
    const entry = collected.get(j.trackId)
    if (!entry || !entry[j.variant]) { complete = false; break }
  }
  if (!complete) {
    if (options.strictParallel) throw Object.assign(Error("parallel worker failed (strictParallel)"), { code: "PARALLEL_WORKER_FAILED" })
    return null
  }
  return runSerialWithPreseed(prep, collected)
}

/** Serial render with level-0 track buffers replaced by worker results.
 *  Implemented by running the normal serial path but with pre-rendered
 *  node outputs injected via a render-scoped override (see runRender
 *  preseed plumbing below). Telemetry/windows/non-finite merge in
 *  graph.order so every observable equals the serial render. */
async function runSerialWithPreseed(
  prep: RenderPrep,
  collected: Map<string, { post: TrackRenderDataImport | null; buf: TrackRenderDataImport | null }>,
): Promise<BounceDetailed> {
  const { score, options } = prep
  // Abort-mode errors from workers must surface exactly like serial: the
  // first faulting node in graph.order throws before any output returns.
  const mode = options.onNonFinite ?? "abort"
  if (mode === "abort") {
    for (const id of prep.graph.order) {
      const entry = collected.get(id)
      if (!entry) continue
      for (const variant of ["post", "buf"] as const) {
        const data = entry[variant]
        if (data && data.nonFinite.length > 0) {
          const f = data.nonFinite[0]!
          const channel = findNonFiniteChannel(data, variant)
          throw Object.assign(Error(`Non-finite ${channel} sample at frame ${f.frame} on node ${f.node}, device ${f.device}`), { code: "NON_FINITE_AUDIO" })
        }
      }
    }
  }
  const preseed = buildPreseed(prep, collected)
  const detailed = await bounceDetailedPreseeded(score, options, prep, preseed)
  return detailed
}

function findNonFiniteChannel(data: TrackRenderDataImport, variant: ParallelVariant): string {
  void variant
  // Worker post buffers are zeroed on contain; under abort they threw.
  // Re-derive the channel from the first non-finite sample.
  for (let i = 0; i < data.postL.length; i++) {
    if (!Number.isFinite(data.postL[i])) return "left"
    if (!Number.isFinite(data.postR[i])) return "right"
  }
  return "left"
}

interface Preseed {
  /** Per-track pre-fader (buf) stream, length end. */
  buf: Map<string, [Float32Array, Float32Array]>
  /** Per-track post-fader (post) stream, length end. */
  post: Map<string, [Float32Array, Float32Array]>
  /** Per-track merged telemetry accumulators + windows + findings. */
  telemetryAcc: Map<string, TelemetryAcc>
  nodeTelemetry: Map<string, Map<string, TelemetryAcc>>
  dynamicsWindows: Map<string, DynamicsTelemetry>
  nonFinite: NonFiniteFinding[]
}

function buildPreseed(
  prep: RenderPrep,
  collected: Map<string, { post: TrackRenderDataImport | null; buf: TrackRenderDataImport | null }>,
): Preseed {
  const buf = new Map<string, [Float32Array, Float32Array]>()
  const post = new Map<string, [Float32Array, Float32Array]>()
  const telemetryAcc = new Map<string, TelemetryAcc>()
  const nodeTelemetry = new Map<string, Map<string, TelemetryAcc>>()
  const dynamicsWindows = new Map<string, DynamicsTelemetry>()
  const nonFinite: NonFiniteFinding[] = []
  const seenFindings = new Set<string>()
  for (const id of prep.graph.order) {
    const entry = collected.get(id)
    if (!entry) continue
    const data = entry.post ?? entry.buf
    if (entry.buf) buf.set(id, [entry.buf.postL, entry.buf.postR])
    if (entry.post) post.set(id, [entry.post.postL, entry.post.postR])
    if (!data) continue
    for (const [devId, acc] of Object.entries(data.telemetryAcc)) {
      const cur = telemetryAcc.get(devId) ?? newTelemetryAcc(acc.type)
      mergeAccInto(cur, acc)
      telemetryAcc.set(devId, cur)
    }
    const inner = new Map<string, TelemetryAcc>()
    for (const [devId, acc] of Object.entries(data.nodeTelemetry[id] ?? {})) inner.set(devId, acc)
    nodeTelemetry.set(id, inner)
    for (const [devId, w] of Object.entries(data.windows)) dynamicsWindows.set(devId, w)
    for (const f of data.nonFinite) {
      const key = `${f.node}\u0000${f.device}`
      if (seenFindings.has(key)) continue
      seenFindings.add(key)
      nonFinite.push(f)
    }
  }
  return { buf, post, telemetryAcc, nodeTelemetry, dynamicsWindows, nonFinite }
}

function mergeAccInto(dst: TelemetryAcc, src: { blocks: number; activeBlocks: number; max: Record<string, number>; sum: Record<string, number> }): void {
  dst.blocks += src.blocks
  dst.activeBlocks += src.activeBlocks
  for (const [k, v] of Object.entries(src.max)) dst.max[k] = dst.max[k] === undefined ? v : Math.max(dst.max[k]!, v)
  for (const [k, v] of Object.entries(src.sum)) dst.sum[k] = (dst.sum[k] ?? 0) + v
}

/** Serial render honoring a preseed: level-0 worker nodes skip device
 *  processing and contribute their buffers/counters verbatim. Reuses the
 *  full serial pipeline (taps, ceiling trim, caches) via runRender. */
async function bounceDetailedPreseeded(
  score: Score,
  options: BounceOptions,
  prep: RenderPrep,
  preseed: Preseed,
): Promise<BounceDetailed> {
  const outL = new Map<string, Float32Array>()
  const outR = new Map<string, Float32Array>()
  for (const id of prep.tapIds) {
    outL.set(id, new Float32Array(prep.plan.frames))
    outR.set(id, new Float32Array(prep.plan.frames))
  }
  const consumer: TapBlockConsumer = (id, [l, r], offset) => {
    outL.get(id)!.set(l, offset)
    outR.get(id)!.set(r, offset)
  }
  const { telemetry, nonFinite, tailFindings, nodeTelemetry, dynamicsWindows, telemetryAcc } = await runRender(prep, consumer, preseed)
  const retained = new Map<string, [Float32Array, Float32Array]>()
  for (const id of prep.tapIds) retained.set(id, [outL.get(id)!, outR.get(id)!])
  enforceRetainedLimiterCeiling(prep, retained)
  return { channels: retained.get(prep.basePlan.tap)!, taps: retained, telemetry, plan: prep.plan, nonFinite, tailFindings, nodeTelemetry, dynamicsWindows, telemetryAcc }
}


// ---- streaming per-tap metrics (mix) --------------------------------------

const r3 = (x: number): number => +x.toFixed(3)
const kUnknown = <T,>(reason: string): Measure<T> => ({ kind: "unknown", reason })

class BiquadStream {
  private x1 = 0
  private x2 = 0
  private y1 = 0
  private y2 = 0
  constructor(
    private readonly b0: number, private readonly b1: number, private readonly b2: number,
    private readonly a1: number, private readonly a2: number,
  ) {}
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y
    return y
  }
}

interface ChannelMetricsState {
  readonly tp: TruePeakMeter // shared 4x true-peak detector (retains TRUE_PEAK_TAPS-1 samples)
  count: number
  readonly shelf?: BiquadStream
  readonly hp?: BiquadStream
  readonly ring: Float64Array
  windowSum: number
  // EBU Tech 3342 short-term (3 s) ring: same sliding-sum trick over the K output.
  readonly stRing: Float64Array
  stSum: number
}

/** Blockwise equivalent of perception.tapMetrics. */
export class TapMetricsAccumulator {
  readonly sampleRate: number
  private readonly channels: ChannelMetricsState[] = []
  private readonly powers: number[] = []
  private readonly stPowers: number[] = []
  private sumSquares = 0
  private sampleCount = 0
  private samplePeak = 0
  private truePeak = 0
  private clipCount = 0
  private readonly lufsBlock: number
  private readonly lufsHop: number
  private readonly stBlock: number
  private readonly stHop: number
  private readonly kWeighting: KWeightingCoefficients | null
  private finished: TapMetrics | undefined
  private trimDb = 0
  // Retained window for the localized trim: the streaming path otherwise keeps
  // no PCM, but the envelope's energy/peak effects are exact only on the
  // samples themselves, and only trimmed taps (master behind a live stock
  // limiter) pay for it.
  // ponytail: full-window PCM per trimmed tap; swap for per-block energy
  // summaries if long mixes hurt.
  private readonly trimCeilingDb: number | undefined
  private retained: Float32Array[] | undefined
  private retainedFill = 0

  constructor(sampleRate = 48000, trimCeilingDb?: number, retainFrames = 0) {
    if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0)
      throw new TypeError(`sampleRate must be a finite number > 0, got ${String(sampleRate)}`)
    this.sampleRate = sampleRate
    this.lufsBlock = Math.max(1, Math.floor(0.4 * sampleRate))
    this.lufsHop = Math.max(1, Math.floor(this.lufsBlock / 4))
    this.stBlock = Math.max(1, Math.round(3 * sampleRate))
    this.stHop = Math.max(1, Math.round(0.1 * sampleRate))
    this.kWeighting = kWeightingCoefficients(sampleRate)
    this.trimCeilingDb = trimCeilingDb
    if (trimCeilingDb !== undefined && retainFrames > 0) this.retained = [new Float32Array(retainFrames), new Float32Array(retainFrames)]
  }

  /** Locally-trimmed stereo window (valid after finish()); undefined when untrimmed. */
  trimmedWindow(): [Float32Array, Float32Array] | undefined {
    return this.retained && this.trimCeilingDb !== undefined
      ? this.retained.map((c) => c.subarray(0, this.retainedFill)) as [Float32Array, Float32Array]
      : undefined
  }

  private state(ci: number): ChannelMetricsState {
    let s = this.channels[ci]
    if (!s) {
      const k = this.kWeighting
      s = {
        tp: new TruePeakMeter(),
        count: 0,
        ...(k ? {
          shelf: new BiquadStream(k.shelf.b0, k.shelf.b1, k.shelf.b2, k.shelf.a1, k.shelf.a2),
          hp: new BiquadStream(k.hp.b0, k.hp.b1, k.hp.b2, k.hp.a1, k.hp.a2),
        } : {}),
        ring: new Float64Array(this.lufsBlock),
        windowSum: 0,
        stRing: new Float64Array(this.stBlock),
        stSum: 0,
      }
      this.channels[ci] = s
    }
    return s
  }

  /** Append one channel block. All channels must receive equal frame counts. */
  push(channels: Float32Array[]): void {
    if (this.finished) throw new Error("tap metrics accumulator already finished")
    if (!Array.isArray(channels) || channels.length === 0) return
    const frames = channels[0]!.length
    const states: ChannelMetricsState[] = []
    for (let ci = 0; ci < channels.length; ci++) {
      const c = channels[ci]!
      if (!(c instanceof Float32Array)) throw new TypeError(`channels[${ci}] must be a Float32Array`)
      if (c.length !== frames) throw new TypeError("channels must have equal length")
      const s = this.state(ci)
      if (s.count !== (states[0]?.count ?? s.count)) throw new TypeError("channels must receive equal frame counts")
      states.push(s)
    }
    for (let ci = 0; ci < channels.length; ci++) states[ci]!.tp.push(channels[ci]!)
    if (this.trimCeilingDb !== undefined) {
      const need = this.retainedFill + frames
      if (!this.retained) this.retained = channels.map(() => new Float32Array(need))
      else if (this.retained[0]!.length < need) {
        const cap = Math.max(need, this.retained[0]!.length * 2)
        this.retained = this.retained.map((c) => { const grown = new Float32Array(cap); grown.set(c); return grown })
      }
      for (let ci = 0; ci < channels.length; ci++) this.retained[ci]!.set(channels[ci]!, this.retainedFill)
      this.retainedFill += frames
    }
    const block = this.lufsBlock
    const hop = this.lufsHop
    const baseCount = states[0]!.count
    for (let i = 0; i < frames; i++) {
      const k = baseCount + i
      for (let ci = 0; ci < channels.length; ci++) {
        const x = channels[ci]![i]!
        if (!Number.isFinite(x)) throw new TypeError(`channels[${ci}][${i}] must be finite`)
        const s = states[ci]!
        // sample peak / RMS / clip (same order as perception tapMetrics)
        const ax = Math.abs(x)
        if (ax > this.samplePeak) this.samplePeak = ax
        if (ax > 1) this.clipCount++
        this.sumSquares += x * x
        this.sampleCount++
        // BS.1770 K-weighting + 400 ms/100 ms sliding block power
        if (s.shelf && s.hp) {
          const y = s.hp.run(s.shelf.run(x))
          const sq = y * y
          const slot = k % block
          s.windowSum += sq - s.ring[slot]!
          s.ring[slot] = sq
          const stSlot = k % this.stBlock
          s.stSum += sq - s.stRing[stSlot]!
          s.stRing[stSlot] = sq
        }
      }
      if (this.kWeighting && k + 1 >= block && (k + 1 - block) % hop === 0) {
        let p = 0
        for (const s of states) p += s.windowSum / block
        this.powers.push(p)
      }
      if (this.kWeighting && k + 1 >= this.stBlock && (k + 1 - this.stBlock) % this.stHop === 0) {
        let p = 0
        for (const s of states) p += s.stSum / this.stBlock
        this.stPowers.push(p)
      }
      for (const s of states) s.count = k + 1
    }
  }

  /** Gain in dB applied to the retained window by finish(), 0 when untrimmed. */
  get trimGainDb(): number {
    return this.trimDb
  }

  finish(ceilingDb?: number): TapMetrics {
    if (this.finished) return this.finished
    const n = this.channels[0]?.count ?? 0
    for (const s of this.channels) this.truePeak = Math.max(this.truePeak, s.tp.finish())
    if (this.retained && this.trimCeilingDb !== undefined) {
      // Exact parity with bounceDetailed: the same localized envelope on the
      // retained window, measured by the same whole-buffer kernel. The
      // construction-time ceiling is the trim this tap gets; ceilingDb is the
      // same value analyzeTapMetrics passes here.
      const win = this.retained.map((c) => c.subarray(0, this.retainedFill)) as [Float32Array, Float32Array]
      const { trimGain } = localCeilingTrim(win, this.sampleRate, this.trimCeilingDb)
      this.trimDb = trimGain === 1 ? 0 : 20 * Math.log10(trimGain)
      this.finished = tapMetrics(win, this.sampleRate)
      return this.finished
    }
    // A common window trim scales energy quadratically. Apply it before the
    // absolute LUFS gate, without retaining or re-rendering the PCM.
    const gain = windowGain(this.truePeak, ceilingDb)
    this.trimDb = gain === 1 ? 0 : 20 * Math.log10(gain)
    if (gain !== 1) {
      this.truePeak *= gain
      this.samplePeak *= gain
      this.sumSquares *= gain * gain
      for (let i = 0; i < this.powers.length; i++) this.powers[i] *= gain * gain
      for (let i = 0; i < this.stPowers.length; i++) this.stPowers[i] *= gain * gain
      this.clipCount = 0 // limiter ceilings are <= 0 dBTP
    }
    let lufs: Measure<number>
    if (n === 0) lufs = kUnknown("no_samples")
    else if (!this.kWeighting) lufs = kUnknown("sample_rate_too_low")
    else if (!this.powers.length) lufs = kUnknown("too_short")
    else {
      const zAbs = 10 ** ((-70 + 0.691) / 10)
      const kept = this.powers.filter((p) => p >= zAbs)
      if (!kept.length) lufs = kUnknown("below_gate")
      else {
        const mean = kept.reduce((a, b) => a + b, 0) / kept.length
        const toL = (z: number): number => -0.691 + 10 * Math.log10(Math.max(z, 1e-30))
        const zRel = 10 ** ((toL(mean) - 10 + 0.691) / 10)
        const gated = kept.filter((p) => p >= zRel)
        const value = toL(gated.reduce((a, b) => a + b, 0) / gated.length)
        if (!Number.isFinite(value)) lufs = kUnknown("filter_unstable")
        else lufs = { kind: "measured", value: r3(value), unit: "LUFS", method: "BS.1770-4 gated", evidence: gated.length }
      }
    }
    const truePeakDbtp: Measure<number> = n === 0
      ? kUnknown("no_samples")
      : this.truePeak > 0
        ? {
            kind: "measured", value: r3(20 * Math.log10(this.truePeak)), unit: "dBTP",
            method: TRUE_PEAK_METHOD,
          }
        : kUnknown("silence")
    const rmsDbfs = this.sampleCount && this.sumSquares > 0 ? r3(10 * Math.log10(this.sumSquares / this.sampleCount)) : undefined
    const peakDb = this.samplePeak > 0 ? 20 * Math.log10(this.samplePeak) : undefined
    const result: TapMetrics = {
      lufs,
      truePeakDbtp,
      rmsDbfs: rmsDbfs === undefined
        ? kUnknown("silence")
        : { kind: "measured", value: rmsDbfs, unit: "dBFS", method: "whole-signal RMS" },
      crestDb: rmsDbfs !== undefined && peakDb !== undefined
        ? { kind: "measured", value: r3(peakDb - rmsDbfs), unit: "dB", method: "sample peak minus RMS" }
        : kUnknown("silence"),
      lraLu: this.stPowers.length ? lraFromPowers(this.stPowers) : 0,
      samplePeakDbfs: this.samplePeak > 0 ? r3(20 * Math.log10(this.samplePeak)) : null,
      clip: this.clipCount > 0,
      clipCount: this.clipCount,
    }
    this.finished = result
    return result
  }
}

export function createTapMetricsAccumulator(sampleRate = 48000): TapMetricsAccumulator {
  return new TapMetricsAccumulator(sampleRate)
}

export interface TapMetricsAnalysis extends TapAnalysis {
  taps: Record<string, TapMetrics>
  spectra: Map<string, ReturnType<BandMeter["finish"]>>
  monoTones?: Map<string, ReturnType<MonoToneMeter["report"]>>
}

/** Single-pass streaming mix analysis with the same window trim as bounceDetailed. */
export async function analyzeTapMetrics(
  score: Score,
  options: BounceOptions = {},
  taps: string[] = [],
  measureTones = false,
): Promise<TapMetricsAnalysis> {
  const sr = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const accumulators = new Map<string, TapMetricsAccumulator>()
  const meters = new Map<string, BandMeter>()
  const tones = new Map<string, MonoToneMeter>()
  options.signal?.throwIfAborted()
  const prep = prepareRender(score, options, taps, false, true)
  // Trimmed taps (master behind a live stock limiter) keep their window so
  // finish() can apply the same localized envelope bounceDetailed applies.
  const trimCeilings = new Map(prep.tapIds.map((id): [string, number | undefined] => [id, retainedLimiterCeilingDb(prep, id)]))
  const preseed = await tryParallelPreseed(prep)
  const { telemetry, nonFinite, tailFindings } = await runRender(prep, (tap, channels) => {
    let acc = accumulators.get(tap)
    if (!acc) {
      acc = new TapMetricsAccumulator(sr, trimCeilings.get(tap), prep.plan.frames)
      accumulators.set(tap, acc)
      meters.set(tap, new BandMeter(sr))
      if (measureTones) tones.set(tap, new MonoToneMeter(sr, prep.plan.fromFrame))
    }
    acc.push(channels)
    meters.get(tap)!.push(channels)
    tones.get(tap)?.push(channels)
  }, preseed)
  const metrics: Record<string, TapMetrics> = {}
  for (const id of prep.tapIds) {
    let acc = accumulators.get(id)
    if (!acc) {
      acc = new TapMetricsAccumulator(sr, trimCeilings.get(id), prep.plan.frames)
      accumulators.set(id, acc)
    }
    metrics[id] = acc.finish(retainedLimiterCeilingDb(prep, id))
  }
  const trimOf = (id: string) => accumulators.get(id)!.trimGainDb
  // Trimmed taps: feed the locally-trimmed window to fresh meters (0 shift) for
  // exact spectra/monoTones parity; untrimmed taps keep the streaming scalar shift.
  const spectra = new Map<string, ReturnType<BandMeter["finish"]>>()
  for (const id of prep.tapIds) {
    const win = accumulators.get(id)!.trimmedWindow()
    if (win) { const m = new BandMeter(sr); m.push(win); spectra.set(id, m.finish(0)) }
    else spectra.set(id, meters.get(id)?.finish(trimOf(id)) ?? new BandMeter(sr).finish(trimOf(id)))
  }
  const monoTonesOut = measureTones ? new Map<string, ReturnType<MonoToneMeter["report"]>>() : undefined
  if (measureTones) for (const id of prep.tapIds) {
    const win = accumulators.get(id)!.trimmedWindow()
    if (win) { const t = new MonoToneMeter(sr, prep.plan.fromFrame); t.push(win); monoTonesOut!.set(id, t.report(undefined, 0)) }
    else monoTonesOut!.set(id, tones.get(id)?.report(undefined, trimOf(id)) ?? new MonoToneMeter(sr, prep.plan.fromFrame).report(undefined, trimOf(id)))
  }
  return { plan: prep.plan, memory: prep.memory, telemetry, nonFinite, tailFindings, taps: metrics, spectra,
    ...(measureTones ? { monoTones: monoTonesOut } : {}) }
}

function pluginDeterminism(entry: unknown): "deterministic" | "nondeterministic" | "unknown" {
  if (typeof entry !== "object" || entry === null) return "unknown"
  const record = entry as Record<string, unknown>
  const features = Array.isArray(record.features)
    ? record.features.filter((f): f is string => typeof f === "string")
    : []
  if (record.nondeterministic === true || record.deterministic === false ||
      features.some((f) => /nondeterministic/i.test(f)))
    return "nondeterministic"
  if (record.deterministic === true || record.bitExact === true ||
      features.some((f) => /^(deterministic|bit[-_ ]?exact)$/i.test(f.trim())))
    return "deterministic"
  return "unknown"
}

export function assertMultiPassPluginsDeterministic(
  graph: CompiledGraph,
  plugins: PluginRuntimeOptions | undefined,
): void {
  for (const node of graph.nodes) for (const gd of node.inserts) {
    if (gd.type !== "plugin") continue
    const entry = plugins?.inventory?.plugins.find((p) => p.id === gd.plugin)
    const status = pluginDeterminism(entry)
    if (status === "deterministic") continue
    const reason = status === "nondeterministic"
      ? "is marked nondeterministic"
      : "is not positively established deterministic"
    throw Object.assign(
      new Error(
        `multi-pass render rejected: live plugin ${gd.plugin ?? "?"} (device ${gd.id}) ${reason}; ` +
        `freeze the track first to render frozen audio, or use a single-pass render`,
      ),
      { code: "NONDETERMINISTIC_MULTIPASS" },
    )
  }
}

/** Preflight for any operation that renders the live graph more than once.
 *  Only live chain inserts are checked: detached frozen dependencies stay allowed. */
export function assertMultiPassDeterministic(score: Score, options: BounceOptions = {}): void {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const pluginOpts = options.plugins ? { ...options.plugins, sampleRate } : undefined
  assertMultiPassPluginsDeterministic(compileGraph(score, pluginOpts), pluginOpts)
}

/** Opt-in post-tail verification (item 105): renders with verifyTails and returns findings. */
export async function verifyRenderTails(score: Score, options: BounceOptions = {}): Promise<TailFinding[]> {
  return (await bounceDetailed(score, { ...options, verifyTails: true })).tailFindings
}

/** Whole-signal per-tap helper for consumers that cannot stream (timbre
 *  fingerprint): renders one tap per pass and drops its channels after the
 *  callback. Multi-pass requires deterministic live plugins. */
export async function analyzeEachTap(
  score: Score,
  options: BounceOptions = {},
  taps: string[] = [],
  consumer: (tap: string, channels: [Float32Array, Float32Array], plan: BouncePlan) => void | Promise<void> = () => {},
): Promise<BouncePlan> {
  const base = bouncePlan(score, options)
  const pluginOpts = { ...options.plugins, sampleRate: base.sampleRate }
  const graph = compileGraph(score, pluginOpts, options.irAssets)
  const distinctTaps = new Set(taps)
  if (distinctTaps.size > 1) assertMultiPassPluginsDeterministic(graph, pluginOpts)
  let plan = base
  for (const id of distinctTaps) {
    const rendered = await bounceDetailed(score, { ...options, tap: id })
    plan = rendered.plan
    await consumer(id, rendered.channels, rendered.plan)
  }
  return plan
}
