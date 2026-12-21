import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { impulseResponse } from "./hearing.ts"
import { integrity } from "./lab.ts"
import { describe as describeStock, satLatencyFrames, satOversample, STOCK_TYPES, validateMix } from "./mixer.ts"
import { deviceCatalog } from "./host.ts"

const SR = 48000
const sine = (hz: number, amp: number, n: number, start = 0): Float32Array => {
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * (i + start)) / SR)
  return x
}
const rmsOf = (x: Float32Array, a = 0, b = x.length): number => {
  let s = 0
  for (let i = a; i < b; i++) s += x[i]! * x[i]!
  return Math.sqrt(s / (b - a))
}
const dB = (x: number): number => 20 * Math.log10(Math.max(x, 1e-12))
/** Amplitude of one sinusoid inside x[a,b) (Goertzel-free DFT at hz). */
const amp = (x: Float32Array, hz: number, a = 0, b = x.length): number => {
  let re = 0, im = 0
  for (let i = a; i < b; i++) { const w = (2 * Math.PI * hz * i) / SR; re += x[i]! * Math.cos(w); im -= x[i]! * Math.sin(w) }
  return (2 * Math.hypot(re, im)) / (b - a)
}
const run = (type: string, params: Record<string, number | string | boolean>, l: Float32Array, r = l.slice(), ctx?: Parameters<ReturnType<typeof createDevice>["process"]>[2]) => {
  const dev = createDevice(type, params, SR)
  const L = l.slice(), R = r.slice()
  dev.process(L, R, ctx)
  return { dev, l: L, r: R }
}
const maxDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}

describe("all stock devices", () => {
  exampleTest("22 stock types: catalog parity, finite, block-split invariant, integrity", () => {
    expect(STOCK_TYPES).toHaveLength(22)
    for (const t of ["stock.multiband", "stock.deesser", "stock.transient"]) expect(STOCK_TYPES).toContain(t)
    const catalog = deviceCatalog()
    for (const t of STOCK_TYPES) {
      const spec = describeStock(t)!
      expect(spec.id).toBe(t)
      expect(catalog.find((d) => d.type === t)?.params).toEqual(spec.params.map((p) => p.name))
      const n = 9600
      const srcL = sine(220, 0.3, n), srcR = sine(330, 0.25, n, 11)
      const events: DeviceEvent[] | undefined = spec.kind === "instrument"
        ? [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 4800 }] : undefined
      const whole = createDevice(t, {}, SR)
      expect(whole.type).toBe(t)
      const wl = srcL.slice(), wr = srcR.slice()
      whole.process(wl, wr, events ? { events } : undefined)
      for (let i = 0; i < n; i++) { expect(Number.isFinite(wl[i]!)).toBe(true); expect(Number.isFinite(wr[i]!)).toBe(true) }
      const sig = integrity([wl, wr], SR)
      expect(sig.railWindows, `${t} rails`).toBe(0)
      expect(Math.max(...sig.dc.map(Math.abs)), `${t} dc`).toBeLessThanOrEqual(0.005)
      if (spec.kind === "effect") {
        for (const split of [1, 63, 1000, 4799]) {
          const d = createDevice(t, {}, SR)
          const l = srcL.slice(), r = srcR.slice()
          d.process(l.subarray(0, split), r.subarray(0, split))
          d.process(l.subarray(split), r.subarray(split))
          expect(maxDiff(wl, l), `${t} split ${split} L`).toBeLessThan(1e-6)
          expect(maxDiff(wr, r), `${t} split ${split} R`).toBeLessThan(1e-6)
        }
      }
    }
  })
})

