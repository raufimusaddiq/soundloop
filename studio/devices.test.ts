import { describe, expect, test } from "bun:test"
import { createDevice, divisionFrames } from "./devices.ts"
import { describe as stock } from "./mixer.ts"
import { tapMetrics } from "./perception.ts"

const SR = 48000
const IDS = ["stock.gain", "stock.eq", "stock.compressor", "stock.delay", "stock.reverb", "stock.saturation", "stock.limiter", "stock.synth", "stock.drum", "stock.sampler", "stock.gate", "stock.chorus", "stock.tape", "stock.bitcrusher"]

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
    expect(() => createDevice("stock.magic", {}, SR)).toThrow(/unknown device type/)
    expect(() => createDevice("stock.gain", {}, 0)).toThrow(/invalid sample rate/)
  })
})
const linDb = (x: number): number => 20 * Math.log10(Math.max(Math.abs(x), 1e-12))
const dbLin = (d: number): number => 10 ** (d / 20)
const peakOf = (x: Float32Array): number => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
const corrOf = (a: Float32Array, b: Float32Array): number => {
  let ab = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { ab += a[i]! * b[i]!; aa += a[i]! * a[i]!; bb += b[i]! * b[i]! }
  return ab / Math.sqrt(aa * bb + 1e-30)
}
const noiseSource = (n: number, seed0 = 123): Float32Array => {
  let seed = seed0
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    out[i] = seed / 2147483648 - 1
  }
  return out
}

test("compressor soft knee reduces gain, never boosts, and is continuous at knee edges", () => {
  const grAt = (over: number): number => {
    const d = createDevice("stock.compressor",
      { thresholdDbfs: -18, ratio: 4, kneeDb: 12, attackMs: 0, releaseMs: 1, makeupDb: 0 }, SR)
    const amp = dbLin(-18 + over)
    const l = new Float32Array(8).fill(amp); const r = new Float32Array(8).fill(amp)
    d.process(l, r)
    return d.telemetry().gainReductionDb as number
  }
  for (const over of [-20, -7, -6, -5, -3, -2, 0, 3, 6, 8, 16])
    expect(grAt(over)).toBeGreaterThanOrEqual(-1e-12)
  expect(grAt(-6.001)).toBeLessThan(1e-6)
  expect(Math.abs(grAt(-6.000001) - grAt(-6.0001))).toBeLessThan(1e-6)
  expect(Math.abs(grAt(6.000001) - grAt(5.999999))).toBeLessThan(1e-5)
  expect(grAt(-2)).toBeCloseTo(0.5, 6) // inside knee: (1-1/4)*(4^2)/(2*12)
  const d = createDevice("stock.compressor",
    { thresholdDbfs: -18, ratio: 4, kneeDb: 12, attackMs: 0, releaseMs: 1, makeupDb: 0 }, SR)
  const l = new Float32Array(8).fill(dbLin(-20)); const r = new Float32Array(8).fill(dbLin(-20))
  d.process(l, r)
  expect(l[7]!).toBeLessThanOrEqual(dbLin(-20) + 1e-9)
  expect(linDb(l[7]!)).toBeCloseTo(-20.5, 3)
})

const tp4Peak = (x: Float32Array): number => {
  const H = 8
  const phases = [0.25, 0.5, 0.75]
  const kernels = phases.map((p) => {
    const k = new Float64Array(2 * H)
    for (let idx = 0; idx < 2 * H; idx++) {
      const off = idx - H + 1
      const u = p - off
      const sinc = Math.abs(u) < 1e-9 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u)
      k[idx] = Math.abs(u) < H ? sinc * (0.5 + 0.5 * Math.cos(Math.PI * u / H)) : 0
    }
    return k
  })
  const at = (i: number): number => (i < 0 || i >= x.length ? 0 : x[i]!)
  let pk = 0
  for (let i = 0; i < x.length; i++) {
    pk = Math.max(pk, Math.abs(at(i)))
    for (const k of kernels) {
      let sum = 0
      for (let off = -H + 1; off <= H; off++) sum += at(i + off) * k[off + H - 1]!
      pk = Math.max(pk, Math.abs(sum))
    }
  }
  return pk
}

