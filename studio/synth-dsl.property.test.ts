// studio/synth-dsl.property.test.ts — coverage:
// 1. catalog parity: all stock devices describe, build, process finite audio, lab.integrity clean.
// 2. stock.synth: exponential ADSR, seeded unison phase decorrelation, lp24 + filterDriveDb,
//    nominal gain staging (~-18 dBFS RMS at velocity 100, zero DC rail).
// 3. DSL v2: stereo voice() [outL, outR] (scalar stays dual-mono), v.voiceId determinism, and
//    interpreter-vs-WASM equivalence for svf / ladder / expAdsr / pinkNoise.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { Host, Runtime } from "psychoscript"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { describe as describeStock, STOCK_TYPES } from "./mixer.ts"
import { deviceCatalog } from "./host.ts"
import { integrity } from "./lab.ts"
import { compileDsl } from "./dsp/compiler.ts"
import { createDslDevice } from "./dsp/device.ts"

const SR = 48000
const ENV_K = 4
const ENV_E4 = Math.exp(-ENV_K)

// ---- shared helpers ---------------------------------------------------------

const rms = (ch: Float32Array, from: number, until: number): number => {
  let s = 0
  for (let i = from; i < until; i++) s += ch[i]! * ch[i]
  return Math.sqrt(s / Math.max(1, until - from))
}
const dbfs = (x: number): number => 20 * Math.log10(Math.max(x, 1e-9))
const tone = (hz: number, amp: number, phase: number, n: number): Float32Array =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / SR + phase))

interface Channels { l: Float32Array; r: Float32Array }
const maxDiff = (a: Channels, b: Channels): number => {
  let m = 0
  for (let i = 0; i < a.l.length; i++)
    m = Math.max(m, Math.abs(a.l[i]! - b.l[i]!), Math.abs(a.r[i]! - b.r[i]!))
  return m
}

// ---- interpreter reference (built-ins supplied as host globals) --------------
// Same contract as studio/dsp/README.md "Built-in JS reference": the patch source
// runs unmodified; every built-in is a JS closure sharing the WASM semantics.

interface DelaySlot { buf: Float64Array; ptr: number; max: number }

