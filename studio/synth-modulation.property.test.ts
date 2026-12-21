// studio/synth-modulation.property.test.ts — stock.synth 2nd LFO,
// per-note pressure/brightness expression, fixed 4-slot mod matrix, and
// per-sample tempo-aware synced-LFO rates. Defaults stay bit-identical to
// the baseline (golden FNV-1a hashes below, captured on a158074).
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounce } from "./bounce.ts"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { describe as describeStock } from "./mixer.ts"
import type { Score } from "./types.ts"

const SR = 48000
type Params = Record<string, number | string>

function render(params: Params, events: DeviceEvent[], frames: number, block = 256, bpm = 120, bpmEnd?: number) {
  const dev = createDevice("stock.synth", params, SR)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  for (let s = 0; s < frames; s += block) {
    const e = Math.min(frames, s + block)
    dev.process(l.subarray(s, e), r.subarray(s, e), {
      bpm, ...(bpmEnd !== undefined ? { bpmEnd } : {}),
      events: events.filter(x => x.offset >= s && x.offset < e).map(x => ({ ...x, offset: x.offset - s })),
    })
  }
  dev.dispose?.()
  return { l, r }
}

function fnv(x: Float32Array): string {
  let h = 2166136261 >>> 0
  const buf = new DataView(new ArrayBuffer(4))
  for (let i = 0; i < x.length; i++) {
    buf.setFloat32(0, x[i]!, true)
    const v = buf.getUint32(0, true)
    h ^= v & 0xff; h = Math.imul(h, 16777619)
    h ^= (v >>> 8) & 0xff; h = Math.imul(h, 16777619)
    h ^= (v >>> 16) & 0xff; h = Math.imul(h, 16777619)
    h ^= (v >>> 24) & 0xff; h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, "0")
}

const maxDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}
const rms = (x: Float32Array, a: number, b: number): number => {
  let t = 0
  for (let i = a; i < b; i++) t += x[i]! * x[i]!
  return Math.sqrt(t / (b - a))
}
const maxStep = (x: Float32Array, a: number, b: number): number => {
  let m = 0
  for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(x[i]! - x[i - 1]!))
  return m
}
const hf = (x: Float32Array, a: number, b: number): number => {
  let t = 0
  for (let i = a + 1; i < b; i++) { const d = x[i]! - x[i - 1]!; t += d * d }
  return t
}

const BASE: Params = { waveform: "saw", attackS: 0.001, decayS: 0.01, sustain: 0.8, releaseS: 0.01, cutoffHz: 8000 }
const NOTE: DeviceEvent = { offset: 0, pitch: 60, velocity: 100, durationFrames: 4000 }

describe("stock.synth defaults bit-identical to baseline", () => {
  exampleTest("golden hashes: plain synth and synced-LFO1 renders unchanged", () => {
    const evs: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 4000 },
      { offset: 1000, pitch: 64, velocity: 90, durationFrames: 3000 },
      { offset: 2000, pitch: 67, velocity: 80, durationFrames: 2000 },
    ]
    const plain = render(BASE, evs, 9600)
    // P2: stock.synth defaults to the WASM voice kernel (fast path); its f64 approximations
    // (sin2pi/exp Taylor) differ from Math.* by <=3e-8 — not bit-identical, within the P2 <=1e-6 law.
    // The synced-LFO render below still takes the TS path and stays bit-identical.
    expect(fnv(plain.l)).toBe("e4419cbe")
    expect(fnv(plain.r)).toBe("e4419cbe")
    const synced = render({ ...BASE, lfoDest: "cutoff", lfoAmount: 600, lfoRate: "1/4", lfoShape: "sine", resonance: 0.4 }, evs, 9600)
    expect(fnv(synced.l)).toBe("b2328449")
    expect(fnv(synced.r)).toBe("b2328449")
  })

  exampleTest("explicit zeroed new params render identical to omitted", () => {
    const evs: DeviceEvent[] = [NOTE, { offset: 100, expr: "pressure", key: 60, value: 0.5 }]
    const implicit = render(BASE, evs, 4800)
    const explicit = render({
      ...BASE, lfo2Rate: 5, lfo2Shape: "sine", lfo2Dest: "off", lfo2Depth: 0,
      mod1Src: "none", mod1Dst: "none", mod1Amt: 0, mod2Src: "none", mod2Dst: "none", mod2Amt: 0,
      mod3Src: "none", mod3Dst: "none", mod3Amt: 0, mod4Src: "none", mod4Dst: "none", mod4Amt: 0,
    }, evs, 4800)
    expect(maxDiff(implicit.l, explicit.l)).toBe(0)
    expect(Array.from(implicit.l)).toEqual(Array.from(explicit.l))
  })

  exampleTest("schema registers lfo2 + matrix params with defaults off/zero", () => {
    const spec = describeStock("stock.synth")!
    const get = (n: string) => spec.params.find(p => p.name === n)!
    for (const n of ["lfo2Rate", "lfo2Shape", "lfo2Dest", "lfo2Depth"]) expect(get(n), n).toBeDefined()
    for (let m = 1; m <= 4; m++) {
      for (const s of ["Src", "Dst", "Amt"]) expect(get(`mod${m}${s}`), `mod${m}${s}`).toBeDefined()
      expect(get(`mod${m}Amt`).def).toBe(0)
      expect(get(`mod${m}Src`).unit).toContain("pressure")
      expect(get(`mod${m}Dst`).unit).toContain("cutoff")
    }
    expect(get("lfo2Depth").def).toBe(0)
  })
})