test("limiter holds sample and 4x true-peak ceiling for lookahead 0,1,4,10 ms", () => {
  for (const look of [0, 1, 4, 10]) {
    const d = createDevice("stock.limiter",
      { ceilingDbtp: -1, lookaheadMs: look, releaseMs: 50 }, SR)
    expect(d.latency).toBe(Math.round((look * SR) / 1000))
    const n = 4800
    const input = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const env = i >= 600 && i < 1800 ? 1 : 0.05
      input[i] = env * Math.sin((2 * Math.PI * 997 * i) / SR)
      if (i === 2400) input[i] = 1.8 // transient
      if (i === 3000) input[i] = -1.6
    }
    const out = new Float32Array(n)
    for (let off = 0; off < n; off += 128) {
      const len = Math.min(128, n - off)
      const l = input.slice(off, off + len); const r = input.slice(off, off + len)
      d.process(l, r)
      out.set(l, off)
    }
    expect(linDb(peakOf(out))).toBeLessThanOrEqual(-1 + 0.05)
    // lookaheadMs 0 is documented as a causal sample-peak limiter only.
    if (look === 0) continue
    expect(linDb(tp4Peak(out))).toBeLessThanOrEqual(-1 + 0.05)
    expect(tapMetrics([out, out], SR).truePeakDbtp.value!).toBeLessThanOrEqual(-1 + 0.05)
  }
})

// Reviewer repro/failure: the old limiter used a different 33-tap Hann kernel
// against perception's 48-tap Kaiser meter, so gated near-Nyquist sine with
// drive overshot by ~0.4 dBTP at lookahead >= 1 ms. This sweep failed before
// the shared-interpolator lookahead fix.
test("F7 limiter true-peak ceiling holds across near-Nyquist sweep and block boundaries", () => {
  const BLOCK = 256
  const CEIL = -1
  const render = (sig: Float32Array, look: number, drive: number, block = BLOCK): Float32Array => {
    const d = createDevice("stock.limiter",
      { ceilingDbtp: CEIL, lookaheadMs: look, inputGainDb: drive, releaseMs: 100 }, SR)
    const out = new Float32Array(sig.length)
    for (let off = 0; off < sig.length; off += block) {
      const len = Math.min(block, sig.length - off)
      const l = sig.slice(off, off + len); const r = l.slice()
      d.process(l, r)
      out.set(l, off)
    }
    return out
  }
  const gated = (freq: number, phase: number, amp: number, period: number, onset: number, n: number): Float32Array => {
    const out = new Float32Array(n)
    const onLen = Math.max(32, Math.round(period * 0.5))
    for (let i = onset; i < n; i++) {
      const t = i - onset
      if (t % period < onLen) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR + phase)
    }
    return out
  }
  const tp = (out: Float32Array): number => tapMetrics([out, out], SR).truePeakDbtp.value ?? -Infinity
  const freqs = [15000, 20000, 22000, 23900]
  const phases = [0, 0.3, 0.7, 1.3]
  const drives = [0, 6, 12]
  const periods = [96, 512]
  const onsets = [0, 64, 127, 200]
  for (const look of [1, 4, 10]) {
    for (const freq of freqs) for (const phase of phases) for (const drive of drives)
      for (const period of periods) for (const onset of onsets) {
        const out = render(gated(freq, phase, 0.9, period, onset, 1536), look, drive)
        expect(tp(out), `look=${look} f=${freq} ph=${phase} dr=${drive} per=${period} on=${onset}`)
          .toBeLessThanOrEqual(CEIL + 0.05)
      }
  }
  // Impulses, noise bursts and multiple block sizes (block boundaries immune).
  for (const look of [1, 4, 10]) for (const block of [128, 256, 512]) {
    const imp = new Float32Array(2048)
    imp[127] = 1.5; imp[128] = -1.2; imp[701] = 1.8
    expect(tp(render(imp, look, 6, block))).toBeLessThanOrEqual(CEIL + 0.05)
    let seed = 123; const noise = new Float32Array(2048)
    for (let i = 0; i < noise.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      noise[i] = (i % 777 < 400 ? 0.9 : 0) * (seed / 2147483648 - 1)
    }
    expect(tp(render(noise, look, 6, block))).toBeLessThanOrEqual(CEIL + 0.05)
  }
  // Hot 0 ms onset documents the sample-peak-only mode (no true-peak guarantee).
  const hot = gated(22000, 0.3, 1, 512, 0, 1024)
  const zero = render(hot, 0, 6)
  expect(linDb(peakOf(zero))).toBeLessThanOrEqual(CEIL + 0.05)
})

