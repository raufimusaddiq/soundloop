// studio/block-cache.ts — bounded prefix-addressed cache for stateful block reuse.
// Only a safe scope of the renderer opts in: an audio-clip track with no
// automation/sends/sidechain and a chain of small-state stock effects whose
// devices can capture/restore their exact internal state. Every other node
// falls back to the ordinary render path. Blocks align to the renderer's
// 256-frame block grid (96 * 256 = 24576 frames, near the 24000 target).
import { canonical } from "./project.ts"
import type { CompiledGraph } from "./mixer.ts"
import type { Score } from "./types.ts"

/** Cache granularity in frames; a multiple of bounce.ts BLOCK_FRAMES (256). */
export const BLOCK_CACHE_FRAMES = 256 * 96 // 24576

/** Stock FX with complete, bounded Float64 state snapshots in devices.ts. */
export const BLOCK_CACHE_EFFECTS: ReadonlySet<string> = new Set([
  "stock.gain", "stock.eq", "stock.filter", "stock.bitcrusher", "stock.gate",
])

/** Fixed per-slot accounting overhead (keys, maps, metadata); keeps zero-byte budgets bounded. */
export const BLOCK_CACHE_ENTRY_OVERHEAD = 128
/** Worst-case transient memory per eligible node: one pending stereo chunk + snapshot scratch. */
export const BLOCK_CACHE_TRANSIENT_BYTES = BLOCK_CACHE_FRAMES * 2 * 4 + 8192
/** Smallest budget that can admit one full stereo chunk (otherwise render bypasses cleanly). */
export const BLOCK_CACHE_MIN_BLOCK_BYTES = BLOCK_CACHE_FRAMES * 2 * 4 + BLOCK_CACHE_ENTRY_OVERHEAD
/** Conservative pending builder bytes per device per 256-frame contribution (render planning). */
export const BLOCK_CACHE_SAMPLE_BYTES = 128

export interface BlockTelemetryAcc {
  type: string
  blocks: number
  activeBlocks: number
  max: Record<string, number>
  sum: Record<string, number>
}
/** Per-device 256-frame telemetry contributions in exact render order. */
export interface BlockTelemetryTrack {
  readonly deviceId: string
  readonly type: string
  readonly keys: readonly string[]
  /** Parallel to keys; NaN marks a key absent from that contribution. */
  readonly columns: readonly Float64Array[]
  readonly blocks: number
}
export interface BlockOutputEntry {
  readonly pair: [Float32Array, Float32Array]
  /** Exact per-256-frame contributions; preferred over the legacy aggregate. */
  readonly tracks?: readonly BlockTelemetryTrack[]
  /** Legacy aggregate telemetry, still accepted for direct cache users. */
  readonly telemetry?: Record<string, BlockTelemetryAcc>
  readonly windowKey: string
}
export interface BlockStateEntry {
  readonly snapshots: Float64Array[]
}
export interface BlockCacheStats {
  blockHits: number
  blockMisses: number
  stateRestores: number
  stateFallbacks: number
  unsupported: number
  bypasses: number
  evictions: number
  hitFrames: number
  residentBytes: number
  cachedBlocks: number
  cachedStates: number
}
type Slot =
  | { kind: "block"; entry: BlockOutputEntry; bytes: number }
  | { kind: "state"; entry: BlockStateEntry; bytes: number }

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")
const bytesOf = (view: Float32Array): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
const encoder = new TextEncoder()
const keyBytes = (key: string): number => encoder.encode(key).byteLength
const telemetryBytes = (telemetry: Record<string, BlockTelemetryAcc>): number =>
  encoder.encode(JSON.stringify(telemetry)).byteLength
const TRACK_OVERHEAD = 64
const COLUMN_OVERHEAD = 32
const trackBytes = (track: BlockTelemetryTrack): number => {
  let bytes = TRACK_OVERHEAD + keyBytes(track.deviceId) + keyBytes(track.type)
  for (const key of track.keys) bytes += keyBytes(key) + COLUMN_OVERHEAD
  for (const column of track.columns) bytes += column.byteLength + COLUMN_OVERHEAD
  return bytes
}

