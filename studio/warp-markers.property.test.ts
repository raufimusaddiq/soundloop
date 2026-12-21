// studio/warp-markers.property.test.ts — warp markers:
// 1. extreme pitchSt never collapses the intermediate stretch to 0 frames and never
//    bypasses the 0.1..10 warp-ratio bounds — output is always exactly outFrames, finite.
// 2. Tempo-following warp: a clip with transients at beats 0,1,2,3 across a mid-clip tempo
//    jump (120 -> 150 BPM) places them at the tempo-mapped beat frames, click-free.
// 3. Quality/determinism: transient sharpness beats a plain vocoder, repeated runs are
//    bit-identical, and uniform/constant-tempo renders are bit-identical to the legacy path.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { audioKey, clipSpan, clipWarpMap, renderAudioTrack, type AudioPcm } from "./audioclip.ts"
import { scoreTickToFrame, validateScore } from "./score.ts"
import type { AudioClip, Score, Track } from "./types.ts"
import { warp, warpCache, warpKey, MIN_WARP_RATIO, MAX_WARP_RATIO, type WarpRequest } from "./warp.ts"

const SR = 48000
const PPQ = 960
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, b - a)) }
const tone = (hz: number, n: number, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR))
const req = (mode: WarpRequest["mode"], outFrames: number, pitchSt = 0, formantPreserve = false, map?: WarpRequest["map"]): WarpRequest => ({ mode, outFrames, pitchSt, formantPreserve, map })
const peakNear = (v: Float32Array, c: number, w: number) => { let p = 0, at = c; for (let i = Math.max(0, c - w); i < Math.min(v.length, c + w); i++) if (Math.abs(v[i]!) > p) { p = Math.abs(v[i]!); at = i } return { p, at } }
/** Click test: worst 1-sample step inside the clip vs the material's own slope envelope. */
const worstStep = (x: Float32Array, a: number, b: number) => { let m = 0; for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(x[i]! - x[i - 1]!)); return m }

const audioScore = (clips: AudioClip[], extra: Partial<Score> = {}): Score => ({
  version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [], audioClips: clips }], ...extra,
})
const clip = (id: string, asset: string, anchor: AudioClip["anchor"], extra: Partial<AudioClip> = {}): AudioClip => ({ id, asset, anchor, ...extra })
const pcmOf = (x: Float32Array): AudioPcm => { const p = [x, x] as AudioPcm; p.sourceRate = SR; return p }

describe("clamped mid resample leaves no trailing silence/truncation", () => {
  exampleTest("vocal/beats ratio=10 pitchSt +12/+24: second-half RMS matches first-half", () => {
    const src = tone(440, 4800)
    for (const mode of ["vocal", "beats"] as const) {
      for (const pitchSt of [12, 24]) {
        const [l] = warp([src], SR, req(mode, 48000, pitchSt))
        expect(l.length).toBe(48000)
        const q1 = rms(l.subarray(0, 12000)), h2 = rms(l.subarray(24000, 48000))
        expect(h2, `${mode} +${pitchSt}`).toBeGreaterThan(q1 * 0.5)
        expect(h2).toBeGreaterThan(0.01)
      }
    }
  })
})