test("F7 limiter is deterministic and reports latency for every lookahead", () => {
  const sig = new Float32Array(2400)
  for (let i = 0; i < sig.length; i++) if (i % 300 < 150) sig[i] = 0.9 * Math.sin((2 * Math.PI * 20000 * i) / SR)
  for (const look of [0, 1, 4, 10]) {
    const d1 = createDevice("stock.limiter", { lookaheadMs: look, inputGainDb: 6 }, SR)
    const d2 = createDevice("stock.limiter", { lookaheadMs: look, inputGainDb: 6 }, SR)
    expect(d1.latency).toBe(Math.round((look * SR) / 1000))
    const a = sig.slice(); const ar = sig.slice(); const b = sig.slice(); const br = sig.slice()
    d1.process(a, ar); d2.process(b, br)
    expect(Array.from(a)).toEqual(Array.from(b))
    expect(Array.from(ar)).toEqual(Array.from(br))
  }
})

test("F8 limiter and gate report positive gainReductionDb on driven fixtures", () => {
  const d = createDevice("stock.limiter",
    { ceilingDbtp: -1, lookaheadMs: 4, inputGainDb: 6, releaseMs: 50 }, SR)
  const n = 2400
  const l = new Float32Array(n); const r = new Float32Array(n)
  for (let i = 0; i < n; i++) l[i] = 0.9 * Math.sin((2 * Math.PI * 1000 * i) / SR)
  r.set(l)
  for (let off = 0; off < n; off += 256) {
    const len = Math.min(256, n - off)
    d.process(l.subarray(off, off + len), r.subarray(off, off + len))
  }
  const tel = d.telemetry()
  expect(tel.gainReductionDb).toBeGreaterThan(3)
  expect(tel.gainReductionDb).toBeLessThan(12)
  expect(tel.peakGainReductionDb).toBeGreaterThanOrEqual(tel.gainReductionDb)
  const quiet = createDevice("stock.limiter", { ceilingDbtp: -1, lookaheadMs: 4 }, SR)
  const ql = new Float32Array(64).fill(0.05); const qr = ql.slice()
  quiet.process(ql, qr)
  expect(quiet.telemetry().gainReductionDb).toBe(0)

  const gate = createDevice("stock.gate",
    { thresholdDbfs: -20, attackMs: 0.1, holdMs: 5, releaseMs: 1, rangeDb: -60 }, SR)
  const al = new Float32Array(100).fill(0.5); const ar = new Float32Array(100).fill(0.5)
  const key = new Float32Array(100)
  gate.process(al, ar, { sidechain: [key, key] })
  const gt = gate.telemetry()
  expect(gt.gainReductionDb).toBeGreaterThan(50)
  expect(gt.gainReductionDb).toBeLessThanOrEqual(100)
  expect(gt.peakGainReductionDb).toBeGreaterThanOrEqual(gt.gainReductionDb)
})

test("drum body decay is independent of noiseDecayMs; new modes and tone work", () => {
  const renderDrum = (params: Record<string, number | string | boolean>, n = 12000, velocity = 127): Float32Array => {
    const d = createDevice("stock.drum", params, SR)
    const l = new Float32Array(n); const r = new Float32Array(n)
    d.process(l, r, { events: [{ offset: 0, pitch: 36, velocity, durationFrames: 100 }] })
    return l
  }
  const common = { pitchHz: 60, pitchDecayMs: 40, noise: 0, bodyDecayMs: 200 }
  const a = renderDrum({ ...common, noiseDecayMs: 20 })
  const b = renderDrum({ ...common, noiseDecayMs: 500 })
  for (const i of [0, 100, 1000, 4800, 9600]) expect(a[i]).toBeCloseTo(b[i]!, 5)
  expect(Math.abs(a[9600]!)).toBeGreaterThan(1e-3) // 200 ms body still audible
  const short = renderDrum({ ...common, bodyDecayMs: 40, noiseDecayMs: 20 })
  expect(Math.abs(short[4800]!)).toBeLessThan(Math.abs(a[4800]!))
  expect(createDevice("stock.drum", { pitchHz: 12000 }, SR).params.pitchHz).toBe(12000)
  const kick = renderDrum({ noise: 0.5 })
  for (const mode of ["snare", "clap", "hat", "tom"]) {
    const other = renderDrum({ noise: 0.5, mode })
    expect(peakOf(other)).toBeGreaterThan(0)
    let diff = 0
    for (let i = 0; i < 2048; i++) diff += Math.abs(other[i]! - kick[i]!)
    expect(diff).toBeGreaterThan(1e-3)
  }
  const untuned = renderDrum({ noise: 1, bodyDecayMs: 1, pitchDecayMs: 1, noiseDecayMs: 100 })
  const tuned = renderDrum({ noise: 1, bodyDecayMs: 1, pitchDecayMs: 1, noiseDecayMs: 100, toneHz: 1200 })
  let toneDiff = 0
  for (let i = 0; i < 2048; i++) toneDiff += Math.abs(tuned[i]! - untuned[i]!)
  expect(toneDiff).toBeGreaterThan(1e-3)
  const vp = renderDrum({ noise: 0.2, velPitch: 12 }, 12000, 64)
  const base = renderDrum({ noise: 0.2 }, 12000, 64)
  let vpDiff = 0
  for (let i = 0; i < 2048; i++) vpDiff += Math.abs(vp[i]! - base[i]!)
  expect(vpDiff).toBeGreaterThan(1e-3)
})

