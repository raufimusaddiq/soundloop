// studio/parameter-smoothing.property.test.ts — stock parameter
// smoothing, RBJ symmetric EQ bell, and the smooth:"none" instant escape.
// Bounds are measured against the smooth:"none" reference on identical input.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice, Smoother } from "./devices.ts"

const SR = 48000
const db = (d: number): number => 10 ** (d / 20)

/** Sine segment starting at absolute sample `from` (phase-continuous across segments). */
function sineSeg(from: number, len: number, hz: number, amp = 0.5): [Float32Array, Float32Array] {
  const l = new Float32Array(len)
  const r = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    const v = amp * Math.sin((2 * Math.PI * hz * (from + i)) / SR)
    l[i] = v
    r[i] = v
  }
  return [l, r]
}

/** Amplitude of the hz component over an integer-cycle-aligned window (least squares). */
function sineAmp(x: Float32Array, from: number, hz: number, len: number): number {
  let a = 0, b = 0, ss = 0, cc = 0
  for (let i = 0; i < len; i++) {
    const p = (2 * Math.PI * hz * (from + i)) / SR
    const s = Math.sin(p), c = Math.cos(p)
    a += x[i]! * s; b += x[i]! * c; ss += s * s; cc += c * c
  }
  return Math.hypot(a / ss, b / cc)
}

describe("Smoother", () => {
  exampleTest("linear ramp snaps exactly to target at completion", () => {
    const s = new Smoother(0)
    s.setTarget(10, 4)
    expect([s.next(), s.next(), s.next(), s.next(), s.next()]).toEqual([2.5, 5, 7.5, 10, 10])
    expect(s.active).toBe(false)
  })
  exampleTest("frames<=0 is an instant step; retarget mid-ramp restarts from current", () => {
    const s = new Smoother(3)
    s.setTarget(-7, 0)
    expect(s.next()).toBe(-7)
    s.setTarget(10, 100)
    s.next(); s.next() // cur = -7 + 2*0.17
    const cur = s.cur
    s.setTarget(20, 2)
    expect(s.next()).toBeCloseTo(cur + (20 - cur) / 2, 12)
    expect(s.next()).toBe(20)
  })
})