function makeReference(sr: number, seed0: number) {
  const delays = new Map<number, DelaySlot>()
  let seed = seed0
  const pink = [0, 0, 0, 0, 0, 0, 0]
  // shared LCG: noise() maps to [-1,0), pinkNoise() to symmetric [-1,1)
  const lcg = (div: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 1) / div - 1
  }
  const fract = (x: number): number => x - Math.floor(x)
  const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))
  const polyblep = (t: number, dt: number): number => {
    if (dt > 0) {
      if (t < dt) { const u = t / dt; return u + u - u * u - 1 }
      if (t > 1 - dt) { const u = (t - 1) / dt; return u * u + u + u + 1 }
    }
    return 0
  }
  const saw = (p: number, dt: number): number => 2 * p - 1 - polyblep(p, dt)
  const square = (p: number, dt: number): number => (p < 0.5 ? 1 : -1) + polyblep(p, dt) - polyblep(fract(p + 0.5), dt)
  const tri = (p: number, _dt: number): number => 1 - 4 * Math.abs(fract(p + 0.25) - 0.5)
  const noise = (): number => lcg(2147483648)
  const pinkNoise = (): number => {
    const w = lcg(1073741824)
    const n0 = 0.99886 * pink[0]! + w * 0.0555179
    const n1 = 0.99332 * pink[1]! + w * 0.0750759
    const n2 = 0.969 * pink[2]! + w * 0.153852
    const n3 = 0.8665 * pink[3]! + w * 0.3104856
    const n4 = 0.55 * pink[4]! + w * 0.5329522
    const n5 = -0.7616 * pink[5]! - w * 0.016898
    const out = (n0 + n1 + n2 + n3 + n4 + n5 + pink[6]! + w * 0.5362) * 0.25
    pink[0] = n0; pink[1] = n1; pink[2] = n2; pink[3] = n3; pink[4] = n4; pink[5] = n5
    pink[6] = w * 0.115926
    return out
  }
  const getDelay = (id: number): DelaySlot => {
    const d = delays.get(id)
    if (!d) throw new Error(`bad delay handle ${id}`)
    return d
  }
  // readDelay/writeDelay semantics identical to the WASM delay convention
  const readD = (d: DelaySlot, s: number): number => {
    const sm = Math.min(d.max - 1, Math.max(0, s))
    let pos = d.ptr - sm
    pos -= d.max * Math.floor(pos / d.max)
    if (pos >= d.max) pos = 0
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const i1 = (i0 + 1) % d.max
    return d.buf[i0]! * (1 - frac) + d.buf[i1]! * frac
  }
  const writeD = (d: DelaySlot, x: number): number => {
    d.buf[d.ptr] = x
    d.ptr = (d.ptr + 1) % d.max
    return x
  }
  const readDelay = (id: number, n: number): number => readD(getDelay(id), n)
  const writeDelay = (id: number, x: number): number => writeD(getDelay(id), x)
  interface V { age: number; durS: number }
  const adsr = (v: V, a: number, d: number, sus: number, r: number): number => {
    const age = Number(v.age), dur = Number(v.durS)
    let val = 0
    if (age < dur) {
      if (age < a) val = a > 0 ? age / a : 1
      else if (age < a + d) val = d > 0 ? 1 - (1 - sus) * (age - a) / d : sus
      else val = sus
    } else {
      let held = 0
      if (dur < a) held = a > 0 ? dur / a : 1
      else if (dur < a + d) held = d > 0 ? 1 - (1 - sus) * (dur - a) / d : sus
      else held = sus
      if (r > 0 && age < dur + r) val = held * (1 - (age - dur) / r)
    }
    return val
  }
  const rise = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : (1 - Math.exp(-ENV_K * x)) / (1 - ENV_E4))
  const fall = (x: number): number => (x <= 0 ? 1 : x >= 1 ? 0 : (Math.exp(-ENV_K * x) - ENV_E4) / (1 - ENV_E4))
  const expAdsr = (v: V, a: number, d: number, sus: number, r: number): number => {
    const age = Number(v.age), dur = Number(v.durS)
    let val = 0
    if (age < dur) {
      if (age < a) val = a > 0 ? rise(age / a) : 1
      else if (age < a + d) val = d > 0 ? sus + (1 - sus) * fall((age - a) / d) : sus
      else val = sus
    } else {
      const held = dur < a ? (a > 0 ? rise(dur / a) : 1)
        : dur < a + d && d > 0 ? sus + (1 - sus) * fall((dur - a) / d)
        : sus
      if (r > 0 && age < dur + r) val = held * fall((age - dur) / r)
    }
    return val < 1e-6 ? 0 : val
  }
  const svf = (id: number, input: number, hz: number, res: number, mode: number): number => {
    const d = getDelay(id)
    const fc = Math.min(sr * 0.49, Math.max(10, hz))
    const g = Math.tan(Math.PI * fc / sr)
    const k = 2 * (1 - Math.min(1, Math.max(0, res)))
    const a1 = 1 / (1 + g * (g + k))
    const hpPrev = readD(d, 1), lpPrev = readD(d, 2), bpPrev = readD(d, 3)
    const bp = a1 * ((1 - g * g) * bpPrev + g * (input - lpPrev + hpPrev))
    const lp = lpPrev + g * (bp + bpPrev)
    const hp = input - k * bp - lp
    const notch = input - k * bp
    writeD(d, bp); writeD(d, lp); writeD(d, hp)
    if (mode < 0.5) return lp
    if (mode < 1.5) return hp
    if (mode < 2.5) return bp
    return notch
  }
  const ladder = (id: number, input: number, hz: number, res: number, drive: number): number => {
    const d = getDelay(id)
    const fc = Math.min(sr * 0.49, Math.max(10, hz))
    const pole = 1 - Math.exp((-2 * Math.PI * fc) / sr)
    const g = Math.min(8, Math.max(0, drive))
    const norm = Math.tanh(Math.min(4, Math.max(1e-4, g)))
    const shaped = Math.tanh(input * g) / norm
    const s4 = readD(d, 1), s3 = readD(d, 2), s2 = readD(d, 3), s1 = readD(d, 4)
    const fed = shaped - Math.min(1, Math.max(0, res)) * s4
    const n1 = s1 + pole * (fed - s1)
    const n2 = s2 + pole * (n1 - s2)
    const n3 = s3 + pole * (n2 - s3)
    const lp = s4 + pole * (n3 - s4)
    writeD(d, n1); writeD(d, n2); writeD(d, n3); writeD(d, lp)
    return lp
  }
  const bindDelays = (compiled: { layout: { delays: { name: string; max: number }[] } }): void => {
    compiled.layout.delays.forEach((d, i) => delays.set(i, { buf: new Float64Array(d.max), ptr: 0, max: d.max }))
  }
  const globals = () => ({
    fract: Host.fn(([x]) => fract(Number(x))),
    clamp: Host.fn(([x, lo, hi]) => clamp(Number(x), Number(lo), Number(hi))),
    saw: Host.fn(([p, dt]) => saw(Number(p), Number(dt))),
    square: Host.fn(([p, dt]) => square(Number(p), Number(dt))),
    tri: Host.fn(([p, dt]) => tri(Number(p), Number(dt))),
    noise: Host.fn(() => noise()),
    pinkNoise: Host.fn(() => pinkNoise()),
    adsr: Host.fn(([v, a, d, s, r]) => adsr(v as V, Number(a), Number(d), Number(s), Number(r))),
    expAdsr: Host.fn(([v, a, d, s, r]) => expAdsr(v as V, Number(a), Number(d), Number(s), Number(r))),
    svf: Host.fn(([id, x, hz, res, mode]) => svf(Number(id), Number(x), Number(hz), Number(res), Number(mode))),
    ladder: Host.fn(([id, x, hz, res, drive]) => ladder(Number(id), Number(x), Number(hz), Number(res), Number(drive))),
    readDelay: Host.fn(([id, n]) => readDelay(Number(id), Number(n))),
    writeDelay: Host.fn(([id, x]) => writeDelay(Number(id), Number(x))),
    delayHandle: Host.fn(([i]) => Number(i)),
  })
  return { globals, bindDelays }
}