test("gain stereo width: 1 identity, 0 mono, 2 doubles the side", () => {
  const inL = new Float32Array([1, 0.5, -0.25, 0.2])
  const inR = new Float32Array([0, 0.5, 0.75, -0.6])
  const run = (width: number): [Float32Array, Float32Array] => {
    const d = createDevice("stock.gain", { width }, SR)
    const l = inL.slice(); const r = inR.slice()
    d.process(l, r)
    return [l, r]
  }
  const [l1, r1] = run(1)
  expect(Array.from(l1)).toEqual(Array.from(inL))
  expect(Array.from(r1)).toEqual(Array.from(inR))
  const [l0, r0] = run(0)
  for (let i = 0; i < inL.length; i++) {
    const m = (inL[i]! + inR[i]!) / 2
    expect(l0[i]).toBeCloseTo(m, 6)
    expect(r0[i]).toBeCloseTo(m, 6)
  }
  const [l2, r2] = run(2)
  for (let i = 0; i < inL.length; i++) {
    const m = (inL[i]! + inR[i]!) / 2
    const side = ((inL[i]! - inR[i]!) / 2) * 2
    expect(l2[i]).toBeCloseTo(m + side, 6)
    expect(r2[i]).toBeCloseTo(m - side, 6)
  }
})

test("reverb normalizes wet energy, keeps stereo correlation, and applies width live", () => {
  const n = Math.round(0.6 * SR)
  const burst = Math.round(0.1 * SR)
  const dry = new Float32Array(n)
  dry.set(noiseSource(burst))
  const l = dry.slice(); const r = dry.slice()
  const d = createDevice("stock.reverb", { decayS: 2, mix: 1, width: 1, preDelayMs: 20 }, SR)
  for (let off = 0; off < n; off += 256) {
    const len = Math.min(256, n - off)
    const a = l.slice(off, off + len); const b = r.slice(off, off + len)
    d.process(a, b)
    l.set(a, off); r.set(b, off)
  }
  const dryE = dry.reduce((s, x) => s + x * x, 0)
  const wetE = (l.reduce((s, x) => s + x * x, 0) + r.reduce((s, x) => s + x * x, 0)) / 2
  expect(Math.abs(10 * Math.log10(wetE / dryE))).toBeLessThan(3)
  const c = corrOf(l, r)
  expect(c).toBeGreaterThan(0.2)
  expect(c).toBeLessThan(0.8)

  const mono = createDevice("stock.reverb", { decayS: 0.5, mix: 1, width: 0, preDelayMs: 0 }, SR)
  const ml = new Float32Array(4800); const mr = new Float32Array(4800)
  ml.set(noiseSource(4800, 7)); mr.set(ml)
  mono.process(ml, mr)
  for (let i = 0; i < ml.length; i++) expect(ml[i]).toBeCloseTo(mr[i]!, 6)

  const live = createDevice("stock.reverb", { decayS: 0.5, mix: 1, width: 1, preDelayMs: 0 }, SR)
  const src = noiseSource(4096, 9)
  const firstL = src.slice(0, 2048); const firstR = src.slice(0, 2048)
  live.process(firstL, firstR)
  expect(corrOf(firstL, firstR)).toBeLessThan(0.999)
  live.setParam("width", 0)
  const secondL = src.slice(2048); const secondR = src.slice(2048)
  live.process(secondL, secondR)
  for (let i = 0; i < secondL.length; i++) expect(secondL[i]).toBeCloseTo(secondR[i]!, 5)

  const renderTail = (params: Record<string, number | string | boolean>): Float32Array => {
    const rv = createDevice("stock.reverb", { decayS: 0.5, mix: 1, width: 1, preDelayMs: 0, ...params }, SR)
    const a = noiseSource(8000, 11); const b = a.slice()
    rv.process(a, b)
    return a
  }
  const bright = renderTail({ dampingDb: 0 })
  const dark = renderTail({ dampingDb: 24 })
  const hf = (x: Float32Array): number => { let e = 0; for (let i = 1; i < x.length; i++) e += (x[i]! - x[i - 1]!) ** 2; return e }
  expect(hf(dark)).toBeLessThan(hf(bright))
  const lowEnd = renderTail({ lowCutHz: 20 })
  const cutLow = renderTail({ lowCutHz: 1000 })
  const lowE = (x: Float32Array): number => { let lp = 0; let e = 0; const k = 1 - Math.exp(-2 * Math.PI * 100 / SR); for (const v of x) { lp += k * (v - lp); e += lp * lp } return e }
  expect(lowE(cutLow)).toBeLessThan(lowE(lowEnd))
})

