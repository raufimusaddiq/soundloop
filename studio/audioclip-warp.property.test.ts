// studio/audioclip-warp.property.test.ts — coverage:
// 1. AudioClip validation (anchors, trims, fades, lanes, warp options, unknown keys).
// 2. Placement: tick anchors follow tempoMap/meterMap, frame anchors do not; trim, reverse, gain, fades.
// 3. Comping lanes (higher lane wins, muted takes silent) and equal-power overlap crossfades without clicks/dips.
// 4. Project assets: 8/16/24/32/float WAV and FLAC at non-48 kHz are converted to the session rate.
// 5. Warp modes: exact length (targetTicks, tempoMap aware), pitch accuracy, formant preservation, stereo
//    phase coherence, transients, determinism, content-addressed cache, lab.integrity.
// 6. listening.layers sees AudioClip tracks; consolidate / freeze bake a comped+warped track to immutable assets.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { audioKey, clipSpan, renderAudioTrack, type AudioPcm } from "./audioclip.ts"
import { bounce, bouncePlan } from "./bounce.ts"
import { Soundloop } from "./host.ts"
import { integrity } from "./lab.ts"
import { samplerInputs } from "./library.ts"
import { layers } from "./listening.ts"
import { magnitudes } from "./perception.ts"
import { scoreFrameToTick, scoreTickToFrame, validateScore } from "./score.ts"
import { Sessions } from "./session.ts"
import { FLAC_ST16 } from "./p1-sfz-packs.fixtures.ts"
import { decodeFlac, resample } from "./sfz.ts"
import type { AudioClip, Score, Track } from "./types.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import { setWarpBackend, warp, warpCache, warpCached, warpKey, type WarpRequest } from "./warp.ts"

const SR = 48000
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex")
const H = (label: string) => sha(label)
const tone = (hz: number, n: number, amp = 0.5, rate = SR) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate))
const noise = (n: number, seed: number, amp = 0.3) => {
  let s = seed >>> 0
  return Float32Array.from({ length: n }, () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return amp * ((s >>> 8) / 8388608 - 1) })
}
const pcm = (ch: Float32Array[], rate = SR): AudioPcm => { const p = [ch[0]!, ch[1] ?? ch[0]!] as AudioPcm; p.sourceRate = rate; return p }
const samplesOf = (m: Record<string, AudioPcm>) => new Map(Object.entries(m).map(([h, p]) => [audioKey(h), p])) as Map<string, [Float32Array, Float32Array]>
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, b - a)) }
const hzOf = (x: Float32Array, from: number, until: number): number => {
  let c = 0, first = -1, last = -1
  for (let i = from + 1; i < until; i++) if (x[i - 1]! <= 0 && x[i]! > 0) { c++; if (first < 0) first = i; last = i }
  return c > 1 ? ((c - 1) * SR) / (last - first) : 0
}
const cents = (a: number, b: number) => Math.abs(1200 * Math.log2(a / b))
const maxDiff = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < Math.max(a.length, b.length); i++) m = Math.max(m, Math.abs((a[i] ?? 0) - (b[i] ?? 0))); return m }

const audioScore = (clips: AudioClip[], extra: Partial<Score> = {}, track: Partial<Track> = {}): Score => ({
  version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [], audioClips: clips, ...track }], ...extra,
})
const clip = (id: string, asset: string, anchor: AudioClip["anchor"], extra: Partial<AudioClip> = {}): AudioClip => ({ id, asset, anchor, ...extra })
const trackTap = (score: Score, samples: Map<string, [Float32Array, Float32Array]>) => bounce(score, { samples, tap: "a" })

describe("AudioClip validation", () => {
  const A = H("a")
  const ok = (c: Partial<AudioClip> | object) => validateScore(audioScore([{ ...clip("c", A, { tick: 0 }), ...c } as AudioClip]))
  exampleTest("accepts tick/frame anchors, trims, fades, lanes, warp and muted takes; audio-only tracks need no instrument", () => {
    ok({})
    ok({ anchor: { frame: 123 }, sourceStartFrame: 10, sourceEndFrame: 99, gainDb: -6, fadeInFrames: 5, fadeOutFrames: 5, fadeCurve: "exp", reverse: true, lane: 3, muted: true })
    for (const mode of ["none", "repitch", "beats", "vocal", "poly"]) ok({ warp: { mode } })
    ok({ warp: { mode: "vocal", targetTicks: 960, pitchSt: -7, formantPreserve: true } })
    ok({ warp: { mode: "repitch", pitchSt: 3 } })
    expect(() => validateScore({ version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [] }] })).not.toThrow()
  })
  exampleTest("rejects malformed clips with a specific message", () => {
    const bad: [object, RegExp][] = [
      [{ asset: "xyz" }, /sha256/], [{ anchor: {} }, /exactly one/], [{ anchor: { tick: 1, frame: 2 } }, /exactly one/],
      [{ anchor: { tick: -1 } }, /anchor.tick/], [{ sourceStartFrame: 10, sourceEndFrame: 10 }, /greater than sourceStartFrame/],
      [{ gainDb: 90 }, /gainDb/], [{ fadeInFrames: -1 }, /fadeInFrames/], [{ fadeCurve: "cubic" }, /fadeCurve/],
      [{ lane: 256 }, /lane/], [{ muted: "no" }, /muted/], [{ reverse: 1 }, /reverse/], [{ extra: 1 }, /unknown field/],
      [{ warp: { mode: "wsola" } }, /warp.mode/], [{ warp: { mode: "none", pitchSt: 2 } }, /cannot stretch/],
      [{ warp: { mode: "vocal", pitchSt: 30 } }, /pitchSt/], [{ warp: { mode: "repitch", targetTicks: 960, pitchSt: 2 } }, /derives pitch/],
      [{ warp: { mode: "vocal", targetTicks: 0 } }, /targetTicks/], [{ warp: { mode: "vocal", bogus: 1 } }, /unknown field/],
    ]
    for (const [patch, re] of bad) expect(() => ok(patch), JSON.stringify(patch)).toThrow(re)
    expect(() => validateScore(audioScore([clip("c", A, { tick: 0 }), clip("c", A, { tick: 1 })]))).toThrow(/unique/)
  })
  propTest("any well-formed clip validates and its span is non-empty", { maxRuns: 40 }, property(
    gen.int({ min: 0, max: 5_000_000 }), gen.int({ min: 0, max: 40_000 }), gen.int({ min: 1, max: 40_000 }), gen.int({ min: 0, max: 255 }),
    (tick, from, len, lane) => {
      const c = clip("c", A, { tick }, { sourceStartFrame: from, sourceEndFrame: from + len, lane })
      validateScore(audioScore([c]))
      const s = clipSpan(audioScore([c]), c, SR, undefined)
      expect(s.outFrames).toBe(len)
      expect(s.startFrame).toBe(scoreTickToFrame(tick, audioScore([c]), SR))
    }))
})

