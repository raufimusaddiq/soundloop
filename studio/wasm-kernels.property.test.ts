// studio/wasm-kernels.property.test.ts — WASM kernels (lim/comp/synth): differential vs pure-TS reference.
// Every kernel: "wasm" vs "ts" max error <= 1e-6, block-split invariance, reset(), sidechain/automation,
// boundary-truncated true-peak windows (limiter), and complex synth patches (TS fallback must stay exact).
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createDevice } from "./devices.ts"
import { truePeakAmplitude } from "./perception.ts"

const SR = 48000
const music = (n: number, seed = 0): [Float32Array, Float32Array] => {
  const l = new Float32Array(n), r = new Float32Array(n)
  let s = 12345 + seed * 7919
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const noise = s / 2147483648 - 1
    l[i] = 0.35 * Math.sin((2 * Math.PI * (110 + seed * 13) * i) / SR) + 0.18 * Math.sin((2 * Math.PI * 1900 * i) / SR) * (i % 12000 < 6000 ? 1 : 0.2) + 0.04 * noise + (i % 7000 === 0 ? 0.85 : 0)
    r[i] = 0.7 * l[i]! + 0.08 * Math.sin((2 * Math.PI * 330 * i) / SR)
  }
  return [l, r]
}
const maxDiff = (a: Float32Array, b: Float32Array): number => { let m = 0; for (let i = 0; i < a.length; i++) { const e = Math.abs(a[i]! - b[i]!); if (e > m) m = e } return m }
const renderFx = (type: string, params: Record<string, number | string | boolean>, kernels: "wasm" | "ts", blocks: number[], n: number, seed = 0, extra?: string): [Float32Array, Float32Array] => {
  const dev = createDevice(type, params, SR, { kernels })
  const [l, r] = music(n, seed)
  const key = extra === "sidechain" ? music(n, seed + 5) : undefined
  for (let o = 0, k = 0; o < n; k++) {
    const len = Math.min(blocks[k % blocks.length]!, n - o)
    dev.process(l.subarray(o, o + len), r.subarray(o, o + len), key ? { sidechain: [key[0].subarray(o, o + len), key[1].subarray(o, o + len)] } : {})
    o += len
  }
  dev.dispose?.()
  return [l, r]
}
const synthRender = (params: Record<string, number | string>, kernels: "wasm" | "ts", blocks: number[], events: { offset: number; pitch: number; velocity: number; durationFrames: number }[], n = 8192) => {
  const dev = createDevice("stock.synth", params, SR, { kernels })
  const L = new Float32Array(n), R = new Float32Array(n)
  for (let o = 0, k = 0; o < n; k++) {
    const len = Math.min(blocks[k % blocks.length]!, n - o)
    const evs = events.filter((e) => e.offset >= o && e.offset < o + len).map((e) => ({ ...e, offset: e.offset - o }))
    dev.process(L.subarray(o, o + len), R.subarray(o, o + len), evs.length ? { events: evs as never } : {})
    o += len
  }
  dev.dispose?.()
  return [L, R]
}

