// studio/devices.ts — stock DSP rack (§7) and scheduled-event consumption.
// Param names, ranges and defaults come from the mixer stock schema
// (resolveParams/describe/divisionMs); DSP reads them live so setParam
// automates without resetting filter/buffer/voice state.
import type { Params } from "./types.ts"
import { describe, divisionMs, resolveParams, type DeviceDescriptor, type ParamSpec } from "./mixer.ts"

/** Scheduled MIDI events; `offset` is frames from block start. Negative = note started in an earlier block. */
export interface DeviceEvent { offset: number; pitch: number; velocity: number; durationFrames: number }
export interface DeviceContext {
  sidechain?: [Float32Array, Float32Array]
  events?: DeviceEvent[]
  bpm?: number                               // delay division sync; defaults 120
  sample?: [Float32Array, Float32Array]      // sampler source; L channel used
}
export interface Device {
  id: string
  type: string
  params: Params
  latency: number                            // frames of processing latency (compensation only)
  setParam(name: string, value: number): void
  process(left: Float32Array, right: Float32Array, context?: DeviceContext): void // in-place
  telemetry(): Record<string, number>
}
type Built = Omit<Device, "setParam">

const db = (d: number): number => 10 ** (d / 20)
const coef = (ms: number, sr: number): number => (ms <= 0 ? 1 : 1 - Math.exp(-1000 / (ms * sr)))
const num = (p: Params, k: string, d: number): number => (typeof p[k] === "number" ? (p[k] as number) : d)
const str = (p: Params, k: string, d: string): string => (typeof p[k] === "string" ? (p[k] as string) : d)
const bool = (p: Params, k: string, d: boolean): boolean =>
  (typeof p[k] === "boolean" ? (p[k] as boolean) : typeof p[k] === "number" ? p[k] !== 0 : d)
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const noteHz = (pitch: number): number => 440 * 2 ** ((clamp(pitch, 0, 127) - 69) / 12)
/** Enum specs: choices joined by "|", degenerate 0..0 range (see mixer S()). */
const isEnum = (s: ParamSpec): boolean => s.unit.includes("|") && s.min === 0 && s.max === 0

/** Musical division to frames: "1/8" quarter-based note, "." dotted, "t" triplet. 0 when unparseable. */
export function divisionFrames(division: string, bpm: number, sampleRate: number): number {
  const m = /^(\d+)\s*\/\s*(\d+)(\.|t)?$/.exec(division.trim())
  if (!m || bpm <= 0 || sampleRate <= 0) return 0
  let beats = (4 * Number(m[1])) / Number(m[2])
  if (m[3] === ".") beats *= 1.5
  if (m[3] === "t") beats *= 2 / 3
  return Math.round(((beats * 60) / bpm) * sampleRate)
}

class Biq {
  x1 = 0; x2 = 0; y1 = 0; y2 = 0
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0
  constructor(type: string, hz: number, q: number, gainDb: number, sr: number) { this.set(type, hz, q, gainDb, sr) }
  /** Retune without resetting x/y state — automation-safe. */
  set(type: string, hz: number, q: number, gainDb: number, sr: number): void {
    const w = (2 * Math.PI * clamp(hz, 10, sr * 0.49)) / sr
    const c = Math.cos(w)
    const al = Math.sin(w) / (2 * Math.max(q, 0.05))
    const A = db(gainDb)
    let b0 = 1, b1 = 0, b2 = 0
    if (type === "hp") { b0 = b2 = (1 + c) / 2; b1 = -(1 + c) }
    else if (type === "lp") { b0 = b2 = (1 - c) / 2; b1 = 1 - c }
    else { b0 = 1 + al * A; b2 = 1 - al * A; b1 = -2 * c } // peaking bell
    const a0 = 1 + al
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0
    this.a1 = (-2 * c) / a0; this.a2 = (1 - al) / a0
  }
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y
    return y
  }
}

class Comb {
  private buf: Float32Array
  private i = 0
  private z = 0
  constructor(public readonly len: number, public fb: number, public k: number) { this.buf = new Float32Array(len) }
  run(x: number): number {
    const y = this.buf[this.i]
    this.z += this.k * (y - this.z)
    this.buf[this.i] = x + this.fb * this.z
    this.i = (this.i + 1) % this.len
    return y
  }
}

