/** Real-time transport state machine for the Bun host (PLAN.md §runtime).
 *
 * Owns playhead, loop and revision scheduling; queues coalesced commands for
 * the native audio worker and drains them as a bounded batch. `Transport` is
 * pure state: the host clock calls advance(); no audio, I/O, timers or playback.
 * `NativeTransport` (bottom of file) drives the miniaudio daemon from it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MonitorDaemon, type DaemonOptions, type DaemonStatus } from "./audio/monitor.ts"
import { recoverable } from "./errors.ts"
import { LiveMonitorEngine, type LiveFallback, type LiveMonitorOptions, type LiveSink } from "./live-monitor.ts"
import { barAtTick, barStartTick, meterSegments, scoreFrameToTick, scoreTickToFrame, timingKey, type TimingLike } from "./score.ts"
import type { Score } from "./types.ts"

export const TICKS_PER_BAR = 3840 // 960 ticks/quarter × 4/4 (PLAN.md §1); the default when no meterMap is given

export type TransportState = "stopped" | "playing" | "paused"
export interface LoopRegion { start: number; end: number }

export type WorkerCommand =
  | { op: "play"; tick: number }
  | { op: "pause" }
  | { op: "stop" }
  | { op: "seek"; tick: number }
  | { op: "loop"; region: LoopRegion | null }
  | { op: "revision"; revision: string }

export interface TransportStatus {
  state: TransportState
  playheadTick: number
  revision: string | null // applied head
  pendingRevision: string | null // scheduled, not yet emitted
  loop: LoopRegion | null
  durationTicks: number | null
  loops: number // completed loop iterations
  sampleRate: number
  bufferSize: number
  underruns: number
  pendingCommands: number
}

export interface TransportOptions {
  sampleRate?: number
  bufferSize?: number
  /** Score meterMap: revision swaps flush on real bar boundaries (default 4/4). */
  meterMap?: TimingLike["meterMap"]
}

const int = (name: string, v: number): void => {
  if (!Number.isInteger(v) || v < 0) throw new RangeError(`${name} must be a non-negative integer, got ${v}`)
}

export class Transport {
  private state: TransportState = "stopped"
  private playhead = 0
  private revision: string | null = null
  private scheduledRevision: string | null = null
  private loop: LoopRegion | null = null
  private durationTicks: number | null = null
  private loops = 0
  private underruns = 0
  private readonly sampleRate: number
  private readonly bufferSize: number
  private readonly meter: Pick<TimingLike, "meterMap">
  /** Bounded by op cardinality: one latest command per op, ordered by recency. */
  private readonly pending = new Map<string, WorkerCommand>()

  constructor(opts: TransportOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 48000
    this.bufferSize = opts.bufferSize ?? 512
    this.meter = { meterMap: opts.meterMap }
    meterSegments(this.meter) // fail at construction (METER_NOT_ON_BAR_LINE), not on the first bar crossing
  }

  /** 1-based bar holding a tick under the meterMap (4/4 without one). */
  private barOf(tick: number): number {
    return this.meter.meterMap?.length ? barAtTick(Math.floor(tick), this.meter) : 1 + Math.floor(tick / TICKS_PER_BAR)
  }

  /** Start or resume. False when already playing. Playhead at the end restarts at 0. */
  play(): boolean {
    if (this.state === "playing") return false
    if (this.durationTicks !== null && this.playhead >= this.durationTicks) this.playhead = 0
    this.state = "playing"
    this.queue({ op: "play", tick: this.playhead })
    return true
  }

  pause(): boolean {
    if (this.state !== "playing") return false
    this.state = "paused"
    this.queue({ op: "pause" })
    return true
  }

  stop(): void {
    this.state = "stopped"
    this.playhead = this.loop ? this.loop.start : 0
    this.queue({ op: "stop" })
    this.flushRevision()
  }

  seek(tick: number): void {
    int("seek tick", tick)
    if (this.durationTicks !== null && tick > this.durationTicks)
      throw new RangeError(`seek tick ${tick} exceeds duration ${this.durationTicks}`)
    this.playhead = tick
    this.queue({ op: "seek", tick })
  }