test("synth PolyBLEP suppresses saw and square aliasing", () => {
  const N = 4096
  const f0 = (600 * SR) / N
  const pitch = 69 + 12 * Math.log2(f0 / 440)
  const magAt = (x: Float32Array, f: number): number => {
    let re = 0; let im = 0
    for (let i = 0; i < x.length; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (x.length - 1))
      const a = (2 * Math.PI * f * i) / SR
      re += x[i]! * w * Math.cos(a); im -= x[i]! * w * Math.sin(a)
    }
    return (2 * Math.hypot(re, im)) / x.length
  }
  for (const waveform of ["saw", "square"]) {
    const d = createDevice("stock.synth",
      { waveform, cutoffHz: 20000, resonance: 0, attackS: 0, decayS: 0, sustain: 1, releaseS: 0 }, SR)
    const l = new Float32Array(N); const r = new Float32Array(N)
    d.process(l, r, { events: [{ offset: 0, pitch, velocity: 127, durationFrames: N }] })
    const fund = magAt(l, f0)
    const alias = magAt(l, SR - 7 * f0)
    expect(fund).toBeGreaterThan(0.1)
    expect(alias / fund).toBeLessThan(0.01)
  }
})

test("synth timbre controls change the sound and keep defaults stable", () => {
  const render = (params: Record<string, number | string | boolean>, velocity = 100, n = 2048) => {
    const d = createDevice("stock.synth", params, SR)
    const l = new Float32Array(n); const r = new Float32Array(n)
    d.process(l, r, { events: [{ offset: 0, pitch: 57, velocity, durationFrames: n }], bpm: 120 })
    return [l, r, d] as const
  }
  const [defL, defR] = render({})
  expect(peakOf(defL)).toBeGreaterThan(0.05)
  expect(Array.from(defL)).toEqual(Array.from(defR))
  const diff = (a: Float32Array, b: Float32Array): number => {
    let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!); return s
  }
  const variants: Record<string, number | string | boolean>[] = [
    { osc2Wave: "saw", osc2Level: 0.5, osc2DetuneCents: 7 },
    { unisonVoices: 3, unisonDetuneCents: 20, unisonSpread: 0.8 },
    { subLevel: 0.5 }, { noiseLevel: 0.2 },
    { waveform: "pulse", pulseWidth: 0.25 },
    { filterMode: "hp", cutoffHz: 1200 },
    { filterMode: "bp", cutoffHz: 1200 },
    { filterEnvAmount: 4000, filterDecayS: 0.05 },
    { lfoDest: "pitch", lfoRate: 8, lfoAmount: 600 },
    { lfoDest: "cutoff", lfoRate: 8, lfoAmount: 1200 },
    { lfoDest: "amp", lfoRate: 8, lfoAmount: 1200 },
    { waveform: "pulse", lfoDest: "pulseWidth", lfoRate: 8, lfoAmount: 1200 },
    { lfoDest: "amp", lfoShape: "tri", lfoRate: 8, lfoAmount: 600 },
    { lfoDest: "amp", lfoShape: "square", lfoRate: 20, lfoAmount: 600 },
    { lfoDest: "amp", lfoShape: "sine", lfoRate: "1/8", lfoAmount: 600 },
    { lfoDest: "amp", lfoShape: "s&h", lfoRate: 8, lfoAmount: 600 },
    { velCutoff: 2400 },
    { pitchEnvAmount: -24, pitchEnvDecayMs: 80 },
  ]
  for (const params of variants) {
    const [l, r] = render(params)
    expect(Number.isFinite(peakOf(l)) && Number.isFinite(peakOf(r))).toBe(true)
    expect(diff(l, defL)).toBeGreaterThan(1e-4)
  }
  const [panL, panR] = render({ unisonVoices: 3, unisonDetuneCents: 20, unisonSpread: 0.8 })
  expect(diff(panL, panR)).toBeGreaterThan(1e-3)
})

