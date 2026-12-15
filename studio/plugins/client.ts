// studio/plugins/client.ts — out-of-process plugin client.
// main thread <-> worker thread (SharedArrayBuffer + Atomics.wait) <-> clap-host
// child process (newline JSON control + length-prefixed binary audio frames).
// Device.process stays synchronous so studio/bounce.ts can drive it unchanged.
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Device, DeviceContext, DeviceEvent } from "../devices.ts"
import type { Params } from "../types.ts"
import {
  createBridge, C_REQ_LEN, C_RESP_LEN, C_STATUS, C_SENT_AT, C_CHILD_PID, C_PHASE, C_PHASE_AT, C_PHASE_AT_BASE,
  DEFAULT_STARTUP_TIMEOUT_MS,
  MAX_BLOCK_FRAMES, MAX_OUT_BUSES, REQ_MAX, STATE_INLINE_MAX, STATE_MAX_BYTES, PluginError,
  type Bridge, type PluginErrorCode, type PluginExtensions, type PluginInfo, type PluginParamInfo,
  type PluginPortInfo, type PluginPorts, type PluginPreset,
} from "./protocol.ts"
import { defaultHostPath, hostPathFor } from "./build.ts"
import { assertTrustedBinary, type Inventory } from "./scan.ts"
import { resolveVerified } from "./resolve.ts"

export { PluginError }
export type { PluginErrorCode }

type StereoPair = [Float32Array, Float32Array]
/** Extra audio buses for one process block: sidechain input and aux output buffers keyed by bus index (>= 1). */
export interface BusIO { sidechain?: StereoPair; aux?: Map<number, StereoPair> }

export interface PluginWorkerOptions {
  hostPath?: string
  deviceId?: string
  pluginId?: string
  timeoutMs?: number
  startupTimeoutMs?: number
  trustedRoots?: string[]
}

export interface PluginOpenResult {
  ok: true
  plugin: PluginInfo
  kind: "instrument" | "effect"
  params: PluginParamInfo[]
  ports: PluginPorts
  extensions: PluginExtensions
  latency: number
  maxFrames: number
  minFrames: number
}

// Bun emits the secondary entry relative to the common studio/ root. Standalone
// binaries use /$bunfs/ (POSIX) or /~BUN/ (Windows). Windows encodes ~ as %7E in
// import.meta.url (file:///B:/%7EBUN/root/...), so test the decoded URL too (or
// the literal regex misses and the worker silently never loads). Pass a URL
// object to Worker: file:// strings are rejected, URL objects and plain
// B:/~BUN/root/... paths both work inside the compiled exe.
const BUNDLED = /\/(\$bunfs|~BUN|%7EBUN)\//i.test(import.meta.url)
  || /\/(\$bunfs|~BUN)\//i.test(new URL(import.meta.url).pathname.replace(/%7e/gi, "~"))
const WORKER_FILE: string | URL = BUNDLED
  ? new URL("./plugins/worker.js", import.meta.url)
  : fileURLToPath(new URL("./worker.ts", import.meta.url))
const decoder = new TextDecoder()
const encoder = new TextEncoder()

export class PluginWorker {
  readonly bridge: Bridge
  readonly deviceId: string
  readonly pluginId: string
  readonly timeoutMs: number
  readonly startupTimeoutMs: number
  private readonly trustedRoots?: string[]
  private worker: Worker
  private closed = false
  private info: PluginOpenResult | null = null
  private workerFailure = ""
  /** Private temp dir for large state files (created lazily, removed on dispose/timeout/crash). */
  readonly stateDir = join(tmpdir(), `soundloop-state-${process.pid}-${Math.random().toString(36).slice(2, 10)}`)
  private stateSeq = 0

  constructor(opts: PluginWorkerOptions = {}) {
    this.deviceId = opts.deviceId ?? ""
    this.pluginId = opts.pluginId ?? ""
    this.timeoutMs = opts.timeoutMs ?? 2000
    this.startupTimeoutMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.trustedRoots = opts.trustedRoots
    this.bridge = createBridge()
    const hostPath = opts.hostPath ?? defaultHostPath()
    this.worker = new Worker(WORKER_FILE, {
      workerData: {
        sab: this.bridge.sab, hostPath, timeoutMs: this.timeoutMs,
        startupTimeoutMs: this.startupTimeoutMs, trustedRoots: opts.trustedRoots, stateDir: this.stateDir,
      },
    })
    try { this.worker.unref() } catch { /* older Bun */ }
    this.worker.on("error", (e) => {
      this.workerFailure = `worker error: ${e instanceof Error ? e.message : String(e)}`
    })
    this.worker.on("exit", (code) => {
      if (!this.closed) this.workerFailure = `worker exited code=${code}`
    })
    // Wake any in-flight call immediately with the failure instead of letting
    // it sit in Atomics.wait until the request deadline (previously a missing
    // bundled worker only surfaced as PLUGIN_TIMEOUT seconds later).
    this.worker.on("messageerror", () => {
      if (!this.workerFailure) this.workerFailure = "worker message error"
      Atomics.store(this.bridge.ctrl, C_STATUS, 3)
      Atomics.notify(this.bridge.ctrl, C_STATUS, 1)
    })
  }