export function blockConfigDigest(config: unknown): string {
  return sha256(`block-cache-v1\n${canonical(config)}`)
}

/** Digest of the exact input audio (or silence) feeding one cache block. */
export function blockSourceDigest(
  audio: { start: number; left: Float32Array; right: Float32Array } | undefined,
  blockStart: number,
  frames: number,
): string {
  const h = new Bun.CryptoHasher("sha256")
  h.update(`src-v1|${blockStart}|${frames}`)
  if (audio !== undefined) {
    const lo = Math.max(blockStart, audio.start)
    const hi = Math.min(blockStart + frames, audio.start + audio.left.length)
    h.update(`|${lo - blockStart}:${Math.max(0, hi - lo)}`)
    if (hi > lo) {
      const a = lo - audio.start
      const b = hi - audio.start
      h.update(bytesOf(audio.left.subarray(a, b)))
      h.update(bytesOf(audio.right.subarray(a, b)))
    }
  } else h.update("|silent")
  return h.digest("hex")
}

export function nextBlockPrefix(prefix: string, blockKey: string): string {
  return sha256(`${prefix}\n${blockKey}`)
}

export type BlockCacheScope =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; reason: string }

/** Decide whether one graph node is in the safe block-cache scope and build
 *  the config digest material shared by all of its blocks. */
export function blockCacheScope(
  score: Score, graph: CompiledGraph, nodeId: string, sampleRate: number,
): BlockCacheScope {
  const node = graph.nodes.find((n) => n.id === nodeId)
  if (!node) return { ok: false, reason: "missing node" }
  if (node.kind !== "track") return { ok: false, reason: "not a track" }
  const track = score.tracks.find((t) => t.id === nodeId)
  if (!track) return { ok: false, reason: "missing track" }
  if (track.frozen) return { ok: false, reason: "frozen track" }
  if (track.mute) return { ok: false, reason: "muted track" }
  if (track.solo || score.tracks.some((t) => t.solo)) return { ok: false, reason: "soloed score" }
  if (node.silent) return { ok: false, reason: "silent track" }
  if (track.clips.length > 0) return { ok: false, reason: "track has MIDI clips" }
  if (!(track.audioClips ?? []).some((c) => !c.muted)) return { ok: false, reason: "no unmuted audio clips" }
  if (node.inserts.length === 0) return { ok: false, reason: "no FX chain" }
  for (const e of graph.edges) {
    if ((e.from === nodeId || e.to === nodeId) && (e.via === "send" || e.via === "sidechain"))
      return { ok: false, reason: `${e.via} routing` }
    if (e.via === "output" && e.to === nodeId) return { ok: false, reason: "incoming output edge" }
  }
  for (const gd of node.inserts) {
    if (gd.type === "stock.eq" && (gd.params as { phaseMode?: unknown }).phaseMode === "linear")
      return { ok: false, reason: `unsupported insert ${gd.id} phaseMode linear` }
    if (!BLOCK_CACHE_EFFECTS.has(gd.type)) return { ok: false, reason: `unsupported insert ${gd.type}` }
    if (gd.key !== undefined) return { ok: false, reason: `sidechain key on ${gd.id}` }
    if (gd.automation.length > 0) return { ok: false, reason: `automation on ${gd.id}` }
  }
  if ((score.automation ?? []).some((l) =>
    (l.device !== undefined && node.inserts.some((gd) => gd.id === l.device)) ||
    (l.target !== undefined && l.target.kind === "track" && l.target.id === nodeId)))
    return { ok: false, reason: "automation" }
  return {
    ok: true,
    config: {
      version: 1,
      sampleRate,
      node: { id: node.id, kind: node.kind, gainDb: node.gainDb, pan: node.pan, silent: node.silent, latencyMs: node.latencyMs },
      inserts: node.inserts.map((gd) => ({ id: gd.id, type: gd.type, params: gd.params, latencyMs: gd.latencyMs })),
    },
  }
}