describe("stock.reverb FDN v2", () => {
  const impulse = (params: Record<string, number | string>, secs: number) => {
    const n = Math.round(secs * SR)
    const l = new Float32Array(n); l[0] = 1
    return run("stock.reverb", { mix: 1, preDelayMs: 0, ...params }, l, l.slice())
  }
  exampleTest("clean exponential decay, T60 near decayS, no DC, no metallic spike", () => {
    for (const decayS of [0.8, 1.5, 3]) {
      const { l, r } = impulse({ decayS, dampingDb: 0 }, decayS * 3 + 1)
      const ir = impulseResponse([l, r], SR)!
      expect(ir.decayFitR2!).toBeGreaterThan(0.99)
      expect(ir.estimatedT60Seconds!).toBeGreaterThan(decayS * 0.85)
      expect(ir.estimatedT60Seconds!).toBeLessThan(decayS * 1.1)
      expect(ir.clarityC80Db).not.toBeNull()
      expect(ir.definitionD50!).toBeGreaterThan(0.05)
      expect(ir.definitionD50!).toBeLessThan(0.7)
      const sig = integrity([l, r], SR)
      expect(Math.max(...sig.dc.map(Math.abs))).toBeLessThan(0.001)
      expect(sig.railWindows).toBe(0)
      // monotone decay: 100 ms energy windows never grow once the field is dense
      const win = 4800
      let prev = Infinity
      for (let a = Math.round(0.15 * SR); a + win <= l.length; a += win) {
        let e = 0; for (let i = a; i < a + win; i++) e += l[i]! ** 2 + r[i]! ** 2
        expect(e).toBeLessThanOrEqual(prev * 1.02)
        prev = e
      }
      // no metallic ringing spike: late-tail crest factor stays noise-like
      let crest = 0
      for (let a = Math.round(0.25 * SR); a + 2400 <= Math.round(decayS * 0.8 * SR); a += 2400) {
        let pk = 0; for (let i = a; i < a + 2400; i++) pk = Math.max(pk, Math.abs(l[i]!))
        crest = Math.max(crest, pk / rmsOf(l, a, a + 2400))
      }
      expect(crest).toBeLessThan(5.5)
    }
  })
  exampleTest("damping shortens T60, roomSize delays the first reflections, defaults still build", () => {
    const dry = impulse({ decayS: 1.5, dampingDb: 0 }, 5)
    const dark = impulse({ decayS: 1.5, dampingDb: 18 }, 5)
    expect(impulseResponse([dark.l, dark.r], SR)!.estimatedT60Seconds!).toBeLessThan(impulseResponse([dry.l, dry.r], SR)!.estimatedT60Seconds!)
    const small = impulse({ roomSize: 0.5, erMix: 1 }, 2), big = impulse({ roomSize: 2, erMix: 1 }, 2)
    expect(impulseResponse([big.l, big.r], SR)!.centerTimeMs).toBeGreaterThan(impulseResponse([small.l, small.r], SR)!.centerTimeMs)
    const legacy = run("stock.reverb", { algorithm: "plate", preDelayMs: 20, decayS: 1.5, dampingDb: 6, lowCutHz: 200, width: 1, mix: 1 },
      sine(440, 0.3, 4800))
    expect(Number.isFinite(rmsOf(legacy.l))).toBe(true)
    expect(rmsOf(legacy.l)).toBeGreaterThan(0)
  })
  exampleTest("highCutHz: 20000 is bit-identical to default, 6000 darkens the onset, automation across 20000 is click-free", () => {
    const n = Math.round(0.6 * SR)
    const hfShare = (x: Float32Array): number => {
      // energy of the first difference approximates the share above ~6 kHz
      let hi = 0, all = 0
      for (let i = 1; i < Math.round(0.3 * SR); i++) { const d = x[i]! - x[i - 1]!; hi += d * d; all += x[i]! * x[i]! }
      return hi / Math.max(all, 1e-20)
    }
    for (const kernels of ["ts", "wasm"] as const) {
      const go = (extra: Record<string, number>) => {
        const dev = createDevice("stock.reverb", { mix: 1, preDelayMs: 0, algorithm: "plate", decayS: 3, dampingDb: 9, ...extra }, SR, { kernels })
        const l = new Float32Array(n); l[0] = 1
        const r = l.slice(); dev.process(l, r); dev.dispose?.()
        return l
      }
      const base = go({}), off = go({ highCutHz: 20000 }), dark = go({ highCutHz: 6000 })
      expect(maxDiff(base, off), kernels).toBe(0)
      expect(hfShare(dark), kernels).toBeLessThan(hfShare(base) * 0.5)
    }
    // Automating up to exactly 20000 and back must track a run that stops at 19999:
    // a filtered/raw switch or stale filter state would make the outputs jump apart.
    const automate = (top: number): Float32Array => {
      const dev = createDevice("stock.reverb", { mix: 1, preDelayMs: 0, decayS: 2, highCutHz: 6000 }, SR)
      const blk = 64, hz = [...Array(400)].map((_, b) => (b < 100 ? 6000 : b < 200 ? top : b < 300 ? top : 6000))
      const out = new Float32Array(hz.length * blk); let s = 12345
      hz.forEach((h, b) => {
        dev.params.highCutHz = h
        const l = new Float32Array(blk)
        for (let i = 0; i < blk; i++) { s = (s * 1664525 + 1013904223) >>> 0; l[i] = (s / 2 ** 32 - 0.5) * 0.5 }
        const r = l.slice(); dev.process(l, r); out.set(l, b * blk)
      })
      return out
    }
    const peakOf = (x: Float32Array): number => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    const toTop = automate(20000), toNear = automate(19999)
    expect(maxDiff(toTop, toNear)).toBeLessThan(peakOf(toNear) * 0.01)
  })
  exampleTest("deterministic with modulation on", () => {
    const a = impulse({ modDepthMs: 3, modRateHz: 2 }, 1), b = impulse({ modDepthMs: 3, modRateHz: 2 }, 1)
    expect(maxDiff(a.l, b.l)).toBe(0)
    expect(maxDiff(a.r, b.r)).toBe(0)
  })
})