describe("stock.eq bell smoothing (G4)", () => {
  const SETTLE = 9636 // 1000 Hz: step lands at input peak phase
  const RUN = 9600
  const stepRun = (options: { smooth?: "none" | number }, hz = 1000, q = 1) => {
    const dev = createDevice("stock.eq", { bellHz: 1000, bellQ: q, bellGainDb: 0 }, SR, options)
    const [l1, r1] = sineSeg(0, SETTLE, hz)
    dev.process(l1, r1)
    const [l2, r2] = sineSeg(SETTLE, RUN, hz)
    dev.setParam("bellGainDb", 12)
    dev.process(l2, r2)
    dev.dispose?.()
    return l2
  }
  /** Max slope deviation from the settled-trajectory slope over the transition,
   *  measured on a 100 Hz probe below the 1 kHz bell: the steady slope there is
   *  tiny, so a coefficient snap's ring/click stands out (legit gain ramp at the
   *  bell center would dominate the same metric). */
  const transitionSlopeDev = (x: Float32Array, hz: number, fromAbs: number): number => {
    const len = 4800 // 10 cycles @100 Hz (480/fr), integer-cycle tail fit
    let a = 0, b = 0, ss = 0, cc = 0
    for (let i = x.length - len; i < x.length; i++) {
      const p = (2 * Math.PI * hz * (fromAbs + i)) / SR
      const s = Math.sin(p), c = Math.cos(p)
      a += x[i]! * s; b += x[i]! * c; ss += s * s; cc += c * c
    }
    a /= ss; b /= cc
    const pred = (i: number): number => {
      const p = (2 * Math.PI * hz * (fromAbs + i)) / SR
      return a * Math.sin(p) + b * Math.cos(p)
    }
    let m = 0
    for (let i = 1; i < 480; i++) {
      const dev = Math.abs((x[i]! - x[i - 1]!) - (pred(i) - pred(i - 1)))
      if (dev > m) m = dev
    }
    return m
  }
  exampleTest("single-sample +12 dB step: no click, settles within 0.01 dB", () => {
    const devSmooth = transitionSlopeDev(stepRun({}, 100, 2), 100, SETTLE)
    const devSnap = transitionSlopeDev(stepRun({ smooth: "none" }, 100, 2), 100, SETTLE)
    // Measured on this rig: smoothed ~4.6e-4, snap ~4.0e-3.
    expect(devSmooth).toBeLessThan(1.5e-3)
    expect(devSnap).toBeGreaterThan(devSmooth * 3)
    // Settle at the bell center: last integer-cycle window (3072 = 64 cycles) at +12 dB.
    const smooth = stepRun({})
    const ampTail = sineAmp(smooth.slice(RUN - 3072), SETTLE + RUN - 3072, 1000, 3072)
    const errDb = Math.abs(20 * Math.log10(ampTail / (0.5 * db(12))))
    expect(errDb, `settle err ${errDb} dB`).toBeLessThan(0.01)
  })
  exampleTest('smooth:"none" escape steps immediately', () => {
    const smooth = stepRun({})
    const snap = stepRun({ smooth: "none" })
    const amp48 = (x: Float32Array): number => {
      let ss = 0
      for (let i = 0; i < 48; i++) ss += x[i]! * x[i]!
      return Math.sqrt(ss / 48) * Math.SQRT2
    }
    // Measured: none ~1.32 (66% of final 1.99) within 48 samples; smoothed ~0.54 (27%).
    expect(amp48(snap)).toBeGreaterThan(amp48(smooth) * 1.8)
    expect(amp48(snap)).toBeGreaterThan(0.5 * db(12) * 0.45)
  })
  exampleTest("initial params snap: no startup ramp on a static score", () => {
    const dev = createDevice("stock.eq", { bellHz: 1000, bellQ: 1, bellGainDb: 12 }, SR)
    const [l, r] = sineSeg(0, 4800, 1000)
    dev.process(l, r)
    dev.dispose?.()
    const amp = sineAmp(l.slice(1024, 4096), 1024, 1000, 3072)
    const errDb = Math.abs(20 * Math.log10(amp / (0.5 * db(12))))
    expect(errDb, `initial-snap err ${errDb} dB`).toBeLessThan(0.05)
  })
})

describe("Biq.reset mid-ramp", () => {
  exampleTest("reset during bell ramp settles at target +12 dB, not frozen mid-ramp", () => {
    const dev = createDevice("stock.eq", { bellHz: 1000, bellQ: 1, bellGainDb: 0 }, SR)
    const [l0, r0] = sineSeg(0, 10, 1000)
    dev.process(l0, r0)
    dev.setParam("bellGainDb", 12)
    const [l1, r1] = sineSeg(10, 10, 1000)
    dev.process(l1, r1)
    dev.reset!()
    const [l2, r2] = sineSeg(20, 9600, 1000)
    dev.process(l2, r2)
    dev.dispose?.()
    const amp = sineAmp(l2.slice(9600 - 3072), 20 + 9600 - 3072, 1000, 3072)
    const errDb = Math.abs(20 * Math.log10(amp / (0.5 * db(12))))
    expect(errDb, `B3 settle err ${errDb} dB`).toBeLessThan(0.05)
  })
})