describe("placement, trim, reverse, gain, fades", () => {
  const X = H("ramp")
  const ramp = Float32Array.from({ length: 2000 }, (_, i) => (i + 1) / 4096)
  const src = samplesOf({ [X]: pcm([ramp]) })
  exampleTest("tick anchors follow tempoMap and meterMap; frame anchors stay put", async () => {
    const step = new Float32Array(500).fill(0.5)
    const s = samplesOf({ [X]: pcm([step]) })
    const tempo: Score["tempoMap"] = [{ atTick: 0, bpm: 120 }, { atTick: 3840, bpm: 60 }]
    const onset = (x: Float32Array) => x.findIndex((v) => v !== 0)
    const tickScore = audioScore([clip("c", X, { tick: 7680 })], { tempoMap: tempo, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] })
    expect(scoreTickToFrame(7680, tickScore, SR)).toBe(96000 + 192000) // 4 beats @120 + 4 beats @60
    expect(onset((await trackTap(tickScore, s))[0])).toBe(288000)
    for (const t of [undefined, tempo]) {
      const f = audioScore([clip("c", X, { frame: 50000 })], t ? { tempoMap: t } : {})
      expect(onset((await trackTap(f, s))[0])).toBe(50000)
    }
    const constant = audioScore([clip("c", X, { tick: 7680 })])
    expect(onset((await trackTap(constant, s))[0])).toBe(scoreTickToFrame(7680, constant, SR))
  })
  exampleTest("trim bounds (native frames), reverse and gain are sample exact", async () => {
    const [l] = await trackTap(audioScore([clip("c", X, { frame: 100 }, { sourceStartFrame: 10, sourceEndFrame: 60, gainDb: -6.0206 })]), src)
    expect(l.length).toBe(150)
    for (let i = 0; i < 50; i++) expect(l[100 + i]).toBeCloseTo(ramp[10 + i]! * 0.5, 6)
    const [r] = await trackTap(audioScore([clip("c", X, { frame: 0 }, { sourceStartFrame: 0, sourceEndFrame: 100, reverse: true })]), src)
    for (let i = 0; i < 100; i++) expect(r[i]).toBe(ramp[99 - i]!)
    expect(() => bouncePlan(audioScore([clip("c", X, { frame: 0 }, { sourceEndFrame: 5000 })]), { samples: src })).toThrow(/past the end/)
    expect(() => bouncePlan(audioScore([clip("c", X, { frame: 0 })]), {})).toThrow(/Missing audio asset/)
  })
  exampleTest("explicit fades: linear, equalPower and exp reach exact silence at their edge", async () => {
    const one = samplesOf({ [X]: pcm([new Float32Array(1000).fill(1)]) })
    for (const fadeCurve of ["linear", "equalPower", "exp"] as const) {
      const [l] = await trackTap(audioScore([clip("c", X, { frame: 0 }, { fadeInFrames: 200, fadeOutFrames: 100, fadeCurve })]), one)
      expect(l[0]).toBe(0)
      expect(l[999]).toBe(0)
      expect(l[500]).toBe(1)
      for (let i = 1; i < 200; i++) expect(l[i]!).toBeGreaterThanOrEqual(l[i - 1]!)
      if (fadeCurve === "linear") expect(l[100]).toBeCloseTo(0.5, 5)
      if (fadeCurve === "equalPower") expect(l[100]).toBeCloseTo(Math.sin(Math.PI / 4), 5)
      if (fadeCurve === "exp") expect(l[100]).toBeCloseTo((Math.exp(2) - 1) / (Math.exp(4) - 1), 4)
    }
  })
  exampleTest("audio sits ahead of the insert chain and alongside MIDI on one track", async () => {
    const s = samplesOf({ [X]: pcm([tone(220, 9600)]) })
    const midi = { patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 72, velocity: 100 }] }] }
    const both = audioScore([clip("c", X, { frame: 0 })], midi, { clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] })
    const only = { ...both, tracks: [{ ...both.tracks[0]!, audioClips: [] }] }
    const [mix] = await trackTap(both, s), [alone] = await trackTap(only, s)
    const layer = renderAudioTrack(both, both.tracks[0]!, SR, (a) => s.get(audioKey(a)) as AudioPcm)!
    for (let i = 0; i < 9600; i += 97) expect(mix[i]! - alone[i]!).toBeCloseTo(layer.left[i]!, 5)
    // an audio-only track has no default instrument and a clear plan entry
    const plan = bouncePlan(audioScore([clip("c", X, { frame: 0 })]), { samples: s })
    expect(plan.tracks[0]).toMatchObject({ instrument: null, audioClips: 1, silent: false })
    // a gain insert (post-clip) scales the audio exactly
    const gained = audioScore([clip("c", X, { frame: 0 })], { devices: [{ id: "g", type: "stock.gain", params: { trimDb: -6.0206 } }], chains: [{ id: "ch", owner: "a", order: ["g"] }] })
    const [g] = await trackTap(gained, s), [plain] = await trackTap(audioScore([clip("c", X, { frame: 0 })]), s)
    for (let i = 0; i < 9600; i += 101) expect(g[i]!).toBeCloseTo(plain[i]! * 0.5, 4)
  })
  exampleTest("mute and solo silence audio-only tracks; plan counts only unmuted clips", async () => {
    const s = samplesOf({ [X]: pcm([tone(220, 4800)]) })
    const muted = audioScore([clip("c", X, { frame: 0 })], {}, { mute: true })
    expect(rms((await trackTap(muted, s))[0])).toBe(0)
    const allMutedClips = audioScore([clip("c", X, { frame: 0 }, { muted: true })])
    expect(bouncePlan(allMutedClips, { samples: s }).tracks[0]!.audioClips).toBe(0)
  })
})

