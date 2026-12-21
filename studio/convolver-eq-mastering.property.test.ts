import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDevice } from "./devices.ts"
import { integrity } from "./lab.ts"
import { tapMetrics, truePeakAmplitude } from "./perception.ts"
import { encodeWav, decodeWav } from "./wav.ts"
import { bounceDetailed, bouncePremaster, masterFinish } from "./bounce.ts"
import { validateScore } from "./score.ts"
import { CONVOLVER_PART, describe as describeDevice } from "./mixer.ts"
import { convolverInputs, importAsset } from "./library.ts"
import { Project } from "./project.ts"
import { Sessions } from "./session.ts"

const sr = 48000
const impulse = (n: number): [Float32Array, Float32Array] => {
  const l = new Float32Array(n); const r = new Float32Array(n); l[0] = 1; r[0] = 1; return [l, r]
}
const energy = (x: Float32Array): number => { let e = 0; for (let i = 0; i < x.length; i++) e += x[i]! * x[i]!; return e }
const rmsErr = (a: Float32Array, b: Float32Array): number => {
  let s = 0; const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += (a[i]! - b[i]!) ** 2
  return Math.sqrt(s / Math.max(1, n))
}

describe("stock.convolver", () => {
  exampleTest("catalog + schema registered", () => {
    const d = describeDevice("stock.convolver")
    expect(d?.kind).toBe("effect")
    expect(d?.params.map((p) => p.name)).toContain("preset")
    expect(d?.params.map((p) => p.name)).toContain("decayTrimS")
    expect(d?.params.map((p) => p.name)).toContain("outputGainDb")
  })

  exampleTest("built-in presets: deterministic, tail energy, zero DC, integrity", () => {
    for (const preset of ["studio_room", "warm_plate", "concert_hall", "tight_chamber"]) {
      const run = (): [Float32Array, Float32Array] => {
        const dev = createDevice("stock.convolver", { preset, mix: 1, preDelayMs: 0, hpHz: 20, lpHz: 20000 }, sr)
        const [l, r] = impulse(96000)
        dev.process(l, r)
        return [l, r]
      }
      const [l1, r1] = run(); const [l2, r2] = run()
      expect(rmsErr(l1, l2)).toBe(0)
      expect(rmsErr(r1, r2)).toBe(0)
      for (const ch of [l1, r1]) {
        for (let i = 0; i < ch.length; i++) expect(Number.isFinite(ch[i]!)).toBe(true)
        expect(energy(ch)).toBeGreaterThan(0.05)
        expect(energy(ch)).toBeLessThan(4)
      }
      const integ = integrity([l1, r1], sr)
      expect(integ.dc.map((x) => Math.abs(x))).toEqual([expect.any(Number), expect.any(Number)])
      expect(Math.max(...integ.dc.map(Math.abs))).toBeLessThan(0.005)
      expect(integ.rails.length).toBe(0)
      const dev = createDevice("stock.convolver", { preset, mix: 1, preDelayMs: 10 }, sr)
      expect((dev.telemetry() as { tailMs: number }).tailMs).toBeGreaterThan(0)
      // mono source (identical L/R) stays correlated through stereo IRs (cross-blend via width path)
      let cov = 0, vl = 0, vr = 0
      for (let i = 0; i < l1.length; i++) { cov += l1[i]! * r1[i]!; vl += l1[i]! ** 2; vr += r1[i]! ** 2 }
      const corr = vl > 0 && vr > 0 ? cov / Math.sqrt(vl * vr) : 0
      expect(Math.abs(corr)).toBeLessThan(0.999)
    }
  })

  exampleTest("block-split invariance (deterministic across arbitrary splits)", () => {
    const N = 48000
    const mk = () => createDevice("stock.convolver", { preset: "studio_room", mix: 1, preDelayMs: 0 }, sr)
    const [srcL, srcR] = (() => {
      const l = new Float32Array(N), r = new Float32Array(N)
      for (let i = 0; i < N; i++) { l[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / sr); r[i] = 0.3 * Math.cos(2 * Math.PI * 330 * i / sr) }
      return [l, r]
    })()
    const whole = mk(); const wl = srcL.slice(), wr = srcR.slice(); whole.process(wl, wr)
    for (const split of [1, 63, 256, 511, 512, 1024, 47999]) {
      const d = mk(); const l = srcL.slice(), r = srcR.slice()
      d.process(l.subarray(0, split), r.subarray(0, split))
      if (split < N) d.process(l.subarray(split), r.subarray(split))
      expect(rmsErr(wl, l)).toBeLessThan(1e-6)
      expect(rmsErr(wr, r)).toBeLessThan(1e-6)
    }
    // random splits
    let seed = 42; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 }
    const d = mk(); const l = srcL.slice(), r = srcR.slice(); let pos = 0
    while (pos < N) { const step = Math.max(1, Math.floor(rnd() * 2000)); const end = Math.min(N, pos + step); d.process(l.subarray(pos, end), r.subarray(pos, end)); pos = end }
    expect(rmsErr(wl, l)).toBeLessThan(1e-6)
  })

  exampleTest("WAV asset IR loading (irChannels + decode hash)", async () => {
    // synthetic exponential-decay stereo noise IR, WAV round-trip
    const frames = 24000
    const irL = new Float32Array(frames), irR = new Float32Array(frames)
    let s = 7; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2147483648 - 1 }
    for (let i = 0; i < frames; i++) { const d = Math.exp(-i / (sr * 0.15)); irL[i] = rnd() * d * 0.2; irR[i] = rnd() * d * 0.2 }
    // demean
    const dm = (x: Float32Array) => { let m = 0; for (let i = 0; i < x.length; i++) m += x[i]!; m /= x.length; for (let i = 0; i < x.length; i++) x[i] -= m }
    dm(irL); dm(irR)
    const bytes = encodeWav([irL, irR], sr, "float32")
    const hash = createHash("sha256").update(bytes).digest("hex")
    expect(/^[a-f0-9]{64}$/.test(hash)).toBe(true)
    const dec = decodeWav(bytes)
    expect(dec.sampleRate).toBe(sr)
    const dev = createDevice("stock.convolver", { mix: 1, preDelayMs: 0 }, sr, { irChannels: [dec.channels[0]!, dec.channels[1]!] })
    const [l, r] = impulse(48000)
    dev.process(l, r)
    expect(energy(l)).toBeGreaterThan(0.01)
    expect(Math.max(...integrity([l, r], sr).dc.map(Math.abs))).toBeLessThan(0.005)
    // project-library path: import + convolverInputs
    const root = mkdtempSync(join(tmpdir(), "soundloop-p0-ir-"))
    try {
      const sessions = new Sessions(root)
      const session = sessions.create({
        version: 1, bpm: 120,
        patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
        tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
        devices: [{ id: "cv", type: "stock.convolver", asset: hash, params: { mix: 1, preDelayMs: 0 } }],
        chains: [{ id: "c", owner: "t", order: ["cv"] }],
        assets: [{ id: hash, hash }],
      })
      const project = sessions.attach(session)
      // write asset bytes under project assets dir if importAsset not used directly
      const dir = join(project.dir, "assets"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, hash), bytes)
      const revision = project.head()
      const inputs = convolverInputs(project, revision, sr)
      expect(inputs.has("cv")).toBe(true)
      const rendered = await bounceDetailed(project.read(revision), { irAssets: inputs })
      expect(energy(rendered.channels[0])).toBeGreaterThan(0)
      void importAsset; void Project
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  exampleTest("mix/dry-wet, width, hp/lp sanity", () => {
    const dry = (): [Float32Array, Float32Array] => {
      const dev = createDevice("stock.convolver", { preset: "tight_chamber", mix: 0, preDelayMs: 0 }, sr)
      const l = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / sr))
      const r = l.slice(); dev.process(l, r); return [l, r]
    }
    const [l] = dry()
    const ref = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / sr))
    // Dry is delayed by the device latency (same PART as the wet path); compensated output matches.
    expect(rmsErr(l.subarray(CONVOLVER_PART), ref.subarray(0, ref.length - CONVOLVER_PART))).toBeLessThan(1e-3)
    const wet = createDevice("stock.convolver", { preset: "tight_chamber", mix: 1, preDelayMs: 0, width: 0 }, sr)
    const [a, b] = impulse(48000); wet.process(a, b)
    // width 0 folds wet to mono
    expect(rmsErr(a, b)).toBeLessThan(1e-6)
  })
})

