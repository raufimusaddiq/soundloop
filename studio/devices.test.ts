import { describe, expect, test } from "bun:test"
import { createDevice, divisionFrames } from "./devices.ts"
import { describe as stock } from "./mixer.ts"

const SR = 48000
const IDS = ["stock.gain", "stock.eq", "stock.compressor", "stock.delay", "stock.reverb", "stock.saturation", "stock.limiter", "stock.synth", "stock.drum", "stock.sampler"]

describe("divisionFrames", () => {
  test("dotted eighth at 128 BPM is 16875 frames at 48 kHz (PLAN §7 check)", () => {
    expect(divisionFrames("1/8.", 128, SR)).toBe(16875)
  })
  test("straight and triplet divisions", () => {
    expect(divisionFrames("1/8", 128, SR)).toBe(11250)
    expect(divisionFrames("1/8t", 128, SR)).toBe(7500)
    expect(divisionFrames("1/16", 128, SR)).toBe(5625)
    expect(divisionFrames("4/4", 128, SR)).toBe(90000)
  })
  test("unparseable or degenerate input returns 0", () => {
    expect(divisionFrames("", 128, SR)).toBe(0)
    expect(divisionFrames("banana", 128, SR)).toBe(0)
    expect(divisionFrames("1/8", 0, SR)).toBe(0)
    expect(divisionFrames("1/8", 128, -1)).toBe(0)
  })
})

describe("createDevice", () => {
  test("builds every stock ID with id/type/params/latency/setParam/telemetry", () => {
    for (const id of IDS) {
      const d = createDevice(id, {}, SR)
      expect(d.id).toBe(id)
      expect(d.type).toBe(id)
      expect(typeof d.latency).toBe("number")
      expect(typeof d.process).toBe("function")
      expect(typeof d.setParam).toBe("function")
      expect(typeof d.telemetry()).toBe("object")
    }
  })
  test("numeric defaults match the mixer stock schema", () => {
    for (const id of IDS) {
      const d = createDevice(id, {}, SR)
      for (const s of stock(id)!.params) {
        if (s.unit !== "bool" && !s.unit.includes("|")) {
          expect(d.params[s.name], `${id}.${s.name}`).toBe(s.def)
        }
      }
    }
  })
  test("user params override schema defaults", () => {
    const d = createDevice("stock.compressor", { thresholdDbfs: -24, ratio: 8 }, SR)
    expect(d.params.thresholdDbfs).toBe(-24)
    expect(d.params.ratio).toBe(8)
    expect(d.params.releaseMs).toBe(120)
    const g = createDevice("stock.gain", { trimDb: -3 }, SR)
    expect(g.params.trimDb).toBe(-3)
    expect(g.params.width).toBe(1)
  })
  test("out-of-schema values fall back to schema defaults (bounds validated)", () => {
    const d = createDevice("stock.delay", { time: 5000, feedback: 2 }, SR)
    expect(d.params.time).toBe(250)      // > 2000 ms bound → default
    expect(d.params.feedback).toBe(0.3)  // > 0.95 bound → default
    const r = createDevice("stock.reverb", { preDelayMs: 900 }, SR)
    expect(r.params.preDelayMs).toBe(20) // > 500 ms bound → default
  })
  test("setParam clamps to schema range; unknown param throws", () => {
    const d = createDevice("stock.gain", {}, SR)
    d.setParam("trimDb", 100)
    expect(d.params.trimDb).toBe(24)
    d.setParam("trimDb", -3)
    expect(d.params.trimDb).toBe(-3)
    expect(() => d.setParam("nope", 1)).toThrow(/unknown param/)
  })
  test("setParam coerces bool and enum controls", () => {
    const g = createDevice("stock.gain", {}, SR)
    g.setParam("mono", 1)
    expect(g.params.mono).toBe(true)
    const s = createDevice("stock.synth", {}, SR)
    s.setParam("waveform", 0)
    expect(s.params.waveform).toBe("sine")
    s.setParam("waveform", 3)
    expect(s.params.waveform).toBe("triangle")
  })
  test("setParam updates live state without rebuilding the device", () => {
    const d = createDevice("stock.gain", {}, SR)
    d.setParam("trimDb", 6)
    expect(d.params.trimDb).toBe(6)
    expect(d.telemetry().gainDb).toBe(6) // telemetry reads the live params object
  })
  test("latency: echoes and pre-delay are musical, not latency", () => {
    expect(createDevice("stock.delay", { time: 250 }, SR).latency).toBe(0)
    expect(createDevice("stock.reverb", { preDelayMs: 100 }, SR).latency).toBe(0)
    expect(createDevice("stock.limiter", { lookaheadMs: 10 }, SR).latency).toBe(Math.round((10 * SR) / 1000))
    expect(createDevice("stock.saturation", { oversample: true }, SR).latency).toBe(0) // 2x is instantaneous
  })
  test("rejects unknown type and bad sample rate", () => {
    expect(() => createDevice("stock.bitcrusher", {}, SR)).toThrow(/unknown device type/)
    expect(() => createDevice("stock.gain", {}, 0)).toThrow(/invalid sample rate/)
  })
})