  /** Loop region; end exclusive. An outside playhead snaps to the region start. */
  setLoop(start: number, end: number): void {
    int("loop start", start)
    int("loop end", end)
    if (end <= start) throw new RangeError(`loop end ${end} must be after start ${start}`)
    this.loop = { start, end }
    this.queue({ op: "loop", region: this.loop })
    if (this.state !== "stopped" && (this.playhead < start || this.playhead >= end)) {
      this.playhead = start
      this.queue({ op: "seek", tick: start })
    }
  }

  clearLoop(): void {
    this.loop = null
    this.queue({ op: "loop", region: null })
  }

  setDuration(ticks: number | null): void {
    if (ticks !== null) int("duration", ticks)
    this.durationTicks = ticks
  }

  /** New head revision. Immediate unless playing, then held until the next bar boundary. */
  setRevision(revision: string): void {
    if (this.state === "playing") this.scheduledRevision = revision
    else this.applyRevision(revision)
  }

  /** Advance the playhead from the host clock: loop wrap, end stop, boundary revision flush. */
  advance(ticks: number): void {
    if (!Number.isFinite(ticks) || ticks < 0) throw new RangeError(`advance ticks must be >= 0, got ${ticks}`)
    if (this.state !== "playing" || ticks === 0) return
    const from = this.playhead
    const raw = from + ticks
    const crossed = this.barOf(raw) !== this.barOf(from)
    let t = raw
    if (this.loop && t >= this.loop.end) {
      const { start, end } = this.loop
      const span = end - start
      this.loops += Math.floor((t - start) / span)
      t = start + ((t - start) % span)
    } else if (this.durationTicks !== null && t >= this.durationTicks) {
      this.playhead = this.durationTicks
      this.state = "stopped"
      this.queue({ op: "stop" })
      this.flushRevision()
      return
    }
    this.playhead = t
    if (crossed) this.flushRevision()
  }

  /** Worker telemetry: adopt the audio worker's authoritative playhead (loop wraps, end of stream). */
  align(tick: number): void {
    int("align tick", tick)
    const crossed = this.barOf(tick) !== this.barOf(this.playhead)
    this.playhead = tick
    if (this.state === "playing" && !this.loop && this.durationTicks !== null && tick >= this.durationTicks) {
      this.state = "stopped" // the worker stopped itself: nothing to queue
      this.flushRevision()
    } else if (crossed) this.flushRevision()
  }

  /** Worker telemetry: accumulate underrun counts. */
  noteUnderrun(count = 1): void {
    int("underrun count", count)
    this.underruns += count
  }

  /** Take the bounded batch for the native worker: at most one command per op kind. */
  drain(): WorkerCommand[] {
    const commands = [...this.pending.values()]
    this.pending.clear()
    return commands
  }

  status(): TransportStatus {
    return {
      state: this.state,
      playheadTick: this.playhead,
      revision: this.revision,
      pendingRevision: this.scheduledRevision,
      loop: this.loop ? { ...this.loop } : null,
      durationTicks: this.durationTicks,
      loops: this.loops,
      sampleRate: this.sampleRate,
      bufferSize: this.bufferSize,
      underruns: this.underruns,
      pendingCommands: this.pending.size,
    }
  }

  private queue(cmd: WorkerCommand): void {
    // One latest command per op, kept in send order (recency).
    this.pending.delete(cmd.op)
    this.pending.set(cmd.op, cmd)
  }

  private applyRevision(revision: string): void {
    this.revision = revision
    this.scheduledRevision = null
    this.queue({ op: "revision", revision })
  }

  private flushRevision(): void {
    if (this.scheduledRevision !== null) this.applyRevision(this.scheduledRevision)
  }
}

// ---- native playback ---------------------------------------------------------

export type Audio = [Float32Array, Float32Array]
/** Live block-streaming source for NativeTransport: the score is rendered
 *  ahead block-by-block and fed to the daemon's stream ring. The engine's
 *  window (bounce options) must match the transport's bar range. */