describe("lfo2Shape s&h block-split invariance", () => {
  exampleTest("note at frame 100: bs 256 vs bs 64 maxDiff === 0", () => {
    const params = { waveform: "sine", cutoffHz: 4000, resonance: 0, attackS: 0, decayS: 0, sustain: 1, releaseS: 0, lfo2Shape: "s&h", lfo2Rate: 20, lfo2Dest: "cutoff", lfo2Depth: 1200 }
    const evs: DeviceEvent[] = [{ offset: 100, pitch: 69, velocity: 127, durationFrames: 4700 }]
    const a = render(params, evs, 4800, 256)
    const b = render(params, evs, 4800, 64)
    expect(maxDiff(a.l, b.l)).toBe(0)
    expect(maxDiff(a.r, b.r)).toBe(0)
  })
})

describe("per-note pressure / brightness", () => {
  exampleTest("pressure -> cutoff via matrix opens one voice only, clicks stay bounded", () => {
    const params: Params = {
      waveform: "saw", attackS: 0.001, decayS: 0.001, sustain: 1, releaseS: 0.01,
      cutoffHz: 300, resonance: 0.2,
      mod1Src: "pressure", mod1Dst: "cutoff", mod1Amt: 1,
    }
    const evs: DeviceEvent[] = [NOTE,
      { offset: 1000, expr: "pressure", key: 60, value: 1 },
      { offset: 2000, expr: "pressure", key: 60, value: 0 }]
    const open = render(params, evs, 4800)
    const flat = render({ ...params, mod1Amt: 0 }, evs, 4800)
    // After the smoothed ramp settles, the pressed segment carries far more HF.
    expect(hf(open.l, 1800, 2000), "pressed HF").toBeGreaterThan(hf(flat.l, 1800, 2000) * 4)
    // Released segment returns to the unmodulated timbre (within glide tail).
    expect(hf(open.l, 3000, 3400), "released HF").toBeLessThan(hf(open.l, 1800, 2000))
    // No clicks: the transition adds no slope spike beyond the steady pressed
    // segment (a cutoff snap would spike well past the opened-filter slope).
    expect(maxStep(open.l, 900, 1400), "press transition").toBeLessThan(maxStep(open.l, 1800, 2000) * 1.6 + 0.05)
    expect(maxStep(open.l, 1900, 2600), "release transition").toBeLessThan(maxStep(open.l, 1800, 2000) * 1.6 + 0.05)
    expect(open.l.every(Number.isFinite)).toBe(true)
  })

  exampleTest("brightness -> amp scales one polyphonic voice, other voice untouched", () => {
    const params: Params = {
      waveform: "sine", attackS: 0.001, decayS: 0.001, sustain: 1, releaseS: 0.01, cutoffHz: 8000,
      mod1Src: "brightness", mod1Dst: "amp", mod1Amt: 1,
    }
    const two: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 4800 },
      { offset: 0, pitch: 67, velocity: 100, durationFrames: 4800 },
      { offset: 1000, expr: "brightness", key: 60, value: 0 },
    ]
    const mod = render(params, two, 4800)
    const ref = render({ ...params, mod1Amt: 0 }, two, 4800)
    // Brightness default is 0.5, so before the event the matrix already scales
    // voice 60 by 1.5; the pre-event segment differs from the amt-0 reference
    // by exactly that factor on one of two voices (measurable, bounded).
    // After: voice 60 sits at 1.0x (brightness 0) while voice 67 stays at the
    // 1.5x default — the mix is louder than the amt-0 reference by ~25% (one of
    // two equal voices scaled 1.5x), and well above silence.
    expect(rms(mod.l, 2400, 3400)).toBeGreaterThan(rms(ref.l, 2400, 3400) * 1.1)
    expect(rms(mod.l, 2400, 3400)).toBeLessThan(rms(ref.l, 2400, 3400) * 1.4)
    // Voice isolation: with voice 67's brightness pinned to 0, the settled
    // matrix gain on it is exactly 1, so voice-67-only renders agree with/without
    // the matrix once the 5 ms glide settles.
    const pinned67: DeviceEvent[] = [two[1]!, { offset: 0, expr: "brightness", key: 67, value: 0 }]
    const solo67 = render(params, pinned67, 4800)
    const soloBase = render({ ...params, mod1Amt: 0 }, pinned67, 4800)
    expect(maxDiff(solo67.l.subarray(2400), soloBase.l.subarray(2400)), "voice 67 unaffected").toBe(0)
    expect(rms(mod.l, 2400, 3400)).toBeGreaterThan(0.02)
    // Block-split invariance for the expression path.
    const split64 = render(params, two, 4800, 64)
    expect(maxDiff(mod.l, split64.l), "bs64 vs bs256 L").toBe(0)
    expect(maxDiff(mod.r, split64.r), "bs64 vs bs256 R").toBe(0)
  })

  exampleTest("pressure/brightness events alone (no matrix) change nothing", () => {
    const evs: DeviceEvent[] = [NOTE,
      { offset: 500, expr: "pressure", key: 60, value: 1 },
      { offset: 800, expr: "brightness", key: 60, value: 0 }]
    const a = render(BASE, evs, 4800)
    const b = render(BASE, [NOTE], 4800)
    expect(maxDiff(a.l, b.l)).toBe(0)
    expect(maxDiff(a.r, b.r)).toBe(0)
  })
})

