// studio/plugins/freeze.ts — pure offline render helpers for plugin devices
// (freezing to an asset) and a determinism check (render twice, compare digests).
import { createHash } from "node:crypto"
import type { DeviceEvent } from "../devices.ts"
import type { PluginDevice } from "./client.ts"

export interface FreezeEvent {
  frame: number                  // absolute start frame
  pitch: number
  velocity: number
  durationFrames: number
}

export interface FreezeOptions {
  frames?: number                // explicit render length; default end of last event
  tailFrames?: number            // extra frames after last event when frames omitted
  blockFrames?: number           // default 256
  bpm?: number
  events?: FreezeEvent[]
}

export function defaultFreezeFrames(events: FreezeEvent[], tailFrames = 0): number {
  let end = 0
  for (const e of events) end = Math.max(end, e.frame + e.durationFrames)
  return Math.max(0, end + tailFrames)
}

/** Render a single plugin device with silence input and scheduled notes to stereo Float32.
 *  Pure: no files, deterministic for deterministic plugins. Caller owns/disposes device. */
export function renderPlugin(device: PluginDevice, options: FreezeOptions = {}): [Float32Array, Float32Array] {
  const events = [...(options.events ?? [])].sort((a, b) => a.frame - b.frame)
  const frames = options.frames ?? defaultFreezeFrames(events, options.tailFrames ?? 0)
  if (!Number.isInteger(frames) || frames < 0) throw new RangeError(`frames must be a non-negative integer, got ${frames}`)
  const blockFrames = options.blockFrames ?? 256
  if (!Number.isInteger(blockFrames) || blockFrames < 1 || blockFrames > 4096)
    throw new RangeError(`blockFrames must be 1..4096, got ${blockFrames}`)
  const outL = new Float32Array(frames)
  const outR = new Float32Array(frames)
  const scratchL = new Float32Array(blockFrames)
  const scratchR = new Float32Array(blockFrames)
  let ptr = 0
  for (let blockStart = 0; blockStart < frames; blockStart += blockFrames) {
    const n = Math.min(blockFrames, frames - blockStart)
    const L = scratchL.subarray(0, n)
    const R = scratchR.subarray(0, n)
    L.fill(0)
    R.fill(0)
    const devEvents: DeviceEvent[] = []
    while (ptr < events.length && events[ptr].frame < blockStart + n) {
      const e = events[ptr++]
      if (e.frame >= blockStart) {
        devEvents.push({
          offset: e.frame - blockStart,
          pitch: e.pitch,
          velocity: e.velocity,
          durationFrames: e.durationFrames,
        })
      }
    }
    device.process(L, R, { bpm: options.bpm ?? 120, events: devEvents })
    outL.set(L, blockStart)
    outR.set(R, blockStart)
  }
  return [outL, outR]
}

/** Render an ordered device chain (instrument → effects) over the same block schedule. */
export function renderPluginChain(devices: PluginDevice[], options: FreezeOptions = {}): [Float32Array, Float32Array] {
  const events = [...(options.events ?? [])].sort((a, b) => a.frame - b.frame)
  const frames = options.frames ?? defaultFreezeFrames(events, options.tailFrames ?? 0)
  if (!Number.isInteger(frames) || frames < 0) throw new RangeError(`frames must be a non-negative integer, got ${frames}`)
  const blockFrames = options.blockFrames ?? 256
  if (!Number.isInteger(blockFrames) || blockFrames < 1 || blockFrames > 4096)
    throw new RangeError(`blockFrames must be 1..4096, got ${blockFrames}`)
  const outL = new Float32Array(frames)
  const outR = new Float32Array(frames)
  const scratchL = new Float32Array(blockFrames)
  const scratchR = new Float32Array(blockFrames)
  let ptr = 0
  for (let blockStart = 0; blockStart < frames; blockStart += blockFrames) {
    const n = Math.min(blockFrames, frames - blockStart)
    const L = scratchL.subarray(0, n)
    const R = scratchR.subarray(0, n)
    L.fill(0)
    R.fill(0)
    const devEvents: DeviceEvent[] = []
    while (ptr < events.length && events[ptr].frame < blockStart + n) {
      const e = events[ptr++]
      if (e.frame >= blockStart) {
        devEvents.push({
          offset: e.frame - blockStart,
          pitch: e.pitch,
          velocity: e.velocity,
          durationFrames: e.durationFrames,
        })
      }
    }
    const ctx = { bpm: options.bpm ?? 120, events: devEvents }
    for (const dev of devices) dev.process(L, R, ctx)
    outL.set(L, blockStart)
    outR.set(R, blockStart)
  }
  return [outL, outR]
}

/** sha256 of stereo Float32 PCM (little-endian byte order). */
export function stereoDigest(left: Float32Array, right: Float32Array): string {
  const h = createHash("sha256")
  const buf = new Uint8Array(8)
  const dv = new DataView(buf.buffer)
  for (let i = 0; i < left.length; i++) {
    dv.setFloat32(0, left[i], true)
    dv.setFloat32(4, right[i], true)
    h.update(buf)
  }
  return h.digest("hex")
}

export function renderDigest(left: Float32Array, right: Float32Array): string {
  return stereoDigest(left, right)
}

export interface DeterminismResult {
  deterministic: boolean
  digestA: string
  digestB: string
}

/** Render twice from fresh devices and compare output digests. */
export function checkDeterminism(
  createDevice: () => PluginDevice,
  options: FreezeOptions = {},
): DeterminismResult {
  const a = createDevice()
  let la: Float32Array, ra: Float32Array
  try { [la, ra] = renderPlugin(a, options) } finally { a.dispose() }
  const b = createDevice()
  let lb: Float32Array, rb: Float32Array
  try { [lb, rb] = renderPlugin(b, options) } finally { b.dispose() }
  const digestA = stereoDigest(la, ra)
  const digestB = stereoDigest(lb, rb)
  return { deterministic: digestA === digestB, digestA, digestB }
}