class Allpass {
  private buf: Float32Array
  private i = 0
  constructor(private len: number, private g: number) { this.buf = new Float32Array(len) }
  run(x: number): number {
    const d = this.buf[this.i]
    const out = d - this.g * x
    this.buf[this.i] = x + this.g * out
    this.i = (this.i + 1) % this.buf.length
    return out
  }
}

class Ring {
  private buf: Float32Array
  private i = 0
  constructor(len: number) { this.buf = new Float32Array(len + 1) }
  write(x: number): number {
    this.buf[this.i] = x
    this.i = (this.i + 1) % this.buf.length
    return this.buf[this.i]
  }
}

class Compressor {
  private env = 0
  private dcl = 0
  private dcr = 0
  private dk = 0
  private atkC = 1
  private relC = 1
  private thr = -18
  private ratio = 4
  private knee = 0
  gr = 0
  detDb = -120
  constructor(p: Params, sr: number) { this.refresh(p, sr) }
  refresh(p: Params, sr: number): void {
    this.thr = num(p, "thresholdDbfs", -18)
    this.ratio = Math.max(1, num(p, "ratio", 4))
    this.knee = Math.max(0, num(p, "kneeDb", 0))
    const hp = num(p, "detectorHpHz", 0)
    this.dk = hp > 0 ? 1 - Math.exp((-2 * Math.PI * hp) / sr) : 0
    this.atkC = coef(num(p, "attackMs", 10), sr)
    this.relC = coef(num(p, "releaseMs", 120), sr)
  }
  /** x/xr = detector samples (linear). Returns gain reduction dB (>= 0). */
  step(x: number, xr: number): number {
    if (this.dk > 0) {
      this.dcl += this.dk * (x - this.dcl)
      this.dcr += this.dk * (xr - this.dcr)
      x -= this.dcl; xr -= this.dcr
    }
    const a = Math.max(Math.abs(x), Math.abs(xr))
    this.env += (a - this.env) * (a > this.env ? this.atkC : this.relC)
    this.detDb = 20 * Math.log10(Math.max(this.env, 1e-6))
    const over = this.detDb - this.thr
    let red = 0
    if (this.knee === 0) red = over > 0 ? over * (1 - 1 / this.ratio) : 0
    else if (over > this.knee / 2) red = over * (1 - 1 / this.ratio)
    else if (over > -this.knee / 2) {
      const t = over + this.knee / 2
      red = ((1 / this.ratio - 1) * t * t) / (2 * this.knee)
    }
    this.gr = red
    return red
  }
}

const gainDevice = (p: Params): Built => {
  let peak = 0
  return {
    id: "stock.gain", type: "stock.gain", params: p, latency: 0,
    process(l, r) {
      const trimDb = num(p, "trimDb", 0)
      const trim = db(trimDb)
      const width = num(p, "width", 1)
      const mono = bool(p, "mono", false)
      const invL = bool(p, "invertL", false)
      const invR = bool(p, "invertR", false)
      for (let i = 0; i < l.length; i++) {
        let x = l[i]; let y = r[i]
        if (mono) { const m = (x + y) / 2; x = m; y = m }
        else if (width !== 1) { const m = (x + y) / 2; const s = (x - y) * width; x = m + s; y = m - s }
        if (invL) x = -x
        if (invR) y = -y
        x *= trim; y *= trim
        l[i] = x; r[i] = y
        const a = Math.max(Math.abs(x), Math.abs(y))
        if (a > peak) peak = a
      }
    },
    telemetry: () => ({ gainDb: num(p, "trimDb", 0), peak }),
  }
}

const eqDevice = (p: Params, sr: number): Built => {
  const hp = [new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)]
  const lp = [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]
  const bell = [new Biq("bell", 1000, 1, 0, sr), new Biq("bell", 1000, 1, 0, sr)]
  const refresh = (): void => {
    const hpHz = num(p, "hpHz", 20); const lpHz = num(p, "lpHz", 20000)
    const bHz = num(p, "bellHz", 1000); const bQ = num(p, "bellQ", 1); const bG = num(p, "bellGainDb", 0)
    for (let c = 0; c < 2; c++) {
      hp[c].set("hp", hpHz, 0.707, 0, sr)
      lp[c].set("lp", lpHz, 0.707, 0, sr)
      bell[c].set("bell", bHz, bQ, bG, sr)
    }
  }
  refresh()
  return {
    id: "stock.eq", type: "stock.eq", params: p, latency: 0,
    process(l, r) {
      refresh()
      for (let i = 0; i < l.length; i++) {
        let x = l[i]; let y = r[i]
        x = bell[0].run(lp[0].run(hp[0].run(x)))
        y = bell[1].run(lp[1].run(hp[1].run(y)))
        l[i] = x; r[i] = y
      }
    },
    telemetry: () => ({}),
  }
}