describe("reverb highCut init", () => {
  const runRev = (opts: { smooth?: "none" | number }, liveRamp: boolean): Float32Array => {
    const dev = createDevice("stock.reverb", { highCutHz: liveRamp ? 20000 : 4000, mix: 1, decayS: 1.5, preDelayMs: 0 }, SR, opts)
    const N = 4096
    const l = new Float32Array(N), r = new Float32Array(N)
    for (let i = 0; i < N; i++) { const v = 0.5 * Math.sin((2 * Math.PI * 3000 * i) / SR); l[i] = v; r[i] = v }
    if (liveRamp) { dev.process(l.subarray(0, 256), r.subarray(0, 256)); dev.setParam("highCutHz", 4000); dev.process(l.subarray(256), r.subarray(256)) }
    else dev.process(l, r)
    dev.dispose?.()
    return l
  }
  exampleTest("static highCutHz<20000 settled at t=0 matches smooth none", () => {
    const a = runRev({}, false), b = runRev({ smooth: "none" }, false)
    let m = 0
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
    expect(m, `static maxDiff ${m}`).toBe(0)
  })
  exampleTest("live 20000->4000 automation ramps (differs from snap early)", () => {
    const a = runRev({}, true), b = runRev({ smooth: "none" }, true)
    let early = 0, late = 0
    for (let i = 256; i < 1200; i++) early = Math.max(early, Math.abs(a[i]! - b[i]!))
    for (let i = 3000; i < 4096; i++) late = Math.max(late, Math.abs(a[i]! - b[i]!))
    expect(early, "live ramp early diff").toBeGreaterThan(0)
    expect(late, "live ramp settles").toBeLessThan(early)
  })
})

describe("RBJ symmetric bell (F4)", () => {
  exampleTest("+6 dB then -6 dB bells cancel below -100 dB residual", () => {
    const n = 96000
    const run = (g1: number, g2: number): Float32Array => {
      const mk = (): [Float32Array, Float32Array] => {
        const l = new Float32Array(n), r = new Float32Array(n)
        for (let i = 0; i < n; i++) {
          const v = 0.4 * Math.sin((2 * Math.PI * 1000 * i) / SR)
            + 0.2 * Math.sin((2 * Math.PI * 250 * i) / SR)
            + 0.1 * Math.sin((2 * Math.PI * 4000 * i) / SR)
          l[i] = v; r[i] = v
        }
        return [l, r]
      }
      const a = createDevice("stock.eq", { bellHz: 1000, bellQ: 1.2, bellGainDb: g1 }, SR, { smooth: "none" })
      const b = createDevice("stock.eq", { bellHz: 1000, bellQ: 1.2, bellGainDb: g2 }, SR, { smooth: "none" })
      const [l, r] = mk()
      a.process(l, r); b.process(l, r)
      a.dispose?.(); b.dispose?.()
      return l
    }
    const x = run(6, -6)
    const y = run(0, 0)
    let ssR = 0, ssY = 0
    for (let i = n / 2; i < n; i++) {
      const d = x[i]! - y[i]!
      ssR += d * d; ssY += y[i]! * y[i]!
    }
    const relDb = 10 * Math.log10(ssR / ssY)
    expect(relDb, `residual ${relDb} dB`).toBeLessThan(-100)
  })
  exampleTest("bell gain at center frequency is exact (RBJ A^2)", () => {
    const dev = createDevice("stock.eq", { bellHz: 1000, bellQ: 1, bellGainDb: -9 }, SR)
    const [l, r] = sineSeg(0, 9600, 1000)
    dev.process(l, r)
    dev.dispose?.()
    const amp = sineAmp(l.slice(9600 - 3072), 9600 - 3072, 1000, 3072)
    const errDb = Math.abs(20 * Math.log10(amp / (0.5 * db(-9))))
    expect(errDb, `center gain err ${errDb} dB`).toBeLessThan(0.01)
  })
})