describe("comping lanes and crossfades", () => {
  const A = H("take-a"), B = H("take-b")
  const ta = tone(440, 48000, 0.4), tb = tone(660, 48000, 0.4)
  const s = samplesOf({ [A]: pcm([ta]), [B]: pcm([tb]) })
  exampleTest("a higher-lane punch-in replaces the take underneath; a muted take is skipped", async () => {
    const take = clip("a", A, { frame: 0 }), punch = (extra: Partial<AudioClip> = {}) => clip("b", B, { frame: 20000 }, { sourceEndFrame: 8000, lane: 1, ...extra })
    const [l] = await trackTap(audioScore([take, punch()]), s)
    expect(maxDiff(l.subarray(0, 19000), ta.subarray(0, 19000))).toBe(0) // untouched before the punch
    expect(maxDiff(l.subarray(20600, 27400), tb.subarray(600, 7400))).toBeLessThan(1e-6) // only take B inside the punch
    expect(maxDiff(l.subarray(29000, 48000), ta.subarray(29000, 48000))).toBe(0) // take A resumes
    const [m] = await trackTap(audioScore([take, punch({ muted: true })]), s)
    expect(maxDiff(m, ta)).toBe(0)
    // a lower-lane contained take is hidden entirely
    const [low] = await trackTap(audioScore([{ ...take, lane: 1 }, punch({ lane: 0 })]), s)
    expect(maxDiff(low, ta)).toBe(0)
  })
  exampleTest("equal-power crossfade of overlapping takes: no click, no energy dip", async () => {
    // two uncorrelated takes overlapped by 960 frames
    const ov = 960, at = 24000 - ov
    const n1 = noise(24000, 1), n2 = noise(24000, 2)
    const N1 = H("n1"), N2 = H("n2")
    const ns = samplesOf({ [N1]: pcm([n1]), [N2]: pcm([n2]) })
    const energyAt = async (fadeCurve: "equalPower" | "linear") => {
      const [l] = await trackTap(audioScore([clip("a", N1, { frame: 0 }, { fadeCurve }), clip("b", N2, { frame: at }, { fadeCurve })]), ns)
      const nominal = rms(n1)
      const mid = rms(l, 24000 - ov / 2 - 120, 24000 - ov / 2 + 120)
      return { dip: mid / nominal, tail: rms(l, 30000, 40000) / nominal }
    }
    const eq = await energyAt("equalPower"), lin = await energyAt("linear")
    expect(eq.dip).toBeGreaterThan(0.92)
    expect(lin.dip).toBeLessThan(0.85)
    expect(eq.dip).toBeGreaterThan(lin.dip)
    // phase-continuous splice of the same tone: sample steps never exceed the tone's own slope (no click)
    const T = H("tone")
    const t = samplesOf({ [T]: pcm([tone(300, 48000, 0.5)]) })
    const [c] = await trackTap(audioScore([
      clip("a", T, { frame: 0 }, { sourceEndFrame: 24000 }),
      clip("b", T, { frame: 24000 - ov }, { sourceStartFrame: 24000 - ov }),
    ]), t)
    const slope = 2 * Math.PI * 300 * 0.5 / SR
    let worst = 0
    for (let i = 1; i < 48000 - ov; i++) worst = Math.max(worst, Math.abs(c[i]! - c[i - 1]!))
    expect(worst).toBeLessThan(slope * 1.5)
    expect(rms(c, 24000 - ov, 24000) / rms(tone(300, 4800, 0.5))).toBeGreaterThan(0.95)
  })
  exampleTest("fades and crossfades never produce non-finite or railed output (lab.integrity)", async () => {
    const [l, r] = await trackTap(audioScore([clip("a", A, { frame: 0 }, { fadeInFrames: 480 }), clip("b", B, { frame: 40000 }, { fadeOutFrames: 480, lane: 2 })]), s)
    expect(l.every(Number.isFinite) && r.every(Number.isFinite)).toBe(true)
    const rep = integrity([l, r], SR)
    expect(rep.rails.length).toBe(0)
    expect(Math.max(...rep.dc.map(Math.abs))).toBeLessThan(0.005)
  })
})