const compDevice = (p: Params, sr: number): Built => {
  const comp = new Compressor(p, sr)
  return {
    id: "stock.compressor", type: "stock.compressor", params: p, latency: 0,
    process(l, r, ctx = {}) {
      comp.refresh(p, sr)
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const makeup = db(num(p, "makeupDb", 0))
      const key = ctx.sidechain?.[0] ?? l
      const keyR = ctx.sidechain?.[1] ?? r
      for (let i = 0; i < l.length; i++) {
        const red = comp.step(key[i], keyR[i])
        const g = db(-red) * makeup
        l[i] += (l[i] * g - l[i]) * mix
        r[i] += (r[i] * g - r[i]) * mix
      }
    },
    telemetry: () => ({ gainReductionDb: comp.gr, detectorDb: comp.detDb }),
  }
}

const delayDevice = (p: Params, sr: number): Built => {
  const MAXF = 10 * sr // allocation bound: echoes longer than 10 s clamp
  let bufL = new Float32Array(0)
  let bufR = new Float32Array(0)
  let wp = 0
  let echoMs = num(p, "time", 250)
  const hp = [new Biq("hp", 20, 0.707, 0, sr), new Biq("hp", 20, 0.707, 0, sr)]
  const lp = [new Biq("lp", 20000, 0.707, 0, sr), new Biq("lp", 20000, 0.707, 0, sr)]
  return {
    id: "stock.delay", type: "stock.delay", params: p, latency: 0, // echo is musical, not latency
    process(l, r, ctx = {}) {
      const t = p.time
      const ms = typeof t === "string" ? divisionMs(t, ctx.bpm ?? 120) : typeof t === "number" ? t : 250
      echoMs = ms
      const frames = clamp(Math.round((ms * sr) / 1000), 1, MAXF)
      const n = frames + 1
      if (bufL.length !== n) { bufL = new Float32Array(n); bufR = new Float32Array(n); wp = 0 }
      hp[0].set("hp", num(p, "hpHz", 20), 0.707, 0, sr)
      hp[1].set("hp", num(p, "hpHz", 20), 0.707, 0, sr)
      lp[0].set("lp", num(p, "lpHz", 20000), 0.707, 0, sr)
      lp[1].set("lp", num(p, "lpHz", 20000), 0.707, 0, sr)
      const feedback = clamp(num(p, "feedback", 0.3), 0, 0.95)
      const pingpong = bool(p, "pingPong", false)
      const mix = clamp(num(p, "mix", 1), 0, 1)
      for (let i = 0; i < l.length; i++) {
        const q = (wp + n - frames) % n
        const dl = lp[0].run(hp[0].run(bufL[q]))
        const dr = lp[1].run(hp[1].run(bufR[q]))
        bufL[wp] = l[i] + feedback * (pingpong ? dr : dl)
        bufR[wp] = r[i] + feedback * (pingpong ? dl : dr)
        l[i] = l[i] * (1 - mix) + mix * dl // wet-only at mix 1: no dry duplication on returns
        r[i] = r[i] * (1 - mix) + mix * dr
        wp = (wp + 1) % n
      }
    },
    telemetry: () => ({ echoMs }),
  }
}

