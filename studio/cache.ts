import { resolveDeviceSource } from "./dsp/device.ts"
import type { CompiledGraph } from "./mixer.ts"
import { resolveKernelMode } from "./dsp/kernels.ts"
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

function sourceDigest(source?: string, patch?: string): string | null {
  let text: string | undefined
  try { text = resolveDeviceSource(source, patch) } catch { return null } // unresolvable: validation reports it
  return text === undefined ? null : new Bun.CryptoHasher("sha256").update(text).digest("hex")
}

/** Stem key per graph node. Folds in everything that changes the node's post-insert
 *  stream: its own graph node and full track (clips, audio clips, frozen state),
 *  pattern material, the score's timing (bpm, tempoMap, meterMap: note, lane, ramp and
 *  tick-anchored clip frames all move with it), active inputs by their own keys,
 *  target automation, assets/packages, plugin binaries, the resolved source of every
 *  dsl insert (so a legacy built-in reference follows its library text), cross-track choke peers and
 *  requested multi-out aux buses. Anything missing here would let a warm render
 *  replay a stale stem; studio/timeline-cache.tear.ts checks warm == cold. */
export function stemKeys(
  score: Score,
  graph: CompiledGraph,
  rate: number,
  frames: number,
  plugins?: PluginRuntimeOptions,
  meterFrom = 0,
  meterUntil = frames,
  auxBuses?: ReadonlyMap<string, readonly string[]>,
) {
  const keys = new Map<string, string>()
  const kernels = resolveKernelMode()
  // A hidden key can have a second detector-only signal; don't cache solo bounces.
  if (score.tracks.some(t => t.solo)) return keys
  const patterns = new Map(score.patterns.map(p => [p.id, p]))
  const trackById = new Map(score.tracks.map(t => [t.id, t]))
  // Every frame position (notes, ramps, lanes, tick-anchored audio, delay sync) follows these.
  const timing = { bpm: score.bpm, tempoMap: score.tempoMap ?? null, meterMap: score.meterMap ?? null }
  // Cross-track choke (stock.multisampler off_by): a stem depends on every other multisampler
  // track's note frames, which follow its whole node (silent state, latency, instrument
  // definition, automation) and track (clips, frozen state), plus their pattern material.
  const sampled = graph.nodes.filter(n => n.inserts.some(d => d.type === "stock.multisampler"))
  const choke = sampled.length > 1 ? sampled.map(n => {
    const t = trackById.get(n.id)
    return [n, t ?? null, [...new Set(t?.clips?.map(c => c.pattern))].map(k => patterns.get(k) ?? null)]
  }) : undefined
  const devices = new Map((score.devices ?? []).map(d => [d.id, d]))
  for (const id of graph.order) {
    const node = graph.nodes.find(n => n.id === id)!
    const track = trackById.get(id)
    const inputs = graph.edges.filter(e => e.to === id && e.active)
      .map(edge => [edge, keys.get(edge.from)])
    const material = [...new Set(track?.clips?.map(c => c.pattern))].map(key => patterns.get(key) ?? null)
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
    // The source each dsl insert renders, resolved now: a reference to a built-in patch (device.patch,
    // "patch:name" or a bare name) must miss the cache when the library text behind the name changes.
    const dslSources = node.inserts.filter(gd => gd.type === "dsl").map(gd => [gd.id, sourceDigest(gd.source, gd.patch)])
    const hash = new Bun.CryptoHasher("sha256")
    keys.set(id, hash.update(canonical({
      version: 3, kernels, node, choke, rate, frames, meterFrom, meterUntil, timing, inputs, track: track ?? null, material, dslSources,
      targetAutomation: score.automation?.filter((l) => l.target !== undefined),
      assets: score.assets, packages: score.packages, pluginBinaries,
      // Activating a plugin's extra output buses may change how it renders its main
      // output; downstream stems inherit this through their input keys.
      aux: auxBuses?.get(id) ? [...auxBuses.get(id)!].sort() : null,
    })).digest("hex"))
  }
  return keys
}