describe("stock.synth filter smoothing (S2)", () => {
  const cutStep = (options: { smooth?: "none" | number }) => {
    const dev = createDevice("stock.synth", {
      waveform: "sine", cutoffHz: 500, resonance: 0.5,
      attackS: 0.005, decayS: 0.1, sustain: 0.9, releaseS: 0.1,
    }, SR, options)
    const n1 = 4800, n2 = 9600
    const l = new Float32Array(n1 + n2), r = new Float32Array(n1 + n2)
    dev.process(l.subarray(0, n1), r.subarray(0, n1), {
      events: [{ offset: 0, pitch: 69, velocity: 110, durationFrames: n1 + n2 }],
    })
    dev.setParam("cutoffHz", 16000)
    dev.process(l.subarray(n1), r.subarray(n1))
    dev.dispose?.()
    return l
  }
  const maxD2 = (x: Float32Array, from: number, to: number): number => {
    let m = 0
    for (let i = from; i < to; i++) m = Math.max(m, Math.abs(x[i]! - 2 * x[i - 1]! + x[i - 2]!))
    return m
  }
  exampleTest("held-note cutoff step glides (no retune click); snap steps hard", () => {
    const smooth = cutStep({})
    const snap = cutStep({ smooth: "none" })
    const n1 = 4800, n2 = 9600
    const base = maxD2(smooth, 2402, n1)
    const dSmooth = maxD2(smooth, n1 + 2, n1 + n2)
    const dSnap = maxD2(snap, n1 + 2, n1 + n2)
    // Measured: smoothed maxD2 ~0.013 (base ~0.003); snap ~1.42.
    expect(dSmooth).toBeLessThan(base * 8 + 0.02)
    expect(dSnap).toBeGreaterThan(dSmooth * 10)
    // And the target was reached: D1 max after settling matches the pre-step
    // steady slope class (no stuck-at-closed-filter), i.e. output still swings.
    let swingAfter = 0
    for (let i = n1 + 4800; i < n1 + n2; i++) swingAfter = Math.max(swingAfter, Math.abs(smooth[i]! - smooth[i - 1]!))
    expect(swingAfter).toBeGreaterThan(0.025)
  })
  exampleTest("mid-note cutoffHz automation audibly opens the filter (velCut regression)", () => {
    const run = (automate: boolean): Float32Array => {
      const dev = createDevice("stock.synth", {
        waveform: "saw", cutoffHz: 200, resonance: 0.2, filterMode: "lp",
        attackS: 0.005, decayS: 0.1, sustain: 0.9, releaseS: 0.1,
      }, SR)
      const n1 = 4800, n2 = 14400
      const l = new Float32Array(n1 + n2), r = new Float32Array(n1 + n2)
      dev.process(l.subarray(0, n1), r.subarray(0, n1), {
        events: [{ offset: 0, pitch: 69, velocity: 110, durationFrames: n1 + n2 }],
      })
      if (automate) dev.setParam("cutoffHz", 15000)
      dev.process(l.subarray(n1), r.subarray(n1))
      dev.dispose?.()
      return l
    }
    const hf = (x: Float32Array, from: number, to: number): number => {
      let s = 0
      for (let i = from + 1; i < to; i++) { const d = x[i]! - x[i - 1]!; s += d * d }
      return s
    }
    const flat = run(false)
    const swept = run(true)
    const total = 4800 + 14400
    // After settling past the 5 ms ramp, the swept note must carry far more HF.
    const eFlat = hf(flat, total - 4800, total)
    const eSwept = hf(swept, total - 4800, total)
    expect(eSwept, `HF ratio ${eSwept / eFlat}`).toBeGreaterThan(eFlat * 5)
    // And mid-transition it must differ at all (frozen velCut would give 0).
    let diff = 0
    for (let i = 4800; i < total; i++) diff = Math.max(diff, Math.abs(flat[i]! - swept[i]!))
    expect(diff).toBeGreaterThan(0.05)
  })
  exampleTest("fast filter-envelope sweep has no 1% stepping spikes", () => {
    const run = (options: { smooth?: "none" | number }): number => {
      const dev = createDevice("stock.synth", {
        waveform: "saw", cutoffHz: 400, resonance: 0.7, filterMode: "lp",
        filterEnvAmount: 12000, filterAttackS: 0.002, filterDecayS: 0.08, filterSustain: 0, filterReleaseS: 0.1,
        attackS: 0.002, decayS: 0.1, sustain: 0.8, releaseS: 0.1,
      }, SR, options)
      const n = 24000
      const l = new Float32Array(n), r = new Float32Array(n)
      dev.process(l, r, { events: [{ offset: 0, pitch: 69, velocity: 110, durationFrames: n }] })
      dev.dispose?.()
      return maxD2(l, 2, n)
    }
    const smooth = run({})
    const snap = run({ smooth: "none" })
    // Sawtooth edges dominate maxD2 either way; the smoothed sweep must not be
    // worse than the snapped coefficients, and stays finite/bounded.
    expect(Number.isFinite(smooth)).toBe(true)
    expect(smooth).toBeLessThanOrEqual(snap * 1.05)
  })
  exampleTest("lp -> lp24 switch retunes filt2 (matches native lp24 HF)", () => {
    const run = (ref: boolean): number => {
      const dev = createDevice("stock.synth", {
        waveform: "saw", cutoffHz: 200, resonance: 0.2, filterMode: ref ? "lp24" : "lp",
        attackS: 0.005, decayS: 0.1, sustain: 0.9, releaseS: 0.1,
      }, SR)
      const n1 = 4800, n2 = 9600
      const l = new Float32Array(n1 + n2), r = new Float32Array(n1 + n2)
      dev.process(l.subarray(0, n1), r.subarray(0, n1), {
        events: [{ offset: 0, pitch: 69, velocity: 110, durationFrames: n1 + n2 }],
      })
      if (!ref) { dev.setParam("cutoffHz", 8000); dev.setParam("filterMode", 3) }
      else dev.setParam("cutoffHz", 8000)
      dev.process(l.subarray(n1), r.subarray(n1))
      dev.dispose?.()
      let e = 0
      for (let i = n1 + n2 - 4800 + 1; i < n1 + n2; i++) { const d = l[i]! - l[i - 1]!; e += d * d }
      return e
    }
    const switched = run(false), native = run(true)
    expect(switched, `B6 switched HF ${switched} vs native ${native}`).toBeGreaterThan(native * 0.5)
    expect(switched).toBeLessThan(native * 2)
  })
})

