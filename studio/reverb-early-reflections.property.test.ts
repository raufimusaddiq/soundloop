import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice } from "./devices.ts"

const SR = 48000
const EARLY_FRAMES = Math.round(0.025 * SR) // only early taps can arrive; FDN starts at 31.7 ms
const maxDiff = (a: Float32Array, b: Float32Array, end = a.length): number => {
  let m = 0
  for (let i = 0; i < end; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}
const erEnergyDb = (x: Float32Array): number => {
  let e = 0
  for (let i = 0; i < EARLY_FRAMES; i++) e += x[i]! * x[i]!
  return 10 * Math.log10(Math.max(e, 1e-20))
}
const impulse = (params: Record<string, number | string>, secs: number, kernels: "ts" | "wasm") => {
  const n = Math.round(secs * SR)
  const l = new Float32Array(n); l[0] = 1
  const r = l.slice()
  const d = createDevice("stock.reverb", { mix: 1, preDelayMs: 0, ...params }, SR, { kernels })
  d.process(l, r); d.dispose?.()
  return { l, r }
}

describe("stock.reverb early-reflection normalisation", () => {
  exampleTest("early reflections keep their level while the late field changes", () => {
    for (const kernels of ["ts", "wasm"] as const) {
      for (const erMix of [0.3, 1]) {
        const short = impulse({ decayS: 0.3, erMix }, 0.3, kernels)
        const long = impulse({ decayS: 20, erMix }, 0.3, kernels)
        expect(erEnergyDb(short.l)).toBeGreaterThan(-80)
        for (const side of ["l", "r"] as const) {
          expect(maxDiff(short[side], long[side], EARLY_FRAMES)).toBe(0)
          expect(maxDiff(short[side], long[side])).toBeGreaterThan(.001)
        }
      }
    }
  })

  exampleTest("erMix can mute the early taps without muting the late field", () => {
    for (const kernels of ["ts", "wasm"] as const) {
      const lateOnly = impulse({ decayS: 2, erMix: 0 }, .3, kernels)
      expect(erEnergyDb(lateOnly.l)).toBeLessThan(-120)
      expect(lateOnly.l.subarray(EARLY_FRAMES).some(x => Math.abs(x) > .001)).toBe(true)
    }
  })
})