const reverbDevice = (p: Params, sr: number): Built => {
  const mkComb = (base: number, sign: number): Comb =>
    new Comb(Math.max(8, Math.round(base * sr * (1 + sign * 0.06 * num(p, "width", 1)))), 1, 1)
  // room uses the first two combs per channel; plate adds a denser second pair.
  const combsL = [mkComb(0.0297, 1), mkComb(0.0371, -1), mkComb(0.0413, 1), mkComb(0.0449, -1)]
  const combsR = [mkComb(0.0437, 1), mkComb(0.0459, -1), mkComb(0.0491, 1), mkComb(0.0529, -1)]
  const apsL = [new Allpass(4, 0.5), new Allpass(2, 0.5)]
  const apsR = [new Allpass(5, 0.5), new Allpass(3, 0.5)]
  const cut = [new Biq("hp", 200, 0.707, 0, sr), new Biq("hp", 200, 0.707, 0, sr)]
  let ringL = new Ring(0)
  let ringR = new Ring(0)
  let ringPre = -1
  return {
    id: "stock.reverb", type: "stock.reverb", params: p, latency: 0, // pre-delay and tail are musical
    process(l, r) {
      const decay = Math.max(0.05, num(p, "decayS", 1.5))
      const damping = clamp(num(p, "dampingDb", 6) / 24, 0, 1)
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const nCombs = str(p, "algorithm", "room") === "plate" ? 4 : 2
      const pre = clamp(Math.round((num(p, "preDelayMs", 20) * sr) / 1000), 0, sr)
      if (pre !== ringPre) { ringL = new Ring(pre); ringR = new Ring(pre); ringPre = pre }
      for (const c of combsL) { c.fb = 10 ** ((-3 * (c.len / sr)) / decay); c.k = 1 - 0.9 * damping }
      for (const c of combsR) { c.fb = 10 ** ((-3 * (c.len / sr)) / decay); c.k = 1 - 0.9 * damping }
      cut[0].set("hp", num(p, "lowCutHz", 200), 0.707, 0, sr)
      cut[1].set("hp", num(p, "lowCutHz", 200), 0.707, 0, sr)
      for (let i = 0; i < l.length; i++) {
        const xL = ringL.write(l[i])
        const xR = ringR.write(r[i])
        let wL = 0; let wR = 0
        for (let k = 0; k < nCombs; k++) wL += combsL[k].run(xL)
        for (let k = 0; k < nCombs; k++) wR += combsR[k].run(xR)
        wL = cut[0].run(apsL[0].run(apsL[1].run(wL)))
        wR = cut[1].run(apsR[0].run(apsR[1].run(wR)))
        l[i] = l[i] * (1 - mix) + mix * wL
        r[i] = r[i] * (1 - mix) + mix * wR
      }
    },
    telemetry: () => ({ tailMs: num(p, "preDelayMs", 20) + num(p, "decayS", 1.5) * 1000 }),
  }
}

const satDevice = (p: Params, sr: number): Built => {
  let hL = 0; let hR = 0
  let lpToneL = 0; let lpToneR = 0
  return {
    id: "stock.saturation", type: "stock.saturation", params: p, latency: 0, // 2x oversample is instantaneous
    process(l, r) {
      const drive = db(clamp(num(p, "driveDb", 6), -12, 24))
      const outG = db(num(p, "outputDb", 0))
      const mix = clamp(num(p, "mix", 1), 0, 1)
      const os = bool(p, "oversample", false)
      const toneG = 0.4 // fixed-amount tilt; the schema has no tone amount
      const toneHz = clamp(num(p, "toneHz", 5000), 100, sr * 0.49)
      const tk = 1 - Math.exp((-2 * Math.PI * toneHz) / sr)
      const soft = str(p, "mode", "soft") !== "hard"
      const norm = Math.tanh(Math.min(drive, 4))
      const shape = (v: number): number => {
        const x = v * drive
        return soft ? Math.tanh(x) / norm : clamp(x, -1, 1)
      }
      for (let i = 0; i < l.length; i++) {
        const x0L = l[i]; const x0R = r[i]
        let sL: number; let sR: number
        if (os) {
          // 2x oversample: half-sample hold up, shape, average down
          const u1L = (x0L + hL) / 2; const u1R = (x0R + hR) / 2
          hL = x0L; hR = x0R
          sL = (shape(x0L) + shape(u1L)) / 2
          sR = (shape(x0R) + shape(u1R)) / 2
        } else {
          sL = shape(x0L); sR = shape(x0R)
        }
        lpToneL += tk * (sL - lpToneL)
        lpToneR += tk * (sR - lpToneR)
        const tL = sL + toneG * (sL - lpToneL)
        const tR = sR + toneG * (sR - lpToneR)
        l[i] = (l[i] + (tL - l[i]) * mix) * outG
        r[i] = (r[i] + (tR - r[i]) * mix) * outG
      }
    },
    telemetry: () => ({
      driveDb: num(p, "driveDb", 6),
      mode: str(p, "mode", "soft") === "hard" ? 1 : 0,
      oversample: bool(p, "oversample", false) ? 1 : 0,
    }),
  }
}

