// Sample library host: WAV/FLAC metadata import, hashing, store, filter,
// similarity ranking and non-destructive clip resolution. No decoding,
// rendering or audio generation: headers and math only.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export const PPQ = 960

export interface SampleFeatures {
  attackMs?: number
  centroidHz?: number
  decayMs?: number
}
export interface SampleMeta {
  source?: string
  tags?: string[]
  bpm?: number
  key?: string
  role?: string
  features?: SampleFeatures
}
export interface SampleRecord {
  id: string            // sha256 of the original bytes; doubles as the hash
  hash: string
  source: string
  path?: string
  format: "wav" | "flac"
  frames: number
  channels: number
  sampleRate: number
  bitDepth: number
  durationSec: number
  bytes: number
  tags: string[]        // supplied tags, never estimates
  bpm?: number          // supplied; estimates live in features when measured
  key?: string
  role?: string
  features: SampleFeatures
}

function int(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${label} must be an integer ${min}..${max}, got ${String(value)}`)
  return value
}

export function ticksToFrames(tick: number, bpm: number, sampleRate: number): number {
  int(tick, 0, 0xffff_ffff, "tick")
  int(bpm, 30, 300, "bpm")
  int(sampleRate, 1, 384_000, "sampleRate")
  return Math.round((tick * 60 * sampleRate) / (PPQ * bpm))
}
export function framesToTicks(frame: number, bpm: number, sampleRate: number): number {
  return (frame * PPQ * bpm) / (60 * sampleRate)
}

interface Parsed {
  format: "wav" | "flac"
  frames: number
  channels: number
  sampleRate: number
  bitDepth: number
}
const fourcc = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)

function parseWav(b: Uint8Array): Parsed {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length < 44 || fourcc(b, 0) !== "RIFF" || fourcc(b, 8) !== "WAVE")
    throw Error("Not a RIFF/WAVE file")
  let o = 12
  let fmt: { format: number; channels: number; rate: number; align: number; bits: number } | undefined
  let data = -1
  while (o + 8 <= b.length) {
    const id = fourcc(b, o)
    const size = dv.getUint32(o + 4, true)!
    if (o + 8 + size > b.length) throw Error(`Truncated ${id.trim()} chunk`)
    if (id === "fmt ") {
      if (size < 16) throw Error("Truncated fmt chunk")
      fmt = {
        format: dv.getUint16(o + 8, true)!, channels: dv.getUint16(o + 10, true)!,
        rate: dv.getUint32(o + 12, true)!, align: dv.getUint16(o + 20, true)!,
        bits: dv.getUint16(o + 22, true)!,
      }
    } else if (id === "data") data = size
    o += 8 + size + (size & 1)
  }
  if (!fmt) throw Error("Missing fmt chunk")
  if (fmt.format !== 1 && fmt.format !== 3 && fmt.format !== 0xfffe)
    throw Error(`Unsupported WAV format code ${fmt.format}`)
  if (fmt.channels < 1) throw Error("WAV channel count must be >= 1")
  if (fmt.rate < 1) throw Error("WAV sample rate must be positive")
  if (fmt.bits < 1) throw Error("WAV bit depth must be positive")
  if (fmt.align !== (fmt.channels * fmt.bits) / 8) throw Error("WAV blockAlign mismatch")
  if (fmt.align <= 0 || data < fmt.align) throw Error("Bad WAV data chunk")
  return { format: "wav", frames: Math.floor(data / fmt.align), channels: fmt.channels, sampleRate: fmt.rate, bitDepth: fmt.bits }
}

function parseFlac(b: Uint8Array): Parsed {
  if (b.length < 42 || fourcc(b, 0) !== "fLaC") throw Error("Not a fLaC file")
  // Block header byte 4: bit 7 is last-metadata (valid on STREAMINFO), bits 6..0 type.
  if ((b[4]! & 0x7f) !== 0) throw Error("STREAMINFO must be the first metadata block")
  if (((b[5]! << 16) | (b[6]! << 8) | b[7]!) !== 34) throw Error("Bad STREAMINFO length")
  // Data starts at byte 8; sampleRate/channels/bps/totalSamples begin 10 bytes in (byte 18).
  const sampleRate = (b[18]! << 12) | (b[19]! << 4) | (b[20]! >> 4)
  const channels = ((b[20]! >> 1) & 7) + 1
  const bitDepth = (((b[20]! & 1) << 4) | (b[21]! >> 4)) + 1
  const frames =
    ((b[21]! & 0xf) * 2 ** 32) + b[22]! * 2 ** 24 + b[23]! * 2 ** 16 + b[24]! * 2 ** 8 + b[25]!
  if (sampleRate < 1 || sampleRate > 384_000) throw Error("Bad FLAC sample rate")
  return { format: "flac", frames, channels, sampleRate, bitDepth }
}

export interface SampleQuery {
  source?: string
  format?: "wav" | "flac"
  role?: string
  key?: string
  channels?: number
  bpm?: { min?: number; max?: number }
  frames?: { min?: number; max?: number }
  tags?: string[]       // record must carry all listed tags
}

export interface AudioClip {
  sample: string
  from?: number         // source frame bounds, defaults to the whole sample
  to?: number
  loop?: { start: number; end: number; count: number } // repeat region `count` times
  reverse?: boolean
  tune?: number         // semitones; overrides source pitch
  rate?: number         // explicit playback rate; one of rate/tune/targetTicks
  targetTicks?: number  // stretch the selection to this musical tick length
  gainDb?: number
  fadeIn?: number       // frames
  fadeOut?: number
  anchorTick?: number   // musical anchor; needs bpm
  anchorFrame?: number  // absolute project frame; survives tempo changes
}
export interface ResolvedClip {
  sample: string
  anchorFrame: number
  startFrame: number
  endFrame: number
  frames: number
  playbackRate: number
  reverse: boolean
  gainDb: number
  fadeIn: number
  fadeOut: number
  durationSec: number
}

export class Samples {
  #store = new Map<string, SampleRecord>()

  get size(): number { return this.#store.size }
  has(id: string): boolean { return this.#store.has(id) }
  get(id: string): SampleRecord {
    const rec = this.#store.get(id)
    if (!rec) throw Error(`MISSING sample: ${id}`)
    return rec
  }
  list(): SampleRecord[] {
    return [...this.#store.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
  assets(): { id: string; hash: string }[] {
    return this.list().map(r => ({ id: r.id, hash: r.hash }))
  }

  import(input: Uint8Array | string, meta: SampleMeta = {}): SampleRecord {
    const path = typeof input === "string" ? input : undefined
    const bytes = typeof input === "string" ? new Uint8Array(readFileSync(input)) : input
    if (bytes.length < 12) throw Error("Media too short")
    const magic = fourcc(bytes, 0)
    if (magic !== "RIFF" && magic !== "fLaC") throw Error(`Unsupported format: ${magic}`)
    const parsed = magic === "RIFF" ? parseWav(bytes) : parseFlac(bytes)
    const hash = createHash("sha256").update(bytes).digest("hex")
    const existing = this.#store.get(hash)
    if (existing) {
      // Re-import: dedupe, merge supplied metadata, never re-decode.
      if (path !== undefined) existing.path = path
      if (meta.source !== undefined) existing.source = meta.source
      for (const t of meta.tags ?? []) if (!existing.tags.includes(t)) existing.tags.push(t)
      if (meta.bpm !== undefined) existing.bpm = meta.bpm
      if (meta.key !== undefined) existing.key = meta.key
      if (meta.role !== undefined) existing.role = meta.role
      Object.assign(existing.features, meta.features ?? {})
      return existing
    }
    const rec: SampleRecord = {
      id: hash, hash, source: meta.source ?? path ?? "local", path,
      format: parsed.format, frames: parsed.frames, channels: parsed.channels,
      sampleRate: parsed.sampleRate, bitDepth: parsed.bitDepth,
      durationSec: parsed.frames / parsed.sampleRate, bytes: bytes.length,
      tags: meta.tags ?? [], bpm: meta.bpm, key: meta.key, role: meta.role,
      features: { ...meta.features },
    }
    this.#store.set(hash, rec)
    return rec
  }

  filter(q: SampleQuery = {}): SampleRecord[] {
    return this.list().filter(r => {
      if (q.source !== undefined && r.source !== q.source) return false
      if (q.format !== undefined && r.format !== q.format) return false
      if (q.role !== undefined && r.role !== q.role) return false
      if (q.key !== undefined && r.key !== q.key) return false
      if (q.channels !== undefined && r.channels !== q.channels) return false
      if (q.bpm !== undefined) {
        if (r.bpm === undefined) return false
        if (q.bpm.min !== undefined && r.bpm < q.bpm.min) return false
        if (q.bpm.max !== undefined && r.bpm > q.bpm.max) return false
      }
      if (q.frames !== undefined) {
        if (q.frames.min !== undefined && r.frames < q.frames.min) return false
        if (q.frames.max !== undefined && r.frames > q.frames.max) return false
      }
      if (q.tags !== undefined && !q.tags.every(t => r.tags.includes(t))) return false
      return true
    })
  }

  // Rank by explicit features only; z-scored per dimension over the library.
  // No embeddings, no audio decode: features are supplied or measured elsewhere.
  similar(id: string, limit = 5): { id: string; distance: number }[] {
    const target = this.get(id)
    const dims = ["attackMs", "centroidHz", "decayMs"] as const
    const stats = new Map<string, { mean: number; sd: number }>()
    for (const d of dims) {
      const vals = this.list().map(r => r.features[d]).filter((v): v is number => v !== undefined)
      if (!vals.length) continue
      const mean = vals.reduce((a, v) => a + v, 0) / vals.length
      const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length)
      stats.set(d, { mean, sd })
    }
    const z = (d: (typeof dims)[number], v: number) => {
      const s = stats.get(d)
      return s && s.sd > 0 ? (v - s.mean) / s.sd : 0
    }
    const out: { id: string; distance: number }[] = []
    for (const r of this.list()) {
      if (r.id === target.id) continue
      let sum = 0, shared = 0
      for (const d of dims) {
        const a = target.features[d], b = r.features[d]
        if (a === undefined || b === undefined) continue
        sum += (z(d, a) - z(d, b)) ** 2
        shared++
      }
      out.push({ id: r.id, distance: shared ? Math.sqrt(sum) : Number.POSITIVE_INFINITY })
    }
    return out
      .sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1))
      .slice(0, Math.max(1, limit))
  }

  // Pure frame math; the stored record is never mutated.
  resolve(clip: AudioClip, bpm = 120): ResolvedClip {
    const rec = this.get(clip.sample)
    const start = clip.from ?? 0
    const stop = clip.to ?? rec.frames
    int(start, 0, rec.frames, "from")
    int(stop, 0, rec.frames, "to")
    if (stop <= start) throw Error("to must be greater than from")
    let end = stop
    if (clip.loop) {
      int(clip.loop.start, start, stop, "loop.start")
      int(clip.loop.end, clip.loop.start + 1, stop, "loop.end")
      int(clip.loop.count, 1, 64, "loop.count")
      end = start + (clip.loop.end - clip.loop.start) * clip.loop.count
    }
    const kinds = (["rate", "tune", "targetTicks"] as const).filter(k => clip[k] !== undefined)
    if (kinds.length > 1) throw Error("Use only one of rate, tune, targetTicks")
    let rate = 1
    if (clip.rate !== undefined) {
      if (!Number.isFinite(clip.rate) || clip.rate <= 0) throw Error("rate must be > 0")
      rate = clip.rate
    } else if (clip.tune !== undefined) {
      int(clip.tune, -36, 36, "tune")
      rate = 2 ** (clip.tune / 12)
    } else if (clip.targetTicks !== undefined) {
      const target = ticksToFrames(clip.targetTicks, bpm, rec.sampleRate)
      if (target <= 0) throw Error("targetTicks must cover at least one frame")
      rate = (stop - start) / target
    }
    if (clip.anchorTick !== undefined && clip.anchorFrame !== undefined)
      throw Error("Anchor is a tick or a frame, not both")
    const anchorFrame =
      clip.anchorTick !== undefined
        ? ticksToFrames(clip.anchorTick, bpm, rec.sampleRate)
        : clip.anchorFrame ?? 0
    int(anchorFrame, 0, Number.MAX_SAFE_INTEGER, "anchorFrame")
    const frames = end - start
    const fadeIn = clip.fadeIn ?? 0
    const fadeOut = clip.fadeOut ?? 0
    int(fadeIn, 0, frames, "fadeIn")
    int(fadeOut, 0, frames, "fadeOut")
    if (fadeIn + fadeOut > frames) throw Error("Fades exceed clip length")
    const gainDb = clip.gainDb ?? 0
    if (!Number.isFinite(gainDb)) throw Error("gainDb must be finite")
    return {
      sample: rec.id, anchorFrame, startFrame: start, endFrame: end, frames,
      playbackRate: rate, reverse: clip.reverse ?? false, gainDb, fadeIn, fadeOut,
      durationSec: frames / (rec.sampleRate * rate),
    }
  }
}