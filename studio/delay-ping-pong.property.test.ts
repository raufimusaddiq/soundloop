import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice } from "./devices.ts"
import type { Params } from "./types.ts"

const SR = 8000
const MS = (ms: number): number => Math.round(ms * SR / 1000)
const base: Params = { time: 20, feedback: 0.5, pingPong: true, hpHz: 20, lpHz: 20000, mix: 1 }

const impulse = (l0: number, r0: number, n = 1000): [Float32Array, Float32Array] => {
  const l = new Float32Array(n), r = new Float32Array(n)
  l[0] = l0; r[0] = r0
  return [l, r]
}

const run = (params: Params, l: Float32Array, r: Float32Array, bpm = 120) => {
  const dev = createDevice("stock.delay", params, SR)
  dev.process(l, r, { bpm })
  return { dev, l, r }
}

const energy = (x: Float32Array, a = 0, b = x.length): number => {
  let e = 0
  for (let i = a; i < b; i++) e += x[i]! * x[i]!
  return e
}

describe("stock.delay ping-pong", () => {
  exampleTest("centred input alternates L/R instead of duplicating both channels", () => {
    const [l, r] = impulse(1, 1)
    const { l: outL, r: outR } = run(base, l, r)
    const d = MS(20)
    expect(Math.abs(outL[d]!)).toBeGreaterThan(0.5)
    expect(Math.abs(outR[d]!)).toBeLessThan(1e-4)
    expect(Math.abs(outL[2 * d]!)).toBeLessThan(0.01)
    expect(Math.abs(outR[2 * d]!)).toBeGreaterThan(0.18)
    expect(Math.abs(outL[3 * d]!)).toBeGreaterThan(0.1)
    expect(Math.abs(outR[3 * d]!)).toBeLessThan(0.01)
    expect(outL.some((v, i) => Math.abs(v - outR[i]!) > 0.5)).toBe(true)
  })

  exampleTest("left-only and right-only inputs still produce stereo ping-pong", () => {
    const d = MS(20)
    for (const [l0, r0] of [[1, 0], [0, 1]] as const) {
      const [l, r] = impulse(l0, r0)
      const { l: outL, r: outR } = run(base, l, r)
      const centered = run(base, ...impulse(1, 1))
      expect(outL[d]).toBeCloseTo(centered.l[d] / 2, 6)
      expect(outR[d]).toBe(0)
      expect(outR[2 * d]).toBeCloseTo(centered.r[2 * d] / 2, 6)
    }
  })

  exampleTest("anti-phase channels cancel in the wet mono input", () => {
    const { l, r } = run(base, ...impulse(1, -1))
    expect(energy(l) + energy(r)).toBe(0)
  })

  exampleTest("dry signal is preserved in both channels for centred and anti-phase input", () => {
    for (const [l0, r0] of [[0.7, 0.7], [0.7, -0.7], [0.7, 0.2]] as const) {
      const [l, r] = impulse(l0, r0, 64)
      const { l: outL, r: outR } = run({ ...base, mix: 0 }, l, r)
      expect(outL[0]).toBeCloseTo(l0, 6)
      expect(outR[0]).toBeCloseTo(r0, 6)
      for (let i = 1; i < 64; i++) {
        expect(outL[i]).toBe(0)
        expect(outR[i]).toBe(0)
      }
    }
    const [l, r] = impulse(1, 1, 400)
    const { l: outL, r: outR } = run({ ...base, mix: 0.5 }, l, r)
    expect(outL[0]).toBeCloseTo(0.5, 6)
    expect(outR[0]).toBeCloseTo(0.5, 6)
    expect(Math.abs(outL[MS(20)]!)).toBeGreaterThan(0.18)
  })

  exampleTest("centred ping-pong keeps alternating while delay time changes", () => {
    const dev = createDevice("stock.delay", base, SR)
    const l = new Float32Array(2400), r = new Float32Array(2400)
    // settle at initial time, then change time and feed a centred impulse while gliding
    dev.process(l.subarray(0, 100), r.subarray(0, 100), { bpm: 120 })
    dev.setParam("time", 40)
    l[100] = 1; r[100] = 1
    dev.process(l.subarray(100), r.subarray(100), { bpm: 120 })
    const eL = energy(l, 100), eR = energy(r, 100)
    expect(eL).toBeGreaterThan(0.5)
    expect(eR).toBeGreaterThan(0.18)
    let maxDiff = 0
    for (let i = 0; i < 2400; i++) maxDiff = Math.max(maxDiff, Math.abs(l[i]! - r[i]!))
    expect(maxDiff).toBeGreaterThan(0.18)
    expect(l.every(Number.isFinite) && r.every(Number.isFinite)).toBe(true)

    // after settling at the new time, exact echoes alternate L then R
    const dev2 = createDevice("stock.delay", base, SR)
    const silL = new Float32Array(3000), silR = new Float32Array(3000)
    dev2.process(silL, silR, { bpm: 120 })
    dev2.setParam("time", 40)
    const l2 = new Float32Array(1200), r2 = new Float32Array(1200)
    l2[0] = 1; r2[0] = 1
    // first block glides; feed another centred impulse once delay has settled to 40 ms
    const settle = new Float32Array(2000), settleR = new Float32Array(2000)
    dev2.process(settle, settleR, { bpm: 120 })
    dev2.process(l2, r2, { bpm: 120 })
    const d = MS(40)
    expect(Math.abs(l2[d]!)).toBeGreaterThan(0.5)
    expect(Math.abs(r2[d]!)).toBeLessThan(1e-3)
    expect(Math.abs(l2[2 * d]!)).toBeLessThan(0.01)
    expect(Math.abs(r2[2 * d]!)).toBeGreaterThan(0.18)
  })

  exampleTest("non-ping-pong stereo path keeps anti-phase channels untouched", () => {
    const [l, r] = impulse(1, -1)
    const { l: outL, r: outR } = run({ ...base, pingPong: false }, l, r)
    const d = MS(20)
    expect(outL[d]!).toBeCloseTo(-outR[d]!, 5)
    expect(Math.abs(outL[d]!)).toBeGreaterThan(0.5)
    expect(Math.abs(outR[d]!)).toBeGreaterThan(0.5)
  })
})

exampleTest("centred impulses stay at unity input gain and crossing opposite polarity is continuous", () => {
  const first = (y: number) => {
    const [l, r] = impulse(1, y)
    run(base, l, r)
    return l[MS(20)]
  }
  expect(first(1)).toBeCloseTo(2 * first(0), 6)
  expect(Math.abs(first(-.999) - first(-1.001))).toBeLessThan(.005)
})

exampleTest("the delay wet path is linear for independent stereo frequencies", () => {
  const left = Float32Array.from({ length: SR }, (_, i) => .5 * Math.sin(2 * Math.PI * 50 * i / SR))
  const right = Float32Array.from({ length: SR }, (_, i) => .5 * Math.sin(2 * Math.PI * 60 * i / SR))
  const mono = left.map((x, i) => (x + right[i]) / 2)
  const params = { ...base, feedback: 0 }
  const wet = run(params, left, right)
  const reference = run({ ...params, pingPong: false }, mono, mono.slice())
  let residual = 0
  for (let i = 0; i < SR; i++) residual = Math.max(residual, Math.abs(wet.l[i] - reference.l[i]))
  expect(residual).toBeLessThan(1e-6)
})
