// studio/audio/monitor.ts — client for the native playback daemon
// (monitor-daemon.c): spawns it, speaks newline-JSON, and resolves a compiled
// binary for live.ts/cli.ts. Nothing spawns or compiles until asked; offline
// bounce never imports this.
import { decodeWav } from "../wav.ts"
import { buildDaemon, builtDaemon } from "./build.ts"

export type MonitorDevice = "default" | "null" | "offline"

/** Streaming PCM ring (stream_open/push/close): the live monitor's block feed. */
export interface DaemonStreamStatus {
  on: boolean
  /** Frames queued in the ring (capacity - free). */
  queued: number
  capacity: number
  /** Periods that found the ring dry (the playhead stalled on silence). */
  underruns: number
  pushed: number
  consumed: number
}

export interface DaemonStatus {
  ok: true
  frame: number
  playing: boolean
  underruns: number
  activeSlot: number
  pendingSlot: number
  swapCount: number
  loops: number
  busyMask: number
  gainDb: number
  muted: boolean
  loop: { startFrame: number; endFrame: number; enabled: boolean }
  sampleRate: number
  channels: number
  bufferFrames: number
  device: string
  slots: number[] // frames per slot, -1 when empty
  stream: DaemonStreamStatus
  peak?: number // pump only
  maxStep?: number // pump only: largest sample-to-sample jump
}

export type DaemonCommand = { cmd: string; [key: string]: unknown }

export interface DaemonOptions {
  device?: MonitorDevice
  sampleRate?: number
  channels?: number
  bufferFrames?: number
  bin?: string
  forceNull?: boolean // pass --null: never touch a real device
}

/** Compiled daemon path (building it on first use), or null when no toolchain/binary. */
export function resolveDaemon(): string | null {
  if (process.env.SOUNDLOOP_NATIVE_MONITOR === "0") return null
  try { return builtDaemon() ?? buildDaemon().bin } catch { return null }
}

export class MonitorDaemon {
  private buffer = ""
  private readonly waiting: { resolve: (s: DaemonStatus) => void; reject: (e: Error) => void }[] = []
  private chain: Promise<unknown> = Promise.resolve()
  private closed = false
  status: DaemonStatus | undefined

  private constructor(private readonly proc: Bun.Subprocess<"pipe", "pipe", "ignore">) {
    void this.read()
    void proc.exited.then(() => this.fail(new Error("monitor-daemon exited")))
  }

  /** Spawn the daemon and init it. Rejects (leaving no process) if the device cannot open. */
  static async start(opts: DaemonOptions = {}): Promise<MonitorDaemon> {
    const bin = opts.bin ?? resolveDaemon()
    if (!bin) throw new Error("native monitor unavailable: no C compiler or monitor-daemon binary")
    const proc = Bun.spawn([bin, ...(opts.forceNull ? ["--null"] : [])], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    const d = new MonitorDaemon(proc)
    try {
      await d.call({ cmd: "init", sampleRate: opts.sampleRate ?? 48000, channels: opts.channels ?? 2,
        bufferFrames: opts.bufferFrames ?? 512, device: opts.device ?? "default" })
    } catch (e) { await d.close(); throw e }
    return d
  }

  get pid(): number { return this.proc.pid }

  /** Open (or re-open) the streaming PCM ring; capacity in frames (256..524288,
   *  default 4096). Re-opening resets the ring and the playhead frame. */
  streamOpen(capacity?: number): Promise<DaemonStatus> {
    return this.call(capacity === undefined ? { cmd: "stream_open" } : { cmd: "stream_open", capacity })
  }
  /** Push one raw interleaved-float32 file's frames into the ring (the file is
   *  read synchronously, so one scratch path can be reused). */
  streamPush(path: string): Promise<DaemonStatus> { return this.call({ cmd: "stream_push", path }) }
  /** Free the ring; with no loaded slot, playback ends. */
  streamClose(): Promise<DaemonStatus> { return this.call({ cmd: "stream_close" }) }

  /** One request, one reply, in order. Rejects with the daemon's error text. */
  call(command: DaemonCommand): Promise<DaemonStatus> {
    const run = (): Promise<DaemonStatus> => new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("monitor-daemon is closed"))
      this.waiting.push({ resolve, reject })
      this.proc.stdin.write(JSON.stringify(command) + "\n")
      Promise.resolve(this.proc.stdin.flush()).catch(() => {}) // a dead daemon rejects via fail()
    })
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  /** Quit and reap the process; kills it if it does not exit promptly. */
  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      try { this.proc.stdin.write('{"cmd":"quit"}\n'); Promise.resolve(this.proc.stdin.end()).catch(() => {}) } catch { /* already gone */ }
    }
    const timer = setTimeout(() => this.proc.kill(), 3000)
    await this.proc.exited
    clearTimeout(timer)
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of this.proc.stdout) {
        this.buffer += decoder.decode(chunk, { stream: true })
        for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
          const line = this.buffer.slice(0, i).trim()
          this.buffer = this.buffer.slice(i + 1)
          if (line) this.deliver(line)
        }
      }
    } catch { /* stream closed */ }
    this.fail(new Error("monitor-daemon closed its output"))
  }

  private deliver(line: string): void {
    const waiter = this.waiting.shift()
    if (!waiter) return
    let msg: { ok: boolean; error?: string }
    try { msg = JSON.parse(line) } catch { return waiter.reject(new Error(`monitor-daemon sent invalid JSON: ${line.slice(0, 120)}`)) }
    if (!msg.ok) return waiter.reject(new Error(`monitor-daemon: ${msg.error ?? "error"}`))
    this.status = msg as DaemonStatus
    waiter.resolve(this.status)
  }

  private fail(error: Error): void {
    this.closed = true
    for (const w of this.waiting.splice(0)) w.reject(error)
  }
}

/** Play one WAV on the native daemon until it ends. False when the daemon or a device is unavailable (caller falls back to ffplay etc.). */
export async function nativePlayFile(path: string): Promise<boolean> {
  if (!resolveDaemon()) return false
  let daemon: MonitorDaemon | undefined
  let frames: number
  try {
    const wav = decodeWav(await Bun.file(path).bytes())
    frames = wav.channels[0]!.length
    daemon = await MonitorDaemon.start({ sampleRate: wav.sampleRate, channels: Math.min(2, wav.channels.length) })
  } catch { await daemon?.close(); return false }
  try {
    await daemon.call({ cmd: "load", slot: 0, wavPath: path, bars: 1, barFrames: Math.max(1, frames) })
    await daemon.call({ cmd: "play" })
    while ((await daemon.call({ cmd: "status" })).playing) await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 250)) // let the device drain its last buffer
    return true
  } finally { await daemon.close() }
}
