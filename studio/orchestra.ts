// studio/orchestra.ts — original, deterministic procedural orchestral multisamples.
// Strings, winds and brass are built from band-limited additive wavetables plus deterministic
// noise, with detuned ensemble players, velocity-dependent brightness, a crossfaded seamless
// sustain loop and stereo output. No samples on disk: every name is a pure function of its text.
import type { Wav } from "./wav.ts"

export const ORCHESTRA_RATE = 44100
export const ORCHESTRA_FRAMES = 79380 // 1.8 s
export const ORCHESTRA_LOOP_START = 18522 // 0.42 s
export const ORCHESTRA_LOOP_LEN = 35280 // 0.8 s
export const ORCHESTRA_LOOP_END = ORCHESTRA_LOOP_START + ORCHESTRA_LOOP_LEN - 1 // 53801
export const ORCHESTRA_CROSSFADE = 3969 // 0.09 s crossfade folded into the loop tail

export const ORCHESTRA_LAYERS = ["soft", "mid", "hard"] as const
export type OrchestraLayer = (typeof ORCHESTRA_LAYERS)[number]
export type OrchestraFamily = "strings" | "winds" | "brass"

export interface OrchestraLayerSpec {
  name: OrchestraLayer
  lovel: number; hivel: number
  xfIn?: [number, number]; xfOut?: [number, number]
  release: number
}
export interface OrchestraZoneSpec { center: number; low: number; high: number; label: string }
export interface OrchestraFamilySpec {
  family: OrchestraFamily
  preset: string
  summary: string
  zones: OrchestraZoneSpec[]
  layers: OrchestraLayerSpec[]
  velTrack: number
}

const layers = (rel: [number, number, number]): OrchestraLayerSpec[] => [
  { name: "soft", lovel: 1, hivel: 60, xfOut: [42, 60], release: rel[0] },
  { name: "mid", lovel: 42, hivel: 90, xfIn: [42, 60], xfOut: [72, 90], release: rel[1] },
  { name: "hard", lovel: 72, hivel: 127, xfIn: [72, 90], release: rel[2] },
]

const zones = (rows: [center: number, low: number, high: number, label: string][]): OrchestraZoneSpec[] =>
  rows.map(([center, low, high, label]) => ({ center, low, high, label }))

export const ORCHESTRA: Record<OrchestraFamily, OrchestraFamilySpec> = {
  strings: {
    family: "strings", preset: "stock.strings", velTrack: 90,
    summary: "procedural orchestral string section: 5 register zones G1-G6 (cello/contrabass to high violins), 3 velocity layers with equal-power crossfades, micro-detuned bowed ensemble with body resonances and rosin noise, seamless looped sustain and envelope-only release (no release samples)",
    zones: zones([[36, 31, 41, "cello/contrabass"], [48, 42, 53, "cello"], [60, 54, 65, "viola"], [72, 66, 77, "violin II"], [84, 78, 91, "violins high"]]),
    layers: layers([0.34, 0.27, 0.21]),
  },
  winds: {
    family: "winds", preset: "stock.winds", velTrack: 90,
    summary: "procedural orchestral woodwinds: 4 register zones G2-G6 (bassoon/low reed through oboe/clarinet to flute), 3 velocity layers with equal-power crossfades, register-shaped reed and flute spectra, breath noise and onset chiff, seamless looped sustain and envelope-only release (no release samples)",
    zones: zones([[48, 43, 54, "bassoon/low reed"], [60, 55, 66, "oboe/clarinet"], [72, 67, 78, "clarinet/flute"], [84, 79, 91, "flute high"]]),
    layers: layers([0.20, 0.15, 0.11]),
  },
  brass: {
    family: "brass", preset: "stock.brass", velTrack: 90,
    summary: "procedural orchestral brass section: 5 register zones G1-G6 (tuba/horn to high trumpet), 3 velocity layers with equal-power crossfades, micro-detuned ensemble with register formants and onset brightness bloom, seamless looped sustain and envelope-only release (no release samples)",
    zones: zones([[36, 31, 41, "tuba"], [48, 42, 53, "horn/trombone"], [60, 54, 65, "trombone/trumpet"], [72, 66, 77, "trumpet"], [84, 78, 91, "high trumpet"]]),
    layers: layers([0.26, 0.21, 0.16]),
  },
}