  private fail(code: PluginErrorCode, message: string): never {
    throw new PluginError(code, message, { device: this.deviceId, plugin: this.pluginId })
  }

  private childPid(): number { return Atomics.load(this.bridge.ctrl, C_CHILD_PID) | 0 }

  private childEvidence(): { alive: boolean; text: string; pid: number } {
    const pid = this.childPid()
    if (pid <= 0) return { alive: false, text: "child not running (pid=none)", pid }
    let alive = false
    try { process.kill(pid, 0); alive = true } catch { alive = false }
    return { alive, text: alive ? `child still alive (pid ${pid})` : `child not running (pid ${pid})`, pid }
  }

  private killChildPid(): void {
    const pid = this.childPid()
    if (pid <= 0) return
    try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
  }

  private call<T = Record<string, unknown>>(
    op: string,
    fields: Record<string, unknown> = {},
    audio?: { left: Float32Array; right: Float32Array; frames: number; io?: BusIO },
    timeoutOverrideMs?: number,
  ): T {
    if (this.closed) {
      const status = Atomics.load(this.bridge.ctrl, C_STATUS)
      this.fail("PLUGIN_CRASHED", `plugin device disposed (phase=disposed; ${this.childEvidence().text}; bridge status=${status}; elapsedMs=0)`)
    }
    const { ctrl, bridge } = { ctrl: this.bridge.ctrl, bridge: this.bridge }
    const reqText = JSON.stringify({ ...fields, op })
    const bytes = encoder.encode(reqText)
    if (bytes.length > REQ_MAX) this.fail("BAD_REQUEST", `request too large (${bytes.length} > ${REQ_MAX})`)
    bridge.req.set(bytes, 0)
    Atomics.store(ctrl, C_REQ_LEN, bytes.length)
    if (audio) {
      if (audio.left.length < audio.frames || audio.right.length < audio.frames) this.fail("BAD_REQUEST", "audio buffer too small")
      soundCopyInto(bridge, audio.left, audio.right, audio.frames, audio.io?.sidechain)
    }
    const timeout = timeoutOverrideMs ?? this.timeoutMs
    const sentAt = Date.now()
    Atomics.store(ctrl, C_SENT_AT, sentAt | 0)
    Atomics.store(ctrl, C_STATUS, 1)
    Atomics.notify(ctrl, C_STATUS, 1)
    // Deadline is measured from request send; worker applies the same origin.
    const deadline = sentAt + timeout + 2000
    // Re-check the status word after every wake: spurious wakes must not be
    // mistaken for a response.
    const timeoutFail = (): never => {
      const elapsedMs = Date.now() - sentAt
      const observed = Atomics.load(ctrl, C_STATUS)
      const respLen = Atomics.load(ctrl, C_RESP_LEN)
      const workerPhase = Atomics.load(this.bridge.ctrl, C_PHASE)
      const nowLo = Date.now() >>> 0
      const phaseDeltas = [3, 4, 5, 6].map((n) => {
        const at = Atomics.load(this.bridge.ctrl, C_PHASE_AT_BASE + n) >>> 0
        return at === 0 ? `${n}:never` : `${n}:${((nowLo - at) >>> 0)}msAgo`
      }).join(",")
      const ev = this.childEvidence()
      this.closed = true
      this.killChildPid()
      try { void this.worker.terminate() } catch { /* ignore */ }
      this.removeStateDir()
      const killed = ev.alive ? ", killed" : ""
      const diag = `phase=request-wait; workerPhase=${workerPhase}; phases=${phaseDeltas}; ${ev.text}${killed}; bridge status=${observed}; respLen=${respLen}; reqLen=${bytes.length}; elapsedMs=${elapsedMs}; waitMs=${elapsedMs}${this.workerFailure ? `; ${this.workerFailure}` : ""}`
      this.fail("PLUGIN_TIMEOUT", `plugin worker did not answer within ${timeout}ms (${diag})`)
    }
    for (;;) {
      const observed = Atomics.load(ctrl, C_STATUS)
      if (observed !== 1) break
      if (this.workerFailure) {
        Atomics.store(ctrl, C_STATUS, 3)
        break
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) timeoutFail()
      const wait = Atomics.wait(ctrl, C_STATUS, 1, remaining)
      // Worker errors surface synchronously via this.workerFailure; check
      // before waiting again so a dead worker fails fast, not at deadline.
      if (this.workerFailure && Atomics.load(ctrl, C_STATUS) === 1) {
        Atomics.store(ctrl, C_STATUS, 3)
        break
      }
      if (wait === "timed-out" && Atomics.load(ctrl, C_STATUS) === 1) timeoutFail()
    }
    const elapsedMs = Date.now() - sentAt
    const status = Atomics.load(ctrl, C_STATUS)
    const respLen = Atomics.load(ctrl, C_RESP_LEN)
    const bridgeEvidence = () => {
      const ev = this.childEvidence()
      return `${ev.text}${this.workerFailure ? `; ${this.workerFailure}` : ""}`
    }
    if (status !== 2 && status !== 3) {
      Atomics.store(ctrl, C_STATUS, 0)
      Atomics.notify(ctrl, C_STATUS, 1)
      const ev = bridgeEvidence()
      const exited = !this.childEvidence().alive || /exit|error/.test(this.workerFailure)
      const code = exited ? "PLUGIN_CRASHED" : "PLUGIN_PROTOCOL_ERROR"
      this.fail(code, `invalid bridge status ${status} (phase=response-wait; ${ev}; respLen=${respLen}; elapsedMs=${elapsedMs})`)
    }
    if (respLen < 0 || respLen > bridge.resp.length) {
      Atomics.store(ctrl, C_STATUS, 0)
      Atomics.notify(ctrl, C_STATUS, 1)
      const ev = bridgeEvidence()
      const exited = !this.childEvidence().alive || /exit|error/.test(this.workerFailure)
      this.fail(exited ? "PLUGIN_CRASHED" : "PLUGIN_PROTOCOL_ERROR",
        `invalid response length ${respLen} (phase=response-read; ${ev}; bridge status=${status}; elapsedMs=${elapsedMs})`)
    }
    const text = decoder.decode(bridge.resp.subarray(0, respLen))
    Atomics.store(ctrl, C_STATUS, 0)
    Atomics.notify(ctrl, C_STATUS, 1)
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      const ev = bridgeEvidence()
      const exited = !this.childEvidence().alive || /exit|error/.test(this.workerFailure)
      this.fail(exited ? "PLUGIN_CRASHED" : "PLUGIN_PROTOCOL_ERROR",
        `invalid JSON from plugin worker (phase=response-parse; ${ev}; bridge status=${status}; respLen=${respLen}; elapsedMs=${elapsedMs})`)
    }
    if (status !== 2 || parsed.ok !== true) {
      let code = typeof parsed.code === "string" ? parsed.code : "PLUGIN_CRASHED"
      const rawDetail = typeof parsed.error === "string" && parsed.error.trim().length > 0
        ? parsed.error
        : `plugin error (respLen=${respLen}, code=${code})`
      if (code === "UNKNOWN_OP") code = "BAD_REQUEST"
      const needsEvidence = !/bridge status=/.test(rawDetail)
      const detail = `${rawDetail}${needsEvidence ? ` (phase=worker-response; ${bridgeEvidence()}; bridge status=${status}; elapsedMs=${elapsedMs})` : ` [client bridge status=${status}; elapsedMs=${elapsedMs}${this.workerFailure ? `; ${this.workerFailure}` : ""}]`}`
      if (this.deviceId || this.pluginId) {
        const tag = [this.deviceId ? `device ${this.deviceId}` : "", this.pluginId ? `plugin ${this.pluginId}` : ""]
          .filter(Boolean).join(", ")
        this.fail(code, `[${tag}] ${detail}`)
      }
      this.fail(code, detail)
    }
    if (audio && op === "process") {
      soundCopyOut(bridge, audio.left, audio.right, audio.frames, audio.io?.aux)
    }
    return parsed as T
  }

  open(path: string, plugin: string): PluginOpenResult {
    // Same containment policy as scan/resolve, applied immediately before load.
    let canonical: string
    try {
      const roots = this.trustedRoots !== undefined ? this.trustedRoots : [dirname(path)]
      canonical = assertTrustedBinary(path, roots)
    } catch (e) {
      if (e instanceof PluginError) {
        const tag = [this.deviceId ? `device ${this.deviceId}` : "", this.pluginId ? `plugin ${this.pluginId}` : ""]
          .filter(Boolean).join(", ")
        this.fail(e.code, tag ? `[${tag}] ${e.message}` : e.message)
      }
      throw e
    }
    const res = this.call<PluginOpenResult>("init", { path: canonical, plugin }, undefined, this.startupTimeoutMs)
    this.info = res
    return res
  }

  params(): { params: PluginParamInfo[]; latency: number; extensions: PluginExtensions } {
    return this.call("params", {})
  }

  activate(sampleRate: number, maxFrames = MAX_BLOCK_FRAMES): { latency: number; maxFrames: number } {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) this.fail("BAD_REQUEST", `invalid sample rate ${sampleRate}`)
    if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_BLOCK_FRAMES)
      this.fail("BAD_REQUEST", `maxFrames must be 1..${MAX_BLOCK_FRAMES}`)
    return this.call("activate", { sampleRate, maxFrames }, undefined, this.startupTimeoutMs)
  }

  deactivate(): void { this.call("deactivate", {}) }
  reset(): void { this.call("reset", {}) }

  getParam(id: number | string): number {
    const res = this.call<{ value: number }>("get_param", { id: Number(id) })
    return res.value
  }

  setParam(id: number | string, value: number): number {
    if (!Number.isFinite(value)) this.fail("BAD_REQUEST", `param ${String(id)} must be finite`)
    const res = this.call<{ value: number }>("set_param", { id: Number(id), value })
    return res.value
  }

  process(
    left: Float32Array,
    right: Float32Array,
    frames: number,
    events: Record<string, unknown>[],
    params: { id: number; value: number }[],
    paramEvents: { id: number; value: number; offset: number }[] = [],
    transport?: Record<string, unknown>,
    io?: BusIO,
  ): void {
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES)
      this.fail("BAD_REQUEST", `frames must be 1..${MAX_BLOCK_FRAMES}`)
    // Legacy single-bus requests carry no bus fields at all (identical wire format).
    const extra: Record<string, unknown> = {}
    if (io?.sidechain) extra.sc = 1
    if (io?.aux?.size) extra.outBuses = Math.max(...io.aux.keys()) + 1
    this.call("process", { frames, events, params, paramEvents, ...(transport ? { transport } : {}), ...extra }, { left, right, frames, io })
  }

  /** Native CLAP presets of the loaded binary (CLAP preset discovery). */
  presets(plugin?: string): { supported: boolean; presets: PluginPreset[] } {
    return this.call("list_presets", plugin ? { plugin } : {})
  }

  /** Load a discovered native preset via CLAP_EXT_PRESET_LOAD `from_location`. */
  loadPreset(p: { kind?: number; location?: string; loadKey: string }): void {
    this.call("load_preset", { kind: p.kind ?? 1, location: p.location, loadKey: p.loadKey })
  }

  private removeStateDir(): void {
    try { rmSync(this.stateDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  /** Save the native state. <= 256 KiB comes back inline; larger states (up to 64 MiB) via a private temp file. */
  saveState(): string {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    const name = `save-${this.stateSeq++}.bin`
    const path = join(this.stateDir, name)
    try {
      const res = this.call<{ state?: string; stateFile?: string }>("save_state", { file: name }, undefined, this.startupTimeoutMs)
      if (typeof res.state === "string") return res.state
      if (res.stateFile !== name) this.fail("STATE_FAILED", "plugin host returned neither inline state nor the requested state file")
      const raw = readFileSync(path)
      if (raw.length > STATE_MAX_BYTES) this.fail("STATE_TOO_LARGE", `plugin state ${raw.length} bytes exceeds ${STATE_MAX_BYTES}`)
      return raw.toString("base64")
    } finally {
      rmSync(path, { force: true })
    }
  }

  loadState(state: string): void {
    const bytes = Buffer.byteLength(state, "base64")
    if (bytes > STATE_MAX_BYTES) this.fail("STATE_TOO_LARGE", `plugin state ${bytes} bytes exceeds ${STATE_MAX_BYTES}`)
    if (bytes <= STATE_INLINE_MAX) {
      this.call("load_state", { state })
    } else {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
      const name = `load-${this.stateSeq++}.bin`
      const path = join(this.stateDir, name)
      try {
        writeFileSync(path, Buffer.from(state, "base64"))
        this.call("load_state", { file: name }, undefined, this.startupTimeoutMs)
      } finally {
        rmSync(path, { force: true })
      }
    }
    this.call("reset", {})
  }

  dispose(): void {
    const wasClosed = this.closed
    this.closed = true
    if (!wasClosed) {
      try {
        // best-effort graceful quit; worker kills + reaps the child before replying
        const reqText = JSON.stringify({ op: "quit" })
        const bytes = encoder.encode(reqText)
        this.bridge.req.set(bytes, 0)
        Atomics.store(this.bridge.ctrl, C_REQ_LEN, bytes.length)
        Atomics.store(this.bridge.ctrl, C_STATUS, 1)
        Atomics.notify(this.bridge.ctrl, C_STATUS, 1)
        Atomics.wait(this.bridge.ctrl, C_STATUS, 1, 1500)
        Atomics.store(this.bridge.ctrl, C_STATUS, 0)
        Atomics.notify(this.bridge.ctrl, C_STATUS, 1)
      } catch { /* ignore */ }
    }
    // If the worker did not gracefully shut the child down, kill it from here
    // so worker termination can never leave an orphan clap-host behind.
    if (Atomics.load(this.bridge.ctrl, C_CHILD_PID) !== 0) this.killChildPid()
    try { void this.worker.terminate() } catch { /* ignore */ }
    this.removeStateDir()
  }
}

function soundCopyInto(bridge: Bridge, left: Float32Array, right: Float32Array, frames: number, sidechain?: StereoPair): void {
  bridge.pairs[0]!.l.set(left.subarray(0, frames), 0)
  bridge.pairs[0]!.r.set(right.subarray(0, frames), 0)
  if (!sidechain) return
  // A key shorter than the block (or absent samples) is silence, never stale SAB data.
  for (let ch = 0; ch < 2; ch++) {
    const dst = ch === 0 ? bridge.pairs[1]!.l : bridge.pairs[1]!.r
    const src = sidechain[ch]!
    const n = Math.min(frames, src.length)
    dst.set(src.subarray(0, n), 0)
    if (n < frames) dst.fill(0, n, frames)
  }
}

function soundCopyOut(bridge: Bridge, left: Float32Array, right: Float32Array, frames: number, aux?: Map<number, StereoPair>): void {
  left.set(bridge.pairs[0]!.l.subarray(0, frames), 0)
  right.set(bridge.pairs[0]!.r.subarray(0, frames), 0)
  if (!aux) return
  for (const [bus, [l, r]] of aux) {
    l.set(bridge.pairs[bus]!.l.subarray(0, frames), 0)
    r.set(bridge.pairs[bus]!.r.subarray(0, frames), 0)
  }
}

export interface PluginDeviceEntry {
  id: string                    // "clap:<plugin id>"
  pluginId?: string
  status?: "ok" | "unsupported"
  format?: string
  path?: string
  reason?: string
  kind?: "instrument" | "effect" | "unknown"
  params?: { count: number } | PluginParamInfo[]
  ports?: PluginPorts
  latency?: number
  name?: string
  vendor?: string
  version?: string
  headless?: boolean
  binaryDigest?: string
  description?: string
  features?: string[]
}

export interface PluginDeviceOptions {
  deviceId?: string
  id?: string
  hostPath?: string
  timeoutMs?: number
  startupTimeoutMs?: number
  maxBlockFrames?: number
  state?: string
  inventory?: Inventory
  pinnedDigest?: string
  trustedRoots?: string[]
}

export interface PluginDevice extends Device {
  readonly pluginId: string
  readonly deviceId: string
  readonly kind: "instrument" | "effect"
  readonly info: PluginInfo
  readonly latency: number
  readonly binaryPath?: string
  readonly binaryDigest?: string
  readonly extensions: PluginExtensions
  setParam(name: string, value: number): void
  process(left: Float32Array, right: Float32Array, context?: DeviceContext): void
  telemetry(): Record<string, number>
  describeParams(): PluginParamInfo[]
  saveState(): string
  loadState(state: string): void
  /** Native CLAP presets of this plugin (CLAP preset discovery). */
  listPresets(): { supported: boolean; presets: PluginPreset[] }
  /** Load a discovered native preset by load key; refreshes cached params. */
  loadPreset(p: { kind?: number; location?: string; loadKey: string }): void
  verifyBinary(): void
  dispose(): void
  readonly disposed: boolean
}

function pluginIdOf(entry: PluginDeviceEntry): string {
  const id = String(entry.id ?? "")
  const m = /^(clap|vst3):/.exec(id)
  if (m) return id.slice(m[0].length)
  return entry.pluginId ?? id
}

/** Process-request event record: note fields, cc fields or pitch bend, plus offset. */
interface WireEvent {
  offset: number
  pitch?: number
  velocity?: number
  durationFrames?: number
  cc?: number
  value?: number
  pitchBend?: number
  /** CLAP note expression (tuning semitones, pan -1..1, pressure/brightness 0..1) addressed by `pitch` = key. */
  noteExpr?: string
  [key: string]: unknown
}

/**
 * Create a live plugin device backed by an isolated clap-host / vst3-host worker process.
 * `params` values are CLAP native parameter values keyed by stable param id strings.
 */
export function createPluginDevice(
  entry: PluginDeviceEntry,
  params: Record<string, number> = {},
  sampleRate = 48000,
  opts: PluginDeviceOptions = {},
): PluginDevice {
  const pluginId = pluginIdOf(entry)
  const deviceId = opts.deviceId ?? opts.id ?? entry.id ?? pluginId
  const errInfo = { device: deviceId, plugin: entry.id ?? pluginId }
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate))
    throw new PluginError("BAD_REQUEST", `[device ${deviceId}, plugin ${pluginId}] invalid sample rate ${sampleRate}`, errInfo)

  // Verify trusted containment + actual binary digest before any native open.
  const verified = resolveVerified(entry, {
    inventory: opts.inventory,
    pinnedDigest: opts.pinnedDigest,
    deviceId,
    trustedRoots: opts.trustedRoots,
  })
  const worker = new PluginWorker({
    hostPath: hostPathFor(verified.entry.format, opts.hostPath ?? defaultHostPath()),
    deviceId,
    pluginId: entry.id ?? pluginId,
    timeoutMs: opts.timeoutMs ?? 2000,
    startupTimeoutMs: opts.startupTimeoutMs,
    trustedRoots: opts.trustedRoots ?? [dirname(verified.path)],
  })
  let disposed = false
  try {
    const opened = worker.open(verified.path, pluginId)
    const maxFrames = opts.maxBlockFrames ?? MAX_BLOCK_FRAMES
    const act = worker.activate(sampleRate, maxFrames)
    const latency = act.latency
    const paramList: PluginParamInfo[] = opened.params.map((p) => ({ ...p }))
    const byId = new Map(paramList.map((p) => [p.id, p]))
    const p: Params = {}
    for (const pinfo of paramList) p[pinfo.id] = pinfo.current
    // Precedence: restore the saved state first, then apply explicit score
    // param overrides on top of it (explicit params win).
    if (opts.state !== undefined) {
      worker.loadState(opts.state)
      const refreshed = worker.params()
      for (const pinfo of refreshed.params) {
        const spec = byId.get(pinfo.id)
        if (spec) spec.current = pinfo.current
        p[pinfo.id] = pinfo.current
      }
    }
    for (const [key, raw] of Object.entries(params)) {
      const spec = byId.get(key)
      if (!spec) throw new PluginError("NOT_FOUND", `[device ${deviceId}, plugin ${pluginId}] unknown param ${key}`, errInfo)
      if (typeof raw !== "number" || !Number.isFinite(raw))
        throw new PluginError("BAD_REQUEST", `[device ${deviceId}, plugin ${pluginId}] param ${key} must be a finite number`, errInfo)
      const v = Math.min(spec.max, Math.max(spec.min, raw))
      const cur = worker.setParam(Number(key), v)
      spec.current = cur
      p[key] = cur
    }
    const pending = new Map<number, number>()
    const stats = { frames: 0, blocks: 0, graph: opened.kind as "instrument" | "effect" }
    const device: PluginDevice = {
      id: deviceId,
      type: "plugin",
      params: p,
      latency,
      binaryPath: verified.path,
      binaryDigest: verified.binaryDigest,
      pluginId,
      deviceId,
      kind: opened.kind,
      info: opened.plugin,
      extensions: opened.extensions,
      get disposed(): boolean { return disposed },
      setParam(name: string, value: number): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed (phase=disposed; child not running (pid=none); bridge status=${Atomics.load(worker.bridge.ctrl, C_STATUS)}; elapsedMs=0)`, errInfo)
        const spec = byId.get(name)
        if (!spec) throw new PluginError("NOT_FOUND", `[device ${deviceId}] unknown param ${name}`, errInfo)
        if (typeof value !== "number" || !Number.isFinite(value))
          throw new PluginError("BAD_REQUEST", `[device ${deviceId}] ${name} must be a finite number`, errInfo)
        const v = Math.min(spec.max, Math.max(spec.min, value))
        p[name] = v
        spec.current = v
        pending.set(Number(name), v)
      },
      process(left: Float32Array, right: Float32Array, context?: DeviceContext): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed (phase=disposed; child not running (pid=none); bridge status=${Atomics.load(worker.bridge.ctrl, C_STATUS)}; elapsedMs=0)`, errInfo)
        const frames = left.length
        if (right.length !== frames)
          throw new PluginError("BAD_REQUEST", `[device ${deviceId}] stereo buffer length mismatch`, errInfo)
        if (frames === 0) return
        if (!Number.isInteger(frames) || frames > maxFrames)
          throw new PluginError("BAD_REQUEST", `[device ${deviceId}] block ${frames} exceeds max ${maxFrames}`, errInfo)
        const events: WireEvent[] = []
        const evs: DeviceEvent[] | undefined = context?.events
        if (evs && evs.length) {
          for (const ev of evs) {
            // Non-finite offsets serialize to null and would stall the split
            // path's offset scan (counts[NaN] is a no-op), dropping the event
            // and every later one. Reject here, before any dispatch.
            if (typeof ev.offset !== "number" || !Number.isFinite(ev.offset))
              throw new PluginError("BAD_REQUEST", `[device ${deviceId}] note offset must be finite`, errInfo)
            const offset = Math.min(frames - 1, Math.max(0, Math.round(ev.offset)))
            if ("cc" in ev) {
              if (typeof ev.value !== "number" || !Number.isFinite(ev.value))
                throw new PluginError("BAD_REQUEST", `[device ${deviceId}] cc ${ev.cc} value must be finite`, errInfo)
              events.push({ offset, cc: Math.round(Math.min(127, Math.max(0, ev.cc))), value: Math.round(Math.min(127, Math.max(0, ev.value))) })
            } else if ("pitchBend" in ev) {
              if (typeof ev.pitchBend !== "number" || !Number.isFinite(ev.pitchBend))
                throw new PluginError("BAD_REQUEST", `[device ${deviceId}] pitch bend must be finite`, errInfo)
              events.push({ offset, pitchBend: Math.min(12, Math.max(-12, ev.pitchBend)) })
            } else if ("expr" in ev) {
              if (typeof ev.value !== "number" || !Number.isFinite(ev.value))
                throw new PluginError("BAD_REQUEST", `[device ${deviceId}] note expression ${ev.expr} must be finite`, errInfo)
              events.push({ offset, noteExpr: ev.expr, pitch: Math.round(Math.min(127, Math.max(0, ev.key))), value: ev.value })
            } else {
              events.push({
                offset,
                pitch: Math.round(ev.pitch),
                velocity: Math.round(ev.velocity),
                durationFrames: Math.max(0, Math.round(ev.durationFrames)),
              })
            }
          }
        }
        const t = context?.transport
        const transport = t ? {
          bpm: t.bpm,
          songPosBeats: t.songPosBeats,
          songPosSeconds: t.songPosSeconds,
          barStartBeats: t.barStartBeats,
          barNumber: t.barNumber,
          tsigNum: t.tsigNum,
          tsigDenom: t.tsigDenom,
          playing: t.playing !== false,
        } : undefined
        const paramEvents: { id: number; value: number }[] = []
        for (const [id, value] of pending) paramEvents.push({ id, value })
        const timedParamEvents: { id: number; value: number; offset: number }[] = []
        const ctxParamEvents = context?.paramEvents
        if (ctxParamEvents && ctxParamEvents.length > 0) {
          for (const ev of ctxParamEvents) {
            const spec = byId.get(ev.parameter)
            if (!spec)
              throw new PluginError("NOT_FOUND", `[device ${deviceId}] unknown param ${ev.parameter}`, errInfo)
            if (typeof ev.value !== "number" || !Number.isFinite(ev.value))
              throw new PluginError("BAD_REQUEST", `[device ${deviceId}] ${ev.parameter} must be a finite number`, errInfo)
            if (typeof ev.offset !== "number" || !Number.isFinite(ev.offset))
              throw new PluginError("BAD_REQUEST", `[device ${deviceId}] ${ev.parameter} offset must be finite`, errInfo)
            const value = Math.min(spec.max, Math.max(spec.min, ev.value))
            const offset = Math.min(frames - 1, Math.max(0, Math.round(ev.offset)))
            timedParamEvents.push({ id: Number(ev.parameter), value, offset })
          }
          timedParamEvents.sort((a, b) => a.offset - b.offset)
        }
        // A note consumes five JSON arena nodes, a timed value four. At
        // most 1024 records fit with headroom in the 512 KiB native arena.
        // Cut only between frames, keeping every event at its exact sample.
        const maxRecords = 1024
        const ends: number[] = []
        if (events.length + paramEvents.length + timedParamEvents.length > maxRecords) {
          const counts = new Uint32Array(frames)
          counts[0] = paramEvents.length
          for (const e of events) counts[e.offset]++
          for (const e of timedParamEvents) counts[e.offset]++
          let used = 0
          for (let i = 0; i < frames; i++) {
            if (counts[i] > maxRecords)
              throw new PluginError("PLUGIN_EVENT_LIMIT",
                `[device ${deviceId}] ${counts[i]} events at frame ${i} exceed ${maxRecords}`, errInfo)
            if (used + counts[i] > maxRecords) { ends.push(i); used = 0 }
            used += counts[i]
          }
          events.sort((a, b) => a.offset - b.offset)
        }
        // Sidechain key and aux outputs only when the plugin exposes those buses; legacy plugins see neither.
        const outCount = opened.ports.audioOutBuses?.count ?? 1
        const scIn = opened.ports.audioInBuses?.hasSidechain ? context?.sidechain : undefined
        const aux = context?.aux
        if (aux) for (const bus of aux.keys())
          if (!Number.isInteger(bus) || bus < 1 || bus >= outCount)
            throw new PluginError("BAD_REQUEST", `[device ${deviceId}] output bus ${bus} not available (plugin has ${outCount})`, errInfo)
        const ioFor = (a: number, b: number): BusIO | undefined => scIn || aux?.size ? {
          sidechain: scIn && [scIn[0].subarray(a, b), scIn[1].subarray(a, b)],
          aux: aux && new Map([...aux].map(([k, [l, r]]) => [k, [l.subarray(a, b), r.subarray(a, b)] as StereoPair])),
        } : undefined
        if (!ends.length) {
          worker.process(left, right, frames, events, paramEvents, timedParamEvents, transport, ioFor(0, frames))
        } else {
          let start = 0, note = 0, param = 0
          for (const end of [...ends, frames]) {
            const ns = note, ps = param
            while (note < events.length && events[note].offset < end) note++
            while (param < timedParamEvents.length && timedParamEvents[param].offset < end) param++
            const relative = <T extends { offset: number }>(e: T) => ({ ...e, offset: e.offset - start })
            // ponytail: block-level transport repeats on every sub-block; add
            // per-sample transport interpolation if sub-blocks ever diverge.
            worker.process(left.subarray(start, end), right.subarray(start, end), end - start,
              events.slice(ns, note).map(relative), start === 0 ? paramEvents : [],
              timedParamEvents.slice(ps, param).map(relative), transport, ioFor(start, end))
            start = end
          }
        }
        for (const ev of timedParamEvents) {
          const name = String(ev.id)
          p[name] = ev.value
          byId.get(name)!.current = ev.value
        }
        pending.clear()
        stats.frames += frames
        stats.blocks += ends.length + 1
      },
      telemetry(): Record<string, number> {
        return {
          latency,
          frames: stats.frames,
          blocks: stats.blocks,
          params: paramList.length,
        }
      },
      describeParams(): PluginParamInfo[] {
        return paramList.map((spec) => ({ ...spec, current: spec.current }))
      },
      verifyBinary(): void {
        // Re-hash actual binary bytes (cache invalidated on path/size/mtime/inode change)
        // and compare against the digest verified at creation + inventory/pin.
        resolveVerified(entry, {
          inventory: opts.inventory,
          pinnedDigest: opts.pinnedDigest ?? verified.binaryDigest,
          deviceId,
          trustedRoots: opts.trustedRoots,
        })
      },
      saveState(): string {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed (phase=disposed; child not running (pid=none); bridge status=${Atomics.load(worker.bridge.ctrl, C_STATUS)}; elapsedMs=0)`, errInfo)
        for (const [id, value] of pending) worker.setParam(id, value)
        pending.clear()
        return worker.saveState()
      },
      loadState(state: string): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed (phase=disposed; child not running (pid=none); bridge status=${Atomics.load(worker.bridge.ctrl, C_STATUS)}; elapsedMs=0)`, errInfo)
        worker.loadState(state)
        pending.clear()
        const refreshed = worker.params()
        for (const pinfo of refreshed.params) {
          const spec = byId.get(pinfo.id)
          if (spec) {
            spec.current = pinfo.current
            if (pinfo.min !== undefined) spec.min = pinfo.min
            if (pinfo.max !== undefined) spec.max = pinfo.max
            if (pinfo.default !== undefined) spec.default = pinfo.default
            if (pinfo.choices !== undefined) spec.choices = pinfo.choices
          }
          p[pinfo.id] = pinfo.current
        }
      },
      listPresets(): { supported: boolean; presets: PluginPreset[] } {
        return worker.presets()
      },
      loadPreset(preset: { kind?: number; location?: string; loadKey: string }): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed (phase=disposed; child not running (pid=none); bridge status=${Atomics.load(worker.bridge.ctrl, C_STATUS)}; elapsedMs=0)`, errInfo)
        worker.loadPreset(preset)
        pending.clear()
        const refreshed = worker.params()
        for (const pinfo of refreshed.params) {
          const spec = byId.get(pinfo.id)
          if (spec) spec.current = pinfo.current
          p[pinfo.id] = pinfo.current
        }
      },
      dispose(): void {
        if (disposed) return
        disposed = true
        worker.dispose()
      },
    }
    return device
  } catch (e) {
    worker.dispose()
    throw e
  }
}

export { MAX_BLOCK_FRAMES }
export type { PluginInfo, PluginParamInfo, PluginPortInfo, PluginPorts, PluginExtensions, PluginPreset }