export interface LiveTransportOptions {
  score: Score
  /** Live renderer options (lookahead, underrun budget, bounce options). */
  options?: LiveMonitorOptions
}
export interface NativeTransportOptions extends DaemonOptions {
  bpm: number
  /** Score timing (tempoMap step/linear + meterMap). Omitted: constant `bpm` in 4/4. */
  timing?: TimingLike
  fromBar?: number // bar at audio frame 0 (default 1)
  daemon?: MonitorDaemon // inject a started daemon (tests); otherwise one is spawned
  /** Re-render the current material with these tracks soloed/muted; used by solo()/mute(). */
  render?: (tracks: { solo: string[]; mute: string[] }) => Promise<Audio>
  /** Initial solo/mute audition (a restarted transport carries the previous one over). */
  audition?: { solo: string[]; mute: string[] }
  /** Live block streaming: when plugin-free and keeping up, playback renders
   *  ahead and streams instead of requiring hotSwapRevision first. A graph
   *  with out-of-process plugins, or sustained sink underruns, falls back to
   *  the pre-rendered hot-swap path (one-way for this transport). */
  live?: LiveTransportOptions
}
/** How a quantized swap lands: on the next bar ("bar", bars of equal frame length in
 *  the buffer) or, when tempo/meter changes make bars unequal, on the next loop wrap
 *  ("loop": loop ends are bar starts, so the swap is still bar-aligned). */
export type SwapQuantum = "bar" | "loop"
export interface NativeStatus extends TransportStatus {
  frame: number
  playing: boolean
  activeSlot: number
  activeRevision: string | null
  swapCount: number
  device: string
  solo: string[]
  mute: string[]
  swapQuantum: SwapQuantum | null
  /** Current playback path: live block streaming or pre-rendered hot-swap. */
  mode: "live" | "prerendered"
  /** Live renderer telemetry (null without a live source). */
  live: { lookaheadBlocks: number; underruns: number; loops: number; fallback: LiveFallback | null; renderedBlocks: number } | null
}

const SLOTS = 8

/** Drives the native daemon from a Transport state machine. Audio is pre-rendered
 * (bounce) and hot-swapped by revision; frame 0 of every buffer is `fromBar`.
 * Ticks, bars and frames follow the score's tempoMap/meterMap via score.ts. */
export class NativeTransport {
  readonly transport: Transport
  readonly timing: TimingLike
  private readonly fromBar: number
  private readonly origin: number // tick of fromBar
  private readonly slotRevision: (string | null)[] = Array(SLOTS).fill(null)
  private soloIds = new Set<string>()
  private muteIds = new Set<string>()
  private lastUnderruns = 0
  private readonly slotQuantum: (SwapQuantum | null)[] = Array(SLOTS).fill(null)
  private last: DaemonStatus
  /** Live block renderer (undefined without a live source). */
  private readonly engine: LiveMonitorEngine | undefined
  /** True while the live path is the playback path; a plugin graph or a real-time
   *  overrun flips it to false for good (the caller hot-swaps pre-rendered audio). */
  private liveActive = false
  private feeding = false
  /** feedLoop's completion promise; awaited before seek/stop mutate the
   *  generator or close/reopen the stream, so no in-flight step/push races (B4). */
  private feedingDone: Promise<void> | null = null
  private seekPaused = false
  /** Song frame the pending seek resumes at: the sink only un-pauses the
   *  daemon once the engine delivers at or past it (a stale pre-seek block
   *  must not). */
  private seekTarget = 0
  private streamOpen = false
  private seenStreamUnderruns = 0
  private streamDir: string | undefined
  private pushPath: string | undefined

  private constructor(readonly daemon: MonitorDaemon, private readonly opts: NativeTransportOptions, first: DaemonStatus) {
    this.timing = opts.timing ?? { bpm: opts.bpm }
    this.fromBar = opts.fromBar ?? 1
    this.transport = new Transport({ sampleRate: first.sampleRate, bufferSize: first.bufferFrames, meterMap: this.timing.meterMap })
    this.origin = barStartTick(this.fromBar, this.timing)
    this.last = first
    this.soloIds = new Set(opts.audition?.solo)
    this.muteIds = new Set(opts.audition?.mute)
    if (opts.live) {
      this.engine = LiveMonitorEngine.open(opts.live.score, { ...opts.live.options, sink: this.liveSink() })
      if (this.engine.live && this.engine.plan && this.engine.plan.sampleRate !== first.sampleRate)
        throw new RangeError(`live score sampleRate ${this.engine.plan.sampleRate} must equal the daemon's ${first.sampleRate}`)
      this.liveActive = this.engine.live
    }
  }

