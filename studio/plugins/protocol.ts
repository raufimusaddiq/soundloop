// studio/plugins/protocol.ts — shared-memory bridge layout between the main
// thread and the per-plugin worker thread. Fixed, bounded regions; no per-block
// allocation on the transport path.

export const CTRL_WORDS = 24
export const CTRL_BYTES = CTRL_WORDS * 4
// State: up to 64 MiB raw (STATE_MAX_BYTES). States <= STATE_INLINE_MAX travel
// base64 inside the JSON control line; larger ones move as binary temp files in
// a per-worker private dir, so request/response/line buffers stay small (same
// formula as host/clap_host.rs MAX_LINE) and never balloon for big states.
export const STATE_MAX_BYTES = 64 * 1024 * 1024
export const STATE_INLINE_MAX = 256 * 1024
export const STATE_B64_MAX = 4 * Math.ceil(STATE_INLINE_MAX / 3)
export const TRANSPORT_MAX = STATE_B64_MAX + 64 * 1024
export const REQ_MAX = TRANSPORT_MAX
export const RESP_MAX = TRANSPORT_MAX
export const ERR_MAX = 4096
export const MAX_BLOCK_FRAMES = 4096
export const MAX_OUT_BUSES = 8

export const OFFSET_REQ = CTRL_BYTES
// Request and response share one sequentially-reused region: the main thread
// blocks until the response is read, and the worker decodes the request before
// writing the response. Keeping the total SAB small stays below Bun/JSC's
// large-SAB threshold, where worker event-loop wakeups stall under load.
export const OFFSET_RESP = OFFSET_REQ
export const OFFSET_ERR = (OFFSET_REQ + Math.max(REQ_MAX, RESP_MAX) + 7) & ~7
export const OFFSET_AUDIO = (OFFSET_ERR + ERR_MAX + 7) & ~7
// Audio region: MAX_AUDIO_PAIRS stereo pairs. Request audio is main (pair 0)
// plus an optional sidechain (pair 1); response audio is output bus b in pair b.
// Bus 1 output overwrites the sidechain input, which is only safe because the
// worker has fully sent the request before the response is read back.
export const MAX_AUDIO_PAIRS = MAX_OUT_BUSES
export const PAIR_BYTES = MAX_BLOCK_FRAMES * 4
export const SAB_BYTES = OFFSET_AUDIO + MAX_AUDIO_PAIRS * 2 * PAIR_BYTES

// Shared-memory audio transport (opt-in, negotiated per worker): one
// memory-mapped file per host child, audio pairs at SHM_HEADER_BYTES.
// Pair index = bus index (0 main in/out, 1 sidechain in / aux1 out, ...),
// matching the SAB pairs layout. Rust side: host_common.rs SHM_* consts.
export const SHM_MAGIC = 0x316d6853
export const SHM_VERSION = 1
export const SHM_PAIR_FRAMES = MAX_BLOCK_FRAMES
export const SHM_MAX_PAIRS = 10
export const SHM_HEADER_BYTES = 65536
export const SHM_PAIR_BYTES = SHM_PAIR_FRAMES * 4
export const SHM_BYTES = SHM_HEADER_BYTES + SHM_MAX_PAIRS * 2 * SHM_PAIR_BYTES

// ctrl indices
export const C_STATUS = 0 // 0 idle, 1 request ready, 2 ok response, 3 error response (also the worker's "I am exiting" failure of an in-flight request)
export const C_REQ_LEN = 2
export const C_RESP_LEN = 3
export const C_SENT_AT = 4 // low 32 bits of Date.now() at request send (per-block deadline origin)
export const C_CHILD_PID = 5 // live clap-host child pid, 0 when none
export const C_PHASE = 6 // worker phase code (0 idle, 1 spawn, 2 wait-request, 3 write, 4 await-host, 5 parse, 6 respond)
export const C_PHASE_AT = 7 // low 32 bits of Date.now() when C_PHASE last changed
export const C_PHASE_AT_BASE = 8 // per-phase first-entry timestamps at words 8..15 (phase 0..7)
export const DEFAULT_STARTUP_TIMEOUT_MS = 30000 // generous child spawn/dlopen/init/activate budget

// Worker-thread liveness. The main thread sits in a synchronous Atomics.wait
// for the whole request, so the Worker "exit"/"error" events (delivered on the
// main event loop) cannot run until it returns: they are useless for failing a
// call fast. The worker therefore reports its own lifecycle through shared
// memory, and the main thread polls these words in bounded wait slices.
export const C_WORKER_STATE = 16 // WS_BOOTING -> WS_READY -> WS_EXITED (written by the worker)
export const C_HEARTBEAT = 17 // counter the worker bumps on every phase change and every WORKER_HEARTBEAT_MS
export const C_EXIT_CODE = 18 // process exit code the worker reported with WS_EXITED
export const C_SHM_ACTIVE = 19 // 1 while the worker's SHM audio transport is genuinely attached (B5)
/** Worker module not running yet (also: never loaded, e.g. a missing bundled worker entry). */
export const WS_BOOTING = 0
/** Worker event loop is up and serving requests. */
export const WS_READY = 1
/** Worker announced its own exit (process.exit, uncaught exception, natural end). */
export const WS_EXITED = 2
/** Worker event-loop heartbeat period; only ticks while the worker is not blocked in its idle wait. */
export const WORKER_HEARTBEAT_MS = 100
/** Max time a worker thread may take to reach WS_READY, measured from construction. */
export const DEFAULT_WORKER_BOOT_MS = 10000
/** Max time a READY worker may go without any heartbeat while a request is in flight. */
export const DEFAULT_WORKER_STALL_MS = 5000
/** Length of one bounded Atomics.wait slice on the main thread (liveness poll period). */
export const LIVENESS_SLICE_MS = 100