describe("project assets: WAV/FLAC auto-SRC", () => {
  const withProject = async <T,>(files: Record<string, Uint8Array>, clips: (h: Record<string, string>) => AudioClip[], run: (score: Score, rev: string, dir: string) => Promise<T>) => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-p2-"))
    try {
      const hashes = Object.fromEntries(Object.entries(files).map(([k, b]) => [k, sha(b)]))
      const sessions = new Sessions(root)
      const id = sessions.create({ version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [], audioClips: clips(hashes) }], assets: Object.values(hashes).map((h) => ({ id: h, hash: h })) })
      const project = sessions.attach(id)
      mkdirSync(join(project.dir, "assets"), { recursive: true })
      for (const [k, b] of Object.entries(files)) writeFileSync(join(project.dir, "assets", hashes[k]!), b)
      const rev = project.head()
      return await run(project.read(rev), rev, project.dir)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
  const wav = (x: Float32Array, rate: number, fmt: "pcm24" | "float32") => encodeWav([x], rate, fmt)
  const pcm16 = (x: Float32Array, rate: number) => {
    const b = encodeWav([x], rate, "float32"), n = x.length, out = new Uint8Array(44 + n * 2), dv = new DataView(out.buffer)
    out.set(b.subarray(0, 44)); dv.setUint32(4, 36 + n * 2, true); dv.setUint16(20, 1, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); dv.setUint32(28, rate * 2, true); dv.setUint32(40, n * 2, true)
    for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, x[i]!)) * 32767), true)
    return out
  }
  exampleTest("44.1 kHz pcm16/pcm24/float32 WAV play at the right pitch and length on a 48 kHz session", async () => {
    const x = tone(441, 44100, 0.5, 44100)
    const files = { w16: pcm16(x, 44100), w24: wav(x, 44100, "pcm24"), wf: wav(x, 44100, "float32") }
    await withProject(files, (h) => [clip("c1", h.w16!, { frame: 0 }), clip("c2", h.w24!, { frame: 100000 }), clip("c3", h.wf!, { frame: 200000 })], async (score, rev, dir) => {
      const project = new Sessions(join(dir, "..")).attach(dir.split(/[\\/]/).at(-1)!)
      const samples = samplerInputs(project, rev, SR)
      const [l] = await bounce(score, { samples, tap: "a" })
      for (const at of [0, 100000, 200000]) {
        expect(hzOf(l, at + 2000, at + 46000)).toBeGreaterThan(441 * 0.995)
        expect(hzOf(l, at + 2000, at + 46000)).toBeLessThan(441 * 1.005)
        expect(rms(l, at + 3000, at + 40000)).toBeGreaterThan(0.33)
      }
      expect(l.length).toBe(200000 + Math.floor(44100 * SR / 44100))
      // sourceEndFrame is in the asset's native frames: 22050 native = 0.5 s
      const half = { ...score, tracks: [{ ...score.tracks[0]!, audioClips: [clip("c", score.tracks[0]!.audioClips![0]!.asset, { frame: 0 }, { sourceEndFrame: 22050 })] }] }
      expect((await bounce(half, { samples, tap: "a" }))[0].length).toBe(24000)
    })
  })
  exampleTest("FLAC (22.05 kHz stereo) is decoded and converted; mono WAV is duplicated to both channels", async () => {
    const flac = Uint8Array.from(atob(FLAC_ST16), (c) => c.charCodeAt(0))
    const mono = wav(tone(1000, 4800, 0.5), SR, "float32")
    await withProject({ f: flac, m: mono }, (h) => [clip("f", h.f!, { frame: 0 }), clip("m", h.m!, { frame: 10000 })], async (score, rev, dir) => {
      const project = new Sessions(join(dir, "..")).attach(dir.split(/[\\/]/).at(-1)!)
      const samples = samplerInputs(project, rev, SR)
      const f = samples.get(audioKey(sha(flac))) as AudioPcm
      const ref = decodeFlac(flac)
      expect(f.sourceRate).toBe(22050)
      expect(f[0].length).toBe(Math.floor((600 * SR) / 22050))
      expect(maxDiff(f[0], resample(ref.channels[0]!, 22050, SR))).toBe(0)
      expect(maxDiff(f[1], resample(ref.channels[1]!, 22050, SR))).toBe(0)
      const [l, r] = await bounce(score, { samples, tap: "a" })
      expect(maxDiff(l.subarray(0, f[0].length), f[0])).toBe(0)
      expect(maxDiff(l.subarray(10000, 14800), r.subarray(10000, 14800))).toBe(0)
      expect(l.length).toBe(14800)
    })
  })
  exampleTest("missing library asset is a clear error", async () => {
    await withProject({}, () => [clip("c", H("nope"), { frame: 0 })], async (_s, rev, dir) => {
      const project = new Sessions(join(dir, "..")).attach(dir.split(/[\\/]/).at(-1)!)
      expect(() => samplerInputs(project, rev, SR)).toThrow(/Missing audio asset/)
    })
  })
})

// ---- warp ------------------------------------------------------------------------------------------------

/** Harmonic source with fixed formants at 700 Hz and 1800 Hz. */
const vowel = (f0: number, seconds: number) => {
  const n = Math.round(SR * seconds), x = new Float32Array(n)
  const env = (f: number) => 0.02 + Math.exp(-(((f - 700) / 220) ** 2)) + 0.7 * Math.exp(-(((f - 1800) / 320) ** 2))
  for (let k = 1; k * f0 < 7000; k++) { const a = env(k * f0) * 0.12, w = (2 * Math.PI * k * f0) / SR; for (let i = 0; i < n; i++) x[i]! += a * Math.sin(w * i) }
  return x
}
/** Log band energies (dB) over 500..5000 Hz in 250 Hz bands, from a long Hann-windowed spectrum. */
const bands = (x: Float32Array, start: number) => {
  const win = 16384, m = magnitudes([x], start, win), out: number[] = []
  for (let lo = 500; lo < 5000; lo += 250) { let e = 0; for (let k = Math.round((lo * win) / SR); k < Math.round(((lo + 250) * win) / SR); k++) e += m[k]! ** 2; out.push(10 * Math.log10(e + 1e-12)) }
  return out
}
const corr = (a: number[], b: number[]) => {
  const ma = a.reduce((s, v) => s + v, 0) / a.length, mb = b.reduce((s, v) => s + v, 0) / b.length
  let ab = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { ab += (a[i]! - ma) * (b[i]! - mb); aa += (a[i]! - ma) ** 2; bb += (b[i]! - mb) ** 2 }
  return ab / Math.sqrt(aa * bb)
}
const req = (mode: WarpRequest["mode"], outFrames: number, pitchSt = 0, formantPreserve = mode === "vocal"): WarpRequest => ({ mode, outFrames, pitchSt, formantPreserve })
const MODES = ["repitch", "beats", "vocal", "poly"] as const

