// studio/multisampler-preroll-drive-and-tails.property.test.ts — DSP continuity:
// Multisampler negative pre-roll parity; driveDb 0-crossing continuity;
// convolver decayTrimS smooth tail fade.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice } from "./devices.ts"
import { CONVOLVER_PART } from "./mixer.ts"

const SR = 48000
const maxAbs = (x: Float32Array, a = 0, b = x.length): number => {
  let m = 0
  for (let i = a; i < b; i++) m = Math.max(m, Math.abs(x[i]!))
  return m
}
const rms = (x: Float32Array, a: number, b: number): number => {
  let s = 0
  for (let i = a; i < b; i++) s += x[i]! * x[i]!
  return Math.sqrt(s / Math.max(1, b - a))
}

describe("stock.multisampler negative pre-roll", () => {
  exampleTest("partial-window render with negative offset matches the full-render tail", () => {
    const frames = 30000
    const fullL = new Float32Array(frames), fullR = new Float32Array(frames)
    const full = createDevice("stock.multisampler", {}, SR, { preset: "stock.keys", id: "ms" })
    full.process(fullL, fullR, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 20000 }] })

    const fromFrame = 7000, len = 12000
    const partL = new Float32Array(len), partR = new Float32Array(len)
    const part = createDevice("stock.multisampler", {}, SR, { preset: "stock.keys", id: "ms" })
    part.process(partL, partR, { events: [{ offset: -fromFrame, pitch: 60, velocity: 100, durationFrames: 20000 }] })

    let diff = 0
    for (let i = 0; i < len; i++) {
      diff = Math.max(diff, Math.abs(partL[i]! - fullL[fromFrame + i]!), Math.abs(partR[i]! - fullR[fromFrame + i]!))
    }
    expect(rms(fullL, fromFrame, fromFrame + len)).toBeGreaterThan(0.01)
    expect(diff).toBeLessThan(1e-5)
  })
})

describe("dead pre-roll voice never steals a live voice", () => {
  exampleTest("maxVoices 1: short dead negative-offset note does not silence live loop", () => {
    const frames = 20000
    const liveL = new Float32Array(frames), liveR = new Float32Array(frames)
    const live = createDevice("stock.multisampler", { maxVoices: 1 }, SR, { preset: "stock.keys", id: "ms" })
    live.process(liveL, liveR, { events: [{ offset: -500, pitch: 60, velocity: 100, durationFrames: 5000 }] })
    const partL = new Float32Array(frames), partR = new Float32Array(frames)
    const part = createDevice("stock.multisampler", { maxVoices: 1 }, SR, { preset: "stock.keys", id: "ms" })
    part.process(partL, partR, { events: [
      { offset: -500, pitch: 60, velocity: 100, durationFrames: 5000 },
      { offset: -400, pitch: 61, velocity: 100, durationFrames: 100 },
    ] })
    expect(maxAbs(liveL)).toBeGreaterThan(0.01)
    expect(maxAbs(partL)).toBeGreaterThan(0.01)
    // The dead C#4 must not steal the live C4: partial render keeps sounding past
    // the point where the buggy build silenced everything (peak was exactly 0).
    expect(maxAbs(partL.subarray(1000, 3000))).toBeGreaterThan(0.01)
  })
  exampleTest("negative-offset choke group: partial window matches full render tail", () => {
    const frames = 20000
    const runKit = (evs: { offset: number; pitch: number; velocity: number; durationFrames: number }[]) => {
      const d = createDevice("stock.multisampler", {}, SR, { preset: "stock.kit", id: "kit" })
      const l = new Float32Array(frames), r = new Float32Array(frames)
      d.process(l, r, { events: evs }); return l
    }
    const full = runKit([
      { offset: 0, pitch: 46, velocity: 110, durationFrames: 20000 },
      { offset: 500, pitch: 42, velocity: 1, durationFrames: 10 },
    ])
    const part = runKit([
      { offset: -4000, pitch: 46, velocity: 110, durationFrames: 20000 },
      { offset: -3500, pitch: 42, velocity: 1, durationFrames: 10 },
    ])
    let md = 0
    for (let i = 0; i < 5000; i++) md = Math.max(md, Math.abs(part[i]! - full[i + 4000]!))
    expect(md).toBeLessThan(1e-5)
    expect(rms(part, 0, 5000)).toBeLessThan(rms(full, 4000, 9000) * 2 + 1e-9)
  })
})