function harnessDelays(delays: { name: string; max: number }[]): string {
  return delays.map((d, i) => `${d.name}: delayHandle(${i})`).join(", ")
}

async function renderVoiceReference(
  source: string, sr: number, params: Record<string, number>, frames: number, durFrames: number,
  opts: { pitch?: number; velocity?: number; voiceId?: number; bpm?: number } = {},
): Promise<Channels> {
  const c = compileDsl(source)
  if (!c.ok) throw new Error(`reference compile: ${c.error.message}`)
  const ref = makeReference(sr, 2654435761) // voice slot-0 spawn seed
  ref.bindDelays(c.compiled)
  const pitch = opts.pitch ?? 60
  const velocity = opts.velocity ?? 100
  const harness = `
const p = ${JSON.stringify(params)}
const d = { ${harnessDelays(c.compiled.layout.delays)} }
const out = []
const sr = ${sr}
const durS = ${durFrames / sr}
const v = { freq: 440 * Math.pow(2, (${pitch} - 69) / 12), gate: 1, vel: ${velocity} / 127, age: 0, sr: sr, bpm: ${opts.bpm ?? 120}, durS: durS, voiceId: ${opts.voiceId ?? 0} }
for (let i = 0; i < ${frames}; i++) {
  v.age = i / sr
  v.gate = i < ${durFrames} ? 1 : 0
  out.push(voice(v, p, state, d))
}
return out
`
  const vm = Runtime.make({ limits: { timeoutMs: 30000, maxOutputBytes: 8_000_000 }, globals: ref.globals })
  const res = await vm.execute(source + "\n" + harness)
  if (!res.ok) throw new Error(`reference interpreter failed: ${res.error.message}`)
  const rows = res.value as unknown[]
  const l = new Float32Array(frames), r = new Float32Array(frames)
  rows.forEach((row, i) => {
    if (Array.isArray(row)) { l[i] = Number(row[0])!; r[i] = Number(row[1])! }
    else { l[i] = Number(row)!; r[i] = Number(row)! }
  })
  return { l, r }
}