describe("limiter kernel (lim)", () => {
  propTest("limiter: wasm == TS (<=1e-6) across params, splits, reset", { maxRuns: 6 }, property(
    gen.array(gen.int({ min: 1, max: 900 }), { minLength: 1, maxLength: 4 }),
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 0, max: 100 }),
    (blocks, variant, seed, cx) => {
      const params = [
        { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 },
        { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 0, releaseMs: 100 },
        { inputGainDb: 3, ceilingDbtp: 0, lookaheadMs: 1, releaseMs: 50 },
        { inputGainDb: -2, ceilingDbtp: -3, lookaheadMs: 10, releaseMs: 400 },
      ][variant]!
      cx.collect(`variant${variant}`)
      const n = 24000
      const ref = renderFx("stock.limiter", params, "ts", [256], n, seed)
      const wasm = renderFx("stock.limiter", params, "wasm", blocks, n, seed)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
      // block-split invariance within wasm mode
      const other = renderFx("stock.limiter", params, "wasm", [997], n, seed)
      expect(maxDiff(other[0], wasm[0])).toBeLessThanOrEqual(1e-6)
      // exported true peak stays under the requested ceiling (0.03 dB internal margin law)
      const tp = truePeakAmplitude([wasm[0], wasm[1]])
      expect(20 * Math.log10(tp)).toBeLessThanOrEqual(params.ceilingDbtp + 0.05)
    }))

  exampleTest("limiter: boundary-truncated windows and silence tails match TS", () => {
    const params = { inputGainDb: 9, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }
    const n = 3000
    const ref = renderFx("stock.limiter", params, "ts", [256], n, 3)
    const wasm = renderFx("stock.limiter", params, "wasm", [64], n, 3)
    expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
    // reset mid-stream reproduces a fresh device exactly in both modes
    const runReset = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.limiter", params, SR, { kernels })
      const [l, r] = music(2000, 9)
      dev.process(l.subarray(0, 1000), r.subarray(0, 1000))
      dev.reset?.()
      const [l2, r2] = music(2000, 9)
      dev.process(l2, r2)
      return [l2, r2]
    }
    const a = runReset("ts"), b = runReset("wasm")
    expect(maxDiff(a[0], b[0])).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(a[1], b[1])).toBeLessThanOrEqual(1e-6)
  })

  exampleTest("limiter meters agree between wasm and TS", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.limiter", { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }, SR, { kernels })
      const [l, r] = music(8000, 2)
      const meter = { from: 1000, until: 7000, values: {} as Record<string, number> }
      const reds: [number, number, number][] = []
      dev.process(l, r, { meter: { ...meter, reduction: (db: number, f: number, t: number) => reds.push([db, f, t]) } })
      const tele = dev.telemetry()
      dev.dispose?.()
      return { gr: meter.values.gainReductionDb, tele, reds }
    }
    const a = run("ts"), b = run("wasm")
    expect(b.gr).toBeCloseTo(a.gr!, 6)
    expect(b.tele.gainReductionDb).toBeCloseTo(a.tele.gainReductionDb!, 6)
    expect(b.tele.peakGainReductionDb).toBeCloseTo(a.tele.peakGainReductionDb!, 6)
    expect(b.reds.length).toBe(a.reds.length)
    for (let i = 0; i < a.reds.length; i++) { expect(b.reds[i]![0]).toBeCloseTo(a.reds[i]![0], 6); expect(b.reds[i]![1]).toBe(a.reds[i]![1]); expect(b.reds[i]![2]).toBe(a.reds[i]![2]) }
  })
})

describe("compressor kernel (comp)", () => {
  propTest("compressor: wasm == TS (<=1e-6) across params, knee, detector HP, sidechain", { maxRuns: 6 }, property(
    gen.array(gen.int({ min: 1, max: 900 }), { minLength: 1, maxLength: 4 }),
    gen.int({ min: 0, max: 3 }),
    gen.constantFrom("", "sidechain"),
    gen.int({ min: 0, max: 100 }),
    (blocks, variant, extra, seed, cx) => {
      const params: Record<string, number | string | boolean> = [
        { thresholdDbfs: -18, ratio: 4, attackMs: 10, releaseMs: 120, kneeDb: 0, makeupDb: 3, mix: 1 },
        { thresholdDbfs: -24, ratio: 8, attackMs: 0, releaseMs: 80, kneeDb: 12, makeupDb: 0, mix: 0.5, detectorHpHz: 80 },
        { thresholdDbfs: -10, ratio: 1.5, attackMs: 50, releaseMs: 300, kneeDb: 6, mix: 0.8 },
        { thresholdDbfs: -30, ratio: 20, attackMs: 1, releaseMs: 40, kneeDb: 24, makeupDb: -6, mix: 0.25 },
      ][variant]!
      cx.collect(`${variant}${extra}`)
      const n = 20000
      const ref = renderFx("stock.compressor", params, "ts", [256], n, seed, extra)
      const wasm = renderFx("stock.compressor", params, "wasm", blocks, n, seed, extra)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
      const other = renderFx("stock.compressor", params, "wasm", [613], n, seed, extra)
      expect(maxDiff(other[0], wasm[0])).toBeLessThanOrEqual(1e-6)
    }))

  exampleTest("compressor automation (live param change) and meters agree", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.compressor", { thresholdDbfs: -24, ratio: 4, attackMs: 5, releaseMs: 120 }, SR, { kernels })
      const [l, r] = music(12000, 4)
      const meter = { from: 2000, until: 10000, values: {} as Record<string, number> }
      dev.process(l.subarray(0, 4000), r.subarray(0, 4000), { meter })
      dev.setParam("thresholdDbfs", -12); dev.setParam("ratio", 2); dev.setParam("mix", 0.6)
      dev.process(l.subarray(4000, 12000), r.subarray(4000, 12000), { meter: { from: 4000, until: 12000, values: meter.values } })
      const tele = dev.telemetry()
      dev.dispose?.()
      return { l, r, gr: meter.values.gainReductionDb, tele }
    }
    const a = run("ts"), b = run("wasm")
    expect(maxDiff(a.l, b.l)).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(a.r, b.r)).toBeLessThanOrEqual(1e-6)
    expect(b.gr).toBeCloseTo(a.gr!, 6)
    expect(b.tele.gainReductionDb).toBeCloseTo(a.tele.gainReductionDb!, 6)
    expect(b.tele.detectorDb).toBeCloseTo(a.tele.detectorDb!, 6)
  })
})