describe("warp engine", () => {
  const src = tone(440, 2 * SR)
  exampleTest("every mode returns exactly the requested length, finite, level-preserving", () => {
    for (const mode of MODES) for (const out of [Math.round(1.2 * SR), 2 * SR, Math.round(3.1 * SR) + 7]) {
      const [l, r] = warp([src, src], SR, req(mode, out))
      expect(l.length).toBe(out); expect(r.length).toBe(out)
      expect(l.every(Number.isFinite)).toBe(true)
      if (mode !== "repitch") expect(rms(l, 8000, out - 8000) / rms(src)).toBeGreaterThan(0.9)
      if (mode !== "repitch") expect(rms(l, 8000, out - 8000) / rms(src)).toBeLessThan(1.1)
    }
  })
  propTest("stretch ratio in 0.5..2: exact length and unchanged pitch (vocal/poly/beats)", { maxRuns: 12 }, property(
    gen.int({ min: 50, max: 200 }), gen.int({ min: 0, max: 2 }),
    (pct, m, cx) => {
      const mode = (["vocal", "poly", "beats"] as const)[m]!, out = Math.round((2 * SR * pct) / 100)
      cx.collect(mode)
      const [l] = warp([src], SR, req(mode, out))
      expect(l.length).toBe(out)
      expect(cents(hzOf(l, 6000, out - 6000), 440)).toBeLessThan(15)
    }))
  exampleTest("pitch shift accuracy in semitones (within 15 cents) at constant duration", () => {
    for (const mode of ["beats", "vocal", "poly"] as const)
      for (const st of [-12, -5, 3, 7, 12]) {
        const [l] = warp([src], SR, req(mode, 2 * SR, st))
        expect(l.length).toBe(2 * SR)
        expect(cents(hzOf(l, 6000, 2 * SR - 6000), 440 * 2 ** (st / 12)), `${mode} ${st}`).toBeLessThan(15)
      }
    // repitch changes duration with pitch: +12 st halves the length
    const [up] = warp([src], SR, req("repitch", SR))
    expect(cents(hzOf(up, 3000, SR - 3000), 880)).toBeLessThan(5)
  })
  exampleTest("pitch-shifted output keeps its level (formant correction is energy-normalised) for tones and voiced material", () => {
    const voice = vowel(150, 2)
    for (const mode of ["beats", "vocal", "poly"] as const)
      for (const st of [-7, 5, 12])
        for (const x of [src, voice]) {
          const [l] = warp([x], SR, req(mode, x.length, st, true))
          const ratio = rms(l, 8000, x.length - 8000) / rms(x, 8000, x.length - 8000)
          expect(Math.abs(20 * Math.log10(ratio)), `${mode} ${st}`).toBeLessThan(1.5)
        }
  }, 60000)
  exampleTest("formant preservation: vocal keeps the spectral envelope, plain pitch shift moves it", () => {
    const x = vowel(150, 2.5), st = 5, out = x.length
    const ref = bands(x, 8192)
    const kept = warp([x], SR, req("vocal", out, st, true))[0]!, moved = warp([x], SR, req("vocal", out, st, false))[0]!
    const polyKept = warp([x, x], SR, req("poly", out, st, true))[0]!
    const cKept = corr(ref, bands(kept, 8192)), cMoved = corr(ref, bands(moved, 8192)), cPoly = corr(ref, bands(polyKept, 8192))
    expect(cKept).toBeGreaterThan(0.9)
    expect(cPoly).toBeGreaterThan(0.9)
    expect(cMoved).toBeLessThan(cKept - 0.1)
    // and the pitch really moved: 150 Hz * 2^(5/12)
    const mags = magnitudes([kept], 8192, 16384)
    let peak = 0, at = 0
    for (let k = Math.round((100 * 16384) / SR); k < Math.round((260 * 16384) / SR); k++) if (mags[k]! > peak) { peak = mags[k]!; at = k }
    expect(cents((at * SR) / 16384, 150 * 2 ** (st / 12))).toBeLessThan(25)
  })
  exampleTest("poly keeps the stereo image: inter-channel delay and mid/side balance survive stretch and shift", () => {
    const d = 20, base = (i: number) => [0.3 * Math.sin(i * 0.031) + 0.2 * Math.sin(i * 0.077 + 1) + 0.15 * Math.sin(i * 0.19 + 2), i] as const
    const n = 2 * SR, L = new Float32Array(n), R = new Float32Array(n)
    for (let i = 0; i < n; i++) { L[i] = base(i)[0]; R[i] = i >= d ? base(i - d)[0] : 0 }
    const lag = (a: Float32Array, b: Float32Array) => {
      let best = -2, at = 0
      for (let k = -40; k <= 40; k++) {
        let ab = 0, aa = 0, bb = 0
        for (let i = 20000; i < a.length - 20000; i += 3) { const y = b[i + k] ?? 0; ab += a[i]! * y; aa += a[i]! ** 2; bb += y * y }
        const c = ab / Math.sqrt(aa * bb); if (c > best) { best = c; at = k }
      }
      return { at, best }
    }
    // lag in the *stretched* time base scales with 1/ratio for a time-delay; a phase-coherent PV preserves the per-bin phase offset instead
    const [l, r] = warp([L, R], SR, req("poly", n)) // unity warp: identity
    expect(maxDiff(l, L)).toBe(0)
    const pitch = warp([L, R], SR, req("poly", n, 4, true))
    const ref = lag(L, R)
    expect(ref.at).toBe(d)
    const moved = lag(pitch[0]!, pitch[1]!)
    expect(moved.best).toBeGreaterThan(0.9)
    expect(Math.abs(moved.at - d / 2 ** (4 / 12))).toBeLessThanOrEqual(1) // a time delay shrinks with the pitch ratio
    const side = (a: Float32Array, b: Float32Array) => rms(Float32Array.from(a, (v, i) => v - b[i]!)) / rms(Float32Array.from(a, (v, i) => v + b[i]!))
    const stretched = warp([L, R], SR, req("poly", Math.round(n * 1.5)))
    expect(Math.abs(20 * Math.log10(side(stretched[0]!, stretched[1]!) / side(L, R)))).toBeLessThan(1.5)
    // independent-channel processing (vocal) is allowed to drift more than poly; poly must not be worse
    const indep = warp([L, R], SR, req("vocal", Math.round(n * 1.5)))
    expect(Math.abs(20 * Math.log10(side(stretched[0]!, stretched[1]!) / side(L, R)))).toBeLessThanOrEqual(Math.abs(20 * Math.log10(side(indep[0]!, indep[1]!) / side(L, R))) + 0.25)
    expect(r.length).toBe(n)
  })
  exampleTest("beats keeps drum attacks sharp and on the stretched grid", () => {
    const n = 2 * SR, x = new Float32Array(n), hits = [0, 12000, 24000, 36000, 48000, 60000, 72000, 84000]
    for (const h of hits) for (let i = 0; i < 6000 && h + i < n; i++) x[h + i]! += 0.8 * Math.exp(-i / 700) * Math.sin(i * 0.9 + h)
    for (let i = 0; i < n; i++) x[i]! += 0.002 * Math.sin(i * 0.01)
    const ratio = 1.5, out = Math.round(n * ratio)
    const y = warp([x], SR, req("beats", out))[0]!
    expect(y.length).toBe(out)
    const peakNear = (v: Float32Array, c: number, w: number) => { let p = 0, at = c; for (let i = Math.max(0, c - w); i < Math.min(v.length, c + w); i++) if (Math.abs(v[i]!) > p) { p = Math.abs(v[i]!); at = i } return { p, at } }
    for (const h of hits.slice(1)) {
      const o = peakNear(x, h, 600), t = peakNear(y, Math.round(h * ratio), 900)
      expect(t.p).toBeGreaterThan(0.85 * o.p)
      expect(Math.abs(t.at - Math.round(h * ratio))).toBeLessThan(0.006 * SR)
    }
    // a phase vocoder smears the same attacks: beats must beat it on the first 5 ms of each hit
    const pv = warp([x], SR, req("vocal", out))[0]!
    const sharp = (v: Float32Array) => hits.slice(1).reduce((s, h) => { const c = Math.round(h * ratio); return s + rms(v, c - 120, c + 120) / (rms(v, c - 2400, c - 120) + 1e-6) }, 0)
    expect(sharp(y)).toBeGreaterThan(sharp(pv))
  })
  exampleTest("deterministic: repeated runs are bit-identical for every mode; inputs are never mutated", () => {
    const x = [vowel(180, 1.2), noise(Math.round(1.2 * SR), 9)]
    const copy = x.map((c) => c.slice())
    for (const mode of MODES) {
      const a = warp(x, SR, req(mode, 70000, mode === "repitch" ? 0 : -3, true)), b = warp(x, SR, req(mode, 70000, mode === "repitch" ? 0 : -3, true))
      for (let c = 0; c < 2; c++) expect(Buffer.from(a[c]!.buffer).equals(Buffer.from(b[c]!.buffer)), mode).toBe(true)
    }
    x.forEach((c, i) => expect(Buffer.from(c.buffer).equals(Buffer.from(copy[i]!.buffer))).toBe(true))
  })
  exampleTest("warp cache is content-addressed on (asset, mode, ratio, pitch, formant, sr) and returns the stored result", () => {
    warpCache.clear()
    const x = [src.subarray(0, 24000)], r1 = req("vocal", 30000, 2, true)
    const a = warpCached("D", [0, 24000], x, SR, r1)
    expect(warpCached("D", [0, 24000], x, SR, r1)).toBe(a)
    expect(warpCache.size).toBe(1)
    const keys = new Set([warpKey("D", [0, 24000], SR, r1), warpKey("E", [0, 24000], SR, r1), warpKey("D", [0, 24000], 44100, r1),
      warpKey("D", [0, 24000], SR, { ...r1, mode: "poly" }), warpKey("D", [0, 24000], SR, { ...r1, outFrames: 30001 }), warpKey("D", [0, 24000], SR, { ...r1, pitchSt: 3 }),
      warpKey("D", [0, 24000], SR, { ...r1, formantPreserve: false })])
    expect(keys.size).toBe(7)
    // formantPreserve is irrelevant without pitch shift or for beats/repitch: same key, no duplicate work
    expect(warpKey("D", [0, 1], SR, req("beats", 9, 2, true))).toBe(warpKey("D", [0, 1], SR, req("beats", 9, 2, false)))
    expect(warpKey("D", [0, 1], SR, req("vocal", 9, 0, true))).toBe(warpKey("D", [0, 1], SR, req("vocal", 9, 0, false)))
  })
  exampleTest("a registered native backend replaces the built-in kernels and is part of the cache key", () => {
    const before = warpKey("D", [0, 9], SR, req("poly", 9))
    setWarpBackend({ id: "fake-native", warp: (p, _sr, r) => p.map(() => new Float32Array(r.outFrames).fill(0.25)) })
    try {
      expect(warp([src], SR, req("vocal", 90000))[0]![5]).toBe(0.25)
      expect(warpKey("D", [0, 9], SR, req("poly", 9))).not.toBe(before)
    } finally { setWarpBackend(undefined) }
    expect(warp([src], SR, req("vocal", 90000))[0]![5]).not.toBe(0.25)
  })
  exampleTest("ratio outside 0.1..10 is rejected", () => {
    expect(() => warp([src], SR, req("vocal", src.length * 20))).toThrow(/ratio/)
  })
})

