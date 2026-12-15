// G5 render memory / single-pass streaming regressions.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import {
  BLOCK_FRAMES, TapMetricsAccumulator, analyzeEachTap, analyzeTapMetrics, analyzeTaps,
  bounce, bounceDetailed, createTapMetricsAccumulator, planRenderMemory,
  type DeviceTelemetry,
} from "./bounce.ts"
import { getPatch } from "./dsp/patches.ts"
import { tapMetrics } from "./perception.ts"
import { SAB_BYTES } from "./plugins/protocol.ts"
import { StemCache } from "./cache.ts"
import { hashBinaryFile } from "./plugins/resolve.ts"
import { buildPlugins, hasGcc } from "./plugins/build.ts"
import type { Score } from "./types.ts"

const clip = (pattern: string, at = 0, repeats = 1) => ({ pattern, at, repeats, transpose: 0 })
const notePattern = { id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }

function testRuntime() {
  const built = buildPlugins()
  const path = built.plugins.testgain
  const binaryDigest = hashBinaryFile(path)
  const entry = { id: "clap:soundloop.testgain", format: "clap", status: "ok", name: "Gain", vendor: "", version: "1",
    path, kind: "effect", headless: true, binaryDigest, latency: 64 } as const
  return { hostPath: built.host, inventory: { version: 1 as const, updatedAt: "", plugins: [entry], blocklist: [] } }
}

function multiTrackScore(n: number, withNotes: boolean): Score {
  return {
    version: 1, bpm: 120,
    patterns: withNotes ? [notePattern] : [],
    tracks: Array.from({ length: n }, (_, i) => ({
      id: `t${i}`, name: `T${i}`, clips: withNotes ? [clip("p")] : [],
    })),
  }
}