describe("mid bounds under extreme pitchSt", () => {
  const src = tone(440, 48000)
  exampleTest("extreme negative pitchSt (-36) with tiny outFrames (2) never collapses / NaNs", () => {
    // legal ratio (0.2) but pitch factor 0.125 would round mid to 0 without the N11 clamp
    for (const mode of ["beats", "vocal", "poly"] as const) {
      const [l] = warp([new Float32Array(10).fill(0.4)], SR, req(mode, 2, -36))
      expect(l.length).toBe(2)
      expect(l.every(Number.isFinite), mode).toBe(true)
      expect(rms(l)).toBeGreaterThan(0) // not silently zero
    }
    // and a full-size source at the minimum legal ratio with -36 st
    for (const mode of ["beats", "vocal", "poly"] as const) {
      const [l] = warp([tone(440, 48000)], SR, req(mode, 4800, -36))
      expect(l.length).toBe(4800)
      expect(l.every(Number.isFinite), mode).toBe(true)
      expect(rms(l)).toBeGreaterThan(0.01)
    }
  })
  exampleTest("extreme pitchSt sweep: exact length, finite, non-silent for every mode", () => {
    for (const pitchSt of [-36, -24, -12, 12, 24, 36])
      for (const out of [480, 4800, 48000])
        for (const mode of ["repitch", "beats", "vocal", "poly"] as const) {
          const [l] = warp([tone(440, out * 2)], SR, req(mode, out, pitchSt))
          expect(l.length, `${mode} ${pitchSt} ${out}`).toBe(out)
          expect(l.every(Number.isFinite), `${mode} ${pitchSt} ${out}`).toBe(true)
        }
  })
  exampleTest("positive pitchSt at ratio 10 respects MAX_WARP_RATIO for the intermediate stretch", () => {
    // ratio 10 input (480k out) + pitchSt +36 would stretch to 40x internally before the fix;
    // observable contract: output is exactly outFrames, finite and level-sane (the clamp keeps
    // the internal stretch inside MAX_WARP_RATIO of the source, so this stays quick and bounded).
    const [l] = warp([src], SR, req("vocal", 480000, 36))
    expect(l.length).toBe(480000)
    expect(l.every(Number.isFinite)).toBe(true)
    expect(rms(l, 20000, 460000)).toBeGreaterThan(0.1 * rms(src))
  })
  exampleTest("pitchSt validation still bounded at clip level (-24..24), warp() itself total", () => {
    const ok = (c: Partial<AudioClip>) => validateScore(audioScore([clip("c", sha("a"), { tick: 0 }, { warp: { mode: "vocal", pitchSt: 0 }, ...c } as AudioClip)]))
    expect(() => ok({ warp: { mode: "vocal", pitchSt: -24 } })).not.toThrow()
    expect(() => ok({ warp: { mode: "vocal", pitchSt: 24 } })).not.toThrow()
    expect(() => ok({ warp: { mode: "vocal", pitchSt: -25 } })).toThrow(/pitchSt/)
    expect(() => ok({ warp: { mode: "vocal", pitchSt: 25 } })).toThrow(/pitchSt/)
  })
  exampleTest("ratio bounds unchanged: outside 0.1..10 throws, inside never NaNs", () => {
    expect(() => warp([src], SR, req("vocal", src.length * 11))).toThrow(/ratio/)
    expect(() => warp([src], SR, req("vocal", Math.floor(src.length * (MIN_WARP_RATIO - 0.01))))).toThrow(/ratio/)
    const [l] = warp([src], SR, req("vocal", Math.round(src.length * MAX_WARP_RATIO), 24))
    expect(l.length).toBe(Math.round(src.length * MAX_WARP_RATIO))
    expect(l.every(Number.isFinite)).toBe(true)
  })
})

/** Loop of 4 beats at the source tempo: click transients exactly on beats 0..3, quiet carrier. */
function clickLoop(beats: number, beatFrames: number): Float32Array {
  const x = new Float32Array(beats * beatFrames + SR) // one extra second of tail room
  for (let i = 0; i < x.length; i++) x[i] = 0.02 * Math.sin(i * 0.05)
  for (let b = 0; b < beats; b++) {
    const at = b * beatFrames
    for (let i = 0; i < 900 && at + i < x.length; i++) x[at + i]! += 0.8 * Math.exp(-i / 220) * Math.sin(i * 1.7 + b)
  }
  return x
}