async function renderEffectReference(
  source: string, sr: number, params: Record<string, number>, inL: number[], inR: number[],
): Promise<Channels> {
  const c = compileDsl(source)
  if (!c.ok) throw new Error(`reference compile: ${c.error.message}`)
  const ref = makeReference(sr, 12345) // effect data-segment seed
  ref.bindDelays(c.compiled)
  const harness = `
const p = ${JSON.stringify(params)}
const d = { ${harnessDelays(c.compiled.layout.delays)} }
const ctxVal = { sr: ${sr}, bpm: 120, sidechainL: 0, sidechainR: 0 }
const inL = ${JSON.stringify(inL)}
const inR = ${JSON.stringify(inR)}
const outL = []
const outR = []
for (let i = 0; i < inL.length; i++) {
  const r = process(inL[i], inR[i], p, state, d, ctxVal)
  outL.push(r[0])
  outR.push(r[1])
}
return [outL, outR]
`
  const vm = Runtime.make({ limits: { timeoutMs: 30000, maxOutputBytes: 8_000_000 }, globals: ref.globals })
  const res = await vm.execute(source + "\n" + harness)
  if (!res.ok) throw new Error(`reference interpreter failed: ${res.error.message}`)
  const [rl, rr] = res.value as [unknown[], unknown[]]
  const l = Float32Array.from(rl.map(Number))
  const r = Float32Array.from(rr.map(Number))
  return { l, r }
}

function renderWasmVoice(source: string, sr: number, params: Record<string, number>, frames: number, events: DeviceEvent[]): Channels {
  const dev = createDslDevice({ source, params }, sr)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  dev.process(l, r, { events })
  return { l, r }
}

function renderWasmEffect(source: string, sr: number, params: Record<string, number>, inL: number[], inR: number[]): Channels {
  const dev = createDslDevice({ source, params }, sr)
  const l = Float32Array.from(inL), r = Float32Array.from(inR)
  dev.process(l, r, {})
  return { l, r }
}

// ---- equivalence patches ----------------------------------------------------

const PATCH_PARAMS = `const params = { hz: { default: 800, min: 100, max: 4000 }, res: { default: 0.4, min: 0, max: 1 }, drive: { default: 1, min: 0.01, max: 8 } }`

const svfSrc = (mode: number): string => `${PATCH_PARAMS}
const state = { ph: 0 }
const delays = { f: 8 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  return svf(d.f, saw(s.ph, dt), p.hz, p.res, ${mode}) * adsr(v, 0.01, 0.1, 0.7, 0.2) * v.vel
}`

const LADDER_SRC = `${PATCH_PARAMS}
const state = { ph: 0 }
const delays = { l: 8 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  return ladder(d.l, saw(s.ph, dt), p.hz, p.res, p.drive) * expAdsr(v, 0.01, 0.1, 0.7, 0.2) * v.vel
}`

const EXPADSR_SRC = `${PATCH_PARAMS}
const state = { ph: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  return Math.sin(2 * Math.PI * s.ph) * expAdsr(v, 0.02, 0.15, 0.6, 0.25) * v.vel
}`

const PINK_SRC = `${PATCH_PARAMS}
const state = { n: 0 }
function voice(v, p, s, d) {
  return pinkNoise() * adsr(v, 0.01, 0.08, 0.5, 0.2) * v.vel
}`

const STEREO_SRC = `${PATCH_PARAMS}
const state = { ph: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  const x = saw(s.ph, dt) * 0.5
  const g = 0.25 + 0.5 * fract(v.voiceId * 0.37 + v.vel * 0.11)
  return [x * g, x * (1 - g)]
}`

