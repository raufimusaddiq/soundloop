import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice } from "./devices.ts"
import { createDslDevice } from "./dsp/device.ts"
import { getPatch } from "./dsp/patches.ts"
import { tapMetrics } from "./perception.ts"

// Regression tests for two real hiss sources found in glass_tide_master.wav diagnosis.
const sr = 48000

/** RMS (dBFS, 1.0 = full scale) of the part of x above `hz`, from one Hann-windowed radix-2 DFT. */
const highBandDbfs = (x: Float32Array, hz: number, sampleRate = sr): number => {
  const n = 1 << Math.floor(Math.log2(x.length))
  const re = new Float64Array(n), im = new Float64Array(n)
  let w2 = 0
  for (let i = 0; i < n; i++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); re[i] = x[x.length - n + i]! * w; w2 += w * w }
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!] } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len
    for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(a * k), sn = Math.sin(a * k), u = i + k, v = u + len / 2
      const xr = re[v]! * c - im[v]! * sn, xi = re[v]! * sn + im[v]! * c
      re[v] = re[u]! - xr; im[v] = im[u]! - xi; re[u] = re[u]! + xr; im[u] = im[u]! + xi
    }
  }
  let p = 0
  for (let k = Math.ceil((hz * n) / sampleRate); k <= n / 2; k++) p += re[k]! ** 2 + im[k]! ** 2
  return 10 * Math.log10(Math.max((2 * p) / (n * w2), 1e-20))
}

describe("stock.convolver block seam (hiss regression)", () => {
  for (const preset of ["tight_chamber", "warm_plate", "concert_hall"]) {
    exampleTest(`${preset}: 440 Hz sine keeps >9 kHz energy below -80 dBFS`, () => {
      const dev = createDevice("stock.convolver", { preset, mix: 1, preDelayMs: 10 }, sr)
      const n = sr * 3
      const l = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr))
      const r = l.slice()
      for (let o = 0; o < n; o += 1000) dev.process(l.subarray(o, o + 1000), r.subarray(o, o + 1000)) // odd block size: seam must not depend on it
      expect(highBandDbfs(l.subarray(sr), 9000)).toBeLessThan(-80)
    })
  }
})

describe("shimmer_pad hiss regression", () => {
  exampleTest("default cloud: clean 8-20 kHz on a sustained Dm9 chord, still ~-20 LUFS at velocity 100", () => {
    const n = sr * 4
    const L = new Float32Array(n), R = new Float32Array(n)
    const events = [50, 53, 57, 60, 64].map((pitch) => ({ offset: 0, pitch, velocity: 100, durationFrames: Math.round(3.8 * sr) }))
    createDslDevice({ source: getPatch("shimmer_pad").source }, sr).process(L, R, { events })
    for (const ch of [L, R]) expect(highBandDbfs(ch.subarray(sr), 8000)).toBeLessThan(-75)
    const one = new Float32Array(sr * 3), oneR = new Float32Array(sr * 3)
    createDslDevice({ source: getPatch("shimmer_pad").source }, sr).process(one, oneR, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: Math.round(2.8 * sr) }] })
    const lufs = tapMetrics([one, oneR], sr).lufs.value!
    expect(lufs).toBeGreaterThan(-23)
    expect(lufs).toBeLessThan(-18)
  })
})