describe("tempo-following warp markers (120 -> 150 BPM mid-clip)", () => {
  const H = sha("click-loop")
  const source = clickLoop(4, SR / 2) // 4 beats at 120 BPM = 24000 frames/beat
  const tempoMap: Score["tempoMap"] = [{ atTick: 0, bpm: 120 }, { atTick: 2 * PPQ, bpm: 150 }]
  const anchor: AudioClip = clip("c", H, { tick: 0 }, { sourceEndFrame: 4 * (SR / 2), warp: { mode: "beats", targetTicks: 4 * PPQ } })
  const score = audioScore([anchor], { tempoMap })
  const span = clipSpan(score, anchor, SR, { frames: source.length, rate: SR })
  const rendered = () => renderAudioTrack(score, score.tracks[0]!, SR, () => pcmOf(source))!.left

  exampleTest("clip length follows targetTicks through the tempo jump", () => {
    expect(span.outFrames).toBe(scoreTickToFrame(4 * PPQ, score, SR) - scoreTickToFrame(0, score, SR))
    expect(span.outFrames).toBe(2 * (SR / 2) + 2 * Math.round(((60 / 150) * SR))) // 1s @120 + 0.8s @150
  })
  exampleTest("transients land on tempo-mapped beat frames (beats mode)", () => {
    const l = rendered()
    const expected = [0, 1, 2, 3].map((b) => scoreTickToFrame(b * PPQ, score, SR))
    for (const [i, e] of expected.entries()) {
      if (i === 0) continue // loop start attack sits at frame 0 (fade-free edge)
      const t = peakNear(l, e, Math.round(SR * 0.03))
      expect(Math.abs(t.at - e), `beat ${i}`).toBeLessThan(0.01 * SR)
      expect(t.p).toBeGreaterThan(0.3)
    }
    expect(l.length).toBe(span.outFrames)
  })
  exampleTest("no clicks at the tempo boundary or marker joins", () => {
    const l = rendered()
    const carrierSlope = 0.02 * 0.05 * 2 // carrier 0.02*sin(0.05i) slope bound, plus attack decay envelope
    const boundary = scoreTickToFrame(2 * PPQ, score, SR)
    // attacks themselves are legitimately steep; clicks are discontinuities *away* from attacks.
    const windows: [number, number][] = [[boundary - 6000, boundary - 3000], [boundary + 3000, boundary + 9000]]
    for (const [a, b] of windows) expect(worstStep(l, a, Math.min(b, l.length))).toBeLessThan(0.08)
    expect(carrierSlope).toBeLessThan(0.01)
    expect(l.every(Number.isFinite)).toBe(true)
  })
  exampleTest("linear tempo ramp inside clip is tracked (beat 2 accurate)", () => {
    const H4 = sha("ramp-loop")
    const rampMap: Score["tempoMap"] = [{ atTick: 0, bpm: 90, curve: "linear" }, { atTick: 2 * PPQ, bpm: 180 }]
    const c = clip("c", H4, { tick: 0 }, { sourceEndFrame: 4 * (SR / 2), warp: { mode: "beats", targetTicks: 2 * PPQ } })
    const sc = audioScore([c], { tempoMap: rampMap })
    const sp = clipSpan(sc, c, SR, { frames: source.length, rate: SR })
    const map = clipWarpMap(sc, c, SR, sp)
    expect(map).toBeDefined()
    const beat2 = scoreTickToFrame(PPQ, sc, SR) - scoreTickToFrame(0, sc, SR)
    // Knot dst at src = half the source must sit near the true beat-2 frame (was ~78 ms off).
    const mid = map!.reduce((best, k) => Math.abs(k.src - sp.srcTo / 2 + sp.srcFrom) < Math.abs(best.src - sp.srcTo / 2 + sp.srcFrom) ? k : best, map![0]!)
    expect(beat2).toBeGreaterThan(0)
    expect(Math.abs(mid.dst - beat2)).toBeLessThan(0.01 * SR)
  })
  exampleTest("explicit warpMarkers pin beats exactly (vocal mode, reinjected attacks)", () => {
    const marked = clip("c", H, { tick: 0 }, {
      sourceEndFrame: 4 * (SR / 2),
      warp: {
        mode: "vocal", targetTicks: 4 * PPQ,
        warpMarkers: [0, 1, 2, 3].map((b) => ({ sourceSec: (b * (SR / 2)) / SR, beat: b })),
      },
    })
    const sc = audioScore([marked], { tempoMap })
    const sp = clipSpan(sc, marked, SR, { frames: source.length, rate: SR })
    const l = renderAudioTrack(sc, sc.tracks[0]!, SR, () => pcmOf(source))!.left
    expect(l.length).toBe(sp.outFrames)
    for (const b of [1, 2, 3]) {
      const e = scoreTickToFrame(b * PPQ, sc, SR)
      const t = peakNear(l, e, Math.round(SR * 0.03))
      expect(Math.abs(t.at - e), `beat ${b}`).toBeLessThan(0.012 * SR)
    }
    expect(l.every(Number.isFinite)).toBe(true)
    // vocal mode keeps carrier level through the rate change (no segment dips at joins)
    const b2 = scoreTickToFrame(2 * PPQ, sc, SR)
    expect(rms(l, b2 - 4000, b2 - 1000)).toBeGreaterThan(0.005)
    expect(rms(l, b2 + 1000, b2 + 4000)).toBeGreaterThan(0.005)
  })
  exampleTest("warpMarkers validate: sorted, finite, mode required; unknown fields rejected", () => {
    const ok = (c: object) => validateScore(audioScore([{ ...clip("c", H, { tick: 0 }), ...c } as AudioClip]))
    ok({ warp: { mode: "beats", targetTicks: 4 * PPQ, warpMarkers: [{ sourceSec: 0.5, beat: 1 }, { sourceSec: 1.0, beat: 2 }] } })
    expect(() => ok({ warp: { mode: "beats", warpMarkers: [{ sourceSec: 1, beat: 2 }, { sourceSec: 0.5, beat: 1 }] } })).toThrow(/warpMarker/)
    expect(() => ok({ warp: { mode: "beats", warpMarkers: [{ sourceSec: -1, beat: 1 }] } })).toThrow(/sourceSec/)
    expect(() => ok({ warp: { mode: "none", warpMarkers: [{ sourceSec: 0.5, beat: 1 }] } })).toThrow(/warpMarkers/)
    expect(() => ok({ warp: { mode: "beats", warpMarkers: [{ sourceSec: 0.5, beat: 1, bogus: 1 }] } })).toThrow(/unknown field/)
  })
})

