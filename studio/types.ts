export interface Note {
  id: string
  at: number
  duration: number
  pitch: number
  velocity: number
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
}
export type Params = Record<string, number | string | boolean>
export interface Device {
  id: string
  type: string
  asset?: string
  params: Params
  key?: { track: string; tap: "postInsert" | "postFader" }
}
export interface Score {
  version: 1
  bpm: number
  tracks: Track[]
  patterns: Pattern[]
  devices?: Device[]
  chains?: { id: string; owner: string; order: string[] }[]
  returns?: { id: string; output: string; gainDb?: number }[]
  sends?: { id: string; from: string; to: string; tap: "postFader" | "postInsert"; gainDb: number }[]
  automation?: { id: string; device: string; parameter: string; unit: string; curve: "linear" | "step"; points: {tick: number; value: number}[] }[]
  assets?: { id: string; hash: string; meta?: Record<string, unknown> }[]
  packages?: { id: string; version: string; hash: string }[]
}