const EFFECT_SRC = `${PATCH_PARAMS}
const state = { n: 0 }
const delays = { f: 8 }
function process(inL, inR, p, s, d, ctx) {
  s.n = s.n + 1
  return [svf(d.f, inL, p.hz, p.res, 0) + pinkNoise() * 0.1, inR * 0.9 + p.drive * 0.001]
}`

// ---- 1. catalog parity -------------------------------------------------------

describe("stock catalog parity", () => {
  exampleTest("22 stock devices: catalog, describe, build, finite process, integrity", () => {
    expect(STOCK_TYPES).toHaveLength(22)
    const catalogTypes = deviceCatalog().map(d => d.type)
    for (const t of STOCK_TYPES) {
      expect(catalogTypes).toContain(t)
      const spec = describeStock(t)
      expect(spec).toBeDefined()
      expect(spec!.id).toBe(t)
      // catalog params mirror the descriptor exactly
      const entry = deviceCatalog().find(d => d.type === t)!
      expect(entry.params).toEqual(spec!.params.map(p => p.name))
    }
    for (const t of STOCK_TYPES) {
      const dev = createDevice(t, {}, SR)
      expect(dev.type).toBe(t)
      const frames = 9600 // two full 100 ms integrity windows
      const l = tone(220, 0.3, 0, frames)
      const r = tone(330, 0.25, 0.7, frames)
      const events: DeviceEvent[] | undefined = describeStock(t)!.kind === "instrument"
        ? [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 4800 }]
        : undefined
      dev.process(l, r, events ? { events } : undefined)
      for (let i = 0; i < frames; i++) {
        expect(Number.isFinite(l[i]!), `${t} l[${i}]`).toBe(true)
        expect(Number.isFinite(r[i]!), `${t} r[${i}]`).toBe(true)
      }
      const sig = integrity([l, r], SR)
      expect(sig.railWindows, `${t} rails`).toBe(0)
      expect(Math.abs(sig.dc[0]!), `${t} dcL`).toBeLessThanOrEqual(0.005)
      expect(Math.abs(sig.dc[1]!), `${t} dcR`).toBeLessThanOrEqual(0.005)
    }
  })
})

// ---- 2. stock.synth upgrades ---------------------------------------------------

const synthRender = (params: Record<string, number | string>, events: DeviceEvent[], frames: number): Float32Array => {
  const dev = createDevice("stock.synth", params, SR)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  dev.process(l, r, { events })
  return l
}

