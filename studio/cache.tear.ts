import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { bounce } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import type { Score } from "./types.ts"

type Act =
  | { op: "render" }
  | { op: "note"; at: number; pitch: number; velocity: number; transpose: number }
  | { op: "track"; gainDb: number; pan: number; mute: boolean }
  | { op: "device"; trimDb: number; mono: boolean }

interface Reply {
  op: Act["op"]
  mismatch?: string
  maxDiff: number
  cacheBytes: number
}
interface Snap {
  cacheBytes: number
  budget: number
}
interface App {
  score: Score
  cache: StemCache
}

const SR = 48000
const FRAMES = 17000 // > 64 blocks so bounce yields and concurrent actions can overlap
const BUDGET = 4 * 1024 * 1024

function baseScore(): Score {
  return {
    version: 1,
    bpm: 120,
    patterns: [{
      id: "p1",
      length: 480,
      notes: [{ id: "n1", at: 0, duration: 240, pitch: 60, velocity: 100 }],
    }],
    tracks: [{
      id: "lead",
      name: "Lead",
      clips: [{ pattern: "p1", at: 0, repeats: 1, transpose: 0 }],
      gainDb: 0,
      pan: 0,
      mute: false,
    }],
    devices: [{ id: "g1", type: "stock.gain", params: { trimDb: 0 } }],
    chains: [{ id: "c1", owner: "lead", order: ["g1"] }],
  }
}

const cache = host<App, Act, Reply, Snap>({
  open: () => ({ score: baseScore(), cache: new StemCache(BUDGET) }),
  async act(app, a) {
    if (a.op === "render") {
      const score = app.score // immutable snapshot; concurrent edits replace app.score
      const opts = { sampleRate: SR, untilFrame: FRAMES }
      const warm = await bounce(score, { ...opts, cache: app.cache })
      const cold = await bounce(score, opts)
      let mismatch: string | undefined
      let maxDiff = 0
      for (let ch = 0; ch < 2; ch++) {
        const w = warm[ch]!
        const c = cold[ch]!
        for (let i = 0; i < w.length; i++) {
          const d = Math.abs(w[i]! - c[i]!)
          if (d > maxDiff) maxDiff = d
          if (mismatch === undefined && w[i] !== c[i])
            mismatch = `warm vs cold differ at ${ch === 0 ? "L" : "R"}[${i}]: warm=${w[i]} cold=${c[i]}`
        }
      }
      return { op: "render", mismatch, maxDiff, cacheBytes: app.cache.residentBytes }
    }
    const next = structuredClone(app.score)
    if (a.op === "note") {
      const n = next.patterns[0]!.notes[0]!
      n.at = a.at
      n.pitch = a.pitch
      n.velocity = a.velocity
      next.tracks[0]!.clips[0]!.transpose = a.transpose
    } else if (a.op === "track") {
      const t = next.tracks[0]!
      t.gainDb = a.gainDb
      t.pan = a.pan
      t.mute = a.mute
    } else {
      const p = next.devices![0]!.params
      p.trimDb = a.trimDb
      p.mono = a.mono
    }
    app.score = next
    return { op: a.op, maxDiff: 0, cacheBytes: app.cache.residentBytes }
  },
  observe: (app) => ({ cacheBytes: app.cache.residentBytes, budget: app.cache.budget }),
})

export default test<Act, undefined, { cache: typeof cache }>({
  id: "stem-cache-invalidation",
  maxSteps: 10,
  concurrency: 2,
  hosts: { cache },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "render" }, 4),
      generated<Extract<Act, { op: "note" }>>("note", g.object({
        op: "note",
        at: g.int(0, 240),
        pitch: g.int(48, 59),
        velocity: g.int(20, 120),
        transpose: g.int(-12, 12),
      })),
      generated<Extract<Act, { op: "track" }>>("track", g.object({
        op: "track",
        gainDb: g.int(-12, -3),
        pan: g.int(-1, 1),
        mute: g.bool(),
      })),
      generated<Extract<Act, { op: "device" }>>("device", g.object({
        op: "device",
        trimDb: g.int(1, 12),
        mono: g.bool(),
      })),
    ]
  },
  act(w, a) {
    w.hosts.cache.send(a)
  },
  reply(w, sent, raw) {
    if (sent.action.op !== "render") return
    const r = raw as Reply
    assert(r.mismatch === undefined, "warm-matches-cold", r.mismatch ?? "")
    assert(r.cacheBytes > 0, "render-populates-cache", "cache stayed empty after a render")
  },
  check(w) {
    const s = w.snapshots.cache
    assert(s.cacheBytes <= s.budget, "cache-within-budget", `resident ${s.cacheBytes} > budget ${s.budget}`)
  },
})