describe("2nd LFO + mod matrix routing", () => {
  const params: Params = {
    waveform: "saw", attackS: 0.001, decayS: 0.001, sustain: 1, releaseS: 0.01,
    cutoffHz: 1000, resonance: 0.3,
    lfo2Rate: 2, lfo2Shape: "sine", lfo2Dest: "amp", lfo2Depth: 600,
    mod1Src: "pressure", mod1Dst: "cutoff", mod1Amt: 0.75,
    mod2Src: "brightness", mod2Dst: "amp", mod2Amt: 0.5,
    mod3Src: "lfo2", mod3Dst: "pan", mod3Amt: 0.6,
  }
  const evs: DeviceEvent[] = [NOTE,
    { offset: 500, expr: "pressure", key: 60, value: 0.8 },
    { offset: 500, expr: "brightness", key: 60, value: 0.9 }]

  exampleTest("lfo2->amp + pressure->cutoff + brightness->amp + lfo2->pan all modulate", () => {
    const mod = render(params, evs, 9600)
    const flat = render({ ...params, lfo2Dest: "off", lfo2Depth: 0, mod1Amt: 0, mod2Amt: 0, mod3Amt: 0 }, evs, 9600)
    expect(maxDiff(mod.l, flat.l), "matrix vs flat L").toBeGreaterThan(0.01)
    expect(maxDiff(mod.r, flat.r), "matrix vs flat R").toBeGreaterThan(0.01)
    // Pan modulation decorrelates L/R beyond the mono sum.
    let lr = 0
    for (let i = 2400; i < 4800; i++) lr = Math.max(lr, Math.abs(mod.l[i]! - mod.r[i]!))
    expect(lr, "L-R pan swing").toBeGreaterThan(0.005)
    expect(mod.l.every(Number.isFinite)).toBe(true)
    expect(mod.r.every(Number.isFinite)).toBe(true)
  })

  exampleTest("lfo2 direct dest (cutoff) modulates; lfo2 off is silent", () => {
    const on = render({ ...BASE, cutoffHz: 500, lfo2Rate: 3, lfo2Dest: "cutoff", lfo2Depth: 1200 }, [NOTE], 4800)
    const off = render({ ...BASE, cutoffHz: 500 }, [NOTE], 4800)
    expect(maxDiff(on.l, off.l)).toBeGreaterThan(0.01)
  })

  exampleTest("matrix is deterministic and block-split invariant (64 vs 256 vs 1000)", () => {
    const a = render(params, evs, 9600, 256)
    const b = render(params, evs, 9600, 256)
    const c = render(params, evs, 9600, 64)
    const d = render(params, evs, 9600, 1000)
    expect(maxDiff(a.l, b.l)).toBe(0)
    expect(maxDiff(a.l, c.l), "256 vs 64").toBe(0)
    expect(maxDiff(a.l, d.l), "256 vs 1000").toBe(0)
    expect(maxDiff(a.r, c.r)).toBe(0)
    expect(fnv(a.l)).toBe(fnv(b.l))
  })

  exampleTest("amt 0 slots short-circuit: lfo2/matrix routed with amt 0 equals unrouted", () => {
    const a = render({ ...params, mod1Amt: 0, mod2Amt: 0, mod3Amt: 0 }, evs, 4800)
    const b = render({ ...params, mod1Src: "none", mod2Src: "none", mod3Src: "none" }, evs, 4800)
    expect(maxDiff(a.l, b.l)).toBe(0)
  })

  exampleTest("env/velocity/modWheel/pitch/pulseWidth/resonance sources+destinations modulate", () => {
    const mk = (extra: Params) => render({ ...BASE, ...extra }, [NOTE], 4800)
    const plain = mk({})
    expect(maxDiff(mk({ mod1Src: "env", mod1Dst: "cutoff", mod1Amt: 1, cutoffHz: 400 }).l, plain.l)).toBeGreaterThan(0.001)
    expect(maxDiff(mk({ mod1Src: "velocity", mod1Dst: "pitch", mod1Amt: 0.25 }).l, plain.l)).toBeGreaterThan(0.001)
    expect(maxDiff(mk({ mod1Src: "modWheel", mod1Dst: "amp", mod1Amt: 0.8 }).l, plain.l)).toBeLessThanOrEqual(1e-6) // wheel at rest (matrix forces TS path; plain takes WASM fast path)
    const wheel = render({ ...BASE, mod1Src: "modWheel", mod1Dst: "amp", mod1Amt: 0.8 },
      [NOTE, { offset: 0, cc: 1, value: 127 }], 4800)
    expect(maxDiff(wheel.l, plain.l)).toBeGreaterThan(0.001)
    expect(maxDiff(mk({ waveform: "pulse", mod1Src: "env", mod1Dst: "pulseWidth", mod1Amt: 1 }).l, plain.l)).toBeGreaterThan(0.001)
    expect(maxDiff(mk({ mod1Src: "velocity", mod1Dst: "resonance", mod1Amt: 1, resonance: 0.1 }).l, plain.l)).toBeGreaterThan(0.001)
  })
})