const limiterDevice = (p: Params, sr: number): Built => {
  const maxLook = Math.round((10 * sr) / 1000) // schema bound: lookaheadMs <= 10
  const size = maxLook + 2
  const bufL = new Float32Array(size)
  const bufR = new Float32Array(size)
  let wp = 0
  let gEnv = 1
  let gr = 0
  return {
    id: "stock.limiter", type: "stock.limiter", params: p,
    get latency(): number { return Math.round((clamp(num(p, "lookaheadMs", 4), 0, 10) * sr) / 1000) },
    process(l, r) {
      const inG = db(num(p, "inputGainDb", 0))
      const ceiling = db(num(p, "ceilingDbtp", -1))
      const look = clamp(Math.round((num(p, "lookaheadMs", 4) * sr) / 1000), 0, maxLook)
      const atkC = coef(0.5, sr) // schema dropped attackMs; fixed fast attack
      const relC = coef(num(p, "releaseMs", 100), sr)
      for (let i = 0; i < l.length; i++) {
        bufL[wp] = l[i] * inG
        bufR[wp] = r[i] * inG
        let pk = 0
        for (let k = 0; k <= look; k++) {
          const j = (wp + size - k) % size
          const a = Math.abs(bufL[j]); const b = Math.abs(bufR[j])
          if (a > pk) pk = a
          if (b > pk) pk = b
        }
        const target = pk > ceiling ? ceiling / pk : 1
        gEnv += (target - gEnv) * (target < gEnv ? atkC : relC)
        const q = (wp + size - look) % size
        l[i] = bufL[q] * gEnv
        r[i] = bufR[q] * gEnv
        gr = Math.min(0, 20 * Math.log10(Math.max(gEnv, 1e-6)))
        wp = (wp + 1) % size
      }
    },
    telemetry: () => ({ gainReductionDb: gr, ceilingDbtp: num(p, "ceilingDbtp", -1) }),
  }
}

interface SynthVoice {
  start: number; age: number; life: number
  dur: number; amp: number
  f0: number; fg: number; tau: number
  aF: number; dF: number; sus: number; rF: number
  ph: number; filt: Biq
}

const held = (age: number, v: SynthVoice): number => {
  if (age < v.aF) return v.aF > 0 ? age / v.aF : 1
  if (v.dF > 0 && age < v.aF + v.dF) return 1 - (1 - v.sus) * ((age - v.aF) / v.dF)
  return v.sus
}

const synthEnv = (age: number, v: SynthVoice): number => {
  if (age < v.dur) return held(age, v)
  return v.rF > 0 ? held(v.dur, v) * clamp(1 - (age - v.dur) / v.rF, 0, 1) : 0
}

const osc = (wave: string, ph: number): number => {
  switch (wave) {
    case "sine": return Math.sin(2 * Math.PI * ph)
    case "square": return ph < 0.5 ? 1 : -1
    case "triangle": return 1 - 4 * Math.abs(Math.round(ph) - ph)
    default: return 2 * ph - 1 // saw
  }
}

