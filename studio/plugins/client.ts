// studio/plugins/client.ts — out-of-process plugin client.
// main thread <-> worker thread (SharedArrayBuffer + Atomics.wait) <-> clap-host
// child process (newline JSON control + length-prefixed binary audio frames).
// Device.process stays synchronous so studio/bounce.ts can drive it unchanged.
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import type { Device, DeviceContext, DeviceEvent } from "../devices.ts"
import type { Params } from "../types.ts"
import {
  createBridge, C_REQ_LEN, C_RESP_LEN, C_STATUS,
  MAX_BLOCK_FRAMES, REQ_MAX, type Bridge,
  type PluginExtensions, type PluginInfo, type PluginParamInfo, type PluginPortInfo, type PluginPorts,
} from "./protocol.ts"
import { defaultHostPath } from "./build.ts"

export type PluginErrorCode =
  | "PLUGIN_CRASHED"
  | "PLUGIN_TIMEOUT"
  | "UNSUPPORTED"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "LOAD_FAILED"
  | "STATE_FAILED"
  | "NOT_LOADED"
  | "NOT_ACTIVE"
  | "ACTIVATE_FAILED"
  | "PROCESS_FAILED"
  | (string & {})

export class PluginError extends Error {
  code: PluginErrorCode
  device?: string
  plugin?: string
  constructor(code: PluginErrorCode, message: string, info: { device?: string; plugin?: string } = {}) {
    super(message)
    this.name = "PluginError"
    this.code = code
    this.device = info.device
    this.plugin = info.plugin
  }
}

export interface PluginWorkerOptions {
  hostPath?: string
  deviceId?: string
  pluginId?: string
  timeoutMs?: number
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

const WORKER_FILE = fileURLToPath(new URL("./worker.ts", import.meta.url))
const decoder = new TextDecoder()
const encoder = new TextEncoder()

export class PluginWorker {
  readonly bridge: Bridge
  readonly deviceId: string
  readonly pluginId: string
  readonly timeoutMs: number
  private worker: Worker
  private closed = false
  private info: PluginOpenResult | null = null
  private workerFailure = ""

  constructor(opts: PluginWorkerOptions = {}) {
    this.deviceId = opts.deviceId ?? ""
    this.pluginId = opts.pluginId ?? ""
    this.timeoutMs = opts.timeoutMs ?? 2000
    this.bridge = createBridge()
    const hostPath = opts.hostPath ?? defaultHostPath()
    this.worker = new Worker(WORKER_FILE, {
      workerData: { sab: this.bridge.sab, hostPath, timeoutMs: this.timeoutMs },
    })
    try { this.worker.unref() } catch { /* older Bun */ }
    this.worker.on("error", (e) => {
      this.workerFailure = `worker error: ${e instanceof Error ? e.message : String(e)}`
    })
    this.worker.on("exit", (code) => {
      if (!this.closed) this.workerFailure = `worker exited code=${code}`
    })
  }

  private fail(code: PluginErrorCode, message: string): never {
    throw new PluginError(code, message, { device: this.deviceId, plugin: this.pluginId })
  }

