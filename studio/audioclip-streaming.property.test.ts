// studio/audioclip-streaming.property.test.ts — streaming AudioClip:
// 1. Lazy per-block rendering: 256-frame block accumulation is bit-identical to the whole-buffer
//    renderAudioTrack across overlaps, comping lanes, crossfades, fades, reverse, gain, warp
//    markers and partial windows; BlockCache reuse and windowed bounces stay bit-exact.
// 2. a soloed-out audio track keeps feeding its sidechain key through the detector buffer —
//    gain reduction matches the audible key while the track stays silent in the master mix; a
//    muted key is dead like any other muted source.
// 3. a 10-minute / 24-track song streams with < 40% of the old whole-track buffer footprint,
//    and planRenderMemory accounts for warp bodies, convolver heaps, multiband cores and
//    multisampler instruments.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createHash } from "node:crypto"
import { audioKey, createAudioTrackStreamer, renderAudioTrack, type AudioPcm, type AudioTrackStreamer } from "./audioclip.ts"
import { BlockCache } from "./block-cache.ts"
import { bounce, bounceDetailed, planRenderMemory } from "./bounce.ts"
import { convolverAllocationBytes, multibandAllocationBytes } from "./devices.ts"
import type { AudioClip, Score, Track } from "./types.ts"

const SR = 48000
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const tone = (hz: number, n: number, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR))
const maxDiff = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < Math.max(a.length, b.length); i++) m = Math.max(m, Math.abs((a[i] ?? 0) - (b[i] ?? 0))); return m }
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, b - a)) }

const clip = (id: string, asset: string, anchor: AudioClip["anchor"], extra: Partial<AudioClip> = {}): AudioClip => ({ id, asset, anchor, ...extra })
const audioScore = (clips: AudioClip[], extra: Partial<Score> = {}): Score => ({
  version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [], audioClips: clips }], ...extra,
})
const lookupOf = (samples: Map<string, [Float32Array, Float32Array]>) => (a: string) => samples.get(audioKey(a)) as AudioPcm | undefined

/** Accumulate the layer on bounce.ts's absolute 256-frame block grid. */
const streamOnGrid = (s: AudioTrackStreamer): [Float32Array, Float32Array] => {
  const left = new Float32Array(s.end - s.start), right = new Float32Array(s.end - s.start)
  for (let bs = 0; bs < s.end; bs += 256) {
    const n = Math.min(256, s.end - bs)
    const bl = new Float32Array(n), br = new Float32Array(n)
    s.render(bs, n, bl, br)
    const lo = Math.max(0, s.start - bs), hi = Math.min(n, s.end - bs)
    if (hi > lo) { left.set(bl.subarray(lo, hi), bs + lo - s.start); right.set(br.subarray(lo, hi), bs + lo - s.start) }
  }
  return [left, right]
}

/** Randomized comp layout: overlapping takes, lanes, fades, reverse, gain, warp and markers. */
const randomLayout = (seed: number): { score: Score; samples: Map<string, [Float32Array, Float32Array]> } => {
  let s = seed >>> 0
  const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
  const samples = new Map<string, [Float32Array, Float32Array]>()
  const clips: AudioClip[] = []
  const count = 2 + Math.floor(rnd() * 4)
  for (let i = 0; i < count; i++) {
    const len = 3000 + Math.floor(rnd() * 5000)
    const asset = sha(`take-${seed}-${i}`)
    const x = tone(110 + Math.floor(rnd() * 600), len, 0.3 + rnd() * 0.5)
    samples.set(audioKey(asset), [x, x])
    const extra: Partial<AudioClip> = {
      gainDb: Math.round((rnd() * 18 - 12) * 10) / 10,
      fadeInFrames: Math.floor(rnd() * 800),
      fadeOutFrames: Math.floor(rnd() * 800),
      fadeCurve: (["linear", "equalPower", "exp"] as const)[Math.floor(rnd() * 3)],
      lane: Math.floor(rnd() * 3),
      reverse: rnd() < 0.3,
    }
    const r = rnd()
    if (r < 0.2) extra.warp = { mode: "repitch", pitchSt: Math.round(rnd() * 24 - 12) }
    else if (r < 0.4) extra.warp = { mode: (["beats", "vocal", "poly"] as const)[Math.floor(rnd() * 3)], targetTicks: rnd() < 0.5 ? 480 : 960 }
    else if (r < 0.6) extra.warp = { mode: (["repitch", "beats", "vocal", "poly"] as const)[Math.floor(rnd() * 4)], pitchSt: Math.round(rnd() * 24 - 12) }
    if (extra.warp?.targetTicks !== undefined && rnd() < 0.4)
      extra.warp.warpMarkers = [{ sourceSec: 0.05, beat: 0.5 }]
    clips.push(clip(`c${i}`, asset, { frame: Math.floor(rnd() * 20000) }, extra))
  }
  return { score: audioScore(clips), samples }
}