const NAME_RE = /^gen\/(strings|winds|brass)_(\d+)_(soft|mid|hard)\.wav$/

export function orchestraSampleName(family: OrchestraFamily, center: number, layer: OrchestraLayer): string {
  return `gen/${family}_${center}_${layer}.wav`
}

export function isOrchestraSampleName(name: string): boolean {
  const m = NAME_RE.exec(name)
  return !!m && ORCHESTRA[m[1] as OrchestraFamily].zones.some((z) => z.center === Number(m[2]))
}

/** Built-in orchestral sample by SFZ name, or undefined for any other name. */
export function orchestraSample(name: string): Wav | undefined {
  const m = NAME_RE.exec(name)
  if (!m) return undefined
  const family = m[1] as OrchestraFamily
  const center = Number(m[2])
  const layerIdx = ORCHESTRA_LAYERS.indexOf(m[3] as OrchestraLayer)
  const spec = ORCHESTRA[family]
  const zone = spec.zones.find((z) => z.center === center)
  if (!zone || layerIdx < 0) return undefined
  return synthesize(family, zone, layerIdx)
}

// ---- synthesis -------------------------------------------------------------------

const TAU = Math.PI * 2
const TABLE = 4096
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const lcg = (seed: number) => {
  let s = seed >>> 0
  return (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2147483648 - 1 }
}
const gaussLog = (f: number, peak: number, width: number): number => {
  const d = Math.log(f / peak) / width
  return Math.exp(-d * d)
}
const seedOf = (family: OrchestraFamily, center: number, layer: number): number =>
  (family === "strings" ? 0x51f15e : family === "winds" ? 0x771d5 : 0xb4a55) ^ (center * 2654435761) ^ (layer * 40503)

interface Tables { base: Float32Array; edge: Float32Array }

/** Band-limited single-cycle tables (RMS 1), built with rotating phasors (no per-sample trig). */
function makeTables(baseAmps: number[], edgeAmps: number[], phases: number[]): Tables {
  const accA = new Float64Array(TABLE), accB = new Float64Array(TABLE)
  for (let hi = 0; hi < baseAmps.length; hi++) {
    const h = hi + 1
    const a = baseAmps[hi]!, b = edgeAmps[hi]!
    if (a === 0 && b === 0) continue
    const step = (TAU * h) / TABLE
    let s = Math.sin(phases[hi]!), c = Math.cos(phases[hi]!)
    const sn = Math.sin(step), cs = Math.cos(step)
    for (let i = 0; i < TABLE; i++) {
      accA[i] = accA[i]! + a * s
      accB[i] = accB[i]! + b * s
      const ns = s * cs + c * sn
      c = c * cs - s * sn
      s = ns
    }
  }
  const norm = (acc: Float64Array): Float32Array => {
    let p = 0
    for (let i = 0; i < TABLE; i++) p += acc[i]! * acc[i]!
    const g = 1 / Math.sqrt(Math.max(p / TABLE, 1e-18))
    const out = new Float32Array(TABLE + 1)
    for (let i = 0; i < TABLE; i++) out[i] = acc[i]! * g
    out[TABLE] = out[0]!
    return out
  }
  return { base: norm(accA), edge: norm(accB) }
}

interface PlayerSpec {
  cents: number; pan: number; amp: number
  vibRate: number; vibDepth: number; vibDelay: number; vibFade: number; vibPhase: number; phase: number
}

interface Recipe {
  baseAmps: number[]; edgeAmps: number[]; phases: number[]
  attack: number
  edgeAtk: number; edgeSus: number; edgeTau: number
  noiseMode: "rosin" | "breath" | "air"
  noiseAmp: number; noiseAtk: number; noiseTau: number
  players: PlayerSpec[]
  maxH: number
}