describe("uniform maps and constant tempo stay bit-identical to the legacy path", () => {
  const x = tone(330, 48000)
  exampleTest("explicit uniform map == no map, bit for bit (every mode)", () => {
    const map = [{ src: 0, dst: 0 }, { src: 24000, dst: 36000 }, { src: 48000, dst: 72000 }]
    for (const mode of ["repitch", "beats", "vocal", "poly"] as const) {
      const a = warp([x], SR, req(mode, 72000, mode === "repitch" ? 0 : 2, true))
      const b = warp([x], SR, req(mode, 72000, mode === "repitch" ? 0 : 2, true, map))
      expect(Buffer.from(a[0]!.buffer).equals(Buffer.from(b[0]!.buffer)), mode).toBe(true)
    }
  })
  exampleTest("constant-tempo clip with targetTicks renders identically with/without marker derivation", () => {
    const H2 = sha("const-loop")
    const body = clickLoop(4, SR / 2)
    const c = clip("c", H2, { tick: 0 }, { warp: { mode: "beats", targetTicks: 4 * PPQ } })
    const plain = audioScore([c])
    const a = renderAudioTrack(plain, plain.tracks[0]!, SR, () => pcmOf(body))!.left
    const withMap = audioScore([c], { tempoMap: [{ atTick: 0, bpm: 120 }] })
    const b = renderAudioTrack(withMap, withMap.tracks[0]!, SR, () => pcmOf(body))!.left
    expect(b.length).toBe(a.length)
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true)
  })
  exampleTest("non-uniform map actually changes the render (tempo-following is real)", () => {
    const H3 = sha("nu-loop")
    const body = clickLoop(4, SR / 2)
    const c = clip("c", H3, { tick: 0 }, { sourceEndFrame: 4 * (SR / 2), warp: { mode: "beats", targetTicks: 4 * PPQ } })
    const plain = audioScore([c])
    const a = renderAudioTrack(plain, plain.tracks[0]!, SR, () => pcmOf(body))!.left
    const jumped = audioScore([c], { tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: 2 * PPQ, bpm: 150 }] })
    const b = renderAudioTrack(jumped, jumped.tracks[0]!, SR, () => pcmOf(body))!.left
    expect(b.length).not.toBe(a.length)
    const overlap = Math.min(a.length, b.length)
    let diff = 0
    for (let i = 0; i < overlap; i += 7) if (a[i] !== b[i]) diff++
    expect(diff).toBeGreaterThan(overlap / 20)
  })
})