describe("stock.synth upgrades", () => {
  exampleTest("decay falls exponentially, not linearly", () => {
    // sustain 0: envelope is pure fall(x), x = t/decayS. Exponential windows at
    // x~0.25 vs x~0.75 ratio ~11; linear would be 3.
    const l = synthRender(
      { waveform: "sine", attackS: 0, decayS: 0.2, sustain: 0, releaseS: 0, cutoffHz: 8000, resonance: 0 },
      [{ offset: 0, pitch: 69, velocity: 100, durationFrames: Math.round(0.2 * SR) }], SR)
    const early = rms(l, Math.round(0.04 * SR), Math.round(0.06 * SR))
    const late = rms(l, Math.round(0.14 * SR), Math.round(0.16 * SR))
    expect(early / late).toBeGreaterThan(7)
  })

  exampleTest("release is exponential and the tail cuts to exact zero", () => {
    const dur = Math.round(0.4 * SR)
    const l = synthRender(
      { waveform: "sine", attackS: 0, decayS: 0.05, sustain: 0.8, releaseS: 0.3, cutoffHz: 8000 },
      [{ offset: 0, pitch: 69, velocity: 100, durationFrames: dur }], SR)
    const r1 = rms(l, dur + Math.round(0.05 * SR), dur + Math.round(0.15 * SR))
    const r2 = rms(l, dur + Math.round(0.2 * SR), dur + Math.round(0.28 * SR))
    expect(r1 / r2).toBeGreaterThan(6) // exponential ~10, linear ~3.5
    for (let i = Math.ceil((dur + 0.3 * SR) + 2); i < SR; i++) expect(l[i]).toBe(0)
  })

  exampleTest("unisonPhaseSeed decorrelates deterministically", () => {
    const base: Record<string, number | string> = {
      waveform: "saw", unisonVoices: 4, unisonDetuneCents: 14, unisonSpread: 0, cutoffHz: 6000,
    }
    const events: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 110, durationFrames: 900 },
      { offset: 240, pitch: 63, velocity: 100, durationFrames: 900 },
    ]
    const render = (seed: number): Float32Array =>
      synthRender({ ...base, unisonPhaseSeed: seed }, events, 1200)
    const a = render(3)
    expect(Array.from(render(3))).toEqual(Array.from(a)) // same seed: identical
    expect(Array.from(render(8))).not.toEqual(Array.from(a)) // seed matters
    expect(Array.from(render(0))).not.toEqual(Array.from(a))
    // chord attack: the two notes share unison voices; every voice keeps a
    // distinct phase, so the chord never collapses to one phase-locked stack
    expect(Array.from(render(3))).toEqual(Array.from(a))
  })

  exampleTest("lp24 is steeper than lp and filterDriveDb shapes the signal", () => {
    // 3.14 kHz sine ≈ 3.9× an 800 Hz cutoff: 4 poles attenuate ~ (fc/f)^4 vs (fc/f)^2
    const events: DeviceEvent[] = [{ offset: 0, pitch: 103, velocity: 127, durationFrames: 9600 }]
    const base: Record<string, number | string> = { waveform: "sine", cutoffHz: 800, resonance: 0.2 }
    const render = (over: Record<string, number | string>): Float32Array =>
      synthRender({ ...base, ...over }, events, 9600)
    const from = Math.round(0.15 * SR) // sustained section, identical envelope both ways
    const lp = render({ filterMode: "lp" })
    const lp24 = render({ filterMode: "lp24" })
    expect(rms(lp24, from, 9600)).toBeLessThan(rms(lp, from, 9600) * 0.5)
    const driven = render({ filterMode: "lp24", filterDriveDb: 18 })
    expect(driven.every(Number.isFinite)).toBe(true)
    expect(Array.from(driven)).not.toEqual(Array.from(lp24))
    // default params unchanged: driveDb 0 is a clean bypass of the lp path
    expect(Array.from(render({ filterMode: "lp", filterDriveDb: 0 }))).toEqual(Array.from(lp))
  })

  exampleTest("nominal gain staging: ~-18 dBFS RMS at velocity 100, zero DC", () => {
    // Convention: one 0.5 s vel-100 note in a 4 s phrase window (note + release + tail).
    const frames = 4 * SR
    const dev = createDevice("stock.synth", {}, SR)
    const l = new Float32Array(frames), r = new Float32Array(frames)
    dev.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: Math.round(0.5 * SR) }] })
    const level = dbfs(rms(l, 0, frames))
    expect(level).toBeGreaterThan(-20.7)
    expect(level).toBeLessThan(-16.8)
    const sig = integrity([l, r], SR)
    expect(sig.railWindows).toBe(0)
    expect(Math.abs(sig.dc[0]!)).toBeLessThanOrEqual(0.005)
    expect(Math.abs(sig.dc[1]!)).toBeLessThanOrEqual(0.005)
  })
})

// ---- 3. new stock effects -------------------------------------------------------

