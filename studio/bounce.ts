// studio/bounce.ts — full native-Bun stock multitrack graph offline bounce.
// Score → compileGraph order → createDevice DSP, rendered in 256-frame blocks
// with device state kept across blocks. The render always starts at frame 0 so
// taps and sub-range outputs carry history; the output window is
// [fromFrame, untilFrame). No files, no playback: returns a planar Float32 pair.
import { createScoreDevice, type Device, type DeviceContext, type DeviceEvent } from "./devices.ts"
import { compileGraph, describe, deviceDescriptor, deviceKind, validateMix, type CompiledGraph, type GraphEdge, type GraphNode, type ParamSpec } from "./mixer.ts"
import { requirePluginEntry, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import type { PluginDevice } from "./plugins/client.ts"
import { expandScore, tickToFrame, type ExpandedNote } from "./score.ts"
import type { Score, Track } from "./types.ts"
import { StemCache, stemKeys } from "./cache.ts"

export const BLOCK_FRAMES = 256
const DEFAULT_SAMPLE_RATE = 48000
const MAX_SECONDS = 600 // ponytail: fixed wall bound on the render window
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024 // stereo float32 budget; checked before bounce() allocates
const YIELD_BLOCKS = 64 // yield to the host event loop every 64 blocks (~0.34 s of audio at 48 kHz)

const db = (d: number): number => 10 ** (d / 20)
const msToFrames = (ms: number, sr: number): number => Math.max(0, Math.round((ms * sr) / 1000))

type Lane = NonNullable<Score["automation"]>[number]

export interface BounceOptions {
  sampleRate?: number // integer 1..384000; default 48000
  fromFrame?: number // output window start; the render still starts at 0 (history)
  untilFrame?: number // output window end, exclusive; default last note end + tails
  tap?: string // node id to capture; default "master"
  signal?: AbortSignal
  cache?: StemCache
  samples?: Map<string, [Float32Array, Float32Array]> // sampler PCM by track id, then device id
  plugins?: PluginRuntimeOptions // inventory/host/objects for plugin devices (from host)
}

function checkPlugins(score: Score, plugins?: PluginRuntimeOptions): void {
  for (const d of score.devices ?? []) {
    if (d.type !== "plugin") continue
    requirePluginEntry(d.id, d.plugin ?? "", plugins?.inventory)
  }
}

// ---- pure plan (unit-tested without rendering) ----------------------------

/** Default instrument for a note track: kick → drum, everything else → synth.
 * The id decides; the name must not (Jobs caches instruments by id). */
export function defaultInstrument(id: string): "stock.drum" | "stock.synth" {
  return /kick/i.test(id) ? "stock.drum" : "stock.synth"
}

/** Note → frames. Start and end convert separately; duration is the difference. */
export function noteFrames(
  note: Pick<ExpandedNote, "at" | "duration">,
  bpm: number,
  sampleRate: number,
): { startFrame: number; durationFrames: number } {
  const startFrame = tickToFrame(note.at, bpm, sampleRate)
  return { startFrame, durationFrames: tickToFrame(note.at + note.duration, bpm, sampleRate) - startFrame }
}

export interface PlanTrack {
  id: string
  name: string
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
  const pluginOpts = options.plugins ? { ...options.plugins, sampleRate } : undefined
  const errors = validateMix(score, pluginOpts)
  if (errors.length) throw new Error(errors.join("; "))
  checkPlugins(score, pluginOpts)
  const graph = compileGraph(score, pluginOpts)
  const tap = options.tap ?? "master"
  if (!graph.nodes.some((n) => n.id === tap)) throw new Error(`tap: missing node ${tap}`)
  const nodeById = new Map(graph.nodes.map((n): [string, GraphNode] => [n.id, n]))
  const trackById = new Map(score.tracks.map((t): [string, Track] => [t.id, t]))

  let scoreEnd = 0
  const tracks: PlanTrack[] = []
  const implicitTail = new Map<string, number>()
  for (const et of expanded) {
    const node = nodeById.get(et.id)!
    for (const n of et.notes) scoreEnd = Math.max(scoreEnd, tickToFrame(n.at + n.duration, score.bpm, sampleRate))
    const track = trackById.get(et.id)!
    const chainInst = chainInstrument(track, score, pluginOpts)
    const instrument = chainInst ?? (et.notes.length ? defaultInstrument(et.id) : null)
    if (chainInst === null && instrument !== null) implicitTail.set(et.id, instrument === "stock.drum" ? 240 : 300)
    tracks.push({ id: et.id, name: track.name, instrument, noteCount: et.notes.length, silent: node.silent, live: node.live })
  }

  // Serial path tails: a tail cascades through downstream nodes (a synth release
  // feeding a return reverb), so path tails sum along non-sidechain output/send
  // paths instead of maxing individual tails. compileGraph rejects cycles, so
  // this memoised recursion terminates. Dead paths are skipped: a node's tail
  // only reaches the output when the node is live.
  const outEdges = new Map<string, GraphEdge[]>()
  for (const e of graph.edges)
    if (e.via !== "sidechain") {
      const a = outEdges.get(e.from)
      if (a) a.push(e)
      else outEdges.set(e.from, [e])
    }
  const afterTail = new Map<string, number>()
  const tailThrough = (id: string): number => {
    const memo = afterTail.get(id)
    if (memo !== undefined) return memo
    const n = nodeById.get(id)!
    let best = 0
    for (const e of outEdges.get(id) ?? [])
      if (e.active) best = Math.max(best, tailThrough(e.to))
    const total = n.tailMs + (implicitTail.get(id) ?? 0) + best
    afterTail.set(id, total)
    return total
  }
  let tailMs = 0
  for (const n of graph.nodes) if (n.live) tailMs = Math.max(tailMs, tailThrough(n.id))
  const tailFrames = msToFrames(tailMs, sampleRate)

  // Flush latency internally so all exported taps have the same time origin.
  const latencyFrames = msToFrames(nodeById.get(tap)!.pathMs, sampleRate)

  const fromFrame = options.fromFrame ?? 0
  const untilFrame = options.untilFrame ?? scoreEnd + tailFrames
  if (!Number.isInteger(fromFrame) || fromFrame < 0)
    throw new RangeError(`fromFrame must be a non-negative integer, got ${String(fromFrame)}`)
  if (!Number.isInteger(untilFrame) || untilFrame < 0)
    throw new RangeError(`untilFrame must be a non-negative integer, got ${String(untilFrame)}`)
  if (fromFrame > untilFrame) throw new RangeError(`fromFrame ${fromFrame} exceeds untilFrame ${untilFrame}`)
  if (untilFrame > MAX_SECONDS * sampleRate)
    throw new RangeError(`untilFrame ${untilFrame} exceeds the ${MAX_SECONDS}s bound`)
  const frames = untilFrame - fromFrame
  if (frames * 8 > MAX_OUTPUT_BYTES)
    throw new RangeError(`output ${frames} frames exceeds the ${MAX_OUTPUT_BYTES / 1024 / 1024} MB stereo budget`)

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
}
interface SidechainState {
  keyNode: string
  tap: "postInsert" | "postFader"
  active: boolean
  delay: StereoDelay | null
}
interface PipelineEntry {
  dev: Device
  isSource: boolean // consumes note events
  detOnly: boolean // renders into the detector buffer, not the audible one
  detectorEffect?: Device
  lanes: LaneState[]
  sidechain?: SidechainState
}
interface ScheduledNote {
  start: number
  dur: number
  pitch: number
  velocity: number
}
interface NodeState {
  inEdges: GraphEdge[]
  edgeDelays: Map<GraphEdge, StereoDelay>
  pipeline: PipelineEntry[]
  detSrc: boolean // exposes detL/detR as its sidechain key signal
  notes: ScheduledNote[]
  notePtr: number
  sample: [Float32Array, Float32Array] | undefined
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

/** Lane value at a frame. undefined = the patch holds (before the first point). */
function evalLane(ls: LaneState, frame: number): number | undefined {
  const { lane, frames } = ls
  const pts = lane.points
  if (pts.length === 0) return undefined
  if (frame < frames[0]) return undefined
  if (frame >= frames[frames.length - 1]) return pts[pts.length - 1].value // hold last
  for (let k = 0; k + 1 < frames.length; k++) {
    if (frame < frames[k + 1]) {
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
  }
  return pts[pts.length - 1].value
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

/** Notes starting in this block, emitted once; devices keep the voices alive. */
function collectEvents(st: NodeState, blockStart: number, n: number): DeviceEvent[] {
  const events: DeviceEvent[] = []
  while (st.notePtr < st.notes.length && st.notes[st.notePtr].start < blockStart + n) {
    const note = st.notes[st.notePtr++]
    if (note.start >= blockStart)
      events.push({ offset: note.start - blockStart, pitch: note.pitch, velocity: note.velocity, durationFrames: note.dur })
  }
  return events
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

function disposeDevice(dev: Device | undefined): void {
  try { dev?.dispose?.() } catch { /* best-effort cleanup */ }
}

function buildStates(
  graph: CompiledGraph,
  score: Score,
  sr: number,
  bpm: number,
  samples?: Map<string, [Float32Array, Float32Array]>,
  plugins?: PluginRuntimeOptions,
): Map<string, NodeState> {
  const notesByTrack = new Map(expandScore(score).map((et): [string, ExpandedNote[]] => [et.id, et.notes]))
  const sideByNode = new Map<string, GraphEdge[]>()
  for (const e of graph.edges)
    if (e.via === "sidechain") {
      const a = sideByNode.get(e.to)
      if (a) a.push(e)
      else sideByNode.set(e.to, [e])
    }

  const states = new Map<string, NodeState>()
  try {
  for (const node of graph.nodes) {
    // A node's own clips must arrive at the same time as latent inputs from
    // upstream sends/returns; delay them by the upstream path latency instead
    // of shifting only the emitted tap.
    const sourceDelay = msToFrames(Math.max(0, node.pathMs - node.latencyMs), sr)
    const notes: ScheduledNote[] = (notesByTrack.get(node.id) ?? []).map((n): ScheduledNote => {
      const { startFrame, durationFrames } = noteFrames(n, bpm, sr)
      return { start: startFrame + sourceDelay, dur: durationFrames, pitch: n.pitch, velocity: n.velocity }
    })
    const hasNotes = notes.length > 0
    const chainInst = node.inserts.find((gd) => deviceKind(gd, plugins) === "instrument")
    // A soloed-out track still feeds its sidechain key: its local notes render
    // into a detector-only buffer instead of the audible one. Without a key
    // consumer the notes are dropped entirely.
    const feedsKey = graph.edges.some((e) => e.via === "sidechain" && e.from === node.id && e.active)
    const runsSource = hasNotes && (!node.silent || feedsKey)
    const detSrc = hasNotes && node.silent && feedsKey
    const pipeline: PipelineEntry[] = []
    // Note tracks without a chain instrument get the default instrument as source.
    if (runsSource && chainInst === undefined) {
      pipeline.push({ dev: createScoreDevice({ id: node.id, type: defaultInstrument(node.id), params: {} }, sr, plugins), isSource: true, detOnly: detSrc, lanes: [] })
    }
    const sideEdges = sideByNode.get(node.id) ?? []
    const gdIds: string[] = []
    for (const gd of node.inserts) {
      gdIds.push(gd.id)
      const dev = createScoreDevice(gd, sr, plugins)
      try {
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
          if (p === undefined) throw new Error(`automation ${lane.id}: unknown parameter ${lane.parameter} on ${gd.type}`)
          return { lane, spec: p, frames: lane.points.map((pt) => tickToFrame(pt.tick, bpm, sr)) }
        })
        let sidechain: SidechainState | undefined
        if (gd.key !== undefined) {
          const e = sideEdges.find((x) => x.device === gd.id)
          const delayFrames = e !== undefined ? msToFrames(e.alignmentMs, sr) : 0
          sidechain = {
            keyNode: gd.key.track,
            tap: gd.key.tap,
            active: e?.active ?? false,
            delay: e !== undefined && delayFrames > 0 ? new StereoDelay(delayFrames) : null,
          }
        }
        const isSrc = hasNotes && gd === chainInst && runsSource
        let detectorEffect: Device | undefined
        if (detSrc && kind === "effect") {
          detectorEffect = createScoreDevice(gd, sr, plugins)
        }
        pipeline.push({
          dev,
          isSource: isSrc,
          detOnly: isSrc && node.silent,
          detectorEffect,
          lanes,
          sidechain,
        })
      } catch (e) {
        disposeDevice(dev)
        throw e
      }
    }

    const inEdges = graph.edges.filter((e) => e.to === node.id && e.via !== "sidechain")
    const edgeDelays = new Map<GraphEdge, StereoDelay>()
    for (const e of inEdges) {
      const d = msToFrames(e.alignmentMs, sr)
      if (d > 0) edgeDelays.set(e, new StereoDelay(d))
    }
    const [pl, pr] = panGains(node.pan)
    const fader = db(node.gainDb)
    states.set(node.id, {
      inEdges,
      edgeDelays,
      pipeline,
      detSrc,
      notes,
      notePtr: 0,
      sample: resolveSample(node.id, gdIds, samples),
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
  } catch (e) {
    for (const st of states.values()) for (const pe of st.pipeline) {
      disposeDevice(pe.dev)
      disposeDevice(pe.detectorEffect)
    }
    throw e
  }
  return states
}

export async function bounce(score: Score, options: BounceOptions = {}): Promise<[Float32Array, Float32Array]> {
  options.signal?.throwIfAborted()
  const plan = bouncePlan(score, options)
  const sr = plan.sampleRate
  const bpm = score.bpm
  const pluginOpts = options.plugins ? { ...options.plugins, sampleRate: sr } : undefined
  const graph = compileGraph(score, pluginOpts)
  const states = buildStates(graph, score, sr, bpm, options.samples, pluginOpts)
  const outL = new Float32Array(plan.frames)
  const outR = new Float32Array(plan.frames)
  const yieldToHost = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  const first = plan.fromFrame + plan.latencyFrames
  const end = plan.untilFrame + plan.latencyFrames
  const cache = options.cache
  const keys = cache ? stemKeys(score, graph, sr, end) : new Map<string, string>()
  const hits = new Map<string, [Float32Array, Float32Array]>()
  const pending = new Map<string, [Float32Array, Float32Array]>()
  let budget = cache?.budget ?? 0
  for (const [id, key] of keys) {
    const hit = cache!.get(key)
    if (hit) hits.set(id, hit)
    else if (end * 8 <= budget) {
      pending.set(id, [new Float32Array(end), new Float32Array(end)])
      budget -= end * 8
    }
  }
  try {
  for (let blockStart = 0, bi = 0; blockStart < end; blockStart += BLOCK_FRAMES, bi++) {
    options.signal?.throwIfAborted()
    if (bi > 0 && bi % YIELD_BLOCKS === 0) await yieldToHost()
    const n = Math.min(BLOCK_FRAMES, end - blockStart)
    for (const id of graph.order) {
      const st = states.get(id)!
      const L = st.bufL.subarray(0, n)
      const R = st.bufR.subarray(0, n)
      const cached = hits.get(id)
      if (cached) {
        L.set(cached[0].subarray(blockStart, blockStart + n))
        R.set(cached[1].subarray(blockStart, blockStart + n))
      } else {
      L.fill(0)
      R.fill(0)
      // Per-node summing: every active input edge, alignment-delayed and gained.
      for (const e of st.inEdges) {
        if (!e.active) continue
        const src = states.get(e.from)!
        const srcL = e.tap === "postInsert" ? src.bufL : src.postL
        const srcR = e.tap === "postInsert" ? src.bufR : src.postR
        const gain = e.gainDb !== undefined ? db(e.gainDb) : 1
        const delay = st.edgeDelays.get(e)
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
      if (st.detSrc) {
        st.detL.set(L)
        st.detR.set(R)
      }
      // Automation is evaluated every 16 frames for continuous curves so
      // ramps resolve inside one 256-frame render block.
      const hasLanes = st.pipeline.some((pe) => pe.lanes.length > 0)
      const chunkSize = hasLanes ? 16 : n
      for (let off = 0; off < n; off += chunkSize) {
        const cn = Math.min(chunkSize, n - off)
        const chunkStart = blockStart + off
        for (const pe of st.pipeline) {
          for (const ls of pe.lanes) {
            const v = evalLane(ls, chunkStart)
            if (v !== undefined) {
              const mapped = mapLaneValue(ls, v)
              pe.dev.setParam(ls.lane.parameter, mapped)
              pe.detectorEffect?.setParam(ls.lane.parameter, mapped)
            }
          }
          const ctx: DeviceContext = { bpm, sample: st.sample }
          if (pe.isSource) ctx.events = collectEvents(st, chunkStart, cn)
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
                for (let i = 0; i < cn; i++) {
                  st.scL[i] = key.detL[off + i]! * (sc.tap === "postFader" ? key.faderL : 1)
                  st.scR[i] = key.detR[off + i]! * (sc.tap === "postFader" ? key.faderR : 1)
                }
                kL = st.scL
                kR = st.scR
              } else {
                const srcL = sc.tap === "postInsert" ? key.bufL : key.postL
                const srcR = sc.tap === "postInsert" ? key.bufR : key.postR
                kL = srcL.subarray(off, off + cn)
                kR = srcR.subarray(off, off + cn)
              }
              if (sc.delay !== null) {
                for (let i = 0; i < cn; i++) {
                  sc.delay.push(kL[i]!, kR[i]!)
                  st.scL[i] = sc.delay.outL
                  st.scR[i] = sc.delay.outR
                }
                ctx.sidechain = [st.scL.subarray(0, cn), st.scR.subarray(0, cn)]
              } else if (local) {
                ctx.sidechain = [st.scL.subarray(0, cn), st.scR.subarray(0, cn)]
              } else ctx.sidechain = [kL, kR]
            }
          }
          const detector = pe.detOnly ? pe.dev : pe.detectorEffect
          detector?.process(st.detL.subarray(off, off + cn), st.detR.subarray(off, off + cn), ctx)
          if (!pe.detOnly) pe.dev.process(L.subarray(off, off + cn), R.subarray(off, off + cn), ctx)
        }
      }
      const target = pending.get(id)
      if (target) {
        target[0].set(L, blockStart)
        target[1].set(R, blockStart)
      }
      }
      for (let i = 0; i < n; i++) {
        st.postL[i] = L[i] * st.faderL
        st.postR[i] = R[i] * st.faderR
      }
      if (id === plan.tap) {
        const lo = Math.max(blockStart, first)
        const hi = Math.min(blockStart + n, end)
        for (let i = lo; i < hi; i++) {
          const o = i - first
          outL[o] = st.postL[i - blockStart]
          outR[o] = st.postR[i - blockStart]
        }
      }
    }
  }
  for (const [id, pair] of pending) cache!.put(keys.get(id)!, pair)
  return [outL, outR]
  } finally {
    for (const st of states.values()) for (const pe of st.pipeline) {
      disposeDevice(pe.dev)
      disposeDevice(pe.detectorEffect)
    }
  }
}