propTest("per-block streaming is bit-identical to the whole-buffer render", { maxRuns: 25 }, property(
  gen.int({ min: 0, max: 99_999 }), (seed) => {
    const { score, samples } = randomLayout(seed)
    const track = score.tracks[0]!
    const lookup = lookupOf(samples)
    const whole = renderAudioTrack(score, track, SR, lookup)!
    const streamer = createAudioTrackStreamer(score, track, SR, lookup)!
    expect(streamer.start).toBe(whole.start)
    expect(streamer.end).toBe(whole.start + whole.left.length)
    const [sl, sr2] = streamOnGrid(streamer)
    expect(maxDiff(sl, whole.left)).toBe(0)
    expect(maxDiff(sr2, whole.right)).toBe(0)
    // Partial windows: an on-demand slice equals the same frames of the whole render.
    const frames = whole.left.length
    for (const off of [137, 1000, Math.max(0, frames - 300)]) {
      if (off + 256 > frames) continue
      const bl = new Float32Array(256), br = new Float32Array(256)
      streamer.render(streamer.start + off, 256, bl, br)
      expect(maxDiff(bl, whole.left.subarray(off, off + 256))).toBe(0)
      expect(maxDiff(br, whole.right.subarray(off, off + 256))).toBe(0)
    }
  }))

describe("streaming through the bounce graph", () => {
  const A = sha("sa"), B = sha("sb")
  const ta = tone(220, 20000), tb = tone(330, 20000)
  const samples = new Map<string, [Float32Array, Float32Array]>([
    [audioKey(A), [ta, ta]], [audioKey(B), [tb, tb]],
  ])
  // c2 warps with markers and wins the overlap by lane; c3 re-crossfades into c2.
  const compClips = (): AudioClip[] => [
    clip("c1", A, { frame: 0 }, { fadeInFrames: 500, fadeOutFrames: 500 }),
    clip("c2", A, { frame: 12000 }, { lane: 1, warp: { mode: "vocal", targetTicks: 960, warpMarkers: [{ sourceSec: 0.05, beat: 0.5 }] } }),
    clip("c3", B, { frame: 30000 }),
  ]
  const compScore = (): Score => audioScore(compClips())
  // BlockCache scope needs an FX chain: a unity-ish stock.gain keeps the strip exact.
  const gainScore = (): Score => audioScore(compClips(), {
    devices: [{ id: "g", type: "stock.gain", params: { trimDb: 1 } }],
    chains: [{ id: "ch", owner: "a", order: ["g"] }],
  })

  exampleTest("warp-marker comps render bit-identically: streamer vs whole vs bounce vs BlockCache", async () => {
    const score = compScore()
    const track = score.tracks[0]!
    const lookup = lookupOf(samples)
    const whole = renderAudioTrack(score, track, SR, lookup)!
    const [sl, sr2] = streamOnGrid(createAudioTrackStreamer(score, track, SR, lookup)!)
    expect(maxDiff(sl, whole.left)).toBe(0)
    expect(maxDiff(sr2, whole.right)).toBe(0)
    // The layer reaches the strip unmodified (no devices: tap "a" is the layer itself).
    const [mix] = await bounce(score, { samples, tap: "a" })
    for (let i = 0; i < whole.left.length; i += 97)
      expect(mix[whole.start + i]!).toBe(whole.left[i]!)
    // A partial output window carries the same frames as the full render.
    const F = 5000
    const win = await bounce(score, { samples, tap: "a", fromFrame: F, untilFrame: F + 10000 })
    const full = await bounce(score, { samples, tap: "a" })
    for (let i = 0; i < 10000; i++) expect(win[0][i]!).toBe(full[0][F + i]!)
    // BlockCache reuse: warm render equals the cold render bit-for-bit, with real hits.
    const cached = gainScore()
    const cold = await bounceDetailed(cached, { samples, tap: "a" })
    const cache = new BlockCache(8 * 1024 * 1024)
    await bounceDetailed(cached, { samples, tap: "a", blockCache: cache })
    const warm = await bounceDetailed(cached, { samples, tap: "a", blockCache: cache })
    expect(maxDiff(warm.channels[0], cold.channels[0])).toBe(0)
    expect(maxDiff(warm.channels[1], cold.channels[1])).toBe(0)
    expect(cache.stats.blockHits).toBeGreaterThan(0)
  })
})