test("sampler reproduces source level at root and supports pitch/trim/loop/reverse/gain/velocity", () => {
  const srcL = new Float32Array(4800); const srcR = new Float32Array(4800)
  for (let i = 0; i < srcL.length; i++) {
    srcL[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR)
    srcR[i] = 0.25 * Math.sin((2 * Math.PI * 330 * i) / SR)
  }
  const render = (params: Record<string, number | string | boolean>, n = 1000, pitch = 60, velocity = 127) => {
    const d = createDevice("stock.sampler", params, SR)
    const l = new Float32Array(n); const r = new Float32Array(n)
    d.process(l, r, {
      events: [{ offset: 0, pitch, velocity, durationFrames: n }], sample: [srcL, srcR],
    })
    return [l, r] as const
  }
  const [dl, dr] = render({})
  for (let i = 0; i < 500; i++) {
    expect(dl[i]).toBeCloseTo(srcL[i]!, 6)
    expect(dr[i]).toBeCloseTo(srcR[i]!, 6)
  }
  expect(linDb(peakOf(dl))).toBeCloseTo(linDb(peakOf(srcL)), 4)
  const [rl] = render({ rootPitch: 72 }, 500, 72)
  for (let i = 0; i < 300; i++) expect(rl[i]).toBeCloseTo(srcL[i]!, 5)
  const [gl] = render({ gainDb: -6 })
  expect(peakOf(gl)).toBeCloseTo(0.5 * dbLin(-6), 4)
  const [vl] = render({ velocityCurve: 2 }, 500, 60, 64)
  expect(peakOf(vl)).toBeCloseTo(0.5 * (64 / 127) ** 2, 3)
  const [sl] = render({ startMs: 10, endMs: 30 }, 1200, 60, 127)
  expect(sl[0]).toBeCloseTo(srcL[480]!, 5)
  expect(sl[900]).toBeCloseTo(srcL[1380]!, 5)
  expect(Math.abs(sl[1100]!)).toBeLessThan(1e-6)
  const [lp] = render({ startMs: 10, endMs: 30, loop: true, loopStartMs: 10 }, 2000, 60, 127)
  expect(lp[960]).toBeCloseTo(srcL[480]!, 4)
  expect(lp[1920]).toBeCloseTo(srcL[480]!, 4)
  const [rv] = render({ reverse: true }, 10, 60, 127)
  expect(rv[0]).toBeCloseTo(srcL[4799]!, 4)
  expect(rv[1]).toBeCloseTo(srcL[4798]!, 4)
})

// Reviewer repro F20: 96-frame ramp, startMs 0, loopStartMs 1 (=48 frames at
// 48 kHz) used to start at sample 48 and skip the attack. Failed before fix.
test("F20 sampler loop plays startMs attack once before wrapping to loopStart (forward)", () => {
  const sample = new Float32Array(96)
  for (let i = 0; i < sample.length; i++) sample[i] = (i + 1) / 96
  const d = createDevice("stock.sampler",
    { startMs: 0, loop: true, loopStartMs: 1, attackMs: 0 }, SR)
  const n = 96 + 48 + 5
  const l = new Float32Array(n); const r = new Float32Array(n)
  d.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 127, durationFrames: 1000 }], sample: [sample, sample] })
  for (let i = 0; i < 96; i++) expect(l[i]).toBeCloseTo(sample[i]!, 4)
  expect(l[96]).toBeCloseTo(sample[48]!, 4)
  expect(l[143]).toBeCloseTo(sample[95]!, 4)
  expect(l[144]).toBeCloseTo(sample[48]!, 4)
})

