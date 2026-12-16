import type { CompiledGraph } from "./mixer.ts"
import { canonical } from "./project.ts"
import { requirePluginDevice, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import type { Score } from "./types.ts"

// Cache a whole post-insert stream from frame zero. Never resume partway
// through a stateful effect without its filter, voice and delay state.
type Pair = [Float32Array, Float32Array]
interface Entry { pair: Pair; telemetry?: Record<string, unknown> }
export class StemCache {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0
  constructor(readonly budget = 32 * 1024 ** 2) {}

  get(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    return entry?.pair
  }

  /** Non-mutating lookup for render memory planning. */
  peek(key: string) {
    return this.entries.get(key)?.pair
  }

  getTelemetry(key: string): Record<string, unknown> | undefined {
    return this.entries.get(key)?.telemetry
  }

  /** Bytes currently resident in the cache (render memory planning). */
  get residentBytes(): number {
    return this.bytes
  }

  put(key: string, value: Pair, telemetry?: Record<string, unknown>) {
    const size = value[0].byteLength * 2
    if (size > this.budget || this.entries.has(key)) return
    for (const [old, entry] of this.entries) {
      if (this.bytes + size <= this.budget) break
      this.entries.delete(old)
      this.bytes -= entry.pair[0].byteLength * 2
    }
    this.entries.set(key, { pair: value, ...(telemetry ? { telemetry } : {}) })
    this.bytes += size
  }
}

export function stemKeys(
  score: Score,
  graph: CompiledGraph,
  rate: number,
  frames: number,
  plugins?: PluginRuntimeOptions,
  meterFrom = 0,
  meterUntil = frames,
) {
  const keys = new Map<string, string>()
  // A hidden key can have a second detector-only signal; don't cache solo bounces.
  if (score.tracks.some(t => t.solo)) return keys
  const patterns = new Map(score.patterns.map(p => [p.id, p]))
  // Cross-track choke (stock.multisampler off_by) makes a stem depend on every other multisampler track's notes.
  const sampled = graph.nodes.filter(n => n.inserts.some(d => d.type === "stock.multisampler"))
  const choke = sampled.length > 1 ? sampled.map(n => {
    const t = score.tracks.find(x => x.id === n.id)
    return [n.id, t?.clips, [...new Set(t?.clips?.map(c => c.pattern))].map(k => patterns.get(k))]
  }) : undefined
  const devices = new Map((score.devices ?? []).map(d => [d.id, d]))
  for (const id of graph.order) {
    const node = graph.nodes.find(n => n.id === id)!
    const track = score.tracks.find(t => t.id === id)
    const inputs = graph.edges.filter(e => e.to === id && e.active)
      .map(edge => [edge, keys.get(edge.from)])
    const clips = track?.clips
    const material = [...new Set(clips?.map(c => c.pattern))].map(key => patterns.get(key))
    // Runtime identity of every plugin on this node's path (upstream identity
    // is already folded into input keys above); a rebuilt binary misses cache.
    const pluginBinaries = node.inserts
      .filter(gd => gd.type === "plugin")
      .map(gd => {
        const orig = devices.get(gd.id)
        const entry = requirePluginDevice(
          { id: gd.id, plugin: gd.plugin, binaryDigest: (orig as { binaryDigest?: string } | undefined)?.binaryDigest },
          plugins?.inventory,
        )
        return [gd.id, entry.binaryDigest ?? null, entry.version]
      })
    const hash = new Bun.CryptoHasher("sha256")
    keys.set(id, hash.update(canonical({
      version: 1, node, choke, rate, frames, meterFrom, meterUntil, bpm: score.bpm, inputs, clips, audioClips: track?.audioClips, // Note, lane and audio-clip frames all follow the tempo/meter maps (and plugins read transport), so every stem keys on them.
      tempo: [score.tempoMap, score.meterMap], material,
      targetAutomation: score.automation?.filter((l) => l.target !== undefined),
      assets: score.assets, packages: score.packages, pluginBinaries,
    })).digest("hex"))
  }
  return keys
}