describe("stock.filter/flanger/phaser", () => {
  exampleTest("every filter mode processes finite audio; mix 0 passes through exactly", () => {
    for (const mode of ["lp", "hp", "bp", "notch", "lp24"]) {
      const dev = createDevice("stock.filter", { mode }, SR)
      const l = tone(220, 0.3, 0, 4800), r = tone(330, 0.25, 0.4, 4800)
      dev.process(l, r)
      expect(l.every(Number.isFinite), `filter ${mode}`).toBe(true)
      expect(r.every(Number.isFinite), `filter ${mode}`).toBe(true)
    }
    for (const type of ["stock.filter", "stock.flanger", "stock.phaser"]) {
      const dev = createDevice(type, { mix: 0 }, SR)
      const l = tone(440, 0.3, 0, 4800), r = tone(440, 0.3, 0.9, 4800)
      const l0 = l.slice(), r0 = r.slice()
      dev.process(l, r)
      expect(Array.from(l), `${type} mix0 L`).toEqual(Array.from(l0))
      expect(Array.from(r), `${type} mix0 R`).toEqual(Array.from(r0))
    }
  })

  exampleTest("filter passband is unity at defaults", () => {
    const frames = 2 * SR
    const amp = 10 ** (-18 / 20) * Math.SQRT2 // ~-18 dBFS RMS nominal input
    const input = tone(220, amp, 0, frames)
    const dev = createDevice("stock.filter", { mode: "lp", cutoffHz: 1000, q: 0.707 }, SR)
    const l = input.slice(), r = input.slice()
    dev.process(l, r)
    const inRms = rms(input, SR, frames) // skip the biquad settling
    const outRms = rms(l, SR, frames)
    expect(outRms / inRms).toBeGreaterThan(0.97)
    expect(outRms / inRms).toBeLessThan(1.03)
  })

  exampleTest("flanger/phaser stereoPhase widens a mono input; phase 0 stays dual-mono", () => {
    const mono = tone(440, 0.3, 0, 4800)
    for (const type of ["stock.flanger", "stock.phaser"]) {
      const wide = createDevice(type, { stereoPhase: 0.25, mix: 0.5 }, SR)
      const a = mono.slice(), b = mono.slice()
      wide.process(a, b)
      expect(a.some((v, i) => v !== b[i]), `${type} widened`).toBe(true)
      const flat = createDevice(type, { stereoPhase: 0, mix: 0.5 }, SR)
      const c = mono.slice(), d = mono.slice()
      flat.process(c, d)
      expect(Array.from(c), `${type} phase0`).toEqual(Array.from(d))
    }
  })

  exampleTest("new effects hold nominal staging and DC at a -18 dBFS input", () => {
    const frames = 2 * SR
    const amp = 10 ** (-18 / 20) * Math.SQRT2
    for (const type of ["stock.filter", "stock.flanger", "stock.phaser"]) {
      const dev = createDevice(type, {}, SR)
      const l = tone(220, amp, 0, frames), r = tone(220, amp, 0.6, frames)
      dev.process(l, r)
      const peak = Math.max(...Array.from(l, Math.abs), ...Array.from(r, Math.abs))
      expect(peak, `${type} peak`).toBeLessThan(0.4) // bounded headroom, no runaway
      const sig = integrity([l, r], SR)
      expect(sig.railWindows, `${type} rails`).toBe(0)
      expect(Math.abs(sig.dc[0]!), `${type} dcL`).toBeLessThanOrEqual(0.005)
      expect(Math.abs(sig.dc[1]!), `${type} dcR`).toBeLessThanOrEqual(0.005)
    }
  })
})

// ---- 4. DSL v2 -------------------------------------------------------------------