test("F20 sampler loop with non-zero startMs plays pre-loop region once then wraps", () => {
  const sample = new Float32Array(960)
  for (let i = 0; i < sample.length; i++) sample[i] = (i + 1) / 960
  const d = createDevice("stock.sampler",
    { startMs: 5, endMs: 20, loop: true, loopStartMs: 10, attackMs: 0 }, SR)
  const n = 720 + 480 + 5
  const l = new Float32Array(n); const r = new Float32Array(n)
  d.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 127, durationFrames: 3000 }], sample: [sample, sample] })
  expect(l[0]).toBeCloseTo(sample[240]!, 4) // startMs 5 = 240 frames, not loopStart 480
  expect(l[239]).toBeCloseTo(sample[479]!, 4)
  expect(l[240]).toBeCloseTo(sample[480]!, 4)
  expect(l[719]).toBeCloseTo(sample[959]!, 4)
  expect(l[720]).toBeCloseTo(sample[480]!, 4) // wrap at endMs back to loopStartMs
  expect(l[1199]).toBeCloseTo(sample[959]!, 4)
  expect(l[1200]).toBeCloseTo(sample[480]!, 4)
})

test("F20 sampler reverse loop plays end..start once then loops backwards", () => {
  const sample = new Float32Array(96)
  for (let i = 0; i < sample.length; i++) sample[i] = (i + 1) / 96
  const d = createDevice("stock.sampler",
    { reverse: true, loop: true, loopStartMs: 1, attackMs: 0 }, SR)
  const n = 96 + 48 + 5
  const l = new Float32Array(n); const r = new Float32Array(n)
  d.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 127, durationFrames: 1000 }], sample: [sample, sample] })
  for (let i = 0; i < 96; i++) expect(l[i]).toBeCloseTo(sample[95 - i]!, 4)
  expect(l[96]).toBeCloseTo(sample[95]!, 4)
  expect(l[143]).toBeCloseTo(sample[48]!, 4)
  expect(l[144]).toBeCloseTo(sample[95]!, 4)
})

test("F20 sampler reverse loop with non-zero startMs includes start region once", () => {
  const sample = new Float32Array(960)
  for (let i = 0; i < sample.length; i++) sample[i] = (i + 1) / 960
  const d = createDevice("stock.sampler",
    { startMs: 5, endMs: 20, reverse: true, loop: true, loopStartMs: 10, attackMs: 0 }, SR)
  const n = 720 + 480 + 5
  const l = new Float32Array(n); const r = new Float32Array(n)
  d.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 127, durationFrames: 3000 }], sample: [sample, sample] })
  expect(l[0]).toBeCloseTo(sample[959]!, 4)
  expect(l[719]).toBeCloseTo(sample[240]!, 4) // reaches startMs once
  expect(l[720]).toBeCloseTo(sample[959]!, 4)
  expect(l[1199]).toBeCloseTo(sample[480]!, 4)
  expect(l[1200]).toBeCloseTo(sample[959]!, 4)
})

test("stock.gate opens on key/threshold with hold and release", () => {
  const d = createDevice("stock.gate",
    { thresholdDbfs: -20, attackMs: 0.1, holdMs: 5, releaseMs: 1, rangeDb: -60 }, SR)
  const n = 2000
  const l = new Float32Array(n).fill(0.5); const r = new Float32Array(n).fill(0.5)
  const key = new Float32Array(n)
  for (let i = 200; i < 700; i++) key[i] = 0.5
  d.process(l, r, { sidechain: [key, key] })
  const maxSlice = (a: Float32Array, from: number, to: number): number =>
    a.slice(from, to).reduce((m, v) => Math.max(m, Math.abs(v)), 0)
  expect(maxSlice(l, 0, 100)).toBeLessThan(0.01)
  expect(maxSlice(l, 300, 600)).toBeGreaterThan(0.4)
  expect(maxSlice(l, 1500, 2000)).toBeLessThan(0.01)
  const open = createDevice("stock.gate", { thresholdDbfs: -20, attackMs: 0, releaseMs: 1, rangeDb: -60 }, SR)
  const ol = new Float32Array(100).fill(0.5); const or = new Float32Array(100).fill(0.5)
  open.process(ol, or)
  expect(ol[50]).toBeCloseTo(0.5, 2)
})