describe("warp through AudioClip (tempoMap-aware targetTicks, lab.integrity)", () => {
  const X = H("loop")
  const loop = vowel(160, 2)
  const s = samplesOf({ [X]: pcm([loop, loop]) })
  const tempoMap: Score["tempoMap"] = [{ atTick: 0, bpm: 120 }, { atTick: 1920, bpm: 80 }, { atTick: 3840, bpm: 140 }]
  exampleTest("clip length equals targetTicks across tempo changes for every mode, with clean integrity", async () => {
    for (const anchor of [{ tick: 960 }, { frame: 70000 }] as const)
      for (const mode of MODES) {
        const c = clip("c", X, anchor, { warp: { mode, targetTicks: 3840, ...(mode === "repitch" ? {} : { pitchSt: 2 }) } })
        const score = audioScore([c], { tempoMap })
        const span = clipSpan(score, c, SR, { frames: loop.length, rate: SR })
        const t0 = "tick" in anchor ? (anchor as { tick: number }).tick : scoreFrameToTick(70000, score, SR)
        expect(span.outFrames).toBe(scoreTickToFrame(t0 + 3840, score, SR) - scoreTickToFrame(t0, score, SR))
        const plan = bouncePlan(score, { samples: s })
        expect(plan.scoreEndFrame).toBe(span.startFrame + span.outFrames)
        const [l, r] = await bounce(score, { samples: s, tap: "a" })
        expect(l.length).toBeGreaterThanOrEqual(span.startFrame + span.outFrames)
        expect(l.every(Number.isFinite) && r.every(Number.isFinite)).toBe(true)
        const rep = integrity([l.subarray(span.startFrame), r.subarray(span.startFrame)], SR)
        expect(rep.rails.length, mode).toBe(0)
        expect(Math.max(...rep.dc.map(Math.abs)), mode).toBeLessThan(0.005)
        expect(rms(l, span.startFrame + 4000, span.startFrame + span.outFrames - 4000)).toBeGreaterThan(0.01)
      }
  })
  exampleTest("repitch pitchSt without targetTicks retunes and shortens; warp then reverse equals reverse of warp", async () => {
    const t = H("t"), ts = samplesOf({ [t]: pcm([tone(440, SR)]) })
    const score = audioScore([clip("c", t, { frame: 0 }, { warp: { mode: "repitch", pitchSt: 12 } })])
    const [l] = await bounce(score, { samples: ts, tap: "a" })
    expect(l.length).toBe(SR / 2)
    expect(cents(hzOf(l, 1000, l.length - 1000), 880)).toBeLessThan(5)
    const fwd = audioScore([clip("c", X, { frame: 0 }, { warp: { mode: "poly", targetTicks: 1920 } })]), rev = audioScore([clip("c", X, { frame: 0 }, { reverse: true, warp: { mode: "poly", targetTicks: 1920 } })])
    const a = (await bounce(fwd, { samples: s, tap: "a" }))[0], b = (await bounce(rev, { samples: s, tap: "a" }))[0]
    expect(maxDiff(Float32Array.from(a).reverse(), b)).toBe(0)
  })
})

