/** One linear gesture relative to a note's onset. Endpoints hold outside the ramp. */
export interface NoteRamp { from: number; to: number; ticks: number; at?: number }
export interface Note {
  id: string
  at: number
  duration: number
  pitch: number
  velocity: number
  bendCents?: NoteRamp
  expression?: NoteRamp
}
export interface Pattern { id: string; length: number; notes: Note[] }
export interface Clip { pattern: string; at: number; repeats: number; transpose: number }
export interface Track {
  id: string
  name: string
  clips: Clip[]
  output?: string
  gainDb?: number
  pan?: number
  mute?: boolean
  solo?: boolean
  frozen?: FrozenTrack
}
export type Params = Record<string, number | string | boolean>
export interface FrozenTrack {
  chain: { id: string; owner: string; order: string[] } | null
  createdChain?: string
  sampler: string
  asset: string
  pattern: string
  // Pre-freeze arrangement end (last note end tick) and the tail the baked
  // asset carries past it. A later bounce clamps the frozen-pattern note to
  // endTick and counts bakedTailMs once, so the default window survives
  // freeze/thaw instead of re-counting the baked tail.
  endTick?: number
  bakedTailMs?: number
  clips: Clip[]
  gainDb?: number
  pan?: number
  bakedAutomation?: AutomationLane[]
  incomingSends?: Send[]
  automationOrder?: string[]
  sendOrder?: string[]
  assetsExisted?: boolean
  devicesExisted?: boolean
  chainsExisted?: boolean
}
export interface Device {
  id: string
  type: string
  asset?: string
  source?: string
  plugin?: string
  version?: string
  state?: string
  binaryDigest?: string
  params: Params
  key?: { track: string; tap: "postInsert" | "postFader" }
}
export interface Bus {
  id: string
  name?: string
  output: string
  gainDb?: number
  pan?: number
}
export interface AutomationTarget {
  kind: "track" | "bus" | "return" | "send"
  id: string
  parameter: "gainDb" | "pan"
}
export interface Send {
  id: string
  from: string
  to: string
  tap: "postFader" | "postInsert"
  gainDb: number
}
export interface AutomationLane {
  id: string
  device?: string
  parameter?: string
  target?: AutomationTarget
  unit: string
  curve: "linear" | "step" | "exp" | "log" | "scurve" | "hold"
  points: { tick: number; value: number }[]
}
export interface Score {
  version: 1
  bpm: number
  tracks: Track[]
  patterns: Pattern[]
  devices?: Device[]
  chains?: { id: string; owner: string; order: string[] }[]
  returns?: { id: string; output: string; gainDb?: number; pan?: number }[]
  buses?: Bus[]
  sends?: Send[]
  automation?: AutomationLane[]
  assets?: { id: string; hash: string; meta?: Record<string, unknown> }[]
  packages?: { id: string; version: string; hash: string }[]
}
