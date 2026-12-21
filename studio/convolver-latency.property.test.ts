import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce, bouncePlan } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { compileGraph, CONVOLVER_PART } from "./mixer.ts"
import type { Score } from "./types.ts"

const SR = 48000

/** Zero-mean 2-tap IR so convolverDevice's asset demeaning leaves it unchanged up to energy normalization. */
const deltaIr = (): [Float32Array, Float32Array] => {
  const ir = Float32Array.from([1, -1])
  return [ir, ir]
}

const runImpulse = (params: Record<string, number>, n = 4096): Float32Array => {
  const dev = createDevice("stock.convolver", { preDelayMs: 0, ...params }, SR, { irChannels: deltaIr() })
  const l = new Float32Array(n), r = new Float32Array(n)
  l[0] = 1; r[0] = 1
  dev.process(l, r)
  return l
}

const firstAbove = (x: Float32Array, eps = 1e-7): number => {
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]!) > eps) return i
  return -1
}

const maxAbs = (x: Float32Array): number => {
  let m = 0
  for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]!))
  return m
}

const impulseScore = (convMix: number): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
  tracks: [
    { id: "a", name: "A", pan: -1, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
    { id: "b", name: "B", pan: 1, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
  ],
  devices: [
    { id: "sa", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age===0?0.5:0}" },
    { id: "sb", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age===0?0.5:0}" },
    { id: "cv", type: "stock.convolver", params: { mix: convMix, preDelayMs: 0, width: 0 } },
  ],
  chains: [{ id: "ca", owner: "a", order: ["sa", "cv"] }, { id: "cb", owner: "b", order: ["sb"] }],
})

describe("stock.convolver latency + alignment", () => {
  exampleTest("device and graph report the same PART-frame latency", () => {
    const dev = createDevice("stock.convolver", { preset: "studio_room" }, SR)
    expect(dev.latency).toBe(CONVOLVER_PART)
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 480, notes: [] }],
      tracks: [{ id: "t", name: "T", clips: [] }],
      devices: [{ id: "cv", type: "stock.convolver", params: { preset: "studio_room" } }],
      chains: [{ id: "c", owner: "t", order: ["cv"] }],
    }
    const graph = compileGraph(score, { sampleRate: SR })
    const track = graph.nodes.find((n) => n.id === "t")!
    const insert = track.inserts[0]!
    expect(insert.latencyMs).toBeCloseTo((CONVOLVER_PART * 1000) / SR, 9)
    expect(track.latencyMs).toBeCloseTo(insert.latencyMs, 9)
    expect(track.pathMs).toBeCloseTo(insert.latencyMs, 9)
    expect(Math.round((track.pathMs * SR) / 1000)).toBe(dev.latency)
    expect(bouncePlan(score, { sampleRate: SR }).latencyFrames).toBe(CONVOLVER_PART)
  })

  exampleTest("mix:1 impulse after latency compensation arrives at the direct/dry time", () => {
    const wet = runImpulse({ mix: 1 })
    expect(maxAbs(wet.subarray(0, CONVOLVER_PART))).toBeLessThan(1e-6)
    expect(firstAbove(wet)).toBe(CONVOLVER_PART)
    const compiled = wet.subarray(CONVOLVER_PART)
    expect(firstAbove(compiled)).toBe(0)
    const dry = runImpulse({ mix: 0 })
    expect(firstAbove(dry)).toBe(CONVOLVER_PART)
    expect(firstAbove(dry.subarray(CONVOLVER_PART))).toBe(0)
  })

  exampleTest("mix:0.5 dry and wet start aligned and mix linearly", () => {
    const dry = runImpulse({ mix: 0 })
    const wet = runImpulse({ mix: 1 })
    const mixed = runImpulse({ mix: 0.5 })
    expect(firstAbove(dry)).toBe(CONVOLVER_PART)
    expect(firstAbove(wet)).toBe(CONVOLVER_PART)
    expect(maxAbs(mixed.subarray(0, CONVOLVER_PART))).toBeLessThan(1e-6)
    expect(firstAbove(mixed)).toBe(CONVOLVER_PART)
    for (let i = 0; i < mixed.length; i++) {
      expect(Math.abs(mixed[i]! - (0.5 * dry[i]! + 0.5 * wet[i]!))).toBeLessThan(1e-6)
    }
  })

  exampleTest("bounce aligns a convolver track with a dry track and trims its latency", async () => {
    const score = impulseScore(1)
    const ir = deltaIr()
    const opts = { sampleRate: SR, irAssets: new Map<string, [Float32Array, Float32Array]>([["cv", ir]]) }
    expect(bouncePlan(score, opts).latencyFrames).toBe(CONVOLVER_PART)
    const [l, r] = await bounce(score, opts)
    const arrivalL = firstAbove(l, 1e-4)
    const arrivalR = firstAbove(r, 1e-4)
    expect(arrivalL).toBe(arrivalR)
    // Compensated: both arrive at the source frame (0), not at PART.
    expect(arrivalL).toBe(0)
  })
})
