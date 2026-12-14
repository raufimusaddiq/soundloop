/** Real-time transport state machine for the Bun host (PLAN.md §runtime).
 *
 * Owns playhead, loop and revision scheduling; queues coalesced commands for
 * the native audio worker and drains them as a bounded batch. Pure state:
 * the host clock calls advance(); no audio, I/O, timers or playback here.
 */

export const TICKS_PER_BAR = 3840 // 960 ticks/quarter × 4/4 (PLAN.md §1)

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

export interface TransportOptions { sampleRate?: number; bufferSize?: number }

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
  /** Bounded by op cardinality: one latest command per op, ordered by recency. */
  private readonly pending = new Map<string, WorkerCommand>()

  constructor(opts: TransportOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 48000
    this.bufferSize = opts.bufferSize ?? 512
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
    const crossed = Math.floor(raw / TICKS_PER_BAR) !== Math.floor(from / TICKS_PER_BAR)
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