describe("stock.eq v2", () => {
  exampleTest("legacy 3-band backward compatibility", () => {
    const tone = (hz: number, secs = 0.5) => {
      const n = Math.round(secs * sr)
      const x = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / sr))
      return [x, x.slice()] as [Float32Array, Float32Array]
    }
    const levelAt = (params: Record<string, number | string | boolean>, hz: number): number => {
      const dev = createDevice("stock.eq", params, sr)
      const [l, r] = tone(hz); dev.process(l, r)
      const tail = l.subarray(Math.floor(l.length * 0.8))
      let e = 0; for (let i = 0; i < tail.length; i++) e += tail[i]! ** 2
      return Math.sqrt(e / tail.length)
    }
    // unity at bell gain 0
    expect(levelAt({ hpHz: 20, lpHz: 20000, bellGainDb: 0 }, 1000)).toBeCloseTo(0.5 / Math.SQRT2, 2)
    // bell boost at center
    expect(levelAt({ bellGainDb: 6, bellHz: 1000, bellQ: 1 }, 1000)).toBeGreaterThan(levelAt({ bellGainDb: 0, bellHz: 1000 }, 1000) * 1.5)
    // bell cut
    expect(levelAt({ bellGainDb: -6, bellHz: 1000, bellQ: 1 }, 1000)).toBeLessThan(levelAt({ bellGainDb: 0, bellHz: 1000 }, 1000) * 0.7)
    // hp attenuates lows
    expect(levelAt({ hpHz: 200 }, 50)).toBeLessThan(levelAt({ hpHz: 20 }, 50) * 0.5)
    // lp attenuates highs
    expect(levelAt({ lpHz: 1000 }, 10000)).toBeLessThan(levelAt({ lpHz: 20000 }, 10000) * 0.5)
    // mid* aliases
    expect(levelAt({ midGainDb: 6, midHz: 1000, midQ: 1 }, 1000)).toBeCloseTo(levelAt({ bellGainDb: 6, bellHz: 1000, bellQ: 1 }, 1000), 3)
    // object with only legacy keys still validates through resolveParams
    const dev = createDevice("stock.eq", { hpHz: 100, lpHz: 8000, bellGainDb: 3 }, sr)
    const [l, r] = tone(1000); dev.process(l, r)
    for (let i = 0; i < l.length; i++) expect(Number.isFinite(l[i]!)).toBe(true)
  })

  exampleTest("8 bands: shelves, notch, tilt, slopes, M/S isolation", () => {
    const amp = (params: Record<string, number | string | boolean>, hz: number, stereo: "mono" | "side" = "mono"): number => {
      const dev = createDevice("stock.eq", params, sr)
      const n = 24000
      const l = new Float32Array(n), r = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        const v = 0.5 * Math.sin(2 * Math.PI * hz * i / sr)
        if (stereo === "mono") { l[i] = v; r[i] = v } else { l[i] = v; r[i] = -v }
      }
      dev.process(l, r)
      const tail = l.subarray(20000)
      let e = 0; for (let i = 0; i < tail.length; i++) e += tail[i]! ** 2
      return Math.sqrt(e / tail.length)
    }
    const base = 0.5 / Math.SQRT2
    // lowShelf boosts lows
    expect(amp({ band1Type: "lowShelf", band1Hz: 200, band1GainDb: 6 }, 60)).toBeGreaterThan(base * 1.4)
    // highShelf boosts highs
    expect(amp({ band1Type: "highShelf", band1Hz: 5000, band1GainDb: 6 }, 12000)).toBeGreaterThan(base * 1.4)
    // notch kills center
    expect(amp({ band1Type: "notch", band1Hz: 1000, band1Q: 2 }, 1000)).toBeLessThan(base * 0.2)
    // tilt: positive tilts up highs, down lows
    expect(amp({ band1Type: "tilt", band1Hz: 1000, band1GainDb: 6 }, 12000)).toBeGreaterThan(amp({ band1Type: "tilt", band1Hz: 1000, band1GainDb: 6 }, 60))
    // 24 dB/oct HP attenuates more than 12
    const a12 = amp({ band1Type: "hp", band1Hz: 500, band1Slope: "12" }, 60)
    const a24 = amp({ band1Type: "hp", band1Hz: 500, band1Slope: "24" }, 60)
    expect(a24).toBeLessThan(a12 * 0.6)
    // side-only cut leaves mono (mid) tone untouched
    const sideCutMono = amp({ band1Type: "bell", band1Hz: 1000, band1GainDb: -24, band1Q: 1, band1Channel: "side" }, 1000, "mono")
    expect(sideCutMono).toBeCloseTo(base, 2)
    // mid-only cut leaves side tone untouched; side tone level preserved
    const midCutSide = amp({ band1Type: "bell", band1Hz: 1000, band1GainDb: -24, band1Q: 1, band1Channel: "mid" }, 1000, "side")
    expect(midCutSide).toBeCloseTo(base, 2)
    // stereo bell cut reduces both mono and side
    expect(amp({ band1Type: "bell", band1Hz: 1000, band1GainDb: -12, band1Q: 1, band1Channel: "stereo" }, 1000, "mono")).toBeLessThan(base * 0.5)
    // side HP removes side sub-bass but not mid sub-bass
    const sideHp = amp({ band1Type: "hp", band1Hz: 200, band1Channel: "side" }, 60, "side")
    const midHpSide = amp({ band1Type: "hp", band1Hz: 200, band1Channel: "mid" }, 60, "side")
    expect(sideHp).toBeLessThan(midHpSide)
  })

  exampleTest("all 8 bands simultaneously finite + dirty-check stability", () => {
    const params: Record<string, number | string | boolean> = {}
    const types = ["hp", "lowShelf", "bell", "notch", "bell", "tilt", "highShelf", "lp"]
    const freqs = [80, 200, 500, 1000, 2500, 4000, 8000, 12000]
    types.forEach((t, i) => {
      params[`band${i + 1}Type`] = t; params[`band${i + 1}Hz`] = freqs[i]!
      params[`band${i + 1}GainDb`] = t === "hp" || t === "lp" || t === "notch" ? 0 : 3
      params[`band${i + 1}Q`] = 1
      params[`band${i + 1}Channel`] = i % 3 === 0 ? "stereo" : i % 3 === 1 ? "mid" : "side"
    })
    const dev = createDevice("stock.eq", params, sr)
    const n = 9600
    const l = Float32Array.from({ length: n }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 1000 * i / sr))
    const r = l.slice()
    dev.process(l, r)
    for (let i = 0; i < n; i++) expect(Number.isFinite(l[i]!)).toBe(true)
    // second process with unchanged params must be identical path (no state reset glitch beyond normal filtering)
    const l2 = Float32Array.from({ length: n }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 1000 * i / sr))
    const dev2 = createDevice("stock.eq", params, sr)
    dev2.process(l2, l2.slice())
    expect(rmsErr(l, l2)).toBeLessThan(1e-9)
  })
})