const synthDevice = (p: Params, sr: number): Built => {
  let voices: SynthVoice[] = []
  let lastHz = 0
  return {
    id: "stock.synth", type: "stock.synth", params: p, latency: 0,
    process(l, r, ctx = {}) {
      const wave = str(p, "waveform", "sine")
      const cutoff = clamp(num(p, "cutoffHz", 4000), 20, sr * 0.49)
      const q = 0.707 + clamp(num(p, "resonance", 0.2), 0, 1.5)
      const tau = (num(p, "glideMs", 0) / 1000) * sr
      for (const ev of ctx.events ?? []) {
        const start = Math.round(ev.offset)
        if (start >= l.length) continue
        const dur = Math.max(0, Math.round(ev.durationFrames))
        const age = Math.max(0, -start) // note began in an earlier block: pre-roll it
        const f0 = noteHz(ev.pitch)
        const v: SynthVoice = {
          start, age, life: 0,
          dur, amp: (clamp(ev.velocity, 1, 127) / 127) ** 2,
          f0, fg: tau >= 1 && lastHz > 0 ? lastHz : f0,
          tau: tau >= 1 ? tau : 0,
          aF: Math.max(0, num(p, "attackS", 0.01) * sr),
          dF: Math.max(0, num(p, "decayS", 0.1) * sr),
          sus: clamp(num(p, "sustain", 0.7), 0, 1),
          rF: Math.max(0, num(p, "releaseS", 0.3) * sr),
          ph: ((age * f0) / sr) % 1,
          filt: new Biq("lp", cutoff, q, 0, sr),
        }
        v.life = Math.max(1, v.dur + v.rF)
        voices.push(v)
        lastHz = f0
      }
      const keep: SynthVoice[] = []
      for (const v of voices) {
        v.filt.set("lp", cutoff, q, 0, sr) // live cutoff/resonance automation
        let age = v.age
        for (let i = Math.max(0, v.start); i < l.length; i++, age++) {
          if (age >= v.life) break
          const f = v.tau > 0 ? v.f0 + (v.fg - v.f0) * Math.exp(-age / v.tau) : v.f0
          v.ph = (v.ph + f / sr) % 1
          const s = v.filt.run(osc(wave, v.ph)) * synthEnv(age, v) * v.amp
          l[i] += s; r[i] += s
        }
        v.age = age
        v.start = 0
        if (age < v.life) keep.push(v)
      }
      voices = keep
    },
    telemetry: () => ({ voices: voices.length }),
  }
}

interface DrumVoice { start: number; age: number; life: number; f0: number; amp: number; ph: number }

const drumDevice = (p: Params, sr: number): Built => {
  let voices: DrumVoice[] = []
  let seedState = 7
  const noise = (): number => {
    seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0
    return seedState / 2147483648 - 1
  }
  return {
    id: "stock.drum", type: "stock.drum", params: p, latency: 0,
    process(l, r, ctx = {}) {
      const pdF = Math.max(1, (num(p, "pitchDecayMs", 40) * sr) / 1000)
      const ndF = Math.max(1, (num(p, "noiseDecayMs", 80) * sr) / 1000)
      const noiseAmt = clamp(num(p, "noise", 0.3), 0, 1)
      const dec = Math.max(pdF, ndF)
      const life = Math.max(8, Math.ceil(3 * dec)) + 1
      for (const ev of ctx.events ?? []) {
        const start = Math.round(ev.offset)
        if (start >= l.length) continue
        const age = Math.max(0, -start)
        const f0 = num(p, "pitchHz", 60) * 2 ** ((clamp(ev.pitch, 0, 127) - 36) / 12)
        voices.push({ start, age, life, f0, amp: clamp(ev.velocity, 1, 127) / 127, ph: ((age * f0) / sr) % 1 })
      }
      const keep: DrumVoice[] = []
      for (const v of voices) {
        let age = v.age
        for (let i = Math.max(0, v.start); i < l.length; i++, age++) {
          if (age >= v.life) break
          // pitch sweeps 2x -> 1x over pitchDecayMs; body and noise decay exponentially
          const f = v.f0 * (1 + Math.exp(-age / pdF))
          v.ph = (v.ph + f / sr) % 1
          const s = (Math.sin(2 * Math.PI * v.ph) * Math.exp((-3 * age) / dec)
            + noiseAmt * noise() * Math.exp((-3 * age) / ndF)) * v.amp
          l[i] += s; r[i] += s
        }
        v.age = age
        v.start = 0
        if (age < v.life) keep.push(v)
      }
      voices = keep
    },
    telemetry: () => ({ voices: voices.length }),
  }
}

interface SamplerVoice { start: number; age: number; life: number; pos: number; speed: number; amp: number; aF: number; dur: number; rF: number }