  private call<T = Record<string, unknown>>(
    op: string,
    fields: Record<string, unknown> = {},
    audio?: { left: Float32Array; right: Float32Array; frames: number },
    timeoutOverrideMs?: number,
  ): T {
    if (this.closed) this.fail("PLUGIN_CRASHED", "plugin device disposed")
    const { ctrl, bridge } = { ctrl: this.bridge.ctrl, bridge: this.bridge }
    const reqText = JSON.stringify({ ...fields, op })
    const bytes = encoder.encode(reqText)
    if (bytes.length > REQ_MAX) this.fail("BAD_REQUEST", `request too large (${bytes.length} > ${REQ_MAX})`)
    bridge.req.set(bytes, 0)
    Atomics.store(ctrl, C_REQ_LEN, bytes.length)
    if (audio) {
      if (audio.left.length < audio.frames || audio.right.length < audio.frames) this.fail("BAD_REQUEST", "audio buffer too small")
      soundCopyInto(bridge, audio.left, audio.right, audio.frames)
    }
    Atomics.store(ctrl, C_STATUS, 1)
    Atomics.notify(ctrl, C_STATUS, 1)
    const timeout = timeoutOverrideMs ?? this.timeoutMs
    const wait = Atomics.wait(ctrl, C_STATUS, 1, timeout + 2000)
    if (wait === "timed-out") {
      const observed = Atomics.load(ctrl, C_STATUS)
      const respLen = Atomics.load(ctrl, C_RESP_LEN)
      this.closed = true
      try { void this.worker.terminate() } catch { /* ignore */ }
      const diag = `bridge status=${observed} respLen=${respLen} reqLen=${bytes.length}${this.workerFailure ? `, ${this.workerFailure}` : ""}`
      this.fail("PLUGIN_TIMEOUT", `plugin worker did not answer within ${timeout}ms (${diag})`)
    }
    const status = Atomics.load(ctrl, C_STATUS)
    const respLen = Atomics.load(ctrl, C_RESP_LEN)
    if (status !== 2 && status !== 3) {
      Atomics.store(ctrl, C_STATUS, 0)
      Atomics.notify(ctrl, C_STATUS, 1)
      this.fail("PLUGIN_CRASHED", `invalid bridge status ${status} (respLen=${respLen}${this.workerFailure ? `, ${this.workerFailure}` : ""})`)
    }
    if (respLen < 0 || respLen > bridge.resp.length) {
      Atomics.store(ctrl, C_STATUS, 0)
      Atomics.notify(ctrl, C_STATUS, 1)
      this.fail("PLUGIN_CRASHED", `invalid response length ${respLen} (bridge status=${status}${this.workerFailure ? `, ${this.workerFailure}` : ""})`)
    }
    const text = decoder.decode(bridge.resp.subarray(0, respLen))
    Atomics.store(ctrl, C_STATUS, 0)
    Atomics.notify(ctrl, C_STATUS, 1)
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      this.fail("PLUGIN_CRASHED", `invalid JSON from plugin worker (bridge status=${status}, respLen=${respLen}${this.workerFailure ? `, ${this.workerFailure}` : ""})`)
    }
    if (status !== 2 || parsed.ok !== true) {
      let code = typeof parsed.code === "string" ? parsed.code : "PLUGIN_CRASHED"
      const detail = typeof parsed.error === "string" && parsed.error.trim().length > 0
        ? parsed.error
        : `plugin error (bridge status=${status}, respLen=${respLen}, code=${code}${this.workerFailure ? `, ${this.workerFailure}` : ""})`
      if (code === "UNKNOWN_OP") code = "BAD_REQUEST"
      if (this.deviceId || this.pluginId) {
        const tag = [this.deviceId ? `device ${this.deviceId}` : "", this.pluginId ? `plugin ${this.pluginId}` : ""]
          .filter(Boolean).join(", ")
        this.fail(code, `[${tag}] ${detail}`)
      }
      this.fail(code, detail)
    }
    if (audio && op === "process") {
      soundCopyOut(bridge, audio.left, audio.right, audio.frames)
    }
    return parsed as T
  }

  open(path: string, plugin: string): PluginOpenResult {
    const res = this.call<PluginOpenResult>("init", { path, plugin })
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
    return this.call("activate", { sampleRate, maxFrames })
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
  ): void {
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES)
      this.fail("BAD_REQUEST", `frames must be 1..${MAX_BLOCK_FRAMES}`)
    this.call("process", { frames, events, params }, { left, right, frames })
  }

  saveState(): string {
    const res = this.call<{ state: string }>("save_state", {})
    return res.state
  }

  loadState(state: string): void {
    this.call("load_state", { state })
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
      } catch { /* ignore */ }
    }
    try { void this.worker.terminate() } catch { /* ignore */ }
  }
}

function soundCopyInto(bridge: Bridge, left: Float32Array, right: Float32Array, frames: number): void {
  bridge.audioL.set(left.subarray(0, frames), 0)
  bridge.audioR.set(right.subarray(0, frames), 0)
}