export interface Bridge {
  sab: SharedArrayBuffer
  ctrl: Int32Array
  req: Uint8Array
  resp: Uint8Array
  err: Uint8Array
  audioL: Float32Array
  audioR: Float32Array
  rawAudio: Uint8Array
  /** Stereo pairs (index = bus); pair 0 is audioL/audioR. */
  pairs: { l: Float32Array; r: Float32Array }[]
}

export function createBridge(): Bridge {
  const sab = new SharedArrayBuffer(SAB_BYTES)
  const ctrl = new Int32Array(sab, 0, CTRL_WORDS)
  return {
    sab,
    ctrl,
    req: new Uint8Array(sab, OFFSET_REQ, REQ_MAX),
    resp: new Uint8Array(sab, OFFSET_RESP, RESP_MAX),
    err: new Uint8Array(sab, OFFSET_ERR, ERR_MAX),
    audioL: new Float32Array(sab, OFFSET_AUDIO, MAX_BLOCK_FRAMES),
    audioR: new Float32Array(sab, OFFSET_AUDIO + MAX_BLOCK_FRAMES * 4, MAX_BLOCK_FRAMES),
    rawAudio: new Uint8Array(sab, OFFSET_AUDIO, MAX_BLOCK_FRAMES * 2 * 4),
    pairs: Array.from({ length: MAX_AUDIO_PAIRS }, (_, b) => ({
      l: new Float32Array(sab, OFFSET_AUDIO + b * 2 * PAIR_BYTES, MAX_BLOCK_FRAMES),
      r: new Float32Array(sab, OFFSET_AUDIO + (b * 2 + 1) * PAIR_BYTES, MAX_BLOCK_FRAMES),
    })),
  }
}

export interface PluginParamInfo {
  id: string
  name: string
  module: string
  min: number
  max: number
  default: number
  current: number
  stepped: boolean
  automatable: boolean
  hidden?: boolean
  readonly?: boolean
  writable?: boolean
  choices?: string[] | null
}

export type PluginErrorCode =
  | "PLUGIN_CRASHED"
  | "PLUGIN_TIMEOUT"
  | "PLUGIN_UNTRUSTED"
  | "PLUGIN_MISMATCH"
  | "PLUGIN_MISSING"
  | "UNSUPPORTED"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "LOAD_FAILED"
  | "STATE_FAILED"
  | "STATE_TOO_LARGE"
  | "NOT_LOADED"
  | "NOT_ACTIVE"
  | "ACTIVATE_FAILED"
  | "PROCESS_FAILED"
  | (string & {})

export class PluginError extends Error {
  code: PluginErrorCode
  device?: string
  plugin?: string
  expected?: string
  actual?: string | null
  constructor(
    code: PluginErrorCode,
    message: string,
    info: { device?: string; plugin?: string; expected?: string; actual?: string | null } = {},
  ) {
    super(message)
    this.name = "PluginError"
    this.code = code
    this.device = info.device
    this.plugin = info.plugin
    this.expected = info.expected
    this.actual = info.actual
  }
}

export interface PluginPortInfo {
  id: number
  name: string
  channels: number
  type: string
}

/** Audio bus summary reported by the host: input bus 0 is main, bus 1 (when present) the sidechain. */
export interface PluginAudioInBuses { count: number; names: string[]; hasSidechain: boolean }
export interface PluginAudioOutBuses { count: number; names: string[] }

export interface PluginPorts {
  audioInputs: PluginPortInfo[]
  audioOutputs: PluginPortInfo[]
  audioInBuses?: PluginAudioInBuses
  audioOutBuses?: PluginAudioOutBuses
  noteInputs: number
  noteOutputs: number
}

export interface PluginInfo {
  id: string
  name: string
  vendor: string
  version: string
  description?: string
  features?: string[]
}

export interface PluginExtensions {
  params: boolean
  state: boolean
  latency: boolean
  audioPorts: boolean
  notePorts: boolean
  tail?: boolean
  gui?: boolean
  presetLoad?: boolean
}

/** One native CLAP preset from preset discovery; loaded via CLAP_EXT_PRESET_LOAD
 *  `from_location(locationKind, location, loadKey)`. */
export interface PluginPreset {
  name: string
  loadKey: string | null
  flags?: number
  plugin?: string | null
}
