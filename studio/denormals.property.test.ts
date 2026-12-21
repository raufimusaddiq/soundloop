// studio/denormals.property.test.ts — block-end denormal flush
// at 1e-25 (-500 dBFS) in Biq, FDN / reverb, multiband and compressor state.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { Compressor, createDevice, DENORMAL_FLUSH, type Device } from "./devices.ts"

const SR = 48000
const BLOCK = 256
const SUB = 1e-312 // true f64 subnormal (< 2.225e-308)

const zeros = (n = BLOCK): [Float64Array, Float64Array] => [new Float64Array(n), new Float64Array(n)]
const maxAbs = (a: ArrayLike<number>, b?: ArrayLike<number>): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) {
    m = Math.max(m, Math.abs(a[i]!))
    if (b) m = Math.max(m, Math.abs(b[i]!))
  }
  return m
}
const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}
/** Devices are typed Float32Array, but the DSP reads/writes by index; Float64 blocks let tests seed true f64 subnormals. */
const f64 = (x: Float64Array): Float32Array => x as unknown as Float32Array

/** Seed every Biq's DF-I state slots [x1,x2,y1,y2] through stock.eq's documented snapshot. */
function seedEqSubnormals(dev: Device): void {
  const s = dev.captureState!()
  const n = (s.length - 25) / 22
  expect(n).toBe(58)
  for (let q = 0; q < n; q++) for (let k = 5; k <= 8; k++) s[q * 22 + k] = (q + k) % 2 ? SUB : -SUB
  dev.restoreState!(s)
}

function eqStateMax(dev: Device): number {
  const s = dev.captureState!()
  const n = (s.length - 25) / 22
  let m = 0
  for (let q = 0; q < n; q++) for (let k = 5; k <= 8; k++) m = Math.max(m, Math.abs(s[q * 22 + k]!))
  return m
}

describe("denormal flush threshold", () => {
  exampleTest("threshold is 1e-25 and -120 dBFS (1e-6) is far above it", () => {
    expect(DENORMAL_FLUSH).toBe(1e-25)
    expect(10 ** (-120 / 20)).toBeGreaterThan(DENORMAL_FLUSH * 1e18)
    expect(Number.MIN_VALUE).toBeLessThan(DENORMAL_FLUSH)
  })
})

describe("Biq / stock.eq", () => {
  exampleTest("seeded subnormal state (1e-312) flushes to exact 0 after one silent block", () => {
    const dev = createDevice("stock.eq", { bellGainDb: 12, hpHz: 100, lpHz: 8000 }, SR, { smooth: "none" })
    seedEqSubnormals(dev)
    expect(eqStateMax(dev)).toBeGreaterThan(0)
    expect(eqStateMax(dev)).toBeLessThan(1e-300)
    const [l, r] = zeros()
    dev.process(f32(l), f32(r))
    expect(eqStateMax(dev)).toBe(0) // all 58 Biqs: x1,x2,y1,y2 exactly 0 (no -0)
    const s = dev.captureState!()
    for (let q = 0; q < 58; q++) for (let k = 5; k <= 8; k++) expect(Object.is(s[q * 22 + k], 0)).toBe(true)
    const [l2, r2] = zeros()
    dev.process(f32(l2), f32(r2))
    expect(maxAbs(l2, r2)).toBe(0)
  })

  exampleTest("a -120 dBFS sine tail is bit-identical across block subdivision (not flushed)", () => {
    const n = 2048
    const amp = 1e-6 // exactly -120 dBFS
    const sig = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / SR))
    const ref = createDevice("stock.eq", { bellGainDb: 6, hpHz: 50, lpHz: 12000 }, SR, { smooth: "none" })
    const rl = sig.slice(), rr = sig.slice()
    ref.process(rl, rr)
    const chunked = createDevice("stock.eq", { bellGainDb: 6, hpHz: 50, lpHz: 12000 }, SR, { smooth: "none" })
    const cl = sig.slice(), cr = sig.slice()
    for (let o = 0; o < n; o += BLOCK) chunked.process(cl.subarray(o, o + BLOCK), cr.subarray(o, o + BLOCK))
    expect(Math.max(...rl.map(Math.abs))).toBeGreaterThan(1e-7)
    expect(maxDiff(rl, cl)).toBe(0)
    expect(maxDiff(rr, cr)).toBe(0)
  })
})

function f32(x: Float64Array): Float32Array { return f64(x) }