describe("synth voice kernel (synth)", () => {
  const PATCHES: [string, Record<string, number | string>][] = [
    ["sine default", {}],
    ["saw adsr", { waveform: "saw", attackS: 0.001, decayS: 0.1, sustain: 0.8, releaseS: 0.1 }],
    ["square", { waveform: "square" }],
    ["triangle", { waveform: "triangle" }],
    ["pulse", { waveform: "pulse", pulseWidth: 0.3 }],
    ["lp24", { waveform: "saw", filterMode: "lp24" }],
    ["drive simple", { waveform: "saw", filterDriveDb: 6, filterOversample: 1 }],
    ["drive crossfade", { waveform: "saw", filterDriveDb: 1.2, filterOversample: 1 }],
    ["drive HB (TS fallback)", { waveform: "saw", filterDriveDb: 8 }],
    ["unison3 spread", { waveform: "saw", unisonVoices: 3, unisonDetuneCents: 15, unisonSpread: 0.4, unisonPhaseSeed: 7 }],
    ["unison7", { waveform: "square", unisonVoices: 7, unisonDetuneCents: 30 }],
    ["osc2+sub+noise", { waveform: "saw", osc2Wave: "square", osc2Level: 0.4, subLevel: 0.5, noiseLevel: 0.2 }],
    ["hp", { waveform: "sine", filterMode: "hp", cutoffHz: 800 }],
    ["bp resonant", { waveform: "sine", filterMode: "bp", cutoffHz: 1000, resonance: 1.4 }],
    ["glide+legato shape", { waveform: "sine", glideMs: 120 }],
    ["pitch env", { waveform: "sine", pitchEnvAmount: 12, pitchEnvDecayMs: 80 }],
    ["vel cutoff", { waveform: "saw", velCutoff: 2400 }],
    ["lfo cutoff (TS fallback)", { waveform: "saw", lfoDest: "cutoff", lfoAmount: 600, lfoRate: 2 }],
    ["filterEnv (TS fallback)", { waveform: "saw", filterEnvAmount: 6000, filterAttackS: 0.001, filterDecayS: 0.2 }],
    ["mod matrix (TS fallback)", { waveform: "saw", mod1Src: "lfo1", mod1Dst: "cutoff", mod1Amt: 0.5, lfoRate: 3 }],
  ]
  for (const [name, params] of PATCHES) {
    exampleTest(`synth ${name}: wasm == TS (<=1e-6), split-invariant`, () => {
      const events = [
        { offset: 0, pitch: 60, velocity: 100, durationFrames: 4000 },
        { offset: 1000, pitch: 64, velocity: 80, durationFrames: 3000 },
        { offset: 2500, pitch: 67, velocity: 90, durationFrames: 2500 },
      ]
      const n = 8192
      const ref = synthRender(params, "ts", [256], events, n)
      const wasm = synthRender(params, "wasm", [256], events, n)
      expect(maxDiff(ref[0], wasm[0]), name).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(ref[1], wasm[1]), name).toBeLessThanOrEqual(1e-6)
      // Block-split invariance (bs64 vs bs256): the TS reference itself is split-variant when
      // device-global noise feeds overlapping voices, so only noise-free patches assert it here.
      if (!("noiseLevel" in params)) {
        const split = synthRender(params, "wasm", [64], events, n)
        expect(maxDiff(split[0], wasm[0]), `${name} bs64`).toBeLessThanOrEqual(1e-6)
        const split2 = synthRender(params, "wasm", [997], events, n)
        expect(maxDiff(split2[0], wasm[0]), `${name} bs997`).toBeLessThanOrEqual(1e-6)
      }
    })
  }

  propTest("synth randomized common patches: wasm == TS (<=1e-6)", { maxRuns: 4 }, property(
    gen.constantFrom("sine", "saw", "square", "triangle", "pulse"),
    gen.constantFrom("lp", "hp", "bp", "lp24"),
    gen.int({ min: 1, max: 5 }),
    gen.int({ min: 0, max: 1 }),
    (wave, mode, unison, drive, cx) => {
      cx.collect(`${wave}/${mode}/u${unison}`)
      const params: Record<string, number | string> = {
        waveform: wave, filterMode: mode, unisonVoices: unison, unisonDetuneCents: 18, unisonSpread: 0.5,
        cutoffHz: 2500, resonance: 0.9, attackS: 0.002, decayS: 0.15, sustain: 0.75, releaseS: 0.2,
        ...(drive ? { filterDriveDb: 5, filterOversample: 1 } : {}),
      }
      const events = [{ offset: 0, pitch: 57, velocity: 110, durationFrames: 6000 }]
      const ref = synthRender(params, "ts", [256], events, 6000)
      const wasm = synthRender(params, "wasm", [256], events, 6000)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
    }))

  exampleTest("synth reset and voice-steal telemetry agree", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.synth", { waveform: "saw", maxVoices: 2 }, SR, { kernels })
      const L = new Float32Array(4096), R = new Float32Array(4096)
      dev.process(L, R, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 3000 }, { offset: 100, pitch: 62, velocity: 100, durationFrames: 3000 }, { offset: 200, pitch: 64, velocity: 100, durationFrames: 3000 }] })
      const tele1 = dev.telemetry()
      dev.reset?.()
      const L2 = new Float32Array(1024), R2 = new Float32Array(1024)
      dev.process(L2, R2, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 900 }] })
      dev.dispose?.()
      return { L, tele1, L2 }
    }
    const a = run("ts"), b = run("wasm")
    expect(maxDiff(a.L, b.L)).toBeLessThanOrEqual(1e-6)
    expect(b.tele1.voiceSteals).toBe(a.tele1.voiceSteals)
    expect(maxDiff(a.L2, b.L2)).toBeLessThanOrEqual(1e-6)
  })
})