describe("driveDb smooth 0-crossing", () => {
  const A = 0.25, HZ = 440
  const boundary = Math.round((5 * SR) / HZ + SR / (4 * HZ)) // sine near peak at the automation step
  const driveStep = (type: string, param: string, params: Record<string, number | string>, options: Parameters<typeof createDevice>[3] & object = {}) => {
    const dev = createDevice(type, { ...params, [param]: 0 }, SR, options)
    const n = boundary + 1024
    const l = new Float32Array(n), r = new Float32Array(n)
    for (let i = 0; i < n; i++) l[i] = r[i] = A * Math.sin((2 * Math.PI * HZ * i) / SR)
    const ev = type === "stock.synth"
      ? { events: [{ offset: 0, pitch: 69, velocity: 127, durationFrames: n }] }
      : undefined
    dev.process(l.subarray(0, boundary), r.subarray(0, boundary), ev)
    dev.setParam(param, 0.05)
    dev.process(l.subarray(boundary), r.subarray(boundary))
    let steady = 0
    for (let i = boundary - 256; i < boundary - 32; i++) steady = Math.max(steady, Math.abs(l[i]! - l[i - 1]!))
    let step = 0
    for (let i = boundary; i < boundary + 32; i++) step = Math.max(step, Math.abs(l[i]! - l[i - 1]!))
    return { steady, step }
  }

  exampleTest("stock.synth filterDriveDb 0 -> 0.05 dB has no step click", () => {
    const { steady, step } = driveStep("stock.synth", "filterDriveDb", {
      waveform: "sine", cutoffHz: 20000, resonance: 0, attackS: 0, decayS: 0, sustain: 1, releaseS: 0,
    })
    expect(steady).toBeGreaterThan(0.005)
    expect(step).toBeLessThan(steady * 1.2 + 1e-3)
  })

  exampleTest("stock.tape driveDb 0 -> 0.05 dB has no step click", () => {
    const { steady, step } = driveStep("stock.tape", "driveDb", {}, { tapeLatencyMs: 2 })
    expect(steady).toBeGreaterThan(0.005)
    expect(step).toBeLessThan(steady * 1.2 + 1e-3)
  })

  exampleTest("stock.filter driveDb 0 -> 0.05 dB has no step click", () => {
    const { steady, step } = driveStep("stock.filter", "driveDb", {
      mode: "lp", cutoffHz: 20000, q: 0.707, mix: 1,
    })
    expect(steady).toBeGreaterThan(0.005)
    expect(step).toBeLessThan(steady * 1.2 + 1e-3)
  })
})

describe("stock.convolver decayTrimS smooth tail", () => {
  exampleTest("trimmed asset IR fades smoothly at the trimmed end without a truncation step", () => {
    const irFrames = 24000, trim = 0.5
    const target = Math.round(irFrames * trim)
    const ir = new Float32Array(irFrames)
    for (let i = 0; i < irFrames; i++) ir[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / SR)
    ir[target - 1] = 0.8 // hard truncation here would leave a large end impulse click
    const dev = createDevice("stock.convolver", { preDelayMs: 0, decayTrimS: trim, mix: 1, width: 0 }, SR, { irChannels: [ir, ir] })
    const l = new Float32Array(CONVOLVER_PART + irFrames), r = new Float32Array(CONVOLVER_PART + irFrames)
    l[0] = 1; r[0] = 1
    dev.process(l, r)
    const trimEnd = CONVOLVER_PART + target
    const peak = maxAbs(l)
    expect(peak).toBeGreaterThan(0.005)
    // The tail must reach zero smoothly rather than stepping at the trim point.
    expect(maxAbs(l, trimEnd - 4, trimEnd + 4)).toBeLessThan(peak * 0.02)
    expect(Math.abs(l[trimEnd - 1]!)).toBeLessThan(peak * 0.02)
    // Exponential shaping + Hann fade keeps the final quarter quieter than the body.
    expect(rms(l, trimEnd - Math.round(target * 0.25), trimEnd)).toBeLessThan(rms(l, CONVOLVER_PART, CONVOLVER_PART + Math.round(target * 0.5)) * 0.5)
  })

  exampleTest("full-length asset IR (decayTrimS 1) is unchanged in length and level", () => {
    const ir = new Float32Array(2048)
    for (let i = 0; i < ir.length; i++) ir[i] = Math.exp(-i / 300) * Math.sin(i * 0.2)
    const run = (trim: number) => {
      const dev = createDevice("stock.convolver", { preDelayMs: 0, decayTrimS: trim, mix: 1, width: 0 }, SR, { irChannels: [ir, ir] })
      const l = new Float32Array(CONVOLVER_PART + 2048), r = new Float32Array(CONVOLVER_PART + 2048)
      l[0] = 1; r[0] = 1
      dev.process(l, r)
      return l
    }
    const full = run(1), over = run(2)
    expect(Array.from(over)).toEqual(Array.from(full))
    expect(maxAbs(full, CONVOLVER_PART, CONVOLVER_PART + 2048)).toBeGreaterThan(0.01)
  })
})