describe("G5 render memory", () => {
  test.skipIf(!hasGcc())("planner includes dsl memory, plugin SAB, stock effect buffers and cache residency", () => {
    const src = getPatch("bitcrush").source
    const score: Score = {
      version: 1, bpm: 120, patterns: [notePattern],
      tracks: [{ id: "lead", name: "Lead", clips: [clip("p")] }],
      devices: [
        { id: "bc", type: "dsl", source: src, params: {} },
        { id: "dly", type: "stock.delay", params: { time: "1/4", feedback: 0.3 } },
        { id: "rev", type: "stock.reverb", params: { decayS: 1.5 } },
        { id: "gain", type: "plugin", plugin: "clap:soundloop.testgain", params: {} },
      ],
      chains: [{ id: "c", owner: "lead", order: ["bc", "dly", "rev", "gain"] }],
    }
    const options = { untilFrame: 4800, plugins: testRuntime() }
    const mem = planRenderMemory(score, options)
    expect(mem.dslBytes).toBeGreaterThan(0)
    expect(mem.pluginBytes).toBe(SAB_BYTES)
    expect(mem.effectBytes).toBeGreaterThan(300_000) // delay + reverb ring buffers
    expect(mem.deviceBytes).toBe(mem.dslBytes + mem.pluginBytes + mem.effectBytes)
    expect(mem.fixedBytes).toBe(
      mem.cacheResidentBytes + mem.cachePendingBytes + mem.delayBytes + mem.stateBytes + mem.deviceBytes,
    )
    // Separate reverb/delay checks: both must contribute.
    const onlyDly = { ...score, devices: [score.devices![1]!], chains: [{ id: "c", owner: "lead", order: ["dly"] }] }
    const onlyRev = { ...score, devices: [score.devices![2]!], chains: [{ id: "c", owner: "lead", order: ["rev"] }] }
    const dlyMem = planRenderMemory(onlyDly, { untilFrame: 4800 })
    const revMem = planRenderMemory(onlyRev, { untilFrame: 4800 })
    expect(dlyMem.effectBytes).toBeGreaterThan(100_000)
    expect(revMem.effectBytes).toBeGreaterThan(100_000)

    // Cache residency is part of fixed memory even for non-pending keys.
    const cache = new StemCache(1024 * 1024)
    cache.put("resident-key", [new Float32Array(1000), new Float32Array(1000)])
    expect(cache.residentBytes).toBe(8000)
    const plain: Score = { version: 1, bpm: 120, patterns: [notePattern], tracks: [{ id: "lead", name: "L", clips: [clip("p")] }] }
    const withCache = planRenderMemory(plain, { untilFrame: 4800, cache })
    expect(withCache.cacheResidentBytes).toBe(8000)
    expect(withCache.fixedBytes).toBeGreaterThanOrEqual(8000 + withCache.cachePendingBytes)
    const noCache = planRenderMemory(plain, { untilFrame: 4800 })
    expect(noCache.cacheResidentBytes).toBe(0)
    expect(withCache.fixedBytes).toBeGreaterThan(noCache.fixedBytes)
  })

  test("bounceDetailed rejects aggregate retained output over budget with code RENDER_MEMORY", async () => {
    const score = multiTrackScore(16, false)
    const taps = score.tracks.map((t) => t.id)
    const err = await bounceDetailed(score, { untilFrame: 600 * 48000 }, taps).catch((e) => e) as Error & { code?: string }
    expect(err.code).toBe("RENDER_MEMORY")
    expect(err.message).toMatch(/render memory budget exceeded/)
    expect(err.message).toContain("analyzeTapMetrics")
    // Small retained requests still work and stay single-pass/identical to bounce().
    const small = await bounceDetailed(score, { untilFrame: 1200 }, ["t0"])
    expect(small.taps.get("master")![0].length).toBe(1200)
    const single = await bounce(score, { untilFrame: 1200 })
    expect(Array.from(small.channels[0])).toEqual(Array.from(single[0]))
  })

  test("analyzeTaps streams blocks without retaining per-tap output buffers", async () => {
    const score = multiTrackScore(8, false)
    const tracks = score.tracks.map((t) => t.id)
    const frames = 5 * 48000
    const offsetByTap = new Map<string, number>()
    const liveBuffers = new Set<ArrayBufferLike>()
    let maxBlockBytes = 0
    let maxBlockFrames = 0
    const analysis = await analyzeTaps(score, { untilFrame: frames }, tracks, (tap, channels, offset) => {
      const [l, r] = channels
      expect(l.length).toBe(r.length)
      expect(l.length).toBeGreaterThan(0)
      expect(l.length).toBeLessThanOrEqual(BLOCK_FRAMES)
      expect(offset).toBe(offsetByTap.get(tap) ?? 0)
      offsetByTap.set(tap, offset + l.length)
      maxBlockFrames = Math.max(maxBlockFrames, l.length)
      maxBlockBytes = Math.max(maxBlockBytes, l.byteLength + r.byteLength)
      for (const c of channels) liveBuffers.add(c.buffer)
    })
    expect(analysis.plan.frames).toBe(frames)
    expect(offsetByTap.size).toBe(tracks.length + 1) // tracks + primary master
    for (const total of offsetByTap.values()) expect(total).toBe(frames)
    expect(maxBlockFrames).toBeLessThanOrEqual(BLOCK_FRAMES)
    expect(maxBlockBytes).toBeLessThanOrEqual(BLOCK_FRAMES * 8)
    // Views alias the fixed per-node block state buffers, not one buffer per tap.
    const distinctBytes = [...liveBuffers].reduce((sum, b) => sum + b.byteLength, 0)
    expect(distinctBytes).toBeLessThan(512 * 1024)
    expect(distinctBytes).toBeLessThan(frames * 8 * tracks.length / 10)
    // Old retained implementation would need frames * 8 * (tracks + 1) bytes.
    expect(analysis.memory.tapBytes).toBe(frames * 8 * (tracks.length + 1))
  })

  test("RSS delta for a streaming multi-tap render stays far below retained output size", async () => {
    const script = `
import { analyzeTaps } from "./studio/bounce.ts"
const tracks = Array.from({ length: 16 }, (_, i) => ({ id: "t" + i, name: "T" + i, clips: [] }))
const score = { version: 1, bpm: 120, patterns: [], tracks }
const frames = 10 * 48000 // retained outputs would be ~61 MB (17 taps x 1.92 MB)
const before = process.memoryUsage().rss
await analyzeTaps(score, { untilFrame: frames }, tracks.map((t) => t.id), () => {})
const after = process.memoryUsage().rss
console.log(JSON.stringify({ before, after, delta: after - before }))
`
    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ])
    expect(code, err).toBe(0)
    const { delta } = JSON.parse(out.trim()) as { delta: number }
    expect(delta).toBeLessThan(48 * 1024 * 1024)
  })

  test("streaming TapMetricsAccumulator matches perception.tapMetrics blockwise", () => {
    const SR = 48000
    const kinds = ["sine", "noise", "clip", "short"]
    const lengths = [0, 10, 1000, 19199, 19200, 50000]
    for (const kind of kinds) {
      for (const n of lengths) {
        const L = new Float32Array(n)
        const R = new Float32Array(n)
        let seed = 12345
        const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2147483648 - 1 }
        for (let i = 0; i < n; i++) {
          const t = i / SR
          if (kind === "sine") { L[i] = 0.7 * Math.sin(2 * Math.PI * 440 * t); R[i] = 0.6 * Math.sin(2 * Math.PI * 660 * t) }
          else if (kind === "noise") { L[i] = rnd() * 0.8; R[i] = rnd() * 0.5 }
          else if (kind === "clip") { L[i] = 1.5 * Math.sin(2 * Math.PI * 100 * t); R[i] = -1.2 * Math.sin(2 * Math.PI * 100 * t) }
          else { L[i] = 0.2 * Math.sin(2 * Math.PI * 220 * t); R[i] = 0 }
        }
        const acc = createTapMetricsAccumulator(SR) as TapMetricsAccumulator
        for (let s = 0; s < n; s += 4096) {
          const e = Math.min(n, s + 4096)
          acc.push([L.subarray(s, e), R.subarray(s, e)])
        }
        if (n === 0) acc.push([new Float32Array(0), new Float32Array(0)])
        expect(acc.finish()).toEqual(tapMetrics([L, R], SR))
      }
    }
  })

  test("G-M7: multi-tap analysis telemetry equals single-tap telemetry; deterministic outputs match", async () => {
    const score: Score = {
      version: 1, bpm: 120, patterns: [notePattern],
      tracks: [
        { id: "lead", name: "Lead", clips: [clip("p")] },
        { id: "bass", name: "Bass", clips: [clip("p")], gainDb: -6 },
      ],
      buses: [{ id: "music", output: "premaster" }],
      devices: [
        { id: "comp", type: "stock.compressor", params: { thresholdDbfs: -24, ratio: 4 } },
        { id: "lim", type: "stock.limiter", params: { ceilingDbtp: -1 } },
      ],
      chains: [
        { id: "c-lead", owner: "lead", order: ["comp"], },
        { id: "c-master", owner: "master", order: ["lim"] },
      ],
    }
    const taps = ["lead", "bass", "music", "premaster"]
    const multiTel: Record<string, DeviceTelemetry> = {}
    const multiOut = new Map<string, [Float32Array, Float32Array]>()
    const frames = 12000
    for (const id of ["master", ...taps]) {
      multiOut.set(id, [new Float32Array(frames), new Float32Array(frames)])
    }
    const multi = await analyzeTaps(score, { untilFrame: frames }, taps, (id, channels, offset) => {
      multiOut.get(id)![0].set(channels[0], offset)
      multiOut.get(id)![1].set(channels[1], offset)
    })
    Object.assign(multiTel, multi.telemetry)
    const single = await analyzeTaps(score, { untilFrame: frames }, [], () => {})
    expect(multiTel).toEqual(single.telemetry)
    expect(multiTel.comp).toBeDefined()
    expect(multiTel.lim).toBeDefined()

    // Deterministic graph: streaming multi-tap output equals per-tap/retained renders.
    const detailed = await bounceDetailed(score, { untilFrame: frames }, taps)
    expect(detailed.telemetry).toEqual(single.telemetry)
    for (const id of ["master", ...taps]) {
      expect(Array.from(detailed.taps.get(id)![0])).toEqual(Array.from(multiOut.get(id)![0]))
      expect(Array.from(detailed.taps.get(id)![1])).toEqual(Array.from(multiOut.get(id)![1]))
    }
    const tapLead = await bounce(score, { untilFrame: frames, tap: "lead" })
    expect(Array.from(tapLead[0])).toEqual(Array.from(multiOut.get("lead")![0]))

    // analyzeTapMetrics is the single-pass metrics path for host mix.
    const metrics = await analyzeTapMetrics(score, { untilFrame: frames }, taps)
    expect(metrics.telemetry).toEqual(single.telemetry)
    expect(metrics.taps.lead).toEqual(tapMetrics(detailed.taps.get("lead")!, 48000))
    expect(metrics.taps.master).toEqual(tapMetrics(detailed.taps.get("master")!, 48000))

    // analyzeEachTap (whole-signal timbre helper) yields the same tap PCM one at a time.
    const each: Record<string, [Float32Array, Float32Array]> = {}
    await analyzeEachTap(score, { untilFrame: frames }, ["lead", "master"], (id, channels) => {
      each[id] = [new Float32Array(channels[0]), new Float32Array(channels[1])]
    })
    for (const id of ["lead", "master"]) {
      expect(Array.from(each[id]![0])).toEqual(Array.from(multiOut.get(id)![0]))
    }
  })

  test.skipIf(!hasGcc())("analyzeEachTap rejects plugins marked nondeterministic for multi-pass", async () => {
    const plugins = testRuntime()
    const inv = plugins.inventory
    ;(inv.plugins[0] as unknown as Record<string, unknown>).nondeterministic = true
    const score: Score = {
      version: 1, bpm: 120, patterns: [notePattern],
      tracks: [{ id: "lead", name: "Lead", clips: [clip("p")] }],
      devices: [{ id: "gain", type: "plugin", plugin: "clap:soundloop.testgain", params: {} }],
      chains: [{ id: "c", owner: "lead", order: ["gain"] }],
    }
    const err = await analyzeEachTap(score, {
      untilFrame: 480, plugins,
    }, ["lead"]).catch((e) => e) as Error & { code?: string }
    expect(err.code).toBe("NONDETERMINISTIC_MULTIPASS")
  })
})