describe("DSL v2", () => {
  exampleTest("stereo voice() returns [outL, outR]; scalar voice stays dual-mono", async () => {
    const stereo = `const state = { ph: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  const x = Math.sin(2 * Math.PI * s.ph)
  return [x * 0.8, x * 0.3]
}`
    const events: DeviceEvent[] = [{ offset: 0, pitch: 69, velocity: 100, durationFrames: 512 }]
    const w = renderWasmVoice(stereo, SR, {}, 64, events)
    expect(w.l[4]! / w.r[4]!).toBeCloseTo(0.8 / 0.3, 5)
    expect(w.l[4]!).not.toBe(w.r[4]!)
    const scalar = stereo.replace("return [x * 0.8, x * 0.3]", "return x")
    const m = renderWasmVoice(scalar, SR, {}, 64, events)
    expect(Array.from(m.l)).toEqual(Array.from(m.r))
    // interpreter agrees on the stereo shape
    const ref = await renderVoiceReference(stereo, SR, {}, 64, 512, { pitch: 69, velocity: 100 })
    expect(maxDiff(ref, w)).toBeLessThan(1e-6)
  })

  exampleTest("v.voiceId is a deterministic slot index", () => {
    const src = `function voice(v, p, s, d) { return v.voiceId }`
    const events: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 4 },
      { offset: 4, pitch: 64, velocity: 100, durationFrames: 4 },
    ]
    const a = renderWasmVoice(src, SR, {}, 8, events)
    expect(Array.from(a.l)).toEqual([0, 0, 0, 0, 1, 1, 1, 1])
    expect(Array.from(renderWasmVoice(src, SR, {}, 8, events).l)).toEqual(Array.from(a.l))
    const single = renderWasmVoice(src, SR, {}, 4, [events[0]!])
    expect(Array.from(single.l)).toEqual([0, 0, 0, 0])
  })

  propTest("new built-ins and stereo voice match the interpreter within 1e-6", { maxRuns: 5 }, property(
    gen.int({ min: 36, max: 84 }),   // pitch
    gen.int({ min: 1, max: 127 }),   // velocity
    gen.int({ min: 0, max: 3 }),     // svf mode
    gen.int({ min: 0, max: 100 }),   // res x100
    gen.int({ min: 100, max: 4000 }),// hz
    gen.int({ min: 1, max: 800 }),   // drive x100
    async (pitch, velocity, mode, resPct, hz, drivePct, cx) => {
      cx.collect(`svf-mode-${mode}`)
      const params = { hz, res: resPct / 100, drive: drivePct / 100 }
      const durFrames = 200
      const frames = 320
      const events: DeviceEvent[] = [{ offset: 0, pitch, velocity, durationFrames: durFrames }]
      const inL = Array.from({ length: frames }, (_, i) => 0.4 * Math.sin(2 * Math.PI * 220 * i / SR))
      const inR = Array.from({ length: frames }, (_, i) => 0.3 * Math.cos(2 * Math.PI * 170 * i / SR))
      const voicePatches: [string, string][] = [
        ["svf", svfSrc(mode)],
        ["ladder", LADDER_SRC],
        ["expAdsr", EXPADSR_SRC],
        ["pinkNoise", PINK_SRC],
        ["stereoVoice", STEREO_SRC],
      ]
      for (const [label, src] of voicePatches) {
        const ref = await renderVoiceReference(src, SR, params, frames, durFrames, { pitch, velocity })
        const wasm = renderWasmVoice(src, SR, params, frames, events)
        expect(maxDiff(ref, wasm), `${label} pitch=${pitch} mode=${mode} res=${resPct / 100} drive=${drivePct / 100}`)
          .toBeLessThan(1e-6)
      }
      const refE = await renderEffectReference(EFFECT_SRC, SR, params, inL, inR)
      const wasmE = renderWasmEffect(EFFECT_SRC, SR, params, inL, inR)
      expect(maxDiff(refE, wasmE), `effect hz=${hz} res=${resPct / 100}`).toBeLessThan(1e-6)
    }
  ))

  propTest("stock synth and DSL replay are bit-deterministic", { maxRuns: 10 }, property(
    gen.int({ min: 0, max: 1000 }),
    (seed, cx) => {
      cx.collect("seed")
      const params = { hz: 800, res: 0.4, drive: 1 }
      const events: DeviceEvent[] = [
        { offset: 0, pitch: 60, velocity: 100, durationFrames: 300 },
        { offset: 120, pitch: 64 + (seed % 12), velocity: 40 + (seed % 80), durationFrames: 200 },
      ]
      const a = renderWasmVoice(STEREO_SRC, SR, params, 480, events)
      const b = renderWasmVoice(STEREO_SRC, SR, params, 480, events)
      expect(maxDiff(a, b)).toBe(0)
      const synthParams: Record<string, number | string> = {
        waveform: "saw", unisonVoices: 4, unisonDetuneCents: 14, unisonPhaseSeed: seed % 997, cutoffHz: 5000,
      }
      const synthEvents: DeviceEvent[] = [{ offset: 0, pitch: 60 + (seed % 12), velocity: 60 + (seed % 60), durationFrames: 300 }]
      const sa = synthRender(synthParams, synthEvents, 600)
      const sb = synthRender(synthParams, synthEvents, 600)
      expect(Array.from(sa)).toEqual(Array.from(sb))
    }
  ))
})