describe("stock.multiband", () => {
  const unity = { band1Bypass: true, band2Bypass: true, band3Bypass: true, band4Bypass: true }
  exampleTest("LR4 split sums flat at unity (3 and 4 bands), incl. crossover frequencies", () => {
    for (const bands of ["3", "4"]) {
      for (const hz of [40, 150, 300, 1000, 2200, 5000, 9000, 16000]) {
        const n = 24000
        const { l } = run("stock.multiband", { bands, ...unity }, sine(hz, 0.4, n))
        const g = dB(amp(l, hz, 12000, n) / 0.4)
        expect(Math.abs(g), `${bands} bands @${hz}`).toBeLessThan(0.05)
      }
    }
    // ratio 1 with zero makeup is also unity (compressor engaged but inert)
    const { l } = run("stock.multiband", { bands: "4", band1Ratio: 1, band2Ratio: 1, band3Ratio: 1, band4Ratio: 1 }, sine(1000, 0.4, 24000))
    expect(Math.abs(dB(amp(l, 1000, 12000, 24000) / 0.4))).toBeLessThan(0.05)
  })
  exampleTest("bands compress independently", () => {
    const n = 48000
    const lo = sine(80, 0.5, n), hi = sine(8000, 0.1, n)
    const mixed = lo.map((v, i) => v + hi[i]!)
    const params = { ...unity, band1Bypass: false, band1ThresholdDb: -40, band1Ratio: 20, band1AttackMs: 1, band1ReleaseMs: 50 }
    const { l } = run("stock.multiband", params, mixed)
    expect(dB(amp(l, 8000, 24000, n) / 0.1)).toBeGreaterThan(-0.2)
    expect(dB(amp(l, 8000, 24000, n) / 0.1)).toBeLessThan(0.2)
    expect(dB(amp(l, 80, 24000, n) / 0.5)).toBeLessThan(-6)
    // mix=0 is the dry (phase-aligned) sum
    const dry = run("stock.multiband", { ...params, mix: 0 }, mixed).l
    expect(Math.abs(dB(amp(dry, 80, 24000, n) / 0.5))).toBeLessThan(0.05)
  })
})

