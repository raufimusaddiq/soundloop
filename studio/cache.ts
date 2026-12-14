import type { CompiledGraph } from "./mixer.ts"
import { canonical } from "./project.ts"
import type { Score } from "./types.ts"

// Cache a whole post-insert stream from frame zero. Never resume partway
// through a stateful effect without its filter, voice and delay state.
type Pair = [Float32Array, Float32Array]
export class StemCache {
  private readonly entries = new Map<string, Pair>()
  private bytes = 0
  constructor(readonly budget = 32 * 1024 ** 2) {}

  get(key: string) {
    const value = this.entries.get(key)
    if (value) {
      this.entries.delete(key)
      this.entries.set(key, value)
    }
    return value
  }

  put(key: string, value: Pair) {
    const size = value[0].byteLength * 2
    if (size > this.budget || this.entries.has(key)) return
    for (const [old, pair] of this.entries) {
      if (this.bytes + size <= this.budget) break
      this.entries.delete(old)
      this.bytes -= pair[0].byteLength * 2
    }
    this.entries.set(key, value)
    this.bytes += size
  }
}

export function stemKeys(score: Score, graph: CompiledGraph, rate: number, frames: number) {
  const keys = new Map<string, string>()
  // A hidden key can have a second detector-only signal; don't cache solo bounces.
  if (score.tracks.some(t => t.solo)) return keys
  const patterns = new Map(score.patterns.map(p => [p.id, p]))
  for (const id of graph.order) {
    const node = graph.nodes.find(n => n.id === id)!
    const track = score.tracks.find(t => t.id === id)
    const inputs = graph.edges.filter(e => e.to === id && e.active)
      .map(edge => [edge, keys.get(edge.from)])
    const clips = track?.clips
    const material = [...new Set(clips?.map(c => c.pattern))].map(key => patterns.get(key))
    const hash = new Bun.CryptoHasher("sha256")
    keys.set(id, hash.update(canonical({
      version: 1, node, rate, frames, bpm: score.bpm, inputs, clips, material,
      assets: score.assets, packages: score.packages,
    })).digest("hex"))
  }
  return keys
}