function recipe(family: OrchestraFamily, zone: OrchestraZoneSpec, layerIdx: number): Recipe {
  const center = zone.center
  const f0 = 440 * 2 ** ((center - 69) / 12)
  const topShift = 2 ** ((zone.high - center) / 12)
  const capH = family === "brass" ? 36 : family === "winds" ? 28 : 32
  const maxH = Math.max(1, Math.min(capH, Math.floor((0.45 * ORCHESTRA_RATE) / (f0 * topShift))))
  const seed = seedOf(family, center, layerIdx)
  const rng = lcg(seed)
  const baseAmps: number[] = [], edgeAmps: number[] = [], phases: number[] = []
  const highness = clamp((center - 36) / 48, 0, 1)

  for (let hi = 0; hi < maxH; hi++) {
    const h = hi + 1, f = f0 * h
    let a: number
    if (family === "strings") {
      const f1 = 190 + 180 * highness, f2 = 700 + 550 * highness, f3 = 2200 + 900 * highness
      const p = [2.05, 1.58, 1.2][layerIdx]! - 0.08 * highness
      const weight = 0.55 + 1.15 * gaussLog(f, f1, 0.55) + 0.55 * gaussLog(f, f2, 0.45) + 0.3 * gaussLog(f, f3, 0.4)
      a = weight / h ** p
    } else if (family === "winds") {
      if (center <= 54) {
        const p = [1.75, 1.35, 1.05][layerIdx]! - 0.05 * highness
        const weight = 0.7 + 0.95 * gaussLog(f, 480, 0.45) + 0.55 * gaussLog(f, 1250, 0.4)
        a = (h % 2 === 1 ? 1.18 : 0.82) * weight / h ** p
      } else if (center <= 72) {
        const p = [1.58, 1.24, 0.96][layerIdx]! - 0.04 * highness
        const weight = 0.62 + 1.25 * gaussLog(f, 1050, 0.4) + 0.7 * gaussLog(f, 2600, 0.36)
        a = (h % 2 === 1 ? 1.08 : 0.92) * weight / h ** p
      } else {
        const p = [2.05, 1.72, 1.38][layerIdx]! - 0.04 * highness
        const weight = 0.9 + 0.55 * gaussLog(f, 600, 0.7) + 0.3 * gaussLog(f, 2400, 0.5)
        a = weight / h ** p
      }
      if (h === 1) a *= 1.55 // keep the fundamental authoritative across low-register layers
    } else {
      let p: number, f1: number, f2: number, f3: number
      if (center <= 48) { p = [2.1, 1.62, 1.12][layerIdx]!; f1 = 260; f2 = 750; f3 = 1800 }
      else if (center <= 60) { p = [1.9, 1.4, 0.96][layerIdx]!; f1 = 350; f2 = 1050; f3 = 2500 }
      else { p = [1.72, 1.24, 0.86][layerIdx]!; f1 = 480; f2 = 1500; f3 = 3000 }
      const weight = 0.5 + 1.1 * gaussLog(f, f1, 0.48) + 0.8 * gaussLog(f, f2, 0.4) + 0.55 * gaussLog(f, f3, 0.38)
      a = weight / h ** p
      if (h === 1) a *= 1.6 // brass fundamentals stay centred under the formants
    }
    baseAmps.push(Math.max(1e-7, a))
    edgeAmps.push(Math.max(1e-7, a * h ** 0.55))
    phases.push((hi * 1.93 + center * 0.37 + layerIdx * 0.91 + (family.length * 0.61)) % TAU + (rng() * 0.25))
  }

  let players: PlayerSpec[]
  const mk = (cents: number[], pans: number[], amps: number[], vibDepth: number, vibDelay: number, vibFade: number): PlayerSpec[] => {
    const arr = cents.map((c, i) => ({
      cents: c, pan: pans[i]!, amp: amps[i]!,
      vibRate: 5.0 + rng() * 0.9, vibDepth: vibDepth * (0.7 + 0.6 * Math.abs(rng())),
      vibDelay: vibDelay * (0.75 + 0.5 * Math.abs(rng())), vibFade,
      vibPhase: rng() * TAU, phase: Math.abs(rng()) * 0.04,
    }))
    const scale = 1 / Math.sqrt(arr.reduce((s, p) => s + p.amp * p.amp, 0))
    for (const p of arr) p.amp *= scale
    return arr
  }

  if (family === "strings") {
    const a = [0.14, 0.085, 0.05][layerIdx]!
    const edgeAtk = [0.18, 0.26, 0.34][layerIdx]!, edgeSus = [0.03, 0.06, 0.1][layerIdx]!, edgeTau = [0.12, 0.09, 0.07][layerIdx]!
    const noiseAmp = [0.018, 0.011, 0.007][layerIdx]!
    players = mk([-0.36, -0.22, -0.08, 0.08, 0.22, 0.36], [-0.72, -0.43, -0.12, 0.14, 0.44, 0.7], [0.82, 0.95, 1, 0.97, 0.9, 0.78], 0.0038, 0.22, 0.22)
    return { baseAmps, edgeAmps, phases, attack: a, edgeAtk, edgeSus, edgeTau, noiseMode: "rosin", noiseAmp, noiseAtk: 0, noiseTau: 0.03, players, maxH }
  }
  if (family === "winds") {
    const a = [0.075, 0.045, 0.026][layerIdx]!
    const edgeAtk = [0.22, 0.32, 0.45][layerIdx]!, edgeSus = [0.04, 0.08, 0.14][layerIdx]!, edgeTau = [0.06, 0.05, 0.04][layerIdx]!
    const noiseAmp = [0.032, 0.022, 0.014][layerIdx]!, noiseAtk = [0.9, 0.7, 0.45][layerIdx]!
    players = mk([0, 0], [-0.18, 0.18], [0.9, 1], 0.0034, 0.14, 0.18)
    return { baseAmps, edgeAmps, phases, attack: a, edgeAtk, edgeSus, edgeTau, noiseMode: "breath", noiseAmp, noiseAtk, noiseTau: 0.07, players, maxH }
  }
  const a = [0.07, 0.042, 0.028][layerIdx]!
  const edgeAtk = [0.18, 0.38, 0.62][layerIdx]!, edgeSus = [0.04, 0.12, 0.22][layerIdx]!, edgeTau = [0.16, 0.12, 0.085][layerIdx]!
  const noiseAmp = [0.01, 0.006, 0.004][layerIdx]!, noiseAtk = [0.5, 0.4, 0.25][layerIdx]!
  players = mk([-0.3, -0.1, 0.1, 0.3], [-0.55, -0.18, 0.2, 0.58], [0.85, 1, 1, 0.9], 0.0011, 0.34, 0.25)
  return { baseAmps, edgeAmps, phases, attack: a, edgeAtk, edgeSus, edgeTau, noiseMode: "air", noiseAmp, noiseAtk, noiseTau: 0.04, players, maxH }
}