describe("soloed-out audio track sidechain key", () => {
  const K = sha("key-tone")
  const kick = tone(180, 48000, 0.9)
  const samples = new Map<string, [Float32Array, Float32Array]>([[audioKey(K), [kick, kick]]])
  const rig = (o: { soloBait?: boolean; muteKey?: boolean } = {}): Score => ({
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 62, velocity: 90 }] }],
    tracks: [
      { id: "key", name: "Key", clips: [], audioClips: [clip("kc", K, { frame: 0 })], ...(o.muteKey ? { mute: true } : {}) },
      { id: "bait", name: "Bait", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }], ...(o.soloBait ? { solo: true } : {}) },
    ],
    sends: [{ id: "s", from: "bait", to: "duck", tap: "postFader", gainDb: 0 }],
    buses: [{ id: "duck", output: "premaster" }],
    devices: [{ id: "comp", type: "stock.compressor", key: { track: "key", tap: "postFader" }, params: { thresholdDbfs: -30, ratio: 8, attackMs: 0, releaseMs: 60, mix: 1 } }],
    chains: [{ id: "cd", owner: "duck", order: ["comp"] }],
  })

  exampleTest("a soloed-out audio track keys the compressor exactly like the audible one, silently", async () => {
    const opts = { samples, tap: "duck" as const, untilFrame: 20000 }
    const audible = await bounceDetailed(rig(), opts)
    const soloedOut = await bounceDetailed(rig({ soloBait: true }), opts)
    const grA = audible.telemetry.comp!, grB = soloedOut.telemetry.comp!
    expect(grA.max.gainReductionDb!).toBeGreaterThan(1)
    expect(grB.max.gainReductionDb).toBe(grA.max.gainReductionDb)
    expect(grB.mean.gainReductionDb).toBe(grA.mean.gainReductionDb)
    // The bus mix is identical: the detector signal equals the audible key signal.
    expect(maxDiff(soloedOut.taps.get("duck")![0], audible.taps.get("duck")![0])).toBe(0)
    // The key track stays silent in the master mix while soloed out, and sounds otherwise.
    const [keyOff] = await bounce(rig({ soloBait: true }), { samples, tap: "key", untilFrame: 20000 })
    expect(rms(keyOff)).toBe(0)
    const [keyOn] = await bounce(rig(), { samples, tap: "key", untilFrame: 20000 })
    expect(rms(keyOn)).toBeGreaterThan(0.1)
  })

  exampleTest("a muted key is dead: silent sidechain, no ducking, silent track", async () => {
    const muted = await bounceDetailed(rig({ muteKey: true }), { samples, tap: "duck", untilFrame: 20000 })
    expect(muted.telemetry.comp!.max.gainReductionDb ?? 0).toBe(0)
    const [key] = await bounce(rig({ muteKey: true }), { samples, tap: "key", untilFrame: 20000 })
    expect(rms(key)).toBe(0)
  })
})