describe("stock.deesser", () => {
  const n = 48000
  const burst = (): Float32Array => {
    const x = sine(300, 0.3, n), s = sine(7000, 0.4, n)
    for (let i = 24000; i < 33600; i++) x[i] += s[i]!
    return x
  }
  exampleTest("split mode attenuates 7 kHz sibilance but leaves 300 Hz untouched", () => {
    const src = burst()
    const { l } = run("stock.deesser", { mode: "split", freqHz: 7000, thresholdDb: -30, ratio: 8, maxReductionDb: 18, attackMs: 0.2, releaseMs: 20 }, src)
    const a = 26000, b = 33000
    const att = dB(amp(src, 7000, a, b)) - dB(amp(l, 7000, a, b))
    expect(att).toBeGreaterThan(6)
    expect(Math.abs(dB(amp(l, 300, a, b)) - dB(amp(src, 300, a, b)))).toBeLessThan(0.5)
    expect(Math.abs(dB(amp(l, 300, 2000, 20000)) - dB(amp(src, 300, 2000, 20000)))).toBeLessThan(0.05)
    // wide mode ducks the whole signal, so the fundamental dips too
    const w = run("stock.deesser", { mode: "wide", freqHz: 7000, thresholdDb: -30, ratio: 8, maxReductionDb: 18, attackMs: 0.2, releaseMs: 20 }, src).l
    expect(dB(amp(src, 300, a, b)) - dB(amp(w, 300, a, b))).toBeGreaterThan(3)
    // listen outputs just the detector band
    const ls = run("stock.deesser", { freqHz: 7000, listen: true }, src).l
    expect(amp(ls, 300, 2000, 20000)).toBeLessThan(0.02)
  })
})

describe("stock.transient", () => {
  // 4 ms full-scale onset followed by a decaying body.
  const hit = (): Float32Array => {
    const n = 24000, x = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const env = i < 192 ? 1 : 0.3 * Math.exp(-(i - 192) / (0.15 * SR))
      x[i] = env * Math.sin((2 * Math.PI * 200 * i) / SR)
    }
    return x
  }
  const ratio = (out: Float32Array, src: Float32Array, a: number, b: number): number => dB(rmsOf(out, a, b) / rmsOf(src, a, b))
  exampleTest("attackDb moves the onset, sustainDb moves the body", () => {
    const src = hit()
    const up = run("stock.transient", { attackDb: 9, sustainDb: 0 }, src).l
    expect(Math.abs(ratio(up, src, 96, 192) - 9)).toBeLessThan(2)
    expect(Math.abs(ratio(up, src, 6000, 18000))).toBeLessThan(1)
    const down = run("stock.transient", { attackDb: -9, sustainDb: 0 }, src).l
    expect(Math.abs(ratio(down, src, 96, 192) + 9)).toBeLessThan(2)
    const sus = run("stock.transient", { attackDb: 0, sustainDb: -6 }, src).l
    expect(Math.abs(ratio(sus, src, 6000, 18000) + 6)).toBeLessThan(1.5)
    expect(Math.abs(ratio(sus, src, 96, 192))).toBeLessThan(2)
    // output gain + parallel mix
    const out = run("stock.transient", { outputGainDb: 6 }, src).l
    expect(Math.abs(ratio(out, src, 6000, 18000) - 6)).toBeLessThan(0.1)
    expect(maxDiff(run("stock.transient", { attackDb: 12, sustainDb: -12, mix: 0 }, src).l, src)).toBeLessThan(1e-6)
  })
})

