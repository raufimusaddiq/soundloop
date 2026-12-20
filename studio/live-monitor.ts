// studio/live-monitor.ts — real-time block-by-block live monitor renderer.
//
// Renders a stock/DSL score ahead of playback in deterministic 256-frame blocks
// (the same graph pass bounce.ts runs offline, resumable via openLiveRender)
// and feeds the blocks to a sink — the native monitor daemon's streaming PCM
// ring — instead of bouncing the whole window first. Live parameter tweaks
// (setParam) land on the very next rendered block: stock/DSL devices smooth
// them internally (P0 Smoother), so a tweak is audible within ~one block
// (~5.3 ms at 48 kHz) with zero full re-render.
//
// Fallbacks to the pre-rendered hotSwapRevision path:
// - "plugins": any plugin device in a live chain (out-of-process worker).
// - "overrun": the sink starved more than maxUnderruns times (the graph cannot
//   keep up in real time on this machine).
//
// Frame space: song frames (bounce window space). The tap window starts at
// `firstFrame` (= fromFrame + master latency); blocks before it are history
// the render carries, never delivered. seek/setLoop clamp into that window.
import { BLOCK_FRAMES, openLiveRender, type BounceOptions, type BouncePlan, type LiveRender, type TapBlockConsumer } from "./bounce.ts"
import type { Score } from "./types.ts"

export type LiveFallback = "plugins" | "overrun"

export interface LiveSink {
  /** Frames the sink can accept right now (0 when its ring is full). */
  free(): number
  /** Accept one interleaved float32 block (2 × delivered frames long). */
  push(pcm: Float32Array): Promise<void>
  /** Underruns seen since the last call; the engine counts what it gets. */
  underruns?(): number
}

export interface LiveMonitorOptions extends BounceOptions {
  /** Blocks buffered ahead of the playhead (default 8, clamped 4..16). With a
   *  sink this is also the ring capacity in frames (lookaheadBlocks × 256). */
  lookaheadBlocks?: number
  /** Sink underruns tolerated before the engine declares an overrun. */
  maxUnderruns?: number
  /** Where delivered blocks go while playing (daemon stream, test collector).
   *  Omitted: blocks are delivered to onBlock observers only. */
  sink?: LiveSink
}

interface PendingBlock { frame: number; l: Float32Array; r: Float32Array }

/** A plugin device in a live chain is out-of-process: the engine stays dormant
 *  and the caller keeps the pre-rendered hot-swap path. */