describe("streaming memory accounting", () => {
  exampleTest("10-minute 24-track song streams with < 40% of the old whole-track buffer footprint", () => {
    const TRACKS = 24, SECONDS = 600, CLIP_SECONDS = 25
    const total = SECONDS * SR // 28.8M frames per track; exactly the MAX_SECONDS bound
    const assetFrames = CLIP_SECONDS * SR
    const tracks: Track[] = []
    const samples = new Map<string, [Float32Array, Float32Array]>()
    for (let t = 0; t < TRACKS; t++) {
      const asset = sha(`song-${t}`)
      samples.set(audioKey(asset), [new Float32Array(assetFrames), new Float32Array(assetFrames)])
      const audioClips: AudioClip[] = Array.from({ length: SECONDS / CLIP_SECONDS }, (_, i) =>
        clip(`t${t}-${i}`, asset, { frame: i * assetFrames }))
      tracks.push({ id: `s${t}`, name: `S${t}`, clips: [], audioClips })
    }
    const score: Score = { version: 1, bpm: 120, patterns: [], tracks }
    let oldFootprint = 0, streamed = 0
    for (const tr of tracks) {
      const s = createAudioTrackStreamer(score, tr, SR, lookupOf(samples))!
      expect(s.start).toBe(0)
      expect(s.end).toBe(total)
      oldFootprint += (s.end - s.start) * 8 // stereo Float32 whole-track buffer, as NodeState.audio used to hold
      streamed += s.bytes
    }
    expect(oldFootprint).toBe(TRACKS * total * 8) // ~5.5 GB of per-track buffers, now avoided
    expect(streamed).toBe(TRACKS * assetFrames * 8) // only the 24 distinct assets, views and all
    expect(streamed).toBeLessThan(0.4 * oldFootprint)
    const plan = planRenderMemory(score, { samples, untilFrame: total })
    expect(plan.warpBytes).toBe(0) // unwarped clips are sample-PCM views, not warp bodies
    expect(plan.sampleBytes).toBe(TRACKS * assetFrames * 8)
    expect(plan.fixedBytes).toBeLessThanOrEqual(plan.budgetBytes)
  })

  exampleTest("planRenderMemory accounts warp bodies, convolver heaps, multiband cores and multisampler instruments", () => {
    const IR = sha("ir"), W = sha("warp-src")
    const ir = new Float32Array(48000) // 1 s IR
    const samples = new Map<string, [Float32Array, Float32Array]>([[audioKey(W), [tone(220, 48000), tone(220, 48000)]]])
    const warpClip = clip("c", W, { frame: 0 }, { warp: { mode: "vocal", targetTicks: 960 } })
    const score: Score = {
      version: 1, bpm: 120, patterns: [],
      tracks: [
        { id: "w", name: "Warp", clips: [], audioClips: [warpClip] },
        { id: "m", name: "M", clips: [] },
      ],
      devices: [
        { id: "conv", type: "stock.convolver", asset: IR, params: {} },
        { id: "mb", type: "stock.multiband", params: {} },
        { id: "ms", type: "stock.multisampler", preset: "stock.keys", params: {} },
      ],
      chains: [
        { id: "cw", owner: "w", order: ["conv"] },
        { id: "cm", owner: "m", order: ["ms", "mb"] },
      ],
    }
    const opts = { samples, untilFrame: 48000, irAssets: new Map([["conv", [ir, ir] as [Float32Array, Float32Array]]]) }
    const plan = planRenderMemory(score, opts)
    expect(plan.convolverBytes).toBe(convolverAllocationBytes(48000))
    expect(plan.multibandBytes).toBe(multibandAllocationBytes())
    expect(plan.multisamplerBytes).toBeGreaterThan(0)
    expect(plan.warpBytes).toBe(24000 * 8) // vocal stretch to 960 ticks @120bpm = 24000 frames stereo
    expect(plan.fixedBytes).toBeGreaterThanOrEqual(plan.warpBytes + plan.convolverBytes + plan.multibandBytes + plan.multisamplerBytes)
    // An identical second warp request shares one cached body: counted once.
    const dup: Score = {
      ...score,
      tracks: [{ id: "w", name: "Warp", clips: [], audioClips: [warpClip, clip("c2", W, { frame: 48000 }, { warp: { mode: "vocal", targetTicks: 960 } })] }, score.tracks[1]!],
    }
    expect(planRenderMemory(dup, { ...opts, untilFrame: 96000 }).warpBytes).toBe(plan.warpBytes)
    // A soloed-out key track still builds its detector bodies; a dead (muted) one does not.
    const muted: Score = { ...score, tracks: [{ ...score.tracks[0]!, mute: true }, score.tracks[1]!] }
    expect(planRenderMemory(muted, opts).warpBytes).toBe(0)
  })
})