describe("stock.eq dynamic band", () => {
  const n = 24000
  const band = { band1Type: "bell", band1Hz: 2500, band1Q: 2, band1GainDb: 0, band1DynRangeDb: 12, band1DynThresholdDb: -40,
    band1DynAttackMs: 1, band1DynReleaseMs: 30 }
  exampleTest("declares a sidechain key input", () => {
    expect(describeStock("stock.eq")!.sidechain).toBe(true)
  })
  exampleTest("external key carves the band only when dynSidechain is on", () => {
    const quiet = sine(2500, 0.003, n) // -50 dBFS: below the -40 dB threshold on its own
    const key = sine(2500, 0.5, n)
    const sc = (k: Float32Array): [Float32Array, Float32Array] => [k, k]
    const base = amp(quiet, 2500, 12000, n)
    const keyed = run("stock.eq", { ...band, band1DynSidechain: true }, quiet, quiet.slice(), { sidechain: sc(key) }).l
    expect(dB(base) - dB(amp(keyed, 2500, 12000, n))).toBeGreaterThan(8)
    const silentKey = run("stock.eq", { ...band, band1DynSidechain: true }, quiet, quiet.slice(), { sidechain: sc(new Float32Array(n)) }).l
    expect(Math.abs(dB(amp(silentKey, 2500, 12000, n)) - dB(base))).toBeLessThan(0.3)
    const ignoringKey = run("stock.eq", { ...band, band1DynSidechain: false }, quiet, quiet.slice(), { sidechain: sc(key) }).l
    expect(Math.abs(dB(amp(ignoringKey, 2500, 12000, n)) - dB(base))).toBeLessThan(0.3)
    // self-detection (no key): a loud 2.5 kHz tone carves itself, other frequencies stay put
    const loud = sine(2500, 0.5, n), other = sine(300, 0.5, n)
    const self = run("stock.eq", band, loud).l
    expect(dB(amp(loud, 2500, 12000, n)) - dB(amp(self, 2500, 12000, n))).toBeGreaterThan(8)
    const far = run("stock.eq", band, other).l
    expect(Math.abs(dB(amp(far, 300, 12000, n)) - dB(amp(other, 300, 12000, n)))).toBeLessThan(0.3)
    // range 0 = static EQ, identical to a flat band
    expect(maxDiff(run("stock.eq", { ...band, band1DynRangeDb: 0 }, loud).l, run("stock.eq", { band1Type: "off" }, loud).l)).toBeLessThan(1e-5)
  })
  exampleTest("block-split invariant with dynamics active", () => {
    const src = sine(2500, 0.5, n), params = { ...band, band1GainDb: 3 }
    const whole = run("stock.eq", params, src).l
    const d = createDevice("stock.eq", params, SR)
    const l = src.slice(), r = src.slice()
    d.process(l.subarray(0, 777), r.subarray(0, 777)); d.process(l.subarray(777), r.subarray(777))
    expect(maxDiff(whole, l)).toBeLessThan(1e-6)
  })
})