function soundCopyOut(bridge: Bridge, left: Float32Array, right: Float32Array, frames: number): void {
  left.set(bridge.audioL.subarray(0, frames), 0)
  right.set(bridge.audioR.subarray(0, frames), 0)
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
  maxBlockFrames?: number
  state?: string
}

export interface PluginDevice extends Device {
  readonly pluginId: string
  readonly deviceId: string
  readonly kind: "instrument" | "effect"
  readonly info: PluginInfo
  readonly latency: number
  readonly extensions: PluginExtensions
  setParam(name: string, value: number): void
  process(left: Float32Array, right: Float32Array, context?: DeviceContext): void
  telemetry(): Record<string, number>
  describeParams(): PluginParamInfo[]
  saveState(): string
  loadState(state: string): void
  dispose(): void
  readonly disposed: boolean
}

function pluginIdOf(entry: PluginDeviceEntry): string {
  const id = String(entry.id ?? "")
  if (id.startsWith("clap:")) return id.slice(5)
  return entry.pluginId ?? id
}

/**
 * Create a live plugin device backed by an isolated clap-host worker process.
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
  const errInfo = { device: deviceId, plugin: pluginId }
  if (entry.status === "unsupported" || (entry.format !== undefined && entry.format !== "clap")) {
    throw new PluginError(
      "UNSUPPORTED",
      `[device ${deviceId}, plugin ${pluginId}] ${entry.reason ?? `unsupported format ${entry.format ?? "unknown"}`}`,
      errInfo,
    )
  }
  if (!entry.path) throw new PluginError("NOT_FOUND", `[device ${deviceId}, plugin ${pluginId}] plugin path missing`, errInfo)
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate))
    throw new PluginError("BAD_REQUEST", `[device ${deviceId}, plugin ${pluginId}] invalid sample rate ${sampleRate}`, errInfo)

  const worker = new PluginWorker({
    hostPath: opts.hostPath ?? defaultHostPath(),
    deviceId,
    pluginId: entry.id ?? pluginId,
    timeoutMs: opts.timeoutMs ?? 2000,
  })
  let disposed = false
  try {
    const opened = worker.open(entry.path, pluginId)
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
      pluginId,
      deviceId,
      kind: opened.kind,
      info: opened.plugin,
      extensions: opened.extensions,
      get disposed(): boolean { return disposed },
      setParam(name: string, value: number): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed`, errInfo)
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
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed`, errInfo)
        const frames = left.length
        if (right.length !== frames)
          throw new PluginError("BAD_REQUEST", `[device ${deviceId}] stereo buffer length mismatch`, errInfo)
        if (frames === 0) return
        if (!Number.isInteger(frames) || frames > maxFrames)
          throw new PluginError("BAD_REQUEST", `[device ${deviceId}] block ${frames} exceeds max ${maxFrames}`, errInfo)
        const events: Record<string, unknown>[] = []
        const evs: DeviceEvent[] | undefined = context?.events
        if (evs && evs.length) {
          for (const ev of evs) {
            events.push({
              offset: Math.max(0, Math.round(ev.offset)),
              pitch: Math.round(ev.pitch),
              velocity: Math.round(ev.velocity),
              durationFrames: Math.max(0, Math.round(ev.durationFrames)),
            })
          }
        }
        const paramEvents: { id: number; value: number }[] = []
        for (const [id, value] of pending) paramEvents.push({ id, value })
        worker.process(left, right, frames, events, paramEvents)
        pending.clear()
        stats.frames += frames
        stats.blocks += 1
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
      saveState(): string {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed`, errInfo)
        for (const [id, value] of pending) worker.setParam(id, value)
        pending.clear()
        return worker.saveState()
      },
      loadState(state: string): void {
        if (disposed) throw new PluginError("PLUGIN_CRASHED", `[device ${deviceId}] device disposed`, errInfo)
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
export type { PluginInfo, PluginParamInfo, PluginPortInfo, PluginPorts, PluginExtensions }