  static async open(opts: NativeTransportOptions): Promise<NativeTransport> {
    if (opts.timing && opts.timing.bpm !== opts.bpm) throw new RangeError(`timing.bpm ${opts.timing.bpm} must equal bpm ${opts.bpm}`)
    if (opts.fromBar !== undefined && (!Number.isInteger(opts.fromBar) || opts.fromBar < 1)) throw new RangeError(`fromBar must be an integer >= 1, got ${opts.fromBar}`)
    const daemon = opts.daemon ?? await MonitorDaemon.start(opts)
    try { return new NativeTransport(daemon, opts, await daemon.call({ cmd: "status" })) }
    catch (e) { if (!opts.daemon) await daemon.close(); throw e }
  }

  /** Canonical timing identity; a revision with a different key needs a fresh transport. */
  get timingKey(): string { return timingKey(this.timing) }

  private get sr(): number { return this.last.sampleRate }
  private get originFrame(): number { return scoreTickToFrame(this.origin, this.timing, this.sr) }
  /** Song tick -> buffer frame (frame 0 = fromBar), the same mapping bounce renders with. */
  frameOf(tick: number): number { return scoreTickToFrame(Math.max(this.origin, tick), this.timing, this.sr) - this.originFrame }
  /** Buffer frame -> song tick (nearest). */
  tickOf(frame: number): number { return Math.max(this.origin, scoreFrameToTick(Math.max(0, frame) + this.originFrame, this.timing, this.sr)) }
  /** Song tick of a 1-based bar under the meterMap. */
  barTick(bar: number): number { return barStartTick(bar, this.timing) }

  /** Send queued transport commands to the daemon and adopt its playhead. */
  private async flush(): Promise<void> {
    for (const c of this.transport.drain()) {
      if (c.op === "revision") continue // the swap command itself carries it
      if (this.liveActive) { await this.flushLive(c); continue }
      if (c.op === "play") {
        if (c.tick !== this.tickOf(this.last.frame)) await this.call({ cmd: "seek", frame: this.frameOf(c.tick) })
        await this.call({ cmd: "play" })
      } else if (c.op === "pause" || c.op === "stop") {
        await this.call({ cmd: "pause" })
        if (c.op === "stop") await this.call({ cmd: "seek", frame: this.frameOf(this.transport.status().playheadTick) })
      } else if (c.op === "seek") await this.call({ cmd: "seek", frame: this.frameOf(c.tick) })
      else if (c.op === "loop") {
        const r = c.region
        await this.call({ cmd: "loop", startFrame: r ? this.frameOf(r.start) : 0, endFrame: r ? this.frameOf(r.end) : 1, enabled: r !== null })
      }
    }
  }

  // ---- live block streaming ---------------------------------------------------