describe("stock.saturation oversampling", () => {
  const N = 16384, M = 2063 // integer bin: f = 6044.2 Hz, the 5th harmonic folds to a different bin than the 3rd
  const f = (M * SR) / N
  /** Energy not on the fundamental, 3rd harmonic (legal below Nyquist) or DC = aliasing + noise. */
  const aliasEnergy = (x: Float32Array): number => {
    let total = 0, mean = 0
    for (const v of x) { total += v * v; mean += v }
    mean /= x.length
    total -= x.length * mean * mean
    const bin = (k: number): number => {
      let re = 0, im = 0
      for (let i = 0; i < N; i++) { const w = (2 * Math.PI * k * i) / N; re += x[i]! * Math.cos(w); im -= x[i]! * Math.sin(w) }
      return (2 * (re * re + im * im)) / N
    }
    return total - bin(M) - bin(3 * M)
  }
  const render = (params: Record<string, number | string>): Float32Array => {
    const src = sine(f, 0.8, 2 * N)
    const { l } = run("stock.saturation", { mode: "soft", driveDb: 18, toneHz: 20000, ...params }, src)
    return l.subarray(N)
  }
  exampleTest("4x reduces aliasing of a 6 kHz sine vs 1x", () => {
    const e1 = aliasEnergy(render({ oversample: 1 })), e2 = aliasEnergy(render({ oversample: 2 })), e4 = aliasEnergy(render({ oversample: 4 }))
    expect(e4).toBeLessThan(e1 * 0.1)
    expect(e2).toBeLessThan(e1)
    expect(e4).toBeLessThan(e2)
    console.log(`alias energy 1x=${e1.toExponential(3)} 2x=${e2.toExponential(3)} 4x=${e4.toExponential(3)} (4x is ${dB(Math.sqrt(e1 / e4)).toFixed(1)} dB lower)`)
  })
  exampleTest("latency is reported exactly and the FIR is linear-phase", () => {
    for (const os of [1, 2, 4]) {
      const imp = new Float32Array(512); imp[100] = 1e-3
      const { dev, l } = run("stock.saturation", { mode: "tape", driveDb: 0, toneHz: 20000, oversample: os }, imp)
      expect(dev.latency).toBe(satLatencyFrames(satOversample(os)))
      let pk = 0, at = 0
      for (let i = 0; i < l.length; i++) if (Math.abs(l[i]!) > pk) { pk = Math.abs(l[i]!); at = i }
      expect(at - 100).toBe(dev.latency)
      // symmetric around the peak (linear phase), away from the tone-tilt tail
      for (let k = 1; k <= 8 && os > 1; k++) expect(Math.abs(Math.abs(l[at - k]!) - Math.abs(l[at + k]!))).toBeLessThan(pk * 0.35)
    }
  })
  exampleTest("all curves finite; asymmetric tube drive passes integrity (no DC rail)", () => {
    const x = sine(110, 0.9, 48000)
    for (const mode of ["soft", "hard", "tape", "tube", "softClip", "hardClip"]) for (const oversample of [1, 2, 4]) {
      const { l, r } = run("stock.saturation", { mode, driveDb: 24, oversample }, x)
      const sig = integrity([l, r], SR)
      expect(sig.railWindows, `${mode} x${oversample}`).toBe(0)
      expect(Math.abs(sig.dc[0]!), `${mode} x${oversample} dc`).toBeLessThan(0.005)
      expect(l.every(Number.isFinite)).toBe(true)
    }
    // tube really is asymmetric: positive and negative peaks differ
    const { l } = run("stock.saturation", { mode: "tube", driveDb: 12 }, x)
    let hi = 0, lo = 0
    for (let i = 12000; i < l.length; i++) { hi = Math.max(hi, l[i]!); lo = Math.min(lo, l[i]!) }
    expect(Math.abs(hi + lo)).toBeGreaterThan(0.02)
  })
  exampleTest("legacy boolean oversample: true -> 2x, false -> 1x (validates and renders)", () => {
    expect(satOversample(true)).toBe(2)
    expect(satOversample(false)).toBe(1)
    for (const v of [1, 2, 4] as const) expect(satOversample(v)).toBe(v)
    const src = sine(440, 0.1, 4800)
    for (const [legacy, n] of [[true, 2], [false, 1]] as const) {
      const a = run("stock.saturation", { mode: "tape", driveDb: 6, oversample: legacy }, src)
      const b = run("stock.saturation", { mode: "tape", driveDb: 6, oversample: n }, src)
      expect(a.dev.latency).toBe(satLatencyFrames(n))
      expect(maxDiff(a.l, b.l)).toBe(0)
    }
    const score = { version: 1, bpm: 120, sections: [], patterns: [], tracks: [{ id: "t", name: "t", clips: [], output: "master" }],
      devices: [{ id: "s", type: "stock.saturation", params: { oversample: true } }], chains: [{ id: "c", owner: "t", order: ["s"] }] }
    expect(validateMix(score as never).filter((e) => /oversample/.test(e))).toEqual([])
  })
  exampleTest("mix stays time-aligned through oversampler latency; block-split invariant", () => {
    const src = sine(440, 0.1, 9600)
    const { dev, l } = run("stock.saturation", { mode: "tape", driveDb: -12, oversample: 4, mix: 0.5, toneHz: 20000 }, src)
    expect(dev.latency).toBe(36)
    const full = run("stock.saturation", { mode: "tape", driveDb: -12, oversample: 4, mix: 1, toneHz: 20000 }, src).l
    // dry path is delayed by exactly the latency: mix=0.5 equals the mean of delayed dry and wet
    for (let i = 400; i < 9000; i += 97) expect(Math.abs(l[i]! - 0.5 * (src[i - 36]! + full[i]!))).toBeLessThan(1e-5)
    const d = createDevice("stock.saturation", { oversample: 4, mix: 0.7 }, SR)
    const a = src.slice(), b = src.slice(), w = run("stock.saturation", { oversample: 4, mix: 0.7 }, src).l
    d.process(a.subarray(0, 1234), b.subarray(0, 1234)); d.process(a.subarray(1234), b.subarray(1234))
    expect(maxDiff(w, a)).toBeLessThan(1e-6)
  })
})