// ---- Kernel regression tests ----
describe("kernel regressions", () => {
  // B1: cutoff/resonance automation must not be frozen by the WASM fast path.
  const synthAutomated = (params: Record<string, number | string>, kernels: "wasm" | "ts", smooth?: string) => {
    const dev = createDevice("stock.synth", smooth ? { ...params, smooth } : params, SR, { kernels })
    const n = 8192
    const L = new Float32Array(n), R = new Float32Array(n)
    dev.process(L.subarray(0, 2048), R.subarray(0, 2048), { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 8000 }] })
    dev.setParam("cutoffHz", 8000); dev.setParam("resonance", 1.2)
    for (let o = 2048; o < n; o += 256) dev.process(L.subarray(o, o + 256), R.subarray(o, o + 256))
    dev.dispose?.()
    return [L, R]
  }
  exampleTest("cutoffHz/resonance automation wasm==TS (smoothed + smooth none)", () => {
    const params = { waveform: "saw", cutoffHz: 250, resonance: 0.2 }
    for (const smooth of [undefined, "none"] as const) {
      const ref = synthAutomated(params, "ts", smooth)
      const wasm = synthAutomated(params, "wasm", smooth)
      expect(maxDiff(ref[0], wasm[0]), `smooth=${smooth}`).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(ref[1], wasm[1]), `smooth=${smooth}`).toBeLessThanOrEqual(1e-6)
    }
  })

  // B2: mid-note filterDriveDb engagement replays HB warm-up history.
  exampleTest("filterDriveDb 0->12 mid-note wasm==TS", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.synth", { waveform: "saw", filterOversample: 2, filterDriveDb: 0 }, SR, { kernels })
      const n = 8192
      const L = new Float32Array(n), R = new Float32Array(n)
      dev.process(L.subarray(0, 1024), R.subarray(0, 1024), { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 8000 }] })
      dev.setParam("filterDriveDb", 12)
      for (let o = 1024; o < n; o += 256) dev.process(L.subarray(o, o + 256), R.subarray(o, o + 256))
      dev.dispose?.()
      return [L, R]
    }
    const ref = run("ts"), wasm = run("wasm")
    expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
  })

  // B3: CC64 engaging on the exact sample age==dur+1 sustains in both modes.
  exampleTest("CC64 at offset 501 with durationFrames 500 wasm==TS", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.synth", { waveform: "saw", sustain: 0.8, releaseS: 0.2 }, SR, { kernels })
      const n = 2048
      const L = new Float32Array(n), R = new Float32Array(n)
      for (let o = 0; o < n; o += 256) {
        const evs: unknown[] = []
        if (o === 0) evs.push({ offset: 0, pitch: 60, velocity: 100, durationFrames: 500 })
        if (o === 256) evs.push({ cc: 64, value: 127, offset: 501 - 256 })
        dev.process(L.subarray(o, o + 256), R.subarray(o, o + 256), evs.length ? { events: evs as never } : {})
      }
      dev.dispose?.()
      return [L, R]
    }
    const ref = run("ts"), wasm = run("wasm")
    expect(maxDiff(ref[0], wasm[0])).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(ref[1], wasm[1])).toBeLessThanOrEqual(1e-6)
  })

  // B4: lookaheadMs=0 metered reduction trigger indices match TS exactly.
  exampleTest("limiter lookaheadMs 0 metered reductions wasm==TS", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.limiter", { inputGainDb: 12, ceilingDbtp: -1, lookaheadMs: 0, releaseMs: 100 }, SR, { kernels })
      const n = 1024
      const [l, r] = music(n, 1)
      const reds: [number, number, number][] = []
      dev.process(l, r, { meter: { from: 0, until: n, values: {}, reduction: (db: number, f: number, t: number) => reds.push([db, f, t]) } })
      const tele = dev.telemetry()
      dev.dispose?.()
      return { l, r, reds, tele }
    }
    const a = run("ts"), b = run("wasm")
    expect(maxDiff(a.l, b.l)).toBeLessThanOrEqual(1e-6)
    expect(maxDiff(a.r, b.r)).toBeLessThanOrEqual(1e-6)
    expect(b.reds.length).toBe(a.reds.length)
    expect(b.reds.map((r) => r[1])).toEqual(a.reds.map((r) => r[1]))
    expect(b.reds.map((r) => r[2])).toEqual(a.reds.map((r) => r[2]))
    for (let i = 0; i < a.reds.length; i++) expect(Math.abs(b.reds[i]![0] - a.reds[i]![0])).toBeLessThanOrEqual(1e-6)
    expect(b.tele.gainReductionDb).toBeCloseTo(a.tele.gainReductionDb!, 6)
  })

  // B5: fastLin must not corrupt detectorDb telemetry without ctx.meter.
  exampleTest("compressor detectorDb telemetry wasm==TS (-20 dBFS, no meter)", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.compressor", { thresholdDbfs: -6, ratio: 4, kneeDb: 0 }, SR, { kernels })
      const n = 4096
      const amp = 10 ** (-20 / 20)
      const l = new Float32Array(n).fill(amp), r = new Float32Array(n).fill(amp)
      dev.process(l, r)
      const tele = dev.telemetry()
      dev.dispose?.()
      return tele
    }
    const a = run("ts"), b = run("wasm")
    expect(b.detectorDb).toBeCloseTo(a.detectorDb!, 3)
    expect(Math.abs(b.detectorDb! - (-120))).toBeGreaterThan(50)
  })
})