  /** The engine's sink: the daemon's streaming ring. push writes the block to
   *  a reused scratch file (the daemon reads it synchronously) and stream_push
   *  sends it. After a seek the daemon stays paused until a block at or past
   *  the seek point arrives (the first push that resumes it). */
  private liveSink(): LiveSink {
    return {
      free: () => { const s = this.last.stream; return s.on ? Math.max(0, s.capacity - s.queued) : 0 },
      push: async (pcm) => {
        writeFileSync(this.pushPath!, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
        this.last = await this.call({ cmd: "stream_push", path: this.pushPath! })
        if (this.seekPaused && this.engine && this.engine.frame >= this.seekTarget) {
          this.seekPaused = false
          await this.call({ cmd: "play" })
        }
      },
      underruns: () => {
        const u = this.last.stream.underruns
        const fresh = u - this.seenStreamUnderruns
        this.seenStreamUnderruns = u
        return fresh
      },
    }
  }

  private async openLiveStream(capacity: number): Promise<void> {
    if (!this.streamDir) {
      this.streamDir = mkdtempSync(join(tmpdir(), "soundloop-live-"))
      this.pushPath = join(this.streamDir, "stream.f32")
    }
    this.last = await this.daemon.streamOpen(capacity)
    this.streamOpen = true
    this.seenStreamUnderruns = this.last.stream.underruns
  }

  private async closeLiveStream(): Promise<void> {
    if (!this.streamOpen) return
    this.streamOpen = false
    this.last = await this.daemon.streamClose()
  }

  /** Song tick of the engine's playhead (live mode: the engine owns it). */
  private engineTick(): number {
    return this.tickOf(Math.max(0, this.engine!.frame - this.originFrame))
  }

  /** Song frame (the engine's bounce-window space) of a song tick. The engine
   *  window must start at the transport's fromBar (see LiveTransportOptions). */
  private songFrameOf(tick: number): number { return this.frameOf(tick) + this.originFrame }

  /** Route one queued transport command to the live engine + stream. */
  private async flushLive(c: WorkerCommand): Promise<void> {
    const e = this.engine!
    if (c.op === "play") {
      if (!this.streamOpen) await this.openLiveStream(e.lookaheadFrames)
      const target = this.songFrameOf(this.transport.status().playheadTick)
      if (e.frame !== target) await this.engineSeek(target)
      this.seekPaused = false // play() resumes the daemon explicitly below
      e.play()
      await this.call({ cmd: "play" })
      this.startFeed()
    } else if (c.op === "pause") {
      e.pause()
      await this.call({ cmd: "pause" })
    } else if (c.op === "stop") {
      await this.quiesceFeed() // B4: settle in-flight pushes before close
      e.stop()
      await this.call({ cmd: "pause" })
      await this.closeLiveStream()
    } else if (c.op === "seek") {
      await this.engineSeek(this.songFrameOf(c.tick))
    } else if (c.op === "loop") {
      const r = c.region
      if (r) e.setLoop(this.songFrameOf(r.start), this.songFrameOf(r.end))
      else e.clearLoop()
    }
  }

  /** Seek the engine: pause the daemon, rewind the renderer (history re-render,
   *  everything before the seek point discarded) and give the stream a fresh
   *  ring. The daemon resumes on the first block delivered at or past the
   *  seek point. */
  private async engineSeek(frame: number): Promise<void> {
    const e = this.engine!
    await this.quiesceFeed() // B4: no in-flight step/push while the generator resets
    const wasOpen = this.streamOpen
    this.seekTarget = frame
    this.seekPaused = true
    await this.call({ cmd: "pause" })
    await e.seek(frame)
    if (wasOpen) { await this.closeLiveStream(); await this.openLiveStream(e.lookaheadFrames) }
    this.startFeed()
  }

  private startFeed(): void {
    if (this.feeding || !this.engine) return
    this.feeding = true
    // Best-effort: a daemon rejection mid-step ends the loop quietly; status
    // and the underrun counters surface what happened.
    this.feedingDone = this.feedLoop().catch(() => {})
  }

  /** Stop the feed loop and wait for any in-flight step/push to settle. Must
   *  run before seek/stop mutate the engine or close/reopen the stream (B4):
   *  the generator reset already discards stale blocks, but a sink push to a
   *  closed stream would otherwise reject and kill the loop. */
  private async quiesceFeed(): Promise<void> {
    this.feeding = false
    const done = this.feedingDone
    this.feedingDone = null
    if (done) await done
  }

  private async feedLoop(): Promise<void> {
    try {
      while (this.feeding && this.engine?.playing) {
        const more = await this.engine.step()
        if (this.engine.fallback === "overrun" && this.liveActive) {
          this.liveActive = false // one-way: the caller hot-swaps pre-rendered audio
          await this.closeLiveStream()
          break
        }
        if (!more) break
      }
    } finally { this.feeding = false }
  }

  private async call(command: { cmd: string; [k: string]: unknown }): Promise<DaemonStatus> {
    this.last = await this.daemon.call(command)
    return this.last
  }

  private async refresh(): Promise<DaemonStatus> {
    await this.call({ cmd: "status" })
    if (this.liveActive) this.transport.align(this.engineTick())
    else this.transport.align(this.tickOf(this.last.frame))
    const fresh = this.last.underruns - this.lastUnderruns
    if (fresh > 0) { this.transport.noteUnderrun(fresh); this.lastUnderruns = this.last.underruns }
    return this.last
  }

  async play(): Promise<boolean> {
    await this.refresh()
    const started = this.transport.play()
    await this.flush()
    return started
  }

  async pause(): Promise<boolean> {
    await this.refresh()
    const paused = this.transport.pause()
    await this.flush()
    // B4: in live mode the engine owns the playhead (daemon frame is
    // stream-relative and snaps the playhead back by the lookahead).
    this.transport.align(this.liveActive ? this.engineTick() : this.tickOf(this.last.frame))
    return paused
  }

  async stop(): Promise<void> {
    await this.refresh()
    this.transport.stop()
    await this.flush()
  }

  /** Seek to an absolute audio frame or song tick. */
  async seek(pos: { frame: number } | { tick: number }): Promise<void> {
    if (this.liveActive && "frame" in pos) {
      // B4: never send a raw daemon seek to the streaming ring (it would
      // corrupt the stream). Route the exact buffer frame through the
      // engine (engine seek takes song frames: buffer frame + originFrame,
      // the same space songFrameOf(tick) produces). SeekPaused makes the
      // sink hold the daemon paused until the engine delivers at/past it;
      // engineSeek itself quiesces feedLoop first.
      await this.refresh()
      this.transport.seek(this.tickOf(pos.frame))
      this.transport.drain() // queued tick-seek superseded by the exact-frame engine seek
      await this.engineSeek(pos.frame + this.originFrame)
      return
    }
    const tick = "frame" in pos ? this.tickOf(pos.frame) : pos.tick
    await this.refresh()
    this.transport.seek(tick)
    await this.flush()
    if ("frame" in pos) await this.call({ cmd: "seek", frame: pos.frame }) // exact frame, not tick-rounded
  }

  /** Loop bars [startBar, endBar) (1-based, end exclusive). */
  async setLoop(startBar: number, endBar: number): Promise<void> {
    if (!Number.isInteger(startBar) || !Number.isInteger(endBar) || startBar < this.fromBar || endBar <= startBar)
      throw new RangeError(`loop bars must be integers with ${this.fromBar} (fromBar) <= startBar < endBar, got ${startBar}..${endBar}`)
    this.transport.setLoop(this.barTick(startBar), this.barTick(endBar))
    await this.flush()
  }

  async clearLoop(): Promise<void> {
    this.transport.clearLoop()
    await this.flush()
  }

  /** Load a revision's audio into a free slot and swap to it: click-free crossfade,
   * on the next bar boundary when `quantizeToBar` (default) and playing. */
  async hotSwapRevision(audio: Audio, opts: { revision?: string; quantizeToBar?: boolean } = {}): Promise<NativeStatus> {
    const [L, R] = audio
    if (L.length !== R.length || L.length === 0) throw new RangeError("hotSwapRevision needs two equal-length, non-empty channels")
    const st = await this.refresh()
    // Pre-rendered audio takes over the main voice: the live path yields (one-way).
    if (this.liveActive) { this.liveActive = false; this.engine?.pause(); await this.closeLiveStream() }
    const quantize = opts.quantizeToBar ?? true
    const grid = this.swapGrid(L.length)
    // The daemon quantizes on the active slot's grid. Unequal bars fall back to the
    // loop wrap; without a loop that swap would never fire, so refuse it explicitly.
    if (quantize && st.playing && this.slotQuantum[st.activeSlot] === "loop" && !this.transport.status().loop)
      throw recoverable("TRANSPORT_SWAP_UNQUANTIZABLE",
        "Bars in this window have unequal lengths (tempoMap/meterMap change), so the monitor can only swap on a loop wrap, and no loop is set",
        { entity: { kind: "argument", id: "atBar", tool: "transport.swap" }, expected: "a loop region, or atBar:false",
          actual: { fromBar: this.fromBar, swapQuantum: "loop" },
          suggestions: ["Call transport.loop with startBar/endBar first; swaps then land on the loop boundary (a bar start).",
            "Pass atBar:false for an immediate click-free crossfade.",
            "Pick a window whose bars share one tempo and meter for bar-by-bar swaps."] })
    const slot = [...Array(SLOTS).keys()].find((i) => !(st.busyMask & (1 << i)))
    if (slot === undefined) throw new Error("no free monitor slot (previous swaps still crossfading)")
    const interleaved = new Float32Array(L.length * 2)
    for (let i = 0; i < L.length; i++) { interleaved[2 * i] = L[i]!; interleaved[2 * i + 1] = R[i]! }
    const dir = mkdtempSync(join(tmpdir(), "soundloop-monitor-"))
    try {
      const shmPath = join(dir, "audio.f32")
      writeFileSync(shmPath, new Uint8Array(interleaved.buffer))
      await this.call({ cmd: "load", slot, shmPath, bars: grid.bars, barFrames: grid.barFrames })
    } finally { rmSync(dir, { recursive: true, force: true }) }
    this.slotRevision[slot] = opts.revision ?? null
    this.slotQuantum[slot] = grid.quantum
    await this.call({ cmd: "swap", slot, atBar: quantize })
    this.transport.setDuration(this.tickOf(L.length))
    return this.status()
  }

  /** Bar grid of a buffer for the daemon: uniform bars (within one frame of a
   *  constant length, matching the daemon's round(k * barFrames)) quantize per bar;
   *  otherwise one "bar" spanning the buffer, so the swap waits for the loop wrap. */
  private swapGrid(frames: number): { barFrames: number; bars: number; quantum: SwapQuantum } {
    const starts: number[] = []
    for (let bar = this.fromBar; ; bar++) {
      const f = this.frameOf(this.barTick(bar))
      starts.push(f)
      if (f >= frames || starts.length > 1 << 16) break
    }
    if (starts.length >= 2) {
      const barFrames = (starts[starts.length - 1]! - starts[0]!) / (starts.length - 1)
      if (barFrames > 0 && starts.every((f, k) => Math.abs(f - Math.round(k * barFrames)) <= 1))
        return { barFrames, bars: Math.max(1, Math.round(frames / barFrames)), quantum: "bar" }
    }
    return { barFrames: Math.max(1, frames), bars: 1, quantum: "loop" }
  }

  /** Current solo/mute audition override (what a re-render, or a newly swapped revision, must apply). */
  get audition(): { solo: string[]; mute: string[] } { return { solo: [...this.soloIds], mute: [...this.muteIds] } }

  /** The live block engine (undefined without a live source): tests and hosts
   *  can drive it directly (step/setParam/seek) alongside the transport. */
  get liveEngine(): LiveMonitorEngine | undefined { return this.engine }

  /** Audition only these tracks (empty clears). Re-renders and hot-swaps on the next bar. */
  async solo(trackIds: string[]): Promise<NativeStatus> {
    this.soloIds = new Set(trackIds)
    return this.rerender()
  }

  async mute(trackIds: string[]): Promise<NativeStatus> {
    this.muteIds = new Set(trackIds)
    return this.rerender()
  }

  /** Master mute / output gain on the daemon (no re-render). */
  async muteOutput(on: boolean): Promise<void> { await this.call({ cmd: "mute", on }) }
  async setGain(db: number): Promise<void> { await this.call({ cmd: "gain", db }) }

  private async rerender(): Promise<NativeStatus> {
    if (!this.opts.render) throw new Error("solo/mute need a render callback (live.ts provides one)")
    const audio = await this.opts.render({ solo: [...this.soloIds], mute: [...this.muteIds] })
    return this.hotSwapRevision(audio, { revision: this.slotRevision[this.last.activeSlot] ?? undefined })
  }

  async status(): Promise<NativeStatus> {
    const d = await this.refresh()
    return {
      ...this.transport.status(),
      frame: d.frame, playing: d.playing, underruns: d.underruns, activeSlot: d.activeSlot,
      activeRevision: this.slotRevision[d.activeSlot] ?? null,
      pendingRevision: this.slotRevision[d.pendingSlot] ?? null,
      swapCount: d.swapCount, device: d.device, solo: [...this.soloIds], mute: [...this.muteIds],
      swapQuantum: this.slotQuantum[d.activeSlot] ?? null,
      mode: this.liveActive ? "live" : "prerendered",
      live: this.engine ? {
        lookaheadBlocks: this.engine.lookaheadBlocks, underruns: this.engine.underruns,
        loops: this.engine.loops, fallback: this.engine.fallback, renderedBlocks: this.engine.renderedBlocks,
      } : null,
    }
  }

  async close(): Promise<void> {
    this.feeding = false
    this.engine?.dispose()
    await this.closeLiveStream()
    await this.daemon.close()
    if (this.streamDir) { rmSync(this.streamDir, { recursive: true, force: true }); this.streamDir = undefined }
  }
}