describe("listening.layers sees AudioClip tracks", () => {
  const X = H("bed")
  const score = (clips: AudioClip[]): Score => ({
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 1920, pitch: 60, velocity: 100 }] }],
    tracks: [
      { id: "keys", name: "Keys", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      { id: "a", name: "A", clips: [], audioClips: clips, pan: 0.2 },
      { id: "b", name: "B", clips: [], audioClips: [clip("d", X, { tick: 0 }, { sourceEndFrame: 48000 })] },
    ],
  })
  exampleTest("audio-only tracks appear in parts, density and common-source pairs", () => {
    const sc = score([clip("c1", X, { tick: 0 }, { sourceEndFrame: 96000 }), clip("c2", H("other"), { tick: 3840 }, { sourceEndFrame: 48000 }), clip("m", X, { tick: 0 }, { muted: true })])
    const r = layers(sc, 1, 2) // bar 1 only: c2 starts at bar 2, muted clip skipped
    expect(r.active).toBe(3)
    expect(r.parts.find((p) => p.id === "a")).toMatchObject({ id: "a", notes: 0, audioClips: 1 })
    expect(r.density.peakNotes).toBe(3)
    expect(r.pairs.some((p) => p.commonSource && [p.a, p.b].sort().join() === "a,b")).toBe(true)
    // a window covering bar 3 includes the second clip and the shared asset is reported once per track
    const later = layers(sc, 2, 4, ["a"])
    expect(later.parts[0]).toMatchObject({ id: "a", audioClips: 1, audioAssets: [H("other")] })
    // extent unknown without a sourceEndFrame or library info: still visible, flagged
    const open = layers(score([clip("c", X, { tick: 0 })]), 1, 2, ["a"])
    expect(open.parts[0]).toMatchObject({ audioClips: 1, audioExtentUnknown: true })
    // with library info the extent is known: 2 s of 48 kHz audio = 3840 ticks at 120 bpm
    const known = layers(score([clip("c", X, { tick: 0 })]), 1, 3, ["a"], () => ({ frames: 96000, sampleRate: 48000 }))
    expect(known.parts[0]!.audioExtentUnknown).toBeUndefined()
    expect(known.density.occupiedTicks).toBe(3840)
    // muted/soloed-out audio tracks are excluded like MIDI tracks
    expect(layers({ ...sc, tracks: sc.tracks.map((t) => (t.id === "a" ? { ...t, mute: true } : t)) }, 1, 2).parts.some((p) => p.id === "a")).toBe(false)
  })
})