const samplerDevice = (p: Params, sr: number): Built => {
  let voices: SamplerVoice[] = []
  return {
    id: "stock.sampler", type: "stock.sampler", params: p, latency: 0,
    process(l, r, ctx = {}) {
      const buf = ctx.sample?.[0]
      const tuningSt = num(p, "tuningSt", 0)
      const aF = Math.max(0, (num(p, "attackMs", 0) * sr) / 1000)
      const rF = Math.max(0, (num(p, "releaseMs", 200) * sr) / 1000)
      const group = num(p, "chokeGroup", 0)
      const n0 = voices.length
      for (const ev of ctx.events ?? []) {
        const start = Math.round(ev.offset)
        if (start >= l.length) continue
        if (group > 0) for (const w of voices)
          w.life = Math.min(w.life, w.age + Math.max(0, start - w.start))
        const age = Math.max(0, -start)
        const speed = 2 ** ((clamp(ev.pitch, 0, 127) - 60 + tuningSt) / 12)
        const v: SamplerVoice = {
          start, age, life: 0,
          pos: age * speed, speed, amp: clamp(ev.velocity, 1, 127) / 127,
          aF, dur: Math.max(0, Math.round(ev.durationFrames)), rF,
        }
        const endLife = buf && buf.length > 1 ? (buf.length - 1) / Math.max(speed, 1e-6) : Infinity
        v.life = Math.min(Math.max(1, v.dur + rF), endLife)
        voices.push(v)
      }
      if (!buf || buf.length === 0) {
        for (let k = 0; k < n0; k++) voices[k].age += l.length // no sample this block: in-flight voices age
        voices = voices.slice(0, n0).filter((v) => v.age < v.life)
        return
      }
      const keep: SamplerVoice[] = []
      for (const v of voices) {
        let age = v.age
        for (let i = Math.max(0, v.start); i < l.length; i++, age++) {
          if (age >= v.life) break
          const idx = Math.floor(v.pos)
          if (idx >= buf.length - 1) { v.life = age; break } // sample exhausted
          const frac = v.pos - idx
          const right = ctx.sample?.[1] ?? buf
          const attack = v.aF > 0 ? Math.min(1, Math.min(age, v.dur) / v.aF) : 1
          const release = age < v.dur ? 1 : v.rF > 0 ? 1 - (age - v.dur) / v.rF : 0
          const gain = v.amp * attack * release
          l[i] += (buf[idx] * (1 - frac) + buf[idx + 1] * frac) * gain
          r[i] += (right[idx] * (1 - frac) + right[idx + 1] * frac) * gain
          v.pos += v.speed
        }
        v.age = age
        v.start = 0
        if (age < v.life) keep.push(v)
      }
      voices = keep
    },
    telemetry: () => ({ voices: voices.length }),
  }
}

const BUILDERS: Record<string, (p: Params, sr: number) => Built> = {
  "stock.gain": p => gainDevice(p),
  "stock.eq": eqDevice,
  "stock.compressor": compDevice,
  "stock.delay": delayDevice,
  "stock.reverb": reverbDevice,
  "stock.saturation": satDevice,
  "stock.limiter": limiterDevice,
  "stock.synth": synthDevice,
  "stock.drum": drumDevice,
  "stock.sampler": samplerDevice,
}

function setSpecParam(spec: DeviceDescriptor, p: Params, name: string, value: number): void {
  const s = spec.params.find((x) => x.name === name)
  if (!s) throw new Error(`${spec.id}: unknown param ${name}`)
  if (!Number.isFinite(value)) throw new Error(`${spec.id}: ${name} must be a finite number`)
  if (s.unit === "bool") p[name] = value !== 0
  else if (isEnum(s)) p[name] = s.unit.split("|")[clamp(Math.round(value), 0, s.unit.split("|").length - 1)]
  else p[name] = clamp(value, s.min, s.max)
}

/**
 * Build a stock device. Unknown type throws; sampleRate <= 0 throws.
 * Defaults come from the mixer schema via resolveParams (invalid values fall
 * back to schema default); DSP code clamps its own allocation sizes.
 * setParam validates against the schema and mutates the live params object
 * without rebuilding DSP state.
 */
export function createDevice(type: string, params: Params, sampleRate: number): Device {
  const build = BUILDERS[type]
  if (!build) throw new Error(`unknown device type: ${type}`)
  if (!(sampleRate > 0)) throw new Error(`invalid sample rate: ${sampleRate}`)
  const spec = describe(type)
  if (!spec) throw new Error(`unknown device type: ${type}`)
  const p = resolveParams(type, params)
  const dev = build(p, sampleRate)
  return Object.assign(dev, {
    setParam(name: string, value: number): void { setSpecParam(spec, p, name, value) },
  })
}
