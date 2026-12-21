import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce, bouncePlan } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { compileGraph, tapeLatencyMs } from "./mixer.ts"
import type { Params, Score } from "./types.ts"

const SR = 48000

const tapeScore = (
  params: Params,
  automation: NonNullable<Score["automation"]> = [],
  extra: Partial<Score> = {},
): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  devices: [{ id: "tape", type: "stock.tape", params }],
  chains: [{ id: "c", owner: "t", order: ["tape"] }],
  ...(automation.length > 0 ? { automation } : {}),
  ...extra,
})

const impulse = (n: number): Float32Array => {
  const x = new Float32Array(n)
  x[0] = 1
  return x
}

const peakIndex = (x: Float32Array): number => {
  let at = 0
  for (let i = 1; i < x.length; i++) if (Math.abs(x[i]!) > Math.abs(x[at]!)) at = i
  return at
}

const rms = (x: Float32Array, from: number, to: number): number => {
  let sum = 0
  for (let i = from; i < to; i++) sum += x[i]! * x[i]!
  return Math.sqrt(sum / (to - from))
}

describe("stock.tape latency", () => {
  exampleTest("idle tape is transparent, zero-latency and reports zero metadata", () => {
    const dev = createDevice("stock.tape", {}, SR)
    expect(dev.latency).toBe(0)
    const x = impulse(512)
    const l = x.slice(), r = x.slice()
    dev.process(l, r)
    expect(Array.from(l)).toEqual(Array.from(x))
    expect(Array.from(r)).toEqual(Array.from(x))

    const score = tapeScore({})
    const graph = compileGraph(score, { sampleRate: SR })
    const node = graph.nodes.find((n) => n.id === "t")!
    expect(node.inserts[0]!.latencyMs).toBe(0)
    expect(node.latencyMs).toBe(0)
    expect(node.pathMs).toBe(0)
    expect(bouncePlan(score, { sampleRate: SR, untilFrame: 256 }).latencyFrames).toBe(0)
    expect(tapeLatencyMs({})).toBe(0)
  })

  exampleTest("depth settings report the fixed centre delay at device and graph level", () => {
    const cases: { params: Params; ms: number }[] = [
      { params: { wowDepthMs: 4, flutterDepthMs: 1 }, ms: 7 },
      { params: { wowDepthMs: 10, flutterDepthMs: 3 }, ms: 15 },
      { params: { driveDb: 9 }, ms: 2 },
      { params: { hissLevel: 0.2 }, ms: 2 },
    ]
    for (const rate of [44100, 48000, 96000]) {
      for (const { params, ms } of cases) {
        const frames = Math.round((ms * rate) / 1000)
        const expectedMs = (frames * 1000) / rate
        const dev = createDevice("stock.tape", params, rate)
        expect(dev.latency).toBe(frames)
        const score = tapeScore(params)
        const graph = compileGraph(score, { sampleRate: rate })
        const node = graph.nodes.find((n) => n.id === "t")!
        expect(node.inserts[0]!.latencyMs).toBeCloseTo(expectedMs, 9)
        expect(node.latencyMs).toBeCloseTo(expectedMs, 9)
        expect(node.pathMs).toBeCloseTo(expectedMs, 9)
        expect(bouncePlan(score, { sampleRate: rate, untilFrame: 256 }).latencyFrames).toBe(frames)
      }
    }
  })

  exampleTest("centre delay matches impulse timing for depths and drive", () => {
    for (const params of [
      { wowDepthMs: 4, wowRateHz: 0.05 },
      { flutterDepthMs: 1.5, flutterRateHz: 1 },
      { wowDepthMs: 3, flutterDepthMs: 0.5, wowRateHz: 0.05, flutterRateHz: 1 },
      { driveDb: 9 },
    ] as Params[]) {
      const ms = 2 + Number(params.wowDepthMs ?? 0) + Number(params.flutterDepthMs ?? 0)
      const dev = createDevice("stock.tape", params, SR)
      const l = impulse(SR), r = impulse(SR)
      dev.process(l, r)
      expect(Math.abs(peakIndex(l) - Math.round((ms * SR) / 1000))).toBeLessThanOrEqual(2)
      expect(dev.latency).toBe(Math.round((ms * SR) / 1000))
    }
  })

  exampleTest("automation maxima feed graph/plan latency and device metadata follows setParam", () => {
    const cases: { parameter: string; unit: string; points: { tick: number; value: number }[]; ms: number }[] = [
      { parameter: "wowDepthMs", unit: "ms", points: [{ tick: 0, value: 0 }, { tick: 480, value: 6 }], ms: 8 },
      { parameter: "wowDepthMs", unit: "normalized", points: [{ tick: 0, value: 0.5 }], ms: 7 },
      { parameter: "flutterDepthMs", unit: "ms", points: [{ tick: 0, value: 3 }], ms: 5 },
      { parameter: "driveDb", unit: "dB", points: [{ tick: 0, value: 12 }], ms: 2 },
    ]
    for (const { parameter, unit, points, ms } of cases) {
      const score = tapeScore({}, [{
        id: "a", device: "tape", parameter, unit, curve: "step", points,
      }])
      const graph = compileGraph(score, { sampleRate: SR })
      const insert = graph.nodes.find((n) => n.id === "t")!.inserts[0]!
      expect(insert.latencyMs).toBe(ms)
      expect(bouncePlan(score, { sampleRate: SR, untilFrame: 256 }).latencyFrames).toBe(Math.round((ms * SR) / 1000))
    }
    // Automation that only moves a zero-latency tone filter stays zero-latency.
    const toneLane = tapeScore({}, [{
      id: "a", device: "tape", parameter: "toneHz", unit: "Hz", curve: "step", points: [{ tick: 0, value: 5000 }],
    }])
    expect(compileGraph(toneLane, { sampleRate: SR }).nodes.find((n) => n.id === "t")!.inserts[0]!.latencyMs).toBe(0)

    const dev = createDevice("stock.tape", {}, SR)
    expect(dev.latency).toBe(0)
    dev.setParam("wowDepthMs", 4)
    expect(dev.latency).toBe(6 * 48)
    dev.setParam("wowDepthMs", 0)
    expect(dev.latency).toBe(0)
  })

  exampleTest("idle tape in a parallel bus has no comb filtering", async () => {
    const score = (hz: number, tape: boolean): Score => {
      const s: Score = {
        version: 1, bpm: 120,
        patterns: [{ id: "p", length: 15360, notes: [{ id: "n", at: 0, duration: 3840, pitch: 69, velocity: 100 }] }],
        tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
        buses: [{ id: "par", output: "premaster" }],
        sends: [{ id: "s", from: "t", to: "par", tap: "postFader", gainDb: 0 }],
        devices: [{ id: "v", type: "dsl", params: {}, source:
          `function voice(v,p,s,d){return 0.2*Math.sin(6.283185*${hz}*v.age)*v.gate}` }],
        chains: [{ id: "c", owner: "t", order: ["v"] }],
      }
      if (tape) {
        s.devices!.push({ id: "d", type: "stock.tape", params: {} })
        s.chains!.push({ id: "pd", owner: "par", order: ["d"] })
      }
      return s
    }
    for (const hz of [250, 500, 750]) {
      const base = (await bounce(score(hz, false), { untilFrame: 9600 }))[0]
      const wet = (await bounce(score(hz, true), { untilFrame: 9600 }))[0]
      const gainDb = 20 * Math.log10(rms(wet, 2400, 9600) / rms(base, 2400, 9600))
      expect(Math.abs(gainDb)).toBeLessThan(0.05)
    }
  })

  exampleTest("active tape latency is compensated to the timeline and parallel paths align on the graph", async () => {
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 69, velocity: 110 }] }],
      tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [
        { id: "v", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age<0.005?0.5*v.gate:0}" },
        { id: "taped", type: "stock.tape", params: { driveDb: 9 } },
      ],
      chains: [{ id: "c", owner: "t", order: ["v", "taped"] }],
    }
    const [l] = await bounce(score, { untilFrame: 2400 })
    let first = -1
    for (let i = 0; i < l.length; i++) if (Math.abs(l[i]!) > 0.005) { first = i; break }
    expect(first).toBeGreaterThanOrEqual(0)
    expect(first).toBeLessThanOrEqual(2)

    // Parallel track alignment metadata delays the dry path by the tape centre delay.
    const parallel: Score = {
      ...score,
      tracks: [
        { id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { id: "dry", name: "Dry", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      ],
      devices: [...score.devices!, { id: "gain", type: "stock.gain", params: {} }],
      chains: [
        { id: "c", owner: "t", order: ["v", "taped"] },
        { id: "cd", owner: "dry", order: ["gain"] },
      ],
    }
    const graph = compileGraph(parallel, { sampleRate: SR })
    const wetNode = graph.nodes.find((n) => n.id === "t")!
    const dryNode = graph.nodes.find((n) => n.id === "dry")!
    expect(wetNode.pathMs).toBe(2)
    expect(dryNode.pathMs).toBe(0)
    expect(dryNode.alignmentMs).toBe(2)
    expect(graph.edges.find((e) => e.from === "dry" && e.to === "premaster")!.alignmentMs).toBe(2)
  })

  exampleTest("active tape still processes drive, wow/flutter, hiss and tone finitely", () => {
    const dev = createDevice("stock.tape", {
      driveDb: 9, wowDepthMs: 1.2, flutterDepthMs: 0.2, hissLevel: 0.01, toneHz: 8000,
    }, SR)
    const l = new Float32Array(4096).fill(0.25), r = l.slice()
    dev.process(l, r)
    for (const x of [l, r]) {
      expect(x.every(Number.isFinite)).toBe(true)
      expect(x[4095]).not.toBeCloseTo(0.25, 2)
    }
  })
})
