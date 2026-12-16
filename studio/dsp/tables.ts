// studio/dsp/tables.ts — read-only wavetables for DSL v3 (`const tables`, readTable, readTable2D).
// Pure and deterministic: built-in banks come from additive Fourier synthesis (no binary assets);
// project assets are decoded by the host (library.ts) and arrive here as plain sample arrays.
// The reference readers below are the semantics the WASM emitter in compiler.ts must match.

export const MAX_TABLE_SAMPLES = 2_097_152 // 16 MB of f64 — the whole DSP memory budget; compile enforces the real total
export const MAX_TABLE_FRAMES = 1024
export const MAX_INLINE_SAMPLES = 8192 // literal arrays in source or in a device binding

const FRAME = 2048
const BANKS = {
  analog_morph: { frames: 16, maxH: 64, build: analogMorph },
  vocal_formant: { frames: 8, maxH: 64, build: vocalFormant },
  glass_bell: { frames: 8, maxH: 48, build: glassBell },
} as const
export type BuiltinTable = keyof typeof BANKS
export const BUILTIN_TABLES = Object.keys(BANKS) as BuiltinTable[]

/** What a device may bind to a table name: a ref string ("builtin:x", "asset:<sha256>", bare sha256),
 *  a literal sample array, or { ref | data, frames }. Host-decoded assets arrive as { data, frames }. */
export type TableBinding = string | ArrayLike<number> | { ref?: string; data?: ArrayLike<number>; frames?: number }
export interface TableData { data: ArrayLike<number>; frames: number }
export interface TableShape { length: number; frames: number }
/** The layout entry compiler.ts reports for every declared table (inline data only for literal arrays). */
export interface TableDecl {
  name: string
  kind: "builtin" | "asset" | "inline" | "slot"
  ref?: string
  frames: number
  length: number
  resolved: boolean
  inline?: number[]
}

export type TableRef = { kind: "builtin"; name: BuiltinTable } | { kind: "asset"; hash: string }
/** "builtin:<name>", "asset:<sha256>" or a bare sha256; undefined when the text is neither. */
export function parseTableRef(ref: string): TableRef | undefined {
  const b = /^builtin:(.+)$/.exec(ref)
  if (b) return Object.hasOwn(BANKS, b[1]!) ? { kind: "builtin", name: b[1] as BuiltinTable } : undefined
  const a = /^(?:asset:)?([a-f0-9]{64})$/.exec(ref)
  return a ? { kind: "asset", hash: a[1]! } : undefined
}

export function builtinShape(name: BuiltinTable): TableShape {
  return { length: BANKS[name].frames * FRAME, frames: BANKS[name].frames }
}

// ---- built-in banks (additive, band-limited to maxH harmonics, zero DC, equal RMS) ----

const bankCache = new Map<BuiltinTable, Float64Array>()
export function builtinTable(name: BuiltinTable): TableData {
  let data = bankCache.get(name)
  if (!data) {
    const { frames, maxH, build } = BANKS[name]
    data = new Float64Array(frames * FRAME)
    for (let k = 0; k < frames; k++) {
      const amps = new Float64Array(maxH + 1)
      build(k, frames, amps)
      data.set(synth(amps, maxH), k * FRAME)
    }
    bankCache.set(name, data)
  }
  return { data, frames: BANKS[name].frames }
}