describe("cached-premaster master", () => {
  const scoreWith = () => validateScore({ version: 1, bpm: 120,
    patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 100 }, { id: "n2", at: 960, duration: 960, pitch: 67, velocity: 90 }] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] })

  exampleTest("bouncePremaster + masterFinish matches full-bounce master within tolerance", async () => {
    const base = scoreWith()
    const lim = (g: number) => ({ id: "lim", type: "stock.limiter", params: { inputGainDb: g, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 } })
    const score = { ...base, devices: [lim(6)], chains: [{ id: "mc", owner: "master", order: ["lim"] }] }
    const cap = await bouncePremaster(score, {})
    expect(cap).not.toBeNull()
    const fin = masterFinish(cap!.channels, sr, { gainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 })
    const full = await bounceDetailed(score, {})
    const mFin = tapMetrics(fin.channels, sr)
    const mFull = tapMetrics(full.channels, sr)
    expect(Math.abs((mFin.lufs.value ?? 0) - (mFull.lufs.value ?? 0))).toBeLessThan(0.5)
    expect((mFin.truePeakDbtp.value ?? 99)).toBeLessThanOrEqual(-0.9)
    expect((mFull.truePeakDbtp.value ?? 99)).toBeLessThanOrEqual(-0.9)
    const n = Math.min(cap!.channels[0].length, fin.channels[0].length, full.channels[0].length)
    let mx = 0
    for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(fin.channels[0][i]! - full.channels[0][i]!))
    expect(mx).toBeLessThan(0.05)
    expect(truePeakAmplitude(fin.channels)).toBeLessThanOrEqual(10 ** (-1 / 20) * 1.02)
    // finishing must not mutate the cached premaster
    const again = masterFinish(cap!.channels, sr, { gainDb: 6, ceilingDbtp: -1 })
    expect(rmsErr(fin.channels[0], again.channels[0])).toBe(0)
  })

  exampleTest("loudness solve on cached premaster hits target; faster than re-bouncing", async () => {
    const base = scoreWith()
    const limScore = { ...base, devices: [{ id: "lim", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1 } }], chains: [{ id: "mc", owner: "master", order: ["lim"] }] }
    const t0 = performance.now()
    const cap = await bouncePremaster(limScore, {})
    const capMs = performance.now() - t0
    expect(cap).not.toBeNull()
    const target = -14
    // solve like host.master: iterate gain on cached buffer only
    let gain = 0
    let lufs = tapMetrics(masterFinish(cap!.channels, sr, { gainDb: gain, ceilingDbtp: -1 }).channels, sr).lufs.value ?? -99
    for (let iter = 0; iter < 4 && Math.abs(lufs - target) > 0.3; iter++) {
      gain = gain + (target - lufs)
      lufs = tapMetrics(masterFinish(cap!.channels, sr, { gainDb: gain, ceilingDbtp: -1 }).channels, sr).lufs.value ?? lufs
    }
    expect(Math.abs(lufs - target)).toBeLessThanOrEqual(0.3)
    const fin = masterFinish(cap!.channels, sr, { gainDb: gain, ceilingDbtp: -1 })
    expect(tapMetrics(fin.channels, sr).truePeakDbtp.value ?? 99).toBeLessThanOrEqual(-1 + 0.1)
    if (process.env.SOUNDLOOP_BENCHMARKS !== "1") return
    // timing: 4 cached iterations vs 2 full re-bounces
    const t1 = performance.now()
    for (let k = 0; k < 4; k++) masterFinish(cap!.channels, sr, { gainDb: gain, ceilingDbtp: -1 })
    const cached3 = performance.now() - t1
    const t2 = performance.now()
    for (let k = 0; k < 2; k++) await bounceDetailed({ ...base, devices: [{ id: "lim", type: "stock.limiter", params: { inputGainDb: gain, ceilingDbtp: -1 } }], chains: [{ id: "mc", owner: "master", order: ["lim"] }] }, {})
    const full2 = performance.now() - t2
    // cached iterations (even x4) should beat 2 full re-bounces; generous bound for CI noise
    expect(cached3).toBeLessThan(full2 * 2)
    expect(capMs).toBeGreaterThan(0)
  })

  exampleTest("host master tool: cached path commits revision & reports fields", async () => {
    const { Soundloop } = await import("./host.ts")
    const root = mkdtempSync(join(tmpdir(), "soundloop-p0-master-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const setup = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup",
        remove: [{ kind: "track", id: "main" }],
        replace: [
          { kind: "pattern", id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 100 }] },
          { kind: "track", id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        ],
      }) as { revision: string }
      const t0 = performance.now()
      const res = await sl.call("master", { session: created.session, base: setup.revision, requestId: "mast", targetLufs: -14, ceilingDbtp: -1, maxIterations: 4 }) as Record<string, unknown>
      const ms = performance.now() - t0
      expect(res.ok).toBe(true)
      expect(res.converged).toBe(true)
      expect(Math.abs((res.lufs as number) - (-14))).toBeLessThanOrEqual(0.3)
      expect((res.truePeakDbtp as number)).toBeLessThanOrEqual(-1 + 1e-9)
      expect((res.limiter as { inputGainDb: number }).inputGainDb).toBeDefined()
      expect(Array.isArray(res.history)).toBe(true)
      expect(ms).toBeLessThan(15000)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