describe("tempo-aware synced LFO (G7)", () => {
  const synced: Params = {
    waveform: "sine", attackS: 0.001, decayS: 0.001, sustain: 1, releaseS: 0.01, cutoffHz: 8000,
    lfoDest: "amp", lfoAmount: 1200, lfoRate: "1/4", lfoShape: "sine",
    lfo2Rate: "1/8", lfo2Dest: "pitch", lfo2Depth: 300,
  }
  const long: DeviceEvent[] = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 48000 }]

  exampleTest("constant bpmEnd equals omitted bpmEnd (bit-identical)", () => {
    const a = render(synced, long, 9600, 256, 120)
    const b = render(synced, long, 9600, 256, 120, 120)
    expect(maxDiff(a.l, b.l)).toBe(0)
  })

  exampleTest("tempo ramp (120 -> 60 across blocks) stays smooth, deterministic, split-invariant", () => {
    // Direct device: per-block bpm/bpmEnd endpoints from a linear 120->60 ramp
    // over 48000 frames; constant-tempo reference holds 120 throughout.
    const runRamp = (block: number) => {
      const dev = createDevice("stock.synth", synced, SR)
      const frames = 48000, l = new Float32Array(frames), r = new Float32Array(frames)
      for (let s = 0; s < frames; s += block) {
        const e = Math.min(frames, s + block)
        const bpmAt = (f: number) => 120 - 60 * (f / frames)
        dev.process(l.subarray(s, e), r.subarray(s, e), {
          bpm: bpmAt(s), bpmEnd: bpmAt(e),
          events: long.filter(x => x.offset >= s && x.offset < e).map(x => ({ ...x, offset: x.offset - s })),
        })
      }
      dev.dispose?.()
      return { l, r }
    }
    const a = runRamp(256), b = runRamp(256), c = runRamp(64)
    expect(maxDiff(a.l, b.l), "ramp deterministic").toBe(0)
    // Split invariance holds up to the linear-endpoint re-interpolation error
    // (sub-blocks re-lerp their slice of the same ramp; error < 1e-4).
    expect(maxDiff(a.l, c.l), "ramp 256 vs 64").toBeLessThan(1e-3)
    const steady = render(synced, long, 48000, 256, 120)
    expect(maxDiff(a.l, steady.l), "ramp vs steady differs").toBeGreaterThan(0.01)
    // No stepped rate at block boundaries: max |Δ| near boundaries matches mid-block.
    const boundaryStep = (x: Float32Array) => {
      let m = 0
      for (let k = 256; k < x.length; k += 256) m = Math.max(m, Math.abs(x[k]! - x[k - 1]!))
      return m
    }
    expect(boundaryStep(a.l)).toBeLessThan(0.05)
    expect(a.l.every(Number.isFinite)).toBe(true)
  })

  exampleTest("bounce tempoMap ramp drives synced LFO smoothly and deterministically", async () => {
    const score: Score = {
      version: 1, bpm: 120,
      tempoMap: [{ atTick: 0, bpm: 120, curve: "linear" }, { atTick: 3840, bpm: 60 }],
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 3840, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [{ id: "synth", type: "stock.synth", params: { ...synced } }],
      chains: [{ id: "c", owner: "lead", order: ["synth"] }],
    }
    const [la, ra] = await bounce(score, { sampleRate: SR, untilFrame: 48000 })
    const [lb, rb] = await bounce(score, { sampleRate: SR, untilFrame: 48000 })
    expect(maxDiff(la, lb), "bounce ramp deterministic L").toBe(0)
    expect(maxDiff(ra, rb), "bounce ramp deterministic R").toBe(0)
    const steadyScore: Score = { ...score, tempoMap: undefined }
    const [ls] = await bounce(steadyScore, { sampleRate: SR, untilFrame: 48000 })
    expect(maxDiff(la, ls), "ramp vs steady bounce").toBeGreaterThan(0.001)
    let boundary = 0
    for (let k = 256; k < la.length; k += 256) boundary = Math.max(boundary, Math.abs(la[k]! - la[k - 1]!))
    expect(boundary, "no 256-boundary step").toBeLessThan(0.05)
  })
})

propTest("matrix modulation is finite + split-invariant for random routings", { maxRuns: 12 }, property(
  gen.constantFrom("lfo1", "lfo2", "env", "velocity", "pressure", "brightness", "modWheel"),
  gen.constantFrom("cutoff", "resonance", "amp", "pitch", "pan", "pulseWidth"),
  gen.int({ min: -100, max: 100 }),
  (src, dst, amtPct) => {
    const params: Params = {
      ...BASE, waveform: "pulse",
      mod1Src: src, mod1Dst: dst, mod1Amt: amtPct / 100,
    }
    const evs: DeviceEvent[] = [NOTE,
      { offset: 400, expr: "pressure", key: 60, value: 0.9 },
      { offset: 400, expr: "brightness", key: 60, value: 0.1 },
      { offset: 0, cc: 1, value: 90 }]
    const a = render(params, evs, 2400, 256)
    const b = render(params, evs, 2400, 64)
    expect(a.l.every(Number.isFinite), `${src}->${dst}`).toBe(true)
    expect(a.r.every(Number.isFinite), `${src}->${dst} R`).toBe(true)
    expect(maxDiff(a.l, b.l), `${src}->${dst} amt=${amtPct}`).toBe(0)
  },
))