describe("stock.reverb FDN (WASM + TS)", () => {
  for (const kernels of ["ts", "wasm"] as const) {
    exampleTest(`${kernels}: decayed tail flushes to exact 0 before subnormal range`, () => {
      const dev = createDevice("stock.reverb", { decayS: 0.05, mix: 1, preDelayMs: 0, erMix: 0, dampingDb: 0, modDepthMs: 0, roomSize: 0.5 }, SR, { kernels })
      const [l, r] = zeros()
      l[0] = 1; r[0] = 1
      dev.process(f32(l), f32(r))
      let lastNonzero = -1
      for (let b = 0; b < 120; b++) {
        const [x, y] = zeros()
        dev.process(f32(x), f32(y))
        if (maxAbs(x, y) > 0) lastNonzero = b
      }
      expect(lastNonzero).toBeGreaterThan(0)
      expect(lastNonzero).toBeLessThan(100) // exact silence by ~0.55 s, long before f64 subnormals
      dev.dispose?.()
    })
  }

  exampleTest("TS and WASM match on an impulse tail to exact flush", () => {
    const run = (kernels: "ts" | "wasm") => {
      const dev = createDevice("stock.reverb", { decayS: 0.05, mix: 1, preDelayMs: 0, erMix: 0.2 }, SR, { kernels })
      const out = new Float32Array(256 * 110)
      const [l, r] = zeros()
      l[0] = 1; r[0] = 1
      dev.process(f32(l), f32(r))
      out.set(Float32Array.from(l), 0); out.set(Float32Array.from(r), 256)
      for (let b = 1; b < 110; b++) {
        const [x, y] = zeros()
        dev.process(f32(x), f32(y))
        out.set(Float32Array.from(x), b * 256); out.set(Float32Array.from(y), b * 256)
      }
      dev.dispose?.()
      return out
    }
    const ts = run("ts"), wasm = run("wasm")
    expect(maxDiff(ts, wasm)).toBeLessThan(1e-5)
    expect(maxAbs(ts.subarray((110 - 8) * 256))).toBe(0)
  })

  exampleTest("a -120 dBFS wet signal is block-split invariant", () => {
    const n = 2048
    const amp = 1e-6
    const sig = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / SR))
    for (const kernels of ["ts", "wasm"] as const) {
      const ref = createDevice("stock.reverb", { decayS: 0.05, mix: 1 }, SR, { kernels })
      const rl = sig.slice(), rr = sig.slice()
      ref.process(rl, rr)
      const ch = createDevice("stock.reverb", { decayS: 0.05, mix: 1 }, SR, { kernels })
      const cl = sig.slice(), cr = sig.slice()
      for (let o = 0; o < n; o += BLOCK) ch.process(cl.subarray(o, o + BLOCK), cr.subarray(o, o + BLOCK))
      expect(maxDiff(rl, cl), `${kernels} L`).toBe(0)
      expect(maxDiff(rr, cr), `${kernels} R`).toBe(0)
      ref.dispose?.(); ch.dispose?.()
    }
  })
})

describe("stock.multiband (WASM + TS)", () => {
  for (const kernels of ["ts", "wasm"] as const) {
    exampleTest(`${kernels}: seeded subnormal input (1e-312) flushes to exact 0 after a silent block`, () => {
      const dev = createDevice("stock.multiband", { band1ThresholdDb: -30, band1Ratio: 4 }, SR, { kernels })
      const [l, r] = zeros()
      l[0] = SUB; r[0] = SUB
      dev.process(f32(l), f32(r))
      const [x, y] = zeros()
      dev.process(f32(x), f32(y))
      expect(maxAbs(x, y)).toBe(0)
      const [x2, y2] = zeros()
      dev.process(f32(x2), f32(y2))
      expect(maxAbs(x2, y2)).toBe(0)
      dev.dispose?.()
    })

    exampleTest(`${kernels}: a -120 dBFS signal is block-split invariant`, () => {
      const n = 2048
      const amp = 1e-6
      const sig = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / SR))
      const params = { band1ThresholdDb: -30, band2ThresholdDb: -30, band1Ratio: 4 }
      const ref = createDevice("stock.multiband", params, SR, { kernels })
      const rl = sig.slice(), rr = sig.slice()
      ref.process(rl, rr)
      const ch = createDevice("stock.multiband", params, SR, { kernels })
      const cl = sig.slice(), cr = sig.slice()
      for (let o = 0; o < n; o += BLOCK) ch.process(cl.subarray(o, o + BLOCK), cr.subarray(o, o + BLOCK))
      expect(maxDiff(rl, cl), `${kernels} L`).toBe(0)
      expect(maxDiff(rr, cr), `${kernels} R`).toBe(0)
      ref.dispose?.(); ch.dispose?.()
    })
  }
})