test("stock.chorus has mix, stereo, voices, rate/depth and deterministic output", () => {
  const n = 3000
  const src = new Float32Array(n)
  for (let i = 0; i < n; i++) src[i] = 0.4 * Math.sin((2 * Math.PI * 330 * i) / SR)
  const render = (params: Record<string, number | string | boolean>): [Float32Array, Float32Array] => {
    const d = createDevice("stock.chorus", params, SR)
    const l = src.slice(); const r = src.slice()
    d.process(l, r)
    return [l, r]
  }
  const [dryL, dryR] = render({ mix: 0 })
  expect(Array.from(dryL)).toEqual(Array.from(src))
  expect(Array.from(dryR)).toEqual(Array.from(src))
  const [stL, stR] = render({ mix: 1, stereo: true, voices: 3, depthMs: 4 })
  const [moL, moR] = render({ mix: 1, stereo: false, voices: 3, depthMs: 4 })
  let width = 0; let mono = 0; let nonZero = 0
  for (let i = 0; i < n; i++) { width += Math.abs(stL[i]! - stR[i]!); mono += Math.abs(moL[i]! - moR[i]!); nonZero += Math.abs(stL[i]!) }
  expect(width).toBeGreaterThan(1e-2)
  expect(mono).toBeLessThan(1e-8)
  expect(nonZero).toBeGreaterThan(1)
  const [a] = render({ mix: 1, rateHz: 1, depthMs: 3, voices: 2 })
  const [b] = render({ mix: 1, rateHz: 1, depthMs: 3, voices: 2 })
  expect(Array.from(a)).toEqual(Array.from(b))
  const [deeper] = render({ mix: 1, rateHz: 1, depthMs: 8, voices: 2 })
  let dd = 0; for (let i = 0; i < n; i++) dd += Math.abs(a[i]! - deeper[i]!)
  expect(dd).toBeGreaterThan(1e-3)
})

test("stock.tape saturates, modulates and adds deterministic hiss", () => {
  const n = 2400
  const src = new Float32Array(n)
  for (let i = 0; i < n; i++) src[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / SR)
  const render = (params: Record<string, number | string | boolean>, input = src) => {
    const d = createDevice("stock.tape", params, SR)
    const l = input.slice(); const r = input.slice()
    d.process(l, r)
    return [l, r] as const
  }
  const [clean] = render({})
  const [driven] = render({ driveDb: 18 })
  const diff = (a: Float32Array, b: Float32Array): number => {
    let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!); return s
  }
  expect(diff(clean, driven)).toBeGreaterThan(1e-2)
  const [wow] = render({ wowDepthMs: 3, wowRateHz: 2 })
  expect(diff(clean, wow)).toBeGreaterThan(1e-2)
  const [flut] = render({ flutterDepthMs: 1, flutterRateHz: 8 })
  expect(diff(clean, flut)).toBeGreaterThan(1e-3)
  const [tone] = render({ toneHz: 1000 })
  expect(diff(clean, tone)).toBeGreaterThan(1e-2)
  const zeros = new Float32Array(128)
  const [h1] = render({ hissLevel: 0.05 }, zeros)
  const [h2] = render({ hissLevel: 0.05 }, zeros)
  expect(Array.from(h1)).toEqual(Array.from(h2))
  expect(peakOf(h1)).toBeGreaterThan(1e-3)
  const [none] = render({ hissLevel: 0 }, zeros)
  expect(peakOf(none)).toBe(0)
})

test("stock.bitcrusher quantizes, downsamples and mixes", () => {
  const n = 64
  const src = noiseSource(n, 42)
  const run = (params: Record<string, number | string | boolean>): Float32Array => {
    const d = createDevice("stock.bitcrusher", params, SR)
    const l = src.slice(); const r = src.slice()
    d.process(l, r)
    return l
  }
  const mixed0 = run({ mix: 0 })
  expect(Array.from(mixed0)).toEqual(Array.from(src))
  const q = run({ bits: 4, downsample: 1, mix: 1 })
  for (const v of q) expect(Math.abs(v * 8 - Math.round(v * 8))).toBeLessThan(1e-5)
  const ds = run({ bits: 16, downsample: 4, mix: 1 })
  for (let i = 0; i < n; i++) expect(ds[i]).toBe(ds[i - (i % 4)]!)
  const fine = run({ bits: 16, downsample: 1, mix: 1 })
  for (let i = 0; i < n; i++) expect(Math.abs(fine[i]! - src[i]!)).toBeLessThan(1e-4)
  const half = run({ bits: 4, downsample: 1, mix: 0.5 })
  for (let i = 0; i < n; i++)
    expect(half[i]).toBeCloseTo(0.5 * src[i]! + 0.5 * q[i]!, 5)
})