/** Bounded LRU cache of block outputs and per-boundary device state snapshots. */
export class BlockCache {
  private readonly slots = new Map<string, Slot>()
  private totalBytes = 0
  private readonly counters = {
    blockHits: 0, blockMisses: 0, stateRestores: 0, stateFallbacks: 0,
    unsupported: 0, bypasses: 0, evictions: 0, hitFrames: 0,
  }
  constructor(readonly budget = 16 * 1024 * 1024) {
    if (!Number.isFinite(budget) || budget < 0) throw new RangeError(`invalid block cache budget: ${String(budget)}`)
  }

  get residentBytes(): number { return this.totalBytes }
  get stats(): BlockCacheStats {
    let cachedBlocks = 0
    let cachedStates = 0
    for (const slot of this.slots.values()) slot.kind === "block" ? cachedBlocks++ : cachedStates++
    return { ...this.counters, residentBytes: this.totalBytes, cachedBlocks, cachedStates }
  }

  private slotKey(kind: "block" | "state", prefix: string): string { return `${kind}:${prefix}` }

  peekBlock(prefix: string): BlockOutputEntry | undefined {
    const slot = this.slots.get(this.slotKey("block", prefix))
    return slot?.kind === "block" ? slot.entry : undefined
  }
  getBlock(prefix: string): BlockOutputEntry | undefined {
    const key = this.slotKey("block", prefix)
    const slot = this.slots.get(key)
    if (slot?.kind !== "block") return undefined
    this.slots.delete(key)
    this.slots.set(key, slot)
    return slot.entry
  }
  putBlock(prefix: string, entry: BlockOutputEntry): boolean {
    const key = this.slotKey("block", prefix)
    const bytes = BLOCK_CACHE_ENTRY_OVERHEAD + keyBytes(key) + encoder.encode(entry.windowKey).byteLength +
      entry.pair[0].byteLength + entry.pair[1].byteLength +
      (entry.tracks?.reduce((sum, track) => sum + trackBytes(track), 0) ?? 0) +
      (entry.telemetry !== undefined ? telemetryBytes(entry.telemetry) : 0)
    return this.put(key, { kind: "block", entry, bytes })
  }
  peekState(prefix: string): BlockStateEntry | undefined {
    const slot = this.slots.get(this.slotKey("state", prefix))
    return slot?.kind === "state" ? slot.entry : undefined
  }
  getState(prefix: string): BlockStateEntry | undefined {
    const key = this.slotKey("state", prefix)
    const slot = this.slots.get(key)
    if (slot?.kind !== "state") return undefined
    this.slots.delete(key)
    this.slots.set(key, slot)
    return slot.entry
  }
  putState(prefix: string, snapshots: Float64Array[]): boolean {
    const key = this.slotKey("state", prefix)
    const bytes = BLOCK_CACHE_ENTRY_OVERHEAD + keyBytes(key) + snapshots.length * 32 +
      snapshots.reduce((sum, s) => sum + s.byteLength, 0)
    return this.put(key, { kind: "state", entry: { snapshots }, bytes })
  }
  private put(key: string, slot: Slot): boolean {
    if (slot.bytes > this.budget) return false
    const old = this.slots.get(key)
    if (old !== undefined) {
      this.slots.delete(key)
      this.totalBytes -= old.bytes
    }
    while (this.totalBytes + slot.bytes > this.budget) {
      const oldest = this.slots.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = this.slots.get(oldest)!
      this.slots.delete(oldest)
      this.totalBytes -= evicted.bytes
      this.counters.evictions++
    }
    this.slots.set(key, slot)
    this.totalBytes += slot.bytes
    return true
  }

  noteHit(frames: number): void { this.counters.blockHits++; this.counters.hitFrames += frames }
  noteMiss(): void { this.counters.blockMisses++ }
  noteRestore(): void { this.counters.stateRestores++ }
  noteFallback(): void { this.counters.stateFallbacks++ }
  noteUnsupported(): void { this.counters.unsupported++ }
  noteBypass(): void { this.counters.bypasses++ }

  clear(): void {
    this.slots.clear()
    this.totalBytes = 0
  }
  resetStats(): void {
    this.counters.blockHits = 0
    this.counters.blockMisses = 0
    this.counters.stateRestores = 0
    this.counters.stateFallbacks = 0
    this.counters.unsupported = 0
    this.counters.bypasses = 0
    this.counters.evictions = 0
    this.counters.hitFrames = 0
  }
}