describe("compressor / dynamics", () => {
  exampleTest("Compressor flushes seeded env and detector DC-blocker state to exact 0", () => {
    const c = new Compressor({ detectorHpHz: 40, attackMs: 1, releaseMs: 100 }, SR)
    const raw = c as unknown as { env: number; dcl: number; dcr: number }
    raw.env = SUB; raw.dcl = -SUB; raw.dcr = SUB
    c.flushDenormals()
    expect(raw.env).toBe(0); expect(raw.dcl).toBe(0); expect(raw.dcr).toBe(0)
  })

  exampleTest("stock.compressor with subnormal input flushes cleanly and silent tail is exact 0", () => {
    const dev = createDevice("stock.compressor", { detectorHpHz: 40, thresholdDbfs: -30, ratio: 4, makeupDb: 6, mix: 1 }, SR)
    const [l, r] = zeros()
    l[0] = SUB; r[0] = SUB
    dev.process(f32(l), f32(r))
    const [x, y] = zeros()
    dev.process(f32(x), f32(y))
    expect(maxAbs(x, y)).toBe(0)
  })

  exampleTest("stock.compressor -120 dBFS signal is block-split invariant", () => {
    const n = 2048
    const amp = 1e-6
    const sig = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / SR))
    const params = { detectorHpHz: 40, thresholdDbfs: -100, ratio: 4 }
    const ref = createDevice("stock.compressor", params, SR)
    const rl = sig.slice(), rr = sig.slice()
    ref.process(rl, rr)
    const ch = createDevice("stock.compressor", params, SR)
    const cl = sig.slice(), cr = sig.slice()
    for (let o = 0; o < n; o += BLOCK) ch.process(cl.subarray(o, o + BLOCK), cr.subarray(o, o + BLOCK))
    expect(maxDiff(rl, cl)).toBe(0)
    expect(maxDiff(rr, cr)).toBe(0)
  })
})

describe("timing: subnormal-seeded silent tails no longer run slow", () => {
  const time = (dev: Device, blocks: number): number => {
    const l = new Float32Array(BLOCK), r = new Float32Array(BLOCK)
    const t0 = performance.now()
    for (let b = 0; b < blocks; b++) {
      l.fill(0); r.fill(0)
      dev.process(l, r)
    }
    return performance.now() - t0
  }
  const median = (f: () => number, runs: number): number => {
    const xs = Array.from({ length: runs }, f).sort((a, b) => a - b)
    return xs[runs >> 1]!
  }

  exampleTest("stock.eq seeded 1e-312 tail runs at normal speed", () => {
    const zero = median(() => {
      const d = createDevice("stock.eq", { bellGainDb: 12, hpHz: 100, lpHz: 8000 }, SR, { smooth: "none" })
      return time(d, 1200)
    }, 7)
    const seeded = median(() => {
      const d = createDevice("stock.eq", { bellGainDb: 12, hpHz: 100, lpHz: 8000 }, SR, { smooth: "none" })
      seedEqSubnormals(d)
      return time(d, 1200)
    }, 7)
    const ratio = seeded / zero
    console.log(`Timing stock.eq silent tail: zero=${zero.toFixed(2)}ms seeded-1e-312=${seeded.toFixed(2)}ms ratio=${ratio.toFixed(2)}x`)
    expect(ratio).toBeLessThan(1.6)
  })

  exampleTest("stock.multiband (WASM) seeded 1e-312 tail runs at normal speed", () => {
    const zero = median(() => {
      const d = createDevice("stock.multiband", { band1ThresholdDb: -30 }, SR, { kernels: "wasm" })
      const ms = time(d, 1200); d.dispose?.(); return ms
    }, 7)
    const seeded = median(() => {
      const d = createDevice("stock.multiband", { band1ThresholdDb: -30 }, SR, { kernels: "wasm" })
      const [l, r] = zeros(); l[0] = SUB; r[0] = SUB
      d.process(f32(l), f32(r))
      const ms = time(d, 1200); d.dispose?.(); return ms
    }, 7)
    const ratio = seeded / zero
    console.log(`Timing stock.multiband wasm silent tail: zero=${zero.toFixed(2)}ms seeded-1e-312=${seeded.toFixed(2)}ms ratio=${ratio.toFixed(2)}x`)
    expect(ratio).toBeLessThan(1.6)
  })

  exampleTest("stock.reverb (WASM) post-decay tail has no late-block spike", () => {
    const make = () => createDevice("stock.reverb", { decayS: 0.05, mix: 1, preDelayMs: 0, erMix: 0, dampingDb: 0, modDepthMs: 0, roomSize: 0.5 }, SR, { kernels: "wasm" })
    const fresh = median(() => { const d = make(); const ms = time(d, 400); d.dispose?.(); return ms }, 7)
    const decayed = median(() => {
      const d = make()
      const [l, r] = zeros(); l[0] = 1; r[0] = 1
      d.process(f32(l), f32(r))
      for (let b = 0; b < 900; b++) { const [x, y] = zeros(); d.process(f32(x), f32(y)) }
      const ms = time(d, 400); d.dispose?.(); return ms
    }, 7)
    // 900 blocks is 4.8 s: the exact place real subnormal tails used to spike (the old tail still ran at ~1e-308+)
    const ratio = decayed / fresh
    console.log(`Timing stock.reverb wasm 4.8s+ tail: fresh=${fresh.toFixed(2)}ms decayed=${decayed.toFixed(2)}ms ratio=${ratio.toFixed(2)}x`)
    expect(ratio).toBeLessThan(1.6)
  })
})