describe("block-split + restore parity", () => {
  exampleTest("eq restoreState continues mid-ramp dynamics bit-exactly", () => {
    const params = { band1Type: "bell", band1Hz: 1000, band1Q: 0.707, band1GainDb: 6, band1DynRangeDb: 12, band1DynThresholdDb: -30 }
    const a = createDevice("stock.eq", { ...params }, SR)
    const N = 24576 + 1024
    const inp: [Float32Array, Float32Array] = [new Float32Array(N), new Float32Array(N)]
    for (let i = 0; i < N; i++) { const v = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR); inp[0][i] = v; inp[1][i] = v }
    const outA: [Float32Array, Float32Array] = [Float32Array.from(inp[0]), Float32Array.from(inp[1])]
    a.process(outA[0].subarray(0, 24576), outA[1].subarray(0, 24576))
    const snap = a.captureState!()
    a.process(outA[0].subarray(24576), outA[1].subarray(24576))
    a.dispose?.()
    const b = createDevice("stock.eq", { ...params }, SR)
    b.restoreState!(snap)
    const outB0 = Float32Array.from(inp[0].subarray(24576)), outB1 = Float32Array.from(inp[1].subarray(24576))
    b.process(outB0, outB1)
    b.dispose?.()
    let m = 0
    for (let i = 0; i < 1024; i++) m = Math.max(m, Math.abs(outA[0][24576 + i]! - outB0[i]!), Math.abs(outA[1][24576 + i]! - outB1[i]!))
    expect(m, `B5 maxDiff ${m}`).toBe(0)
  })
  exampleTest("reverb dampingDb 1-frame vs 256-frame splits identical", () => {
    const run = (split: number): Float32Array => {
      const dev = createDevice("stock.reverb", { dampingDb: 0, erMix: 0, roomSize: 0.5, mix: 1 }, SR)
      const N = 8192
      const l = new Float32Array(N), r = new Float32Array(N)
      for (let i = 0; i < N; i++) { const v = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR) + 0.3 * Math.sin((2 * Math.PI * 3000 * i) / SR); l[i] = v; r[i] = v }
      dev.process(l.subarray(0, 256), r.subarray(0, 256))
      dev.setParam("dampingDb", 24)
      let o = 256
      while (o < N) { const n = Math.min(split, N - o); dev.process(l.subarray(o, o + n), r.subarray(o, o + n)); o += n }
      dev.dispose?.()
      return l
    }
    const a = run(1), b = run(256)
    let m = 0
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
    expect(m, `B7 maxDiff ${m}`).toBeLessThanOrEqual(1e-6)
  })
})