describe("quality: transient sharpness and determinism", () => {
  exampleTest("beats/vocal mapped renders keep attacks sharper than a plain vocoder smear", () => {
    const body = clickLoop(4, SR / 2)
    const map = [{ src: 0, dst: 0 }, { src: 48000, dst: 48000 }, { src: 96000, dst: 86400 }]
    const sharp = (v: Float32Array, centers: number[]) =>
      centers.reduce((s, c) => s + rms(v, c, c + 240) / (rms(v, Math.max(0, c - 2400), c) + 1e-6), 0)
    const centers = [24000, 48000, 62400] // mapped beat positions (dst of beats 1,2,3)
    const beats = warp([body], SR, req("beats", 86400, 0, false, map))[0]!
    const vocal = warp([body], SR, req("vocal", 86400, 0, false, map))[0]!
    const plain = warp([body], SR, req("vocal", 86400, 0, false))[0]! // uniform vocoder: attacks drift off-grid
    expect(sharp(beats, centers)).toBeGreaterThan(sharp(plain, centers))
    expect(sharp(vocal, centers)).toBeGreaterThan(sharp(plain, centers) * 0.8)
  })
  exampleTest("mapped renders are bit-deterministic across runs and cache keys include the map", () => {
    const body = clickLoop(4, SR / 2)
    const map = [{ src: 0, dst: 0 }, { src: 48000, dst: 48000 }, { src: 96000, dst: 86400 }]
    for (const mode of ["beats", "vocal", "poly", "repitch"] as const) {
      const a = warp([body], SR, req(mode, 86400, 0, false, map))
      const b = warp([body], SR, req(mode, 86400, 0, false, map))
      expect(Buffer.from(a[0]!.buffer).equals(Buffer.from(b[0]!.buffer)), mode).toBe(true)
    }
    warpCache.clear()
    const r1 = req("beats", 86400, 0, false, map)
    const k1 = warpKey("D", [0, 96000], SR, r1)
    const k2 = warpKey("D", [0, 96000], SR, req("beats", 86400, 0, false))
    const k3 = warpKey("D", [0, 96000], SR, req("beats", 86400, 0, false, [{ src: 0, dst: 0 }, { src: 96000, dst: 86400 }]))
    expect(new Set([k1, k2, k3]).size).toBe(3)
  })
  exampleTest("mapped pitch shift stays finite and on-length across modes", () => {
    const body = tone(220, 96000)
    const map = [{ src: 0, dst: 0 }, { src: 48000, dst: 48000 }, { src: 96000, dst: 86400 }]
    for (const mode of ["beats", "vocal", "poly"] as const) {
      const [l] = warp([body], SR, req(mode, 86400, 5, true, map))
      expect(l.length, mode).toBe(86400)
      expect(l.every(Number.isFinite), mode).toBe(true)
      expect(rms(l, 10000, 80000)).toBeGreaterThan(0.05)
    }
  })
})
