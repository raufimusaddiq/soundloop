// studio/plugins/protocol.ts — shared-memory bridge layout between the main
// thread and the per-plugin worker thread. Fixed, bounded regions; no per-block
// allocation on the transport path.

export const CTRL_WORDS = 16
export const CTRL_BYTES = CTRL_WORDS * 4
// One bounded state transport end to end: native MAX_STATE = 4 MiB raw,
// base64 carries it in a JSON control line; request/response/line buffers share
// that bound (same formula as host/clap-host.c MAX_LINE).
export const STATE_MAX_BYTES = 4 * 1024 * 1024
export const STATE_B64_MAX = 4 * Math.ceil(STATE_MAX_BYTES / 3)
export const TRANSPORT_MAX = STATE_B64_MAX + 64 * 1024
export const REQ_MAX = TRANSPORT_MAX
export const RESP_MAX = TRANSPORT_MAX
export const ERR_MAX = 4096
export const MAX_BLOCK_FRAMES = 4096

export const OFFSET_REQ = CTRL_BYTES
export const OFFSET_RESP = OFFSET_REQ + REQ_MAX
export const OFFSET_ERR = OFFSET_RESP + RESP_MAX
export const OFFSET_AUDIO = (OFFSET_ERR + ERR_MAX + 7) & ~7
export const SAB_BYTES = OFFSET_AUDIO + MAX_BLOCK_FRAMES * 2 * 4

// ctrl indices
export const C_STATUS = 0 // 0 idle, 1 request ready, 2 ok response, 3 error response
export const C_REQ_LEN = 2
export const C_RESP_LEN = 3

export interface Bridge {
  sab: SharedArrayBuffer
  ctrl: Int32Array
  req: Uint8Array
  resp: Uint8Array
  err: Uint8Array
  audioL: Float32Array
  audioR: Float32Array
  rawAudio: Uint8Array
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
  choices?: string[] | null
}

export interface PluginPortInfo {
  id: number
  name: string
  channels: number
  type: string
}

export interface PluginPorts {
  audioInputs: PluginPortInfo[]
  audioOutputs: PluginPortInfo[]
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
}