function hasLivePlugins(score: Score): boolean {
  const liveIds = new Set<string>()
  for (const c of score.chains ?? []) for (const id of c.order) liveIds.add(id)
  return (score.devices ?? []).some((d) => d.type === "plugin" && liveIds.has(d.id))
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class LiveMonitorEngine {
  private handle: LiveRender | null
  private readonly sink: LiveSink | undefined
  private readonly lookahead: number
  private readonly maxUnderruns: number
  /** Song frame of the first delivered sample (tap window start). */
  readonly firstFrame: number
  private readonly frames: number
  /** Public mutable state (the class owns the writes): play flag, delivery
   *  counter, full re-render count, loop-wrap count, sink underrun count. */
  playing = false
  renderedBlocks = 0
  rerenders = 0
  loops = 0
  underruns = 0
  private endedFlag = false
  private dead = false
  /** Window frame (0-based in the tap window) of the next delivered sample. */
  private w = 0
  private loopOn = false
  private loopStartW = 0
  private loopEndW = 0
  /** Window frames before this are discarded (seek / loop-wrap history). */
  private skipTo: number | null = null
  /** Set by stop()/play-after-end: the next step resets the render to here. */
  private restartAt: number | null = null
  /** Bumped by every resetTo: a step whose next() was reset underneath it
   *  (seek/wrap) continues on the fresh generator instead of wrapping. */
  private renders = 0
  private pending: PendingBlock | null = null
  private readonly observers: ((songFrame: number, l: Float32Array, r: Float32Array) => void)[] = []
  private fallbackReason: LiveFallback | null

  private constructor(handle: LiveRender | null, opts: LiveMonitorOptions, lookahead: number) {
    this.handle = handle
    this.sink = opts.sink
    this.lookahead = lookahead
    this.maxUnderruns = Math.max(1, Math.round(opts.maxUnderruns ?? 4))
    this.firstFrame = handle?.firstFrame ?? 0
    this.frames = handle?.plan.frames ?? 0
    this.fallbackReason = handle ? null : "plugins"
  }

  static open(score: Score, opts: LiveMonitorOptions = {}): LiveMonitorEngine {
    const lookahead = Math.min(16, Math.max(4, Math.round(opts.lookaheadBlocks ?? 8)))
    if (hasLivePlugins(score)) return new LiveMonitorEngine(null, opts, lookahead)
    let engine!: LiveMonitorEngine
    const consumer: TapBlockConsumer = (_tap, channels, offset) => { engine.deliver(offset, channels) }
    const handle = openLiveRender(score, opts, consumer)
    engine = new LiveMonitorEngine(handle, opts, lookahead)
    return engine
  }

  // ---- state ----------------------------------------------------------------

  /** False when the graph fell back (plugins): the caller keeps the
   *  pre-rendered hotSwapRevision path. */
  get live(): boolean { return this.handle !== null }
  get fallback(): LiveFallback | null { return this.fallbackReason }
  /** True once linear playback drained the window (no loop set). */
  get ended(): boolean { return this.endedFlag }
  /** Song frame of the next delivered sample. */
  get frame(): number { return this.firstFrame + this.w }
  /** Window plan (null when dormant). */
  get plan(): BouncePlan | null { return this.handle?.plan ?? null }
  get lookaheadBlocks(): number { return this.lookahead }
  /** Sink ring capacity in frames (lookaheadBlocks × 256). */
  get lookaheadFrames(): number { return this.lookahead * BLOCK_FRAMES }

  // ---- live control ----------------------------------------------------------

  /** Register a delivered-block observer (song frame + copied channels). */
  onBlock(cb: (songFrame: number, l: Float32Array, r: Float32Array) => void): void { this.observers.push(cb) }

  /** Live parameter tweak: stored for the next (re)build and applied to the
   *  live device immediately when it exists. Stock/DSL devices smooth it
   *  internally, so it is audible on the very next rendered block. False when
   *  the engine is dormant or the device is unknown after the first build. */
  setParam(nodeId: string, deviceId: string, param: string, value: number): boolean {
    return this.handle?.setParam(nodeId, deviceId, param, value) ?? false
  }

  /** Loop region in song frames (end exclusive). Clamped into the tap window;
   *  an empty clamped region disables looping. The playhead wraps there on the
   *  next step (history re-render, counted in rerenders/loops). */
  setLoop(startFrame: number, endFrame: number): void {
    if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || endFrame <= startFrame)
      throw new RangeError(`loop must be integers with end > start, got ${startFrame}..${endFrame}`)
    const s = Math.max(startFrame, this.firstFrame)
    const e = Math.min(endFrame, this.firstFrame + this.frames)
    this.loopOn = s < e
    this.loopStartW = s - this.firstFrame
    this.loopEndW = e - this.firstFrame
    // A pending restart (stop) follows the new region.
    if (this.restartAt !== null) this.restartAt = this.loopOn ? this.loopStartW : 0
  }

  clearLoop(): void { this.loopOn = false }

  /** Seek to a song frame (clamped into the tap window): the renderer restarts
   *  from frame 0 carrying device history, discards everything before the seek
   *  point, and playback resumes there. Deterministic: the output at and after
   *  the seek point equals an unbroken render's. */
  async seek(frame: number): Promise<void> {
    if (!this.handle) return
    if (!Number.isFinite(frame)) throw new RangeError(`seek frame must be finite, got ${frame}`)
    const target = Math.min(Math.max(frame, this.firstFrame), this.firstFrame + this.frames)
    this.restartAt = null // an explicit seek wins over a pending stop restart
    await this.resetTo(target - this.firstFrame)
  }

  play(): boolean {
    if (!this.handle || this.playing) return false
    if (this.endedFlag) { this.endedFlag = false; this.restartAt = this.loopOn ? this.loopStartW : 0 }
    this.playing = true
    return true
  }

  pause(): boolean {
    if (!this.playing) return false
    this.playing = false
    return true
  }

  resume(): boolean { return this.play() }

  /** Stop: playhead back to the loop start (or 0); the next play re-renders
   *  history to there. */
  stop(): void {
    if (!this.handle) return
    this.playing = false
    this.pending = null
    this.endedFlag = false
    this.restartAt = this.loopOn ? this.loopStartW : 0
  }

  // ---- rendering -------------------------------------------------------------

  /** Drive the render to the end of the window (linear; sink gating ignored —
   *  the deterministic parity/analysis path). Delivers every block to the
   *  onBlock observers. */
  async renderAll(): Promise<void> {
    if (!this.handle) return
    this.playing = true
    this.endedFlag = false
    while (await this.step(false)) { /* to the window end */ }
  }

  /** One unit of progress while playing:
   *  - sink full: wait briefly for the device to drain (true);
   *  - otherwise render the next block (re-rendering history after a seek /
   *    loop wrap) and push one delivered block to the sink.
   *  False when playback ended (window drained without a loop), stopped, or
   *  the engine is dormant. `gate` false ignores sink backpressure (renderAll). */
  async step(gate = true): Promise<boolean> {
    if (!this.playing || this.dead || !this.handle) return false
    this.noteUnderruns()
    if (this.restartAt !== null) {
      const t = this.restartAt
      this.restartAt = null
      await this.resetTo(t)
    } else if (this.loopOn && this.w >= this.loopEndW && !this.pending) {
      await this.resetTo(this.loopStartW)
      this.loops++
    }
    if (gate && this.sink && this.sink.free() < BLOCK_FRAMES) { await sleep(2); return true }
    if (!this.pending) {
      // Render until a block is delivered: blocks before the tap window's first
      // frame (latency history) deliver nothing, and a wrap re-renders history.
      for (;;) {
        const gen = this.renders
        const more = await this.handle.next()
        if (more) this.renderedBlocks++
        if (this.pending) {
          if (this.renders === gen) break // fresh delivery: push it
          this.pending = null // stale: a reset (seek/wrap) landed underneath this block
        }
        if (more) continue
        if (this.renders !== gen) continue // reset during this block: the fresh generator is active
        if (this.loopOn) { await this.resetTo(this.loopStartW); this.loops++; continue }
        this.endedFlag = true
        return false
      }
    }
    const block = this.pending!
    this.pending = null
    this.w = block.frame
    if (this.sink) {
      const pcm = new Float32Array(block.l.length * 2)
      for (let i = 0; i < block.l.length; i++) { pcm[2 * i] = block.l[i]!; pcm[2 * i + 1] = block.r[i]! }
      await this.sink.push(pcm)
    }
    this.w += block.l.length
    for (const cb of this.observers) cb(this.firstFrame + block.frame, block.l, block.r)
    return true
  }

  dispose(): void {
    if (this.dead) return
    this.dead = true
    this.playing = false
    this.pending = null
    this.handle?.dispose()
    this.observers.length = 0
  }

  // ---- internals -------------------------------------------------------------

  /** Rewind the render to `target` (window frames), discarding deliveries
   *  before it. One rerender. */
  private async resetTo(target: number): Promise<void> {
    this.pending = null
    this.skipTo = target
    this.w = target
    await this.handle!.reset()
    this.rerenders++
    this.renders++
  }

  private deliver(offset: number, channels: [Float32Array, Float32Array]): void {
    // Trim to [skipTo, loopEndW) so non-256-aligned seeks/loops are
    // sample-accurate (minor #1): a block straddling the boundary delivers
    // only its in-range tail/head instead of the full 256 frames.
    let lo = offset
    let hi = offset + channels[0].length
    if (this.skipTo !== null) {
      if (hi <= this.skipTo) return // history block: discard
      lo = Math.max(lo, this.skipTo)
      this.skipTo = null
    }
    if (this.loopOn) hi = Math.min(hi, this.loopEndW)
    if (lo >= hi) return
    const a = lo - offset, b = hi - offset
    this.pending = { frame: lo, l: channels[0].slice(a, b), r: channels[1].slice(a, b) }
  }

  private noteUnderruns(): void {
    const u = this.sink?.underruns?.() ?? 0 // always consume the delta ...
    // ... but a dry ring during a history re-render (seek/wrap) is a seek
    // artifact, not a real-time overrun.
    if (u > 0 && this.skipTo === null) {
      this.underruns += u
      if (this.fallbackReason === null && this.underruns > this.maxUnderruns) this.fallbackReason = "overrun"
    }
  }
}