/** Sum of sines with Lanczos sigma smoothing, scaled to RMS 0.5 (and peak <= 1). */
function synth(amps: Float64Array, maxH: number): Float64Array {
  const out = new Float64Array(FRAME)
  for (let h = 1; h <= maxH; h++) {
    const a = amps[h]! * Math.sin(Math.PI * h / (maxH + 1)) / (Math.PI * h / (maxH + 1))
    if (a === 0) continue
    for (let n = 0; n < FRAME; n++) out[n] += a * Math.sin(2 * Math.PI * h * n / FRAME)
  }
  let sum = 0, peak = 0
  for (let n = 0; n < FRAME; n++) { sum += out[n]! * out[n]!; peak = Math.max(peak, Math.abs(out[n]!)) }
  const g = Math.min(0.5 / Math.sqrt(sum / FRAME), 1 / peak)
  for (let n = 0; n < FRAME; n++) out[n] *= g
  return out
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

/** sine -> triangle -> saw -> square. */
function analogMorph(k: number, frames: number, amps: Float64Array): void {
  const s = (k / (frames - 1)) * 3
  const seg = Math.min(2, Math.floor(s)), t = s - seg
  const shape = (i: number, h: number): number => {
    const odd = h % 2 === 1
    if (i === 0) return h === 1 ? 1 : 0
    if (i === 1) return odd ? ((h % 4 === 1 ? 1 : -1) * 8) / (Math.PI * Math.PI * h * h) : 0
    if (i === 2) return 2 / (Math.PI * h) * (h % 2 === 1 ? 1 : -1)
    return odd ? 4 / (Math.PI * h) : 0
  }
  for (let h = 1; h < amps.length; h++) amps[h] = lerp(shape(seg, h), shape(seg + 1, h), t)
}

/** Vowel sweep a -> e -> i -> o -> u: three formants over a 110 Hz glottal-like source. */
function vocalFormant(k: number, frames: number, amps: Float64Array): void {
  const vowels = [[800, 1150, 2900], [400, 1600, 2700], [270, 2140, 2950], [450, 800, 2830], [325, 700, 2700]]
  const s = (k / (frames - 1)) * (vowels.length - 1)
  const i = Math.min(vowels.length - 2, Math.floor(s)), t = s - i
  const f = vowels[i]!.map((x, j) => lerp(x, vowels[i + 1]![j]!, t))
  const gain = [1, 0.55, 0.25], bw = [90, 110, 160]
  for (let h = 1; h < amps.length; h++) {
    let env = 0
    for (let j = 0; j < 3; j++) env += gain[j]! / (1 + ((h * 110 - f[j]!) / bw[j]!) ** 2)
    amps[h] = env / Math.pow(h, 0.7)
  }
}

/** Soft sine-like strike brightening into a glassy, partial-rich ring. */
function glassBell(k: number, frames: number, amps: Float64Array): void {
  const decay = lerp(0.38, 0.05, k / (frames - 1))
  for (let h = 1; h < amps.length; h++) {
    const accent = h === 4 || h === 7 || h === 11 || h === 16 ? 1.8 : 1
    amps[h] = accent * Math.exp(-h * decay) / Math.pow(h, 0.4)
  }
}

// ---- binding resolution ------------------------------------------------------

export interface ResolvedTable extends TableData { name: string }

const bindingParts = (b: TableBinding): { ref?: string; data?: ArrayLike<number>; frames?: number } =>
  typeof b === "string" ? { ref: b } : "length" in b && typeof b.length === "number" ? { data: b } : b as { ref?: string; data?: ArrayLike<number>; frames?: number }

/**
 * Resolve every declared table to sample data: a device binding wins over the source declaration.
 * Built-ins and literal arrays resolve here; asset hashes need `loadAsset` (the host's decoder) and
 * throw otherwise. Returns data keyed by table name; layout checks (size, frames, finiteness) are
 * enforced here so a bad table never reaches linear memory.
 */
export function materializeTables(
  decls: readonly TableDecl[],
  bindings: Record<string, TableBinding> | undefined,
  loadAsset?: (hash: string) => ArrayLike<number>,
): Record<string, ResolvedTable> {
  const known = new Set(decls.map((d) => d.name))
  for (const name of Object.keys(bindings ?? {}))
    if (!known.has(name)) throw new Error(`dsl: unknown table "${name}" (declared: ${[...known].join(", ") || "none — add const tables = { ... }"})`)
  const out: Record<string, ResolvedTable> = {}
  for (const d of decls) {
    const bound = bindings && Object.hasOwn(bindings, d.name) ? bindingParts(bindings[d.name]!) : undefined
    let data: ArrayLike<number> | undefined = bound?.data
    let frames = bound?.frames ?? d.frames
    const ref = bound?.ref ?? (data ? undefined : d.ref)
    if (!data && ref === undefined && d.kind === "inline") data = d.inline
    if (!data && ref !== undefined) {
      const r = parseTableRef(ref)
      if (!r) throw new Error(`dsl: table "${d.name}" ref ${JSON.stringify(ref)} must be builtin:<${BUILTIN_TABLES.join("|")}>, asset:<sha256> or a sha256`)
      if (r.kind === "builtin") {
        const b = builtinTable(r.name)
        data = b.data
        if (bound?.frames !== undefined && bound.frames !== b.frames)
          throw new Error(`dsl: table "${d.name}" builtin:${r.name} has ${b.frames} frames, not ${bound.frames}`)
        frames = b.frames
      } else if (loadAsset) data = loadAsset(r.hash)
      else throw new Error(`dsl: table "${d.name}" needs asset ${r.hash}; the host resolves project assets (library.tableInputs) or pass data`)
    }
    if (!data) throw new Error(`dsl: table "${d.name}" is not bound; pass device tables: { ${d.name}: "<sha256>" | "builtin:<name>" | [samples] }`)
    checkShape(d.name, data.length, frames)
    for (let i = 0; i < data.length; i++)
      if (!Number.isFinite(data[i])) throw new Error(`dsl: table "${d.name}" sample ${i} is not finite`)
    out[d.name] = { name: d.name, data, frames }
  }
  return out
}

export function checkShape(name: string, length: number, frames: number): void {
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_TABLE_FRAMES)
    throw new Error(`dsl: table "${name}" frames must be an integer in 1..${MAX_TABLE_FRAMES}`)
  if (!Number.isInteger(length) || length > MAX_TABLE_SAMPLES)
    throw new Error(`dsl: table "${name}" has ${length} samples, limit is ${MAX_TABLE_SAMPLES}`)
  if (length % frames !== 0 || length / frames < 2)
    throw new Error(`dsl: table "${name}" ${length} samples do not split into ${frames} frame${frames === 1 ? "" : "s"} of at least 2`)
}