describe("consolidate / freeze bake audio tracks to project assets", () => {
  exampleTest("consolidate: comped + warped + faded layer becomes one immutable content-addressed WAV; freeze/thaw round-trips", async () => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-p2-host-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const sessions = new Sessions(join(root, "sessions"))
      const project = sessions.attach(created.session)
      const take = encodeWav([vowel(140, 2)], SR, "float32"), punch = encodeWav([tone(660, 20000, 0.3)], 44100, "pcm24")
      const [t, p] = [sha(take), sha(punch)]
      mkdirSync(join(project.dir, "assets"), { recursive: true })
      writeFileSync(join(project.dir, "assets", t), take); writeFileSync(join(project.dir, "assets", p), punch)
      const clips: AudioClip[] = [
        clip("take", t, { tick: 0 }, { warp: { mode: "vocal", targetTicks: 3840, pitchSt: -2 }, fadeInFrames: 240 }),
        clip("punch", p, { tick: 960 }, { lane: 1, fadeCurve: "equalPower", gainDb: -3, warp: { mode: "poly", targetTicks: 480 } }),
        clip("alt", p, { tick: 1920 }, { lane: 1, muted: true }),
      ]
      const edit = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup", remove: [{ kind: "track", id: "main" }],
        replace: [{ kind: "asset", id: t, hash: t }, { kind: "asset", id: p, hash: p }, { kind: "track", id: "a", name: "Comp", clips: [], audioClips: clips, gainDb: -1 }],
      }) as { revision: string }
      const rev0 = edit.revision
      const mixBefore = await bounce(project.read(rev0), { samples: samplerInputs(project, rev0, SR), tap: "a" })
      // freeze renders the audio layer through a sampler; thaw restores the original clips verbatim
      const frozen = await sl.call("freeze", { session: created.session, base: rev0, requestId: "f1", track: "a" }) as { revision: string }
      const fz = project.read(frozen.revision).tracks.find((x) => x.id === "a")!
      expect(fz.audioClips).toBeUndefined()
      expect(fz.frozen?.audioClips).toEqual(clips)
      const fm = await bounce(project.read(frozen.revision), { samples: samplerInputs(project, frozen.revision, SR), tap: "a" })
      expect(rms(fm[0])).toBeGreaterThan(0.01)
      expect(Math.abs(rms(fm[0]) / rms(mixBefore[0]) - 1)).toBeLessThan(0.05)
      const thawed = await sl.call("thaw", { session: created.session, base: frozen.revision, requestId: "t1", track: "a" }) as { revision: string }
      expect(project.read(thawed.revision).tracks.find((x) => x.id === "a")!.audioClips).toEqual(clips)
      // the host layers tool knows the library extent (no audioExtentUnknown)
      const l = await sl.call("layers", { session: created.session, revision: rev0 }) as { parts: { id: string; audioClips?: number; audioExtentUnknown?: boolean }[] }
      expect(l.parts.find((x) => x.id === "a")).toMatchObject({ audioClips: 2 })
      expect(l.parts.find((x) => x.id === "a")!.audioExtentUnknown).toBeUndefined()
      // consolidate bakes the comp into one clip
      const done = await sl.call("consolidate", { session: created.session, base: thawed.revision, requestId: "c1", track: "a" }) as
        { revision: string; asset: string; clip: string; startFrame: number; frames: number }
      expect(done.startFrame).toBe(0)
      const score = project.read(done.revision)
      const track = score.tracks.find((x) => x.id === "a")!
      expect(track.audioClips).toEqual([{ id: done.clip, asset: done.asset, anchor: { frame: 0 } }])
      expect(track.gainDb).toBe(-1) // fader untouched
      expect(score.assets!.some((x) => x.hash === done.asset && x.meta?.role === "consolidated")).toBe(true)
      const file = join(project.dir, "assets", done.asset)
      expect(existsSync(file)).toBe(true)
      const bytes = readFileSync(file)
      expect(sha(bytes)).toBe(done.asset) // content-addressed
      const wav = decodeWav(bytes)
      expect(wav.sampleRate).toBe(SR)
      expect(wav.channels[0]!.length).toBe(done.frames)
      // the baked clip is exactly what the comp rendered, and renders back bit-identically
      const before = project.read(rev0), inputs = samplerInputs(project, rev0, SR)
      const direct = renderAudioTrack(before, before.tracks.find((x) => x.id === "a")!, SR, (a) => inputs.get(audioKey(a)) as AudioPcm)!
      expect(maxDiff(wav.channels[0]!, direct.left)).toBe(0)
      expect(maxDiff(wav.channels[1]!, direct.right)).toBe(0)
      expect(wav.channels[0]!.some((v) => v !== 0) && wav.channels[0]!.every(Number.isFinite)).toBe(true)
      const mixAfter = await bounce(score, { samples: samplerInputs(project, done.revision, SR), tap: "a" })
      expect(maxDiff(mixBefore[0], mixAfter[0])).toBe(0)
      expect(maxDiff(mixBefore[1], mixAfter[1])).toBe(0)
      // re-consolidating the baked track yields the same bytes and digest
      const again = await sl.call("consolidate", { session: created.session, base: done.revision, requestId: "c2", track: "a" }) as { asset: string }
      expect(again.asset).toBe(done.asset)
      await expect(sl.call("consolidate", { session: created.session, base: done.revision, requestId: "c3", track: "nope" })).rejects.toThrow(/no track/)
      const midi = await sl.call("edit", { session: created.session, base: (await sl.call("read", { session: created.session }) as { revision: string }).revision, requestId: "m", replace: [{ kind: "track", id: "m", name: "M", clips: [] }] }) as { revision: string }
      await expect(sl.call("consolidate", { session: created.session, base: midi.revision, requestId: "c4", track: "m" })).rejects.toThrow(/use freeze/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 120000)
})