function synthesize(family: OrchestraFamily, zone: OrchestraZoneSpec, layerIdx: number): Wav {
  const sr = ORCHESTRA_RATE
  const n = ORCHESTRA_FRAMES
  const rec = recipe(family, zone, layerIdx)
  const tables = makeTables(rec.baseAmps, rec.edgeAmps, rec.phases)
  const L = new Float32Array(n), R = new Float32Array(n)
  const f0 = 440 * 2 ** ((zone.center - 69) / 12)
  const edgeDecay = Math.exp(-1 / (rec.edgeTau * sr))

  for (const p of rec.players) {
    let phase = p.phase
    const inc0 = (f0 * 2 ** (p.cents / 1200)) / sr
    const panAngle = ((p.pan + 1) * Math.PI) / 4
    const gl = Math.cos(panAngle) * p.amp, gr = Math.sin(panAngle) * p.amp
    const vstep = (TAU * p.vibRate) / sr
    const vcs = Math.cos(vstep), vsn = Math.sin(vstep)
    let vs = Math.sin(p.vibPhase), vc = Math.cos(p.vibPhase)
    const delayF = Math.round(p.vibDelay * sr), fadeF = Math.max(1, Math.round(p.vibFade * sr))
    const edge0 = rec.edgeAtk - rec.edgeSus
    let edgeT = edge0
    for (let i = 0; i < n; i++) {
      let vig = 0
      if (i >= delayF) { vig = (i - delayF) / fadeF; if (vig > 1) vig = 1 }
      const vidx = phase * TABLE
      const i0 = vidx | 0, frac = vidx - i0
      const base = tables.base[i0]! + frac * (tables.base[i0 + 1]! - tables.base[i0]!)
      const edge = rec.edgeSus + edgeT
      const bright = tables.edge[i0]! + frac * (tables.edge[i0 + 1]! - tables.edge[i0]!)
      const s = base + edge * bright
      L[i] = L[i]! + s * gl
      R[i] = R[i]! + s * gr
      phase += inc0 * (1 + p.vibDepth * vig * vs)
      phase -= Math.floor(phase)
      edgeT *= edgeDecay
      const ns = vs * vcs + vc * vsn
      vc = vc * vcs - vs * vsn
      vs = ns
    }
  }

  // Deterministic per-channel shaped noise: rosin (strings), breath (winds), air (brass).
  const [fcF, fcS] = rec.noiseMode === "rosin" ? [4200, 900] : rec.noiseMode === "breath" ? [3200, 650] : [1800, 280]
  const aF = 1 - Math.exp((-TAU * fcF) / sr), aS = 1 - Math.exp((-TAU * fcS) / sr)
  const rL = lcg(seedOf(family, zone.center, layerIdx) ^ 0x1234567), rR = lcg(seedOf(family, zone.center, layerIdx) ^ 0x7654321)
  let lpFL = 0, lpSL = 0, lpFR = 0, lpSR = 0
  const attackF = Math.max(1, Math.round(rec.attack * sr))
  const noiseDecay = Math.exp(-1 / (rec.noiseTau * sr))
  let noiseT = rec.noiseAtk
  const noiseGain = rec.noiseAmp * 2.2
  for (let i = 0; i < n; i++) {
    const wl = rL(), wr = rR()
    lpFL += aF * (wl - lpFL); lpSL += aS * (wl - lpSL)
    lpFR += aF * (wr - lpFR); lpSR += aS * (wr - lpSR)
    const nG = noiseGain * (1 + noiseT)
    let env = 1
    if (i < attackF) { const u = i / attackF; env = u * u * (3 - 2 * u) }
    L[i] = (L[i]! + (lpFL - lpSL) * nG) * env
    R[i] = (R[i]! + (lpFR - lpSR) * nG) * env
    noiseT *= noiseDecay
  }

  // Fold the last 0.09 s of the loop into the audio just before loop_start so the wrap
  // from loop_end to loop_start is sample-continuous in value and slope.
  const S = ORCHESTRA_LOOP_START, E = ORCHESTRA_LOOP_END, N = ORCHESTRA_CROSSFADE
  for (const ch of [L, R]) {
    for (let k = 0; k < N; k++) {
      const tail = E - N + 1 + k
      const head = S - N + k
      const w = (k + 1) / N
      ch[tail] = ch[tail]! * (1 - w) + ch[head]! * w
    }
  }

  // Normalize the sustained region to -16 dBFS RMS (stereo average), then guard the peaks.
  const wa = Math.round(0.25 * sr), wb = Math.round(1.35 * sr)
  let power = 0
  for (let i = wa; i < wb; i++) power += L[i]! * L[i]! + R[i]! * R[i]!
  const rms = Math.sqrt(power / (2 * (wb - wa)))
  let gain = 10 ** (-16 / 20) / Math.max(rms, 1e-12)
  let peak = 0
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(L[i]!) * gain, Math.abs(R[i]!) * gain)
  if (peak > 0.95) gain *= 0.95 / peak
  for (let i = 0; i < n; i++) { L[i] = L[i]! * gain; R[i] = R[i]! * gain }
  return { channels: [L, R], sampleRate: sr }
}