// ---- reference readers (the interpreter-side semantics) -----------------------

/** Wrap to [0, 1); NaN and +-Infinity read as 0. */
export function wrapPhase(phase: number): number {
  const x = phase - Math.floor(phase)
  return x >= 0 && x < 1 ? x : 0
}

/** 4-point cubic Hermite (Catmull-Rom) read of one cyclic frame at an already-wrapped phase. */
export function hermiteFrame(data: ArrayLike<number>, base: number, len: number, x: number): number {
  const pos = x * len
  const fi = Math.min(Math.floor(pos), len - 1)
  const f = pos - fi
  const y0 = data[base + (fi + len - 1) % len]!, y1 = data[base + fi]!
  const y2 = data[base + (fi + 1) % len]!, y3 = data[base + (fi + 2) % len]!
  const c1 = 0.5 * (y2 - y0)
  const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2)
  return ((c3 * f + c2) * f + c1) * f + y1
}

/** readTable(t, phase): frame 0 of the table as one cycle. */
export function readTableRef(t: TableData, phase: number): number {
  return hermiteFrame(t.data, 0, t.data.length / t.frames, wrapPhase(phase))
}

/** readTable2D(t, morph, phase): morph clamped to [0,1] (NaN reads 0), linear between adjacent frames. */
export function readTable2DRef(t: TableData, morph: number, phase: number): number {
  const len = t.data.length / t.frames
  const x = wrapPhase(phase)
  const m = morph >= 0 ? Math.min(morph, 1) : 0
  if (t.frames === 1) return hermiteFrame(t.data, 0, len, x)
  const mp = m * (t.frames - 1)
  const fa = Math.min(Math.floor(mp), t.frames - 1)
  const fb = Math.min(fa + 1, t.frames - 1)
  const a = hermiteFrame(t.data, fa * len, len, x)
  const b = hermiteFrame(t.data, fb * len, len, x)
  return a + (b - a) * (mp - fa)
}
