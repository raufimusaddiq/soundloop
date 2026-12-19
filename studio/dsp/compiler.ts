// studio/dsp/compiler.ts — compile the restricted PsychoScript DSP subset to WebAssembly.
// One language, two execution modes: the same patch runs in the confined interpreter
// (slow reference, built-ins supplied as host globals) or compiled to sandboxed WASM.
import { parseProgram } from "psychoscript"
import { modelHelpers } from "./modeling.ts"
import { Asm, F64, I32, WasmBuilder, type FuncBody } from "./wasm.ts"
import { BUILTIN_TABLES, MAX_INLINE_SAMPLES, MAX_TABLE_FRAMES, builtinShape, checkShape, parseTableRef, type BuiltinTable, type TableDecl, type TableShape } from "./tables.ts"

export interface DslErrorInfo {
  line: number
  col: number
  message: string
  hint?: string
}

export class DslCompileError extends Error {
  line: number
  col: number
  hint?: string
  private detail: string
  constructor(info: DslErrorInfo) {
    super(`${info.line}:${info.col} ${info.message}${info.hint ? ` — ${info.hint}` : ""}`)
    this.name = "DslCompileError"
    this.line = info.line
    this.col = info.col
    this.hint = info.hint
    this.detail = info.message
  }
  info(): DslErrorInfo {
    return { line: this.line, col: this.col, message: this.detail, ...(this.hint ? { hint: this.hint } : {}) }
  }
}

export interface DslParam {
  name: string
  min: number
  max: number
  default: number
  unit: string
}

export interface DslDescription {
  kind: "instrument" | "effect"
  /** True when the instrument's voice() returns [outL, outR] (scalar returns stay dual-mono). */
  stereoVoice: boolean
  polyphony: number
  params: DslParam[]
  state: string[]
  stateArrays: Record<string, number>
  delays: Record<string, number>
  /** Declared `const tables` (absent when none). Size is final only when resolved; asset/slot tables report it once bound. */
  tables?: { name: string; kind: TableDecl["kind"]; ref?: string; frames: number; length?: number }[]
}

export interface DslLayout {
  memoryBytes: number
  pages: number
  maxBlock: number
  maxEvents: number
  eventsOffset: number
  eventStride: number
  srOffset: number
  bpmOffset: number
  eventCountOffset: number
  maxEventsOffset: number
  paramsOffset: number
  paramOffsets: Record<string, number>
  stateBase: number
  voiceStride: number
  polyphony: number
  outL: number
  outR: number
  inL: number
  inR: number
  scL: number
  scR: number
  params: DslParam[]
  state: { name: string; initial: number }[]
  delays: { name: string; max: number; ptrRel: number; bufRel: number }[]
  /** Read-only wavetable section: one entry per `const tables` name, f64 samples at `offset` (written by the device, never by compiled code). */
  tables: (TableDecl & { offset: number })[]
  mode: "instrument" | "effect"
}

export interface DslWork {
  perFrameOps: number
  spawnOps: number
}

export interface CompiledDsl {
  bytes: Uint8Array
  layout: DslLayout
  description: DslDescription
  work: DslWork
  /** Lazily compiled WebAssembly.Module for `bytes` (shared across devices). */
  module?: WebAssembly.Module
}

/** Windows-authored sources use CRLF; PsychoScript/parser error positions and
 *  patch metadata assume LF. Normalize once at every source entry point. */
export function normalizeNewlines(source: string): string {
  return source.replace(/\r\n?/g, "\n")
}

export function dslModule(compiled: CompiledDsl): WebAssembly.Module {
  return (compiled.module ??= new WebAssembly.Module(compiled.bytes as any))
}

export type CompileResult = { ok: true; compiled: CompiledDsl } | { ok: false; error: DslErrorInfo }

// All memory arithmetic deliberately avoids 32-bit bitwise ops: delay/voice totals can
// exceed 2**31 before the 16 MB budget check and `(n + 7) & ~7` would wrap.
const align8 = (n: number): number => {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`DSP memory layout overflow: ${n}`)
  const out = Math.ceil(n / 8) * 8
  if (!Number.isSafeInteger(out)) throw new RangeError(`DSP memory layout overflow: ${n}`)
  return out
}
export const MAX_SOURCE_BYTES = 32 * 1024
export const MAX_MEMORY_BYTES = 16 * 1024 * 1024
export const MAX_VOICES = 32
export const MAX_REPEAT = 64
export const MAX_BLOCK = 1024
export const MAX_EVENTS = 512
/** Event record (f64 slots 0..5): offset, pitch|cc|key, velocity|value, durationFrames, kind, legato|expression type.
 *  Slots 8..15 hold the note's bendCents and expression ramps as [from, delta, startFrame, inverseFrames]. */
export const EVENT_STRIDE = 128
export const EVENT_KIND = { note: 0, cc: 1, pitchBend: 2, noteExpression: 3 } as const
export const EXPR_TYPE = { tuning: 0, pan: 1, pressure: 2, brightness: 3 } as const
/** Track-level controller slots in the module header (f64): CC11 expression, CC1 mod, CC64 sustain, pitch bend (semitones), CC74. */
export const CONTROL_SLOT = { expr: 24, mod: 32, sustain: 40, bend: 48, bright: 56 } as const
/** Per-voice header: active i32 @0; age 8, dur 16, freq 24, vel 32, rel 40; note expression 48..95; pitch/ramp state 96..191; state follows. */
const VOICE_HEADER = 192
const VH = { bend: 48, pressure: 56, bright: 64, pan: 72, legato: 80, key: 88, pitch: 96, bendCents: 104, gain: 112, unbentHz: 120 } as const
/** Independent per-note ramps copied from the event: bendCents then expression, 4 f64 each. */
const BEND = 128, EXPRESSION = 160
const HEADER = 64
const EVENTS_OFFSET = HEADER
const PARAMS_OFFSET = align8(EVENTS_OFFSET + MAX_EVENTS * EVENT_STRIDE)
const MAX_OPS = 250_000
// Worst-case expanded operations per output sample, counting polyphony voices and helper
// call sites (helpers are expanded recursively in the static estimate). Together with
// fixed <=64 loops and the recursion rejection this bounds every process() call.
export const MAX_SAMPLE_OPS = 50_000
// Fixed overhead model for the generated process() wrapper and voice spawn/init.
// Counted in the same abstract "operations" as staticWork() (AST nodes/unrolled body ops).
const VOICE_FRAME_OPS = 50 // per voice per sample: slot addrs, active/age checks, age update, sum (stereo: two sums), bend/expression ramps
const EVENT_FRAME_OPS = 8 // per sample: event-due loop check
const EFFECT_FRAME_OPS = 8 // per sample: process() call + loop + input/output moves
const SPAWN_BASE_OPS = 64 // voice scan setup + header fields (freq/dur/vel/rel/seed) and ramp copies
const SPAWN_SCAN_PER_VOICE_OPS = 6 // free/oldest slot scan per polyphony slot
const SPAWN_STATE_OP = 2 // state init store per state variable
const PINK_SLOTS = 7 // Kellet pink-noise state slots (b0..b6), zeroed per voice spawn
const SPAWN_PINK_OPS = 2 // one zero store per pink slot
const SPAWN_DELAY_SETUP_OPS = 4 // delay ptr reset + clear-loop scaffolding
const SPAWN_DELAY_CLEAR_OP = 1 // one store per cleared delay sample

// expAdsr curves (shared with stock.synth): normalized exponential rise/fall.
const ENV_K = 4
const ENV_E4 = Math.exp(-ENV_K)
// Pink-noise output scale: Kellet raw rms ~1.75 with symmetric white -> ~0.44 rms.
const PINK_SCALE = 0.25

const MATH_FUNCS = ["sin", "cos", "tan", "tanh", "exp", "log", "pow", "sqrt", "abs", "sign", "min", "max", "floor", "ceil", "round"]
const BUILTINS = ["fract", "clamp", "saw", "square", "tri", "noise", "adsr", "expAdsr", "pinkNoise", "readDelay", "writeDelay", "readTable", "readTable2D"]
const MODEL_OPS = new Map([["resonate", 96], ["waveguide", 100], ["reflect", 36], ["coupledBody", 360], ["svf", 64], ["ladder", 80], ["pinkNoise", 48], ["expAdsr", 40], ["readTable", 124], ["readTable2D", 244]])
// v.pitch is the scheduled MIDI note number (after clip transpose), not Hz.
const VOICE_FIELDS = ["freq", "pitch", "bendCents", "expression", "gate", "vel", "age", "duration", "releaseAge", "voiceId", "sr", "bpm", "bend", "expr", "mod", "pressure", "bright", "sustain", "legato", "pan"]
const RESERVED_TOP = ["params", "state", "delays", "tables", "polyphony", "Math", "voice", "process"]
const IMPORT_FUNCS = ["sin", "cos", "tan", "tanh", "exp", "log", "pow"]
const impIndex: Record<string, number> = { sin: 0, cos: 1, tan: 2, tanh: 3, exp: 4, log: 5, pow: 6 }

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function loc(node: any): { line: number; col: number } {
  const s = node?.loc?.start
  return s ? { line: s.line, col: s.column + 1 } : { line: 1, col: 1 }
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[b.length]!
}
function closest(name: string, options: string[]): string | undefined {
  let best: string | undefined
  let bestD = Infinity
  for (const o of options) {
    const d = levenshtein(name.toLowerCase(), o.toLowerCase())
    const limit = Math.max(1, Math.floor(Math.max(name.length, o.length) / 2))
    if (d < bestD && d <= limit) { bestD = d; best = o }
  }
  return best
}

class Ctx {
  asm: Asm
  kind: "helper" | "voice" | "effect" = "helper"
  scopes: Map<string, { idx: number; mutable: boolean }>[] = [new Map()]
  special = { v: "", p: "", s: "", d: "", ctx: "", inL: "", inR: "", t: "" }
  helperParams: string[] = []
  i32Locals = new Set<number>()
  cache = new Map<string, number>()
  constructor(paramCount: number) { this.asm = new Asm(paramCount) }
  push(): void { this.scopes.push(new Map()) }
  pop(): void { this.scopes.pop() }
  declare(name: string, idx: number, mutable: boolean): void {
    const cur = this.scopes[this.scopes.length - 1]!
    if (cur.has(name)) throw new Error(`duplicate local ${name}`)
    cur.set(name, { idx, mutable })
  }
  lookup(name: string): { idx: number; mutable: boolean } | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const hit = this.scopes[i]!.get(name)
      if (hit) return hit
    }
    return undefined
  }
  allLocals(): string[] {
    const out: string[] = []
    for (const s of this.scopes) for (const k of s.keys()) out.push(k)
    return out
  }
  /** Emit a value once into a local and reuse it (params/voice fields are immutable during a call). */
  cached(key: string, emit: () => void): void {
    const hit = this.cache.get(key)
    if (hit !== undefined) { this.asm.localGet(hit); return }
    emit()
    const l = this.asm.newLocal(F64)
    this.asm.localSet(l)
    this.cache.set(key, l)
    this.asm.localGet(l)
  }
}

interface HelperInfo {
  name: string
  params: string[]
  body: any
  index: number
}

interface Config {
  source: string
  mode: "instrument" | "effect"
  params: DslParam[]
  state: { name: string; initial: number }[]
  delays: { name: string; max: number }[]
  polyphony: number
  helpers: HelperInfo[]
  modeFn: any // FunctionDeclaration node
  modeParams: string[]
}

interface DelayLayout {
  name: string
  max: number
  ptrRel: number
  bufRel: number
}

/** Normalized fixed loop shared by static work accounting and code generation. end is exclusive. */
interface NormalizedLoop {
  var: string
  start: number
  end: number
  step: number
}
type NormalizeLoopResult = { ok: true; loop: NormalizedLoop } | { ok: false; error: DslErrorInfo }
const loopIterations = (loop: NormalizedLoop): number => Math.max(0, Math.ceil((loop.end - loop.start) / loop.step))

export function dslError(err: unknown): DslErrorInfo {
  if (err instanceof DslCompileError) return err.info()
  const e = err as any
  if (e && typeof e.line === "number") return { line: e.line, col: e.col ?? 1, message: e.message ?? String(e), ...(e.hint ? { hint: e.hint } : {}) }
  return { line: 1, col: 1, message: err instanceof Error ? err.message : String(err) }
}

// ponytail: bounded LRU keyed by normalized source; 64 covers a bounce's
// repeated validate/plan/build passes. Raise only if profiles show thrash.
const compileCache = new Map<string, CompileResult>()
const COMPILE_CACHE_MAX = 64

/** `sizes` sets the dimensions of asset/slot tables (and overrides any other table) so the memory layout
 *  is exact; sample data never enters the cache, only `name:length:frames`. Without it, unresolved
 *  tables compile at a placeholder size — fine for describe/validate, rejected by createDslDevice. */
export function compileDsl(source: string, sizes?: Record<string, TableShape>): CompileResult {
  if (typeof source !== "string") return { ok: false, error: { line: 1, col: 1, message: "DSP source must be a string" } }
  const src = normalizeNewlines(source)
  const names = sizes ? Object.keys(sizes).sort() : []
  const key = names.length ? `${src} ${names.map((n) => `${n}:${sizes![n]!.length}:${sizes![n]!.frames}`).join(";")}` : src
  const hit = compileCache.get(key)
  if (hit) { compileCache.delete(key); compileCache.set(key, hit); return hit }
  let result: CompileResult
  try {
    result = { ok: true, compiled: new Compiler(src, sizes).compile() }
  } catch (err) {
    result = { ok: false, error: dslError(err) }
  }
  compileCache.set(key, result)
  if (compileCache.size > COMPILE_CACHE_MAX) compileCache.delete(compileCache.keys().next().value!)
  return result
}

export function describeDsl(source: string): DslDescription {
  const r = compileDsl(source)
  if (!r.ok) throw new DslCompileError(r.error)
  return r.compiled.description
}

class Compiler {
  private src: string
  private params: DslParam[] = []
  private state: { name: string; initial: number }[] = []
  private delays: { name: string; max: number }[] = []
  private stateIdx = new Map<string, number>()
  private arrays = new Map<string, { offset: number; length: number }>()
  private paramIdx = new Map<string, number>()
  private delayIdx = new Map<string, number>()
  private delayLayout: DelayLayout[] = []
  private polyphony = 8
  private mode: "instrument" | "effect" = "instrument"
  private modeFn: any
  private modeParams: string[] = []
  private helpers: HelperInfo[] = []
  private helperMap = new Map<string, HelperInfo>()
  private builder = new WasmBuilder()
  private layout!: DslLayout
  private regionOffsets = { noiseOff: 0, pinkOff: 0, delaysStart: 0, regionSize: 0, voiceStride: 0 }
  /** Set when the instrument's voice() returns [outL, outR] somewhere in its body. */
  private stereoVoice = false
  private compiledOps = 0
  private normalizedLoops = new Map<any, NormalizedLoop>()
  private work!: DslWork
  private tables: (TableDecl & { offset: number })[] = []
  private tableIdx = new Map<string, number>()
  private sizes: Record<string, TableShape> | undefined

  constructor(source: string, sizes?: Record<string, TableShape>) {
    this.src = normalizeNewlines(source)
    this.sizes = sizes
  }

  private fail(node: any, message: string, hint?: string): never {
    const { line, col } = loc(node)
    throw new DslCompileError({ line, col, message, ...(hint ? { hint } : {}) })
  }

  private bump(node: any): void {
    if (++this.compiledOps > MAX_OPS)
      this.fail(node, `DSP code expands past the ${MAX_OPS}-operation compile limit`, "reduce repeat/for counts or factor with a helper function")
  }

  compile(): CompiledDsl {
    if (typeof this.src !== "string") throw new DslCompileError({ line: 1, col: 1, message: "DSP source must be a string" })
    const byteLen = new TextEncoder().encode(this.src).length
    if (byteLen > MAX_SOURCE_BYTES)
      throw new DslCompileError({ line: 1, col: 1, message: `DSP source is ${byteLen} bytes, limit is ${MAX_SOURCE_BYTES} bytes`, hint: "keep patches under 32 KB" })
    const parsed = parseProgram(this.src)
    if (!parsed.ok) {
      const err = parsed.error
      const message = String(err.message ?? "syntax error").split("\n")[0]!.replace(/^SyntaxError:\s*/, "")
      const line = err.location?.line ?? 1
      const col = err.location?.column ?? 1
      throw new DslCompileError({ line, col, message, hint: "check the syntax (PsychoScript JavaScript subset)" })
    }
    const program = parsed.program as any
    this.readTopLevel(program)
    this.resolveTableShapes()
    // Stereo voice detection: any `return [a, b]` anywhere in the voice body
    // makes the whole instrument stereo; scalar returns in it stay dual-mono.
    if (this.mode === "instrument") {
      const containsArray = (node: any): boolean => {
        let found = false
        const walk = (n: any): void => {
          if (found || !n || typeof n !== "object") return
          if (n.type === "ArrayExpression") { found = true; return }
          this.forEachChild(n, walk)
        }
        walk(node)
        return found
      }
      const scan = (node: any): void => {
        if (node?.type === "ReturnStatement" && node.argument && containsArray(node.argument)) this.stereoVoice = true
        this.forEachChild(node, scan)
      }
      scan(this.modeFn.body)
    }
    this.checkCallGraph()
    this.checkWorkBound()
    this.computeLayout()
    this.emitModule(program)
    this.validateEntryReturns()
    const bytes = this.builder.encode()
    let module: WebAssembly.Module
    try { module = new WebAssembly.Module(bytes as any) } catch (e) {
      throw new DslCompileError({ line: 1, col: 1, message: "internal error: generated WebAssembly failed validation", hint: String(e) })
    }
    const description: DslDescription = {
      kind: this.mode,
      stereoVoice: this.stereoVoice,
      polyphony: this.polyphony,
      params: this.params.map((p) => ({ ...p })),
      state: [...this.stateIdx.keys()],
      stateArrays: Object.fromEntries([...this.arrays].map(([name, a]) => [name, a.length])),
      delays: Object.fromEntries(this.delays.map((d) => [d.name, d.max])),
      ...(this.tables.length ? { tables: this.tables.map((t) => ({ name: t.name, kind: t.kind, ...(t.ref ? { ref: t.ref } : {}), frames: t.frames, ...(t.resolved ? { length: t.length } : {}) })) } : {}),
    }
    return { bytes, layout: this.layout, description, work: this.work, module }
  }

  // ---- top-level ----------------------------------------------------------

  private constNum(node: any, what: string): number {
    if (!node) this.fail(node, `expected ${what}`)
    if (node.type === "Literal") {
      if (typeof node.value !== "number" || !Number.isFinite(node.value))
        this.fail(node, `${what} must be a finite number`)
      return node.value
    }
    if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+"))
      return node.operator === "-" ? -this.constNum(node.argument, what) : this.constNum(node.argument, what)
    if (node.type === "BinaryExpression") {
      const a = this.constNum(node.left, what)
      const b = this.constNum(node.right, what)
      switch (node.operator) {
        case "+": return a + b
        case "-": return a - b
        case "*": return a * b
        case "/": return a / b
        case "%": return a % b
        case "**": return a ** b
      }
    }
    if (node.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier" && node.object.name === "Math" && node.property?.type === "Identifier") {
      if (node.property.name === "PI") return Math.PI
      if (node.property.name === "E") return Math.E
    }
    this.fail(node, `${what} must be a compile-time constant number`)
  }

  private staticIdent(node: any, what: string): string {
    if (node?.type !== "Identifier") this.fail(node, `${what} must be an identifier`)
    if (!IDENT.test(node.name)) this.fail(node, `invalid ${what} name "${node.name}"`)
    return node.name
  }

  private objectEntries(node: any, what: string): { key: string; keyNode: any; value: any }[] {
    if (node?.type !== "ObjectExpression") this.fail(node, `${what} must be an object literal`, `example: const ${what} = { ... }`)
    const seen = new Set<string>()
    const out: { key: string; keyNode: any; value: any }[] = []
    for (const prop of node.properties) {
      if (prop.type !== "Property" || prop.computed || prop.kind !== "init" || prop.method || prop.shorthand)
        this.fail(prop, `${what} entries must be plain key: value pairs`)
      const keyNode = prop.key
      const key = keyNode.type === "Identifier" ? keyNode.name : keyNode.type === "Literal" && typeof keyNode.value === "string" ? keyNode.value : undefined
      if (!key || !IDENT.test(key)) this.fail(keyNode, `invalid key in ${what}`, "use a valid identifier")
      if (seen.has(key)) this.fail(keyNode, `duplicate key "${key}" in ${what}`, "each name must be unique")
      seen.add(key)
      out.push({ key, keyNode, value: prop.value })
    }
    return out
  }

  /** One `tables.<name>` entry: "builtin:x" / "asset:<sha256>" string, a literal sample array, or
   *  { builtin | asset | data, frames }. An entry with only frames is a slot the device binds. */
  private readTable(e: { key: string; keyNode: any; value: any }): void {
    const v = e.value
    const decl: TableDecl & { offset: number } = { name: e.key, kind: "slot", frames: 1, length: 0, resolved: false, offset: 0 }
    const refNode = (node: any, builtinOnly = false): void => {
      if (node?.type !== "Literal" || typeof node.value !== "string")
        this.fail(node ?? v, `table "${e.key}" reference must be a string`, 'e.g. "builtin:analog_morph" or "asset:<sha256>"')
      const text: string = builtinOnly && !node.value.includes(":") ? `builtin:${node.value}` : node.value
      const r = parseTableRef(text)
      if (!r) this.fail(node, `table "${e.key}": ${JSON.stringify(node.value)} is not a table reference`,
        `use "builtin:<${BUILTIN_TABLES.join("|")}>" or "asset:<64-hex sha256>"`)
      decl.kind = r.kind
      decl.ref = r.kind === "builtin" ? text : `asset:${r.hash}`
      if (r.kind === "builtin") Object.assign(decl, builtinShape(r.name), { resolved: true })
    }
    const arrayNode = (node: any): void => {
      if (node?.type !== "ArrayExpression") this.fail(node ?? v, `table "${e.key}" data must be an array of numbers`)
      if (node.elements.length > MAX_INLINE_SAMPLES)
        this.fail(node, `table "${e.key}" has ${node.elements.length} literal samples, limit is ${MAX_INLINE_SAMPLES}`, "use an asset or built-in table for larger data")
      decl.kind = "inline"
      decl.inline = node.elements.map((x: any) => this.constNum(x, `table "${e.key}" sample`))
      decl.length = decl.inline!.length
      decl.resolved = true
    }
    let framesNode: any
    if (v.type === "Literal") refNode(v)
    else if (v.type === "ArrayExpression") arrayNode(v)
    else if (v.type === "ObjectExpression") {
      const fields = new Map(this.objectEntries(v, `tables.${e.key}`).map((f) => [f.key, f]))
      for (const [k, f] of fields)
        if (!["asset", "builtin", "data", "frames"].includes(k))
          this.fail(f.keyNode, `unknown table field "${k}"`, "allowed fields: asset, builtin, data, frames")
      if (["asset", "builtin", "data"].filter((k) => fields.has(k)).length > 1)
        this.fail(v, `table "${e.key}" takes one of asset, builtin or data`)
      if (fields.has("asset")) refNode(fields.get("asset")!.value)
      else if (fields.has("builtin")) refNode(fields.get("builtin")!.value, true)
      else if (fields.has("data")) arrayNode(fields.get("data")!.value)
      framesNode = fields.get("frames")?.value
    } else this.fail(v, `table "${e.key}" must be a reference string, a number array or an object`, 'example: wt: "builtin:analog_morph"')
    if (framesNode) {
      const n = this.constNum(framesNode, `table "${e.key}" frames`)
      if (!Number.isInteger(n) || n < 1 || n > MAX_TABLE_FRAMES)
        this.fail(framesNode, `table "${e.key}" frames must be an integer in 1..${MAX_TABLE_FRAMES}`)
      if (decl.kind === "builtin" && n !== decl.frames) this.fail(framesNode, `table "${e.key}" ${decl.ref} has ${decl.frames} frames, not ${n}`)
      decl.frames = n
    }
    if (decl.kind === "inline") {
      try { checkShape(e.key, decl.length, decl.frames) } catch (err) { this.fail(v, (err as Error).message.replace(/^dsl: /, "")) }
    }
    this.tableIdx.set(e.key, this.tables.length)
    this.tables.push(decl)
  }

  /** Apply caller-supplied dimensions (asset/slot tables and overrides) or a placeholder, so layout is exact. */
  private resolveTableShapes(): void {
    const fail = (message: string): never => { throw new DslCompileError({ line: 1, col: 1, message }) }
    for (const name of Object.keys(this.sizes ?? {}))
      if (!this.tableIdx.has(name))
        fail(`unknown table "${name}" (declared: ${this.tables.map((t) => t.name).join(", ") || "none"})`)
    for (const t of this.tables) {
      const given = this.sizes?.[t.name]
      if (given) {
        try { checkShape(t.name, given.length, given.frames) } catch (err) { fail((err as Error).message.replace(/^dsl: /, "")) }
        t.length = given.length
        t.frames = given.frames
        t.resolved = true
      } else if (!t.resolved) t.length = t.frames * 8 // placeholder until the device binds data
    }
  }

  private readTopLevel(program: any): void {
    let voiceNode: any
    let processNode: any
    const helperNodes: any[] = []
    let sawParams = false
    let sawState = false
    let sawDelays = false
    let sawTables = false
    let sawPoly = false
    const topNames = new Set<string>()
    for (const st of program.body) {
      if (st.type === "VariableDeclaration") {
        if (st.kind !== "const")
          this.fail(st, "top-level declarations must use const (params, state, delays, tables, polyphony)", "only local variables inside functions may use let")
        for (const d of st.declarations) {
          if (d.id?.type !== "Identifier") this.fail(d, "top-level declaration must bind a name")
          const name: string = d.id.name
          if (topNames.has(name)) this.fail(d.id, `duplicate top-level declaration "${name}"`)
          topNames.add(name)
          if (!d.init) this.fail(d, `top-level const "${name}" needs a value`)
          if (name === "params") {
            if (sawParams) this.fail(d.id, "params declared twice")
            sawParams = true
            for (const e of this.objectEntries(d.init, "params")) {
              if (this.paramIdx.has(e.key)) this.fail(e.keyNode, `duplicate param "${e.key}"`)
              const fields = new Map(this.objectEntries(e.value, `params.${e.key}`).map((f) => [f.key, f]))
              for (const k of fields.keys())
                if (!["default", "min", "max", "unit"].includes(k))
                  this.fail(fields.get(k)!.keyNode, `unknown param field "${k}"`, "allowed fields: default, min, max, unit")
              const def = fields.has("default") ? this.constNum(fields.get("default")!.value, "param default") : undefined
              const min = fields.has("min") ? this.constNum(fields.get("min")!.value, "param min") : undefined
              const max = fields.has("max") ? this.constNum(fields.get("max")!.value, "param max") : undefined
              if (def === undefined || min === undefined || max === undefined)
                this.fail(e.value, `param "${e.key}" needs default, min and max`, `example: ${e.key}: { default: 0, min: 0, max: 1 }`)
              if (!(min <= max)) this.fail(e.value, `param "${e.key}" min ${min} exceeds max ${max}`)
              if (!(def >= min && def <= max)) this.fail(fields.get("default")!.value, `param "${e.key}" default ${def} is outside ${min}..${max}`, `set default within min..max`)
              let unit = ""
              if (fields.has("unit")) {
                const u = fields.get("unit")!.value
                if (u?.type !== "Literal" || typeof u.value !== "string") this.fail(u, `param "${e.key}" unit must be a string`)
                unit = u.value
              }
              this.paramIdx.set(e.key, this.params.length)
              this.params.push({ name: e.key, min, max, default: def, unit })
            }
          } else if (name === "state") {
            if (sawState) this.fail(d.id, "state declared twice")
            sawState = true
            for (const e of this.objectEntries(d.init, "state")) {
              if (this.stateIdx.has(e.key)) this.fail(e.keyNode, `duplicate state "${e.key}"`)
              if (e.value.type === "ArrayExpression") {
                const elements = e.value.elements
                if (!elements.length || elements.length > 256)
                  this.fail(e.value, `state.${e.key} needs 1..256 finite numeric entries`)
                this.arrays.set(e.key, { offset: this.state.length * 8, length: elements.length })
                for (const [i, item] of elements.entries()) {
                  const name = `${e.key}[${i}]`
                  const initial = this.constNum(item, name)
                  if (!Number.isFinite(initial)) this.fail(e.value, `state.${name} must be finite`)
                  this.state.push({ name, initial })
                }
                continue
              }
              const init = this.constNum(e.value, `state.${e.key} initial value`)
              if (!Number.isFinite(init)) this.fail(e.value, `state "${e.key}" initial value must be finite`)
              this.stateIdx.set(e.key, this.state.length)
              this.state.push({ name: e.key, initial: init })
            }
          } else if (name === "delays") {
            if (sawDelays) this.fail(d.id, "delays declared twice")
            sawDelays = true
            for (const e of this.objectEntries(d.init, "delays")) {
              if (this.delayIdx.has(e.key)) this.fail(e.keyNode, `duplicate delay "${e.key}"`)
              const max = this.constNum(e.value, `delays.${e.key} max samples`)
              if (!Number.isSafeInteger(max) || max < 1)
                this.fail(e.value, `delay "${e.key}" max samples must be a positive safe integer`, "use maxSamples such as 48000")
              if (max > MAX_MEMORY_BYTES / 8)
                this.fail(e.value, `delay "${e.key}" (${max} samples) exceeds the 16 MB DSP memory budget`, "reduce max samples; 16 MB holds at most 2,097,152 f64 samples")
              this.delayIdx.set(e.key, this.delays.length)
              this.delays.push({ name: e.key, max })
            }
          } else if (name === "tables") {
            if (sawTables) this.fail(d.id, "tables declared twice")
            sawTables = true
            for (const e of this.objectEntries(d.init, "tables")) this.readTable(e)
          } else if (name === "polyphony") {
            if (sawPoly) this.fail(d.id, "polyphony declared twice")
            sawPoly = true
            const n = this.constNum(d.init, "polyphony")
            if (!Number.isInteger(n) || n < 1 || n > MAX_VOICES)
              this.fail(d.init, `polyphony must be an integer in 1..${MAX_VOICES}`, "compiled voices are capped at 32")
            this.polyphony = n
          } else {
            this.fail(d.id, `unknown top-level const "${name}"`, "allowed: params, state, delays, tables, polyphony; the DSP entry point is function voice or function process")
          }
        }
      } else if (st.type === "FunctionDeclaration") {
        if (st.async || st.generator) this.fail(st, "async/generator functions are not allowed in DSP code")
        const name = this.staticIdent(st.id, "function name")
        if (st.params.length > 8) this.fail(st, `helper "${name}" has too many parameters`, "helpers take at most 8 numeric arguments")
        const pnames: string[] = []
        for (const p of st.params) {
          if (p.type !== "Identifier") this.fail(p, "function parameters must be plain identifiers", "defaults, destructuring and rest are not allowed")
          pnames.push(p.name)
        }
        if (name === "voice" || name === "process") {
          const want = name === "voice" ? 4 : 6
          // an optional trailing parameter receives the declared wavetables (t.<name>)
          if (st.params.length !== want && st.params.length !== want + 1)
            this.fail(st, `${name} must take ${want} parameters`, name === "voice" ? "function voice(v, p, s, d) — add a fifth parameter t to read const tables" : "function process(inL, inR, p, s, d, ctx) — add a seventh parameter t to read const tables")
          if (name === "voice") {
            if (voiceNode) this.fail(st.id, "voice defined twice")
            voiceNode = st
          } else {
            if (processNode) this.fail(st.id, "process defined twice")
            processNode = st
          }
          this.modeParams = pnames
        } else {
          if (RESERVED_TOP.includes(name) || BUILTINS.includes(name) || MATH_FUNCS.includes(name))
            this.fail(st.id, `"${name}" is reserved and cannot be a helper function`)
          if (this.helperMap.has(name)) this.fail(st.id, `helper "${name}" is defined twice`)
          const h: HelperInfo = { name, params: pnames, body: st.body, index: -1 }
          this.helpers.push(h)
          this.helperMap.set(name, h)
          helperNodes.push(st)
        }
      } else {
        this.fail(st, `unsupported top-level statement (${st.type})`, "top-level allows only const params/state/delays/tables/polyphony and function declarations")
      }
    }
    if (voiceNode && processNode) this.fail(processNode, "define either voice (instrument) or process (effect), not both")
    if (!voiceNode && !processNode)
      this.fail(program.body[program.body.length - 1] ?? program, "missing entry point", "define function voice(v, p, s, d) for an instrument or function process(inL, inR, p, s, d, ctx) for an effect")
    this.mode = voiceNode ? "instrument" : "effect"
    this.modeFn = voiceNode ?? processNode
    // Existing user-defined helpers take precedence over the new library.
    const link = (node: any): void => {
      if (node.type === "CallExpression" && node.callee.type === "Identifier") {
        const name = node.callee.name
        const fn = modelHelpers.get(name)
        if (fn && !this.helperMap.has(name)) {
          const h = { name, params: fn.params.map((p: any) => p.name), body: fn.body, index: -1 }
          this.helpers.push(h)
          this.helperMap.set(name, h)
          helperNodes.push(fn)
        }
      }
      this.forEachChild(node, link)
    }
    link(program)
    // helper indices and names
    for (let i = 0; i < this.helpers.length; i++) {
      const h = this.helpers[i]!
      h.index = 7 + i
      if (new Set(h.params).size !== h.params.length) this.fail(helperNodes[i], `helper "${h.name}" has duplicate parameter names`)
    }
  }

  // ---- static execution bounds (F2) ---------------------------------------

  private forEachChild(node: any, fn: (child: any) => void): void {
    if (!node || typeof node !== "object") return
    for (const k of Object.keys(node)) {
      if (k === "loc" || k === "type" || k === "start" || k === "end") continue
      const v = node[k]
      if (Array.isArray(v)) {
        for (const c of v) if (c && typeof c === "object" && typeof c.type === "string") fn(c)
      } else if (v && typeof v === "object" && typeof v.type === "string") fn(v)
    }
  }

  private checkCallGraph(): void {
    const edges = new Map<string, { to: string; node: any }[]>()
    const collect = (root: any, from: string): void => {
      const list: { to: string; node: any }[] = []
      const walk = (node: any): void => {
        if (!node || typeof node !== "object") return
        if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
          const to = this.helperMap.get(node.callee.name)
          if (to) list.push({ to: to.name, node })
        }
        this.forEachChild(node, walk)
      }
      walk(root)
      edges.set(from, list)
    }
    for (const h of this.helpers) collect(h.body, h.name)
    collect(this.modeFn.body, "<entry>")
    const state = new Map<string, 0 | 1 | 2>()
    const visit = (name: string): void => {
      state.set(name, 1)
      for (const e of edges.get(name) ?? []) {
        if (state.get(e.to) === 1) {
          const msg = e.to === name
            ? `recursive call to helper "${e.to}"`
            : `cyclic helper call: ${name} -> ${e.to}`
          this.fail(e.node, msg, `recursion is not allowed in DSP code — helpers cannot call themselves directly or indirectly (${this.helpers.map((h) => h.name).join(", ") || "helpers"})`)
        }
        if (state.get(e.to) !== 2) visit(e.to)
      }
      state.set(name, 2)
    }
    for (const h of this.helpers) if (!state.has(h.name)) visit(h.name)
  }

  /**
   * Single loop grammar for validation, work accounting and codegen. Accepts equivalent
   * unit-step spellings (i++, ++i, i += 1, i = i + 1, i = 1 + i) and normalizes to
   * { var, start, end, step } with an exclusive end. Anything else is a structured error.
   */
  private normalizeFor(node: any): NormalizeLoopResult {
    try {
      const init = node.init
      const decl = init?.type === "VariableDeclaration" && init.declarations.length === 1 ? init.declarations[0] : undefined
      if (!decl || decl.id?.type !== "Identifier" || !decl.init)
        this.fail(node, "for loops must use the fixed form for (let i = 0; i < N; i++) with N <= 64", "loop counter must be a let identifier with a constant integer initializer")
      if (init.kind !== "let") this.fail(init, "for loop counter must be declared with let")
      const name: string = decl.id.name
      const start = this.constNum(decl.init, "for loop start")
      if (!Number.isSafeInteger(start)) this.fail(decl.init, "for loop start must be an integer")
      const test = node.test
      if (test?.type !== "BinaryExpression" || (test.operator !== "<" && test.operator !== "<=") ||
          test.left?.type !== "Identifier" || test.left.name !== name)
        this.fail(test ?? node, "for loops must use the fixed form for (let i = 0; i < N; i++) with N <= 64", "use for (let i = start; i < end; i++) (or ++i, i += 1, i = i + 1) with constant integer bounds")
      const bound = this.constNum(test.right, "for loop bound")
      if (!Number.isSafeInteger(bound)) this.fail(test.right, "for loop bound must be a compile-time constant integer")
      const end = test.operator === "<" ? bound : bound + 1
      if (!Number.isSafeInteger(end)) this.fail(test.right, "for loop bound overflows the safe integer range")
      const upd = node.update
      const sameVar = (n: any): boolean => n?.type === "Identifier" && n.name === name
      let updOk = false
      let badStep = false
      if (upd?.type === "UpdateExpression" && upd.operator === "++" && sameVar(upd.argument)) {
        updOk = true
      } else if (upd?.type === "AssignmentExpression" && sameVar(upd.left)) {
        if (upd.operator === "+=") {
          if (this.constNum(upd.right, "for loop step") === 1) updOk = true
          else badStep = true
        } else if (upd.operator === "=" && upd.right?.type === "BinaryExpression" && upd.right.operator === "+") {
          const rl = upd.right.left, rr = upd.right.right
          if (sameVar(rl) && this.constNum(rr, "for loop step") === 1) updOk = true
          else if (sameVar(rr) && this.constNum(rl, "for loop step") === 1) updOk = true
          else badStep = true
        }
      }
      if (!updOk)
        this.fail(upd ?? node, badStep ? "for loop update must step the counter by 1" : "for loop update must increment the counter by 1 (i++, ++i, i += 1, i = i + 1)", "the loop counter must step by 1; loops are unrolled at compile time")
      const count = end - start
      if (!Number.isSafeInteger(count)) this.fail(node, "for loop iteration count overflows the safe integer range")
      if (count < 0 || count > MAX_REPEAT)
        this.fail(node, `for loop runs ${count} times, limit is ${MAX_REPEAT}`, "loops are unrolled at compile time; keep fixed loops <= 64 iterations")
      return { ok: true, loop: { var: name, start, end, step: 1 } }
    } catch (err) {
      return { ok: false, error: dslError(err) }
    }
  }

  /** Normalize every ForStatement up front so codegen consumes exactly what was validated/counted. */
  private normalizeAllLoops(): void {
    const walk = (node: any): void => {
      if (!node || typeof node !== "object") return
      if (Array.isArray(node)) {
        for (const c of node) walk(c)
        return
      }
      if (node.type === "ForStatement") {
        const res = this.normalizeFor(node)
        if (!res.ok) throw new DslCompileError(res.error)
        this.normalizedLoops.set(node, res.loop)
      }
      this.forEachChild(node, walk)
    }
    for (const h of this.helpers) walk(h.body)
    walk(this.modeFn.body)
  }

  /** Conservative expanded operation count of an AST subtree with loops unrolled and helpers expanded. */
  private staticWork(node: any, memo: Map<string, number>, visiting = new Set<string>()): number {
    if (!node || typeof node !== "object") return 0
    if (Array.isArray(node)) return node.reduce((n, c) => n + this.staticWork(c, memo, visiting), 0)
    // Annotations / locations are not operations.
    if (typeof node.type !== "string") return 0
    switch (node.type) {
      case "ForStatement": {
        const loop = this.normalizedLoops.get(node)
        if (!loop) throw new Error("internal error: loop was not normalized before work accounting")
        // one op for the loop scaffolding + body per unrolled iteration
        return 1 + loopIterations(loop) * this.staticWork(node.body, memo, visiting)
      }
      case "CallExpression": {
        let n = 1
        if (node.callee?.type === "Identifier") {
          const h = this.helperMap.get(node.callee.name)
          if (!h) n += MODEL_OPS.get(node.callee.name) ?? 0
          if (h) {
            let cost = memo.get(h.name)
            if (cost === undefined) {
              if (visiting.has(h.name)) cost = 0
              else {
                visiting.add(h.name)
                cost = this.staticWork(h.body, memo, visiting)
                visiting.delete(h.name)
              }
              memo.set(h.name, cost)
            }
            n += cost
          }
        }
        for (const a of node.arguments ?? []) n += this.staticWork(a, memo, visiting)
        return n
      }
      case "MemberExpression":
        return node.computed ? 16 + this.staticWork(node.property, memo, visiting) : 1
      case "Identifier":
      case "Literal":
      case "ThisExpression":
        return 1
    }
    let n = 1
    this.forEachChild(node, (c) => { n += this.staticWork(c, memo, visiting) })
    return n
  }

  /** Worst-case spawn/init operations for one voice allocation event. */
  private voiceSpawnOps(): number {
    let ops = SPAWN_BASE_OPS + this.polyphony * SPAWN_SCAN_PER_VOICE_OPS + this.state.length * SPAWN_STATE_OP
    ops += PINK_SLOTS * SPAWN_PINK_OPS
    for (const d of this.delays) ops += SPAWN_DELAY_SETUP_OPS + d.max * SPAWN_DELAY_CLEAR_OP
    return ops
  }

  private checkWorkBound(): void {
    this.normalizeAllLoops()
    const memo = new Map<string, number>()
    const bodyOps = this.staticWork(this.modeFn.body, memo)
    const spawnOps = this.mode === "instrument" ? this.voiceSpawnOps() : 0
    // Per-frame work and per-spawn/init work are exposed to device.ts, which checks
    // each actual <=MAX_BLOCK-frame chunk (actual frames/events) before WASM dispatch.
    const perFrameOps = this.mode === "instrument"
      ? bodyOps * this.polyphony + this.polyphony * VOICE_FRAME_OPS + EVENT_FRAME_OPS
      : bodyOps + EFFECT_FRAME_OPS
    this.work = { perFrameOps, spawnOps }
    // Compile-time fast reject for the worst full MAX_BLOCK chunk with MAX_EVENTS spawns.
    const worstChunkOps = perFrameOps * MAX_BLOCK + spawnOps * MAX_EVENTS
    const perSample = Math.ceil(worstChunkOps / MAX_BLOCK)
    if (perSample > MAX_SAMPLE_OPS) {
      const where = this.mode === "instrument" ? `${this.polyphony} voice${this.polyphony === 1 ? "" : "s"}` : "effect"
      this.fail(this.modeFn, `DSP patch expands to ~${perSample} operations per sample (${where}), limit is ${MAX_SAMPLE_OPS}`, "reduce helper calls, unrolled for loops, polyphony, state, or delay max samples")
    }
  }

  /** Every control path of voice()/process() must return; runs after codegen so specific compiler errors surface first. */
  private validateEntryReturns(): void {
    const missing = this.missingReturn(this.modeFn.body)
    if (!missing) return
    const isVoice = this.mode === "instrument"
    const what = isVoice ? "voice()" : "process()"
    const value = isVoice ? "a number or [outL, outR]" : "[outL, outR]"
    this.fail(missing.node, `${what} must return ${value} on every control path`, missing.hint ?? `add a return statement at the end of ${what}`)
  }

  /** Returns the AST node where a control path can fall through without a return, or null when every path returns. */
  private missingReturn(node: any): { node: any; hint?: string } | null {
    if (!node) return { node: this.modeFn }
    switch (node.type) {
      case "ReturnStatement":
        return null
      case "BlockStatement": {
        let last: { node: any; hint?: string } | null = null
        for (const st of node.body) {
          last = this.missingReturn(st)
          if (!last) return null
        }
        return last ?? { node }
      }
      case "IfStatement": {
        const consequent = this.missingReturn(node.consequent)
        if (!node.alternate) {
          return {
            node,
            hint: consequent ? "add an else branch that returns, or a return after the if" : "add a return after the if",
          }
        }
        const alternate = this.missingReturn(node.alternate)
        if (!consequent && !alternate) return null
        return consequent ?? alternate
      }
      case "ForStatement": {
        const loop = this.normalizedLoops.get(node)
        if (loop && loopIterations(loop) > 0 && !this.missingReturn(node.body)) return null
        return { node, hint: "a return inside a loop must be unconditional; add a return after the loop" }
      }
      default:
        return { node }
    }
  }

  private computeLayout(): void {
    this.builder.importsCount = 0
    for (const f of IMPORT_FUNCS) this.builder.addImport("env", f, f === "pow" ? [F64, F64] : [F64], [F64])
    const over = (bytes: number): never => {
      throw new DslCompileError({
        line: 1, col: 1,
        message: `DSP memory layout (${bytes} bytes) exceeds the 16 MB limit`,
        hint: "reduce delay max samples, state, polyphony, or wavetable size",
      })
    }
    const add = (a: number, b: number): number => {
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0 || !Number.isSafeInteger(a + b)) over(a + b)
      return a + b
    }
    const mul = (a: number, b: number): number => {
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0 || !Number.isSafeInteger(a * b)) over(a * b)
      return a * b
    }
    const budget = (n: number): number => {
      if (!Number.isSafeInteger(n) || n < 0 || n > MAX_MEMORY_BYTES) over(n)
      return n
    }
    const aligned = (n: number): number => budget(align8(budget(n)))
    const paramsOffset = PARAMS_OFFSET
    const eventsOffset = EVENTS_OFFSET
    const stateBase = aligned(add(PARAMS_OFFSET, mul(this.params.length, 8)))
    const noiseOff = aligned(mul(this.state.length, 8))
    const pinkOff = aligned(add(noiseOff, 8))
    const delaysStart = aligned(add(pinkOff, PINK_SLOTS * 8))
    let delayBytes = 0
    this.delayLayout = this.delays.map((d) => {
      const entryBytes = add(8, mul(d.max, 8))
      const ptrRel = budget(add(delaysStart, delayBytes))
      const bufRel = budget(add(ptrRel, 8))
      delayBytes = add(delayBytes, entryBytes)
      budget(add(delaysStart, delayBytes))
      return { ...d, ptrRel, bufRel }
    })
    const regionSize = aligned(add(delaysStart, delayBytes))
    const voiceStride = this.mode === "instrument" ? aligned(add(VOICE_HEADER, regionSize)) : 0
    const stateEnd = add(stateBase, this.mode === "instrument" ? mul(this.polyphony, voiceStride) : regionSize)
    let cursor = aligned(stateEnd)
    const allocBuf = (): number => { const o = cursor; cursor = budget(add(cursor, MAX_BLOCK * 8)); return o }
    let outL: number, outR: number, inL = 0, inR = 0, scL = 0, scR = 0
    if (this.mode === "instrument") {
      outL = allocBuf(); outR = allocBuf()
    } else {
      inL = allocBuf(); inR = allocBuf(); outL = allocBuf(); outR = allocBuf(); scL = allocBuf(); scR = allocBuf()
    }
    // immutable wavetable section after the work buffers; compiled code only ever loads from it
    for (const t of this.tables) { t.offset = cursor; cursor = budget(add(cursor, mul(t.length, 8))) }
    const memoryBytes = budget(cursor)
    const pages = Math.max(1, Math.ceil(memoryBytes / 65536))
    if (pages * 65536 > MAX_MEMORY_BYTES)
      throw new DslCompileError({
        line: 1, col: 1,
        message: `DSP memory ${memoryBytes} bytes (${pages} pages) exceeds the 16 MB limit`,
        hint: "reduce delay max samples, state, polyphony, or wavetable size",
      })
    this.regionOffsets = { noiseOff, pinkOff, delaysStart, regionSize, voiceStride }
    this.builder.memoryPages = pages
    this.builder.memoryMaxPages = pages
    this.builder.memoryBytes = memoryBytes
    const paramOffsets: Record<string, number> = {}
    this.params.forEach((p, i) => { paramOffsets[p.name] = paramsOffset + i * 8 })
    this.layout = {
      memoryBytes,
      pages,
      maxBlock: MAX_BLOCK,
      maxEvents: MAX_EVENTS,
      eventsOffset,
      eventStride: EVENT_STRIDE,
      srOffset: 0,
      bpmOffset: 8,
      eventCountOffset: 16,
      maxEventsOffset: 20,
      paramsOffset,
      paramOffsets,
      stateBase,
      voiceStride,
      polyphony: this.polyphony,
      outL,
      outR,
      inL,
      inR,
      scL,
      scR,
      params: this.params.map((p) => ({ ...p })),
      state: this.state.map((s) => ({ ...s })),
      delays: this.delayLayout.map((d) => ({ name: d.name, max: d.max, ptrRel: d.ptrRel, bufRel: d.bufRel })),
      tables: this.tables.map((t) => ({ ...t })),
      mode: this.mode,
    }
  }

  // ---- module emission ----------------------------------------------------

  private emitModule(program: any): void {
    const b = this.builder
    // helper signatures: (f64,...)->f64
    const helperByName = this.helperMap
    const helperIndex = (name: string): HelperInfo | undefined => helperByName.get(name)
    // compile helpers
    for (const h of this.helpers) {
      const ctx = new Ctx(h.params.length)
      ctx.kind = "helper"
      ctx.helperParams = [...h.params]
      h.params.forEach((p, i) => {
        const idx = i
        ctx.scopes[0]!.set(p, { idx, mutable: true })
      })
      this.compileBlock(ctx, h.body, false)
      ctx.asm.f64Const(0) // fallback return
      const typeIdx = b.typeIdx(Array(h.params.length).fill(F64), [F64])
      const idx = b.addFunc(typeIdx, Array(h.params.length).fill(F64), ctx.asm)
      if (idx !== h.index) throw new Error(`internal helper index mismatch ${idx} vs ${h.index}`)
    }
    const modeIndex = 7 + this.helpers.length
    // mode function
    if (this.mode === "instrument") {
      const ctx = new Ctx(1)
      ctx.kind = "voice"
      const [v, p, s, d, t] = this.modeParams
      ctx.special = { v: v!, p: p!, s: s!, d: d!, ctx: "", inL: "", inR: "", t: t ?? "" }
      this.hoistImmutable(ctx, this.modeFn.body)
      this.compileBlock(ctx, this.modeFn.body, false)
      if (this.stereoVoice) {
        ctx.asm.f64Const(0); ctx.asm.f64Const(0) // fallback [0, 0]
        const typeIdx = b.typeIdx([I32], [F64, F64])
        const idx = b.addFunc(typeIdx, [I32], ctx.asm)
        if (idx !== modeIndex) throw new Error("internal mode fn index mismatch")
      } else {
        ctx.asm.f64Const(0) // fallback voice value
        const typeIdx = b.typeIdx([I32], [F64])
        const idx = b.addFunc(typeIdx, [I32], ctx.asm)
        if (idx !== modeIndex) throw new Error("internal mode fn index mismatch")
      }
    } else {
      const ctx = new Ctx(1)
      ctx.kind = "effect"
      const [inL, inR, p, s, d, cx, t] = this.modeParams
      ctx.special = { v: "", p: p!, s: s!, d: d!, ctx: cx!, inL: inL!, inR: inR!, t: t ?? "" }
      this.hoistImmutable(ctx, this.modeFn.body)
      this.compileBlock(ctx, this.modeFn.body, false)
      // fallback: zero outputs
      this.emitStoreOut(ctx, this.layout.outL, 0, () => ctx.asm.f64Const(0))
      this.emitStoreOut(ctx, this.layout.outR, 0, () => ctx.asm.f64Const(0))
      const typeIdx = b.typeIdx([I32], [])
      const idx = b.addFunc(typeIdx, [I32], ctx.asm)
      if (idx !== modeIndex) throw new Error("internal mode fn index mismatch")
    }
    // spawn + process
    let spawnIndex = -1
    if (this.mode === "instrument") {
      spawnIndex = modeIndex + 1
      const asm = this.emitSpawn()
      const typeIdx = b.typeIdx([I32, I32], [])
      const idx = b.addFunc(typeIdx, [I32, I32], asm)
      if (idx !== spawnIndex) throw new Error("internal spawn index mismatch")
    }
    let controlIndex = -1
    if (this.mode === "instrument") {
      controlIndex = modeIndex + 2
      const idx = b.addFunc(b.typeIdx([I32, I32], []), [I32, I32], this.emitControl())
      if (idx !== controlIndex) throw new Error("internal control index mismatch")
    }
    const processIndex = modeIndex + (this.mode === "instrument" ? 3 : 1)
    const processAsm = this.mode === "instrument" ? this.emitInstrumentProcess(modeIndex, spawnIndex, controlIndex) : this.emitEffectProcess(modeIndex)
    const pType = b.typeIdx([I32], [])
    const pIdx = b.addFunc(pType, [I32], processAsm)
    if (pIdx !== processIndex) throw new Error("internal process index mismatch")
    // export memory + process
    b.exports.push({ name: "memory", kind: "memory", index: 0 })
    b.exports.push({ name: "process", kind: "func", index: pIdx })
    // effect initial data (state vars + deterministic noise seed only).
    // Delays start zero and WASM memory is zero-initialized, so never materialize them
    // in a data segment (a 15 MB delay patch must not embed 15 MB of zeros).
    if (this.mode === "effect") {
      const size = this.regionOffsets.noiseOff + 4
      const bytes = new Uint8Array(size)
      const dv = new DataView(bytes.buffer)
      this.state.forEach((s, i) => dv.setFloat64(i * 8, s.initial, true))
      dv.setInt32(this.regionOffsets.noiseOff, 12345, true)
      b.data = { offset: this.layout.stateBase, bytes }
    }
  }

  private emitStoreOut(ctx: Ctx, offset: number, idxLocal: number, value: () => void): void {
    const asm = ctx.asm
    const tmp = asm.newLocal(F64)
    value()
    asm.localSet(tmp)
    asm.i32Const(offset)
    asm.localAddr(idxLocal, 8)
    asm.op(0x6a)
    asm.localGet(tmp)
    asm.storeF64(0)
  }

  private emitSpawn(): Asm {
    const L = this.layout
    const sr = this.regionOffsets
    const asm = new Asm(2) // evPtr, curI
    const v = asm.newLocal(I32), chosen = asm.newLocal(I32), oldest = asm.newLocal(I32)
    const base = asm.newLocal(I32), j = asm.newLocal(I32), seed = asm.newLocal(I32)
    const oldestAge = asm.newLocal(F64), tmpF = asm.newLocal(F64), ageF = asm.newLocal(F64), off = asm.newLocal(F64), srF = asm.newLocal(F64), arg = asm.newLocal(F64)
    asm.i32Const(0); asm.localSet(v)
    asm.i32Const(-1); asm.localSet(chosen)
    asm.i32Const(0); asm.localSet(oldest)
    asm.f64Const(-1); asm.localSet(oldestAge)
    asm.block("scanDone"); asm.loop("scan")
    asm.localGet(v); asm.i32Const(this.polyphony); asm.op(0x4e); asm.brIf("scanDone")
    asm.localGet(v); asm.i32Const(sr.voiceStride); asm.op(0x6c); asm.i32Const(L.stateBase); asm.op(0x6a); asm.localSet(base)
    asm.localGet(base); asm.loadI32(0); asm.op(0x45); asm.if()
    asm.localGet(v); asm.localSet(chosen); asm.br("scanDone")
    asm.end()
    asm.localGet(base); asm.loadF64(8); asm.localSet(tmpF)
    asm.localGet(tmpF); asm.localGet(oldestAge); asm.fcmp(">"); asm.if()
    asm.localGet(tmpF); asm.localSet(oldestAge); asm.localGet(v); asm.localSet(oldest)
    asm.end()
    asm.localGet(v); asm.i32Const(1); asm.op(0x6a); asm.localSet(v); asm.br("scan")
    asm.end(); asm.end()
    asm.localGet(chosen); asm.i32Const(0); asm.op(0x48); asm.if()
    asm.localGet(oldest); asm.localSet(chosen)
    asm.end()
    asm.localGet(chosen); asm.i32Const(sr.voiceStride); asm.op(0x6c); asm.i32Const(L.stateBase); asm.op(0x6a); asm.localSet(base)
    // active = 1
    asm.localGet(base); asm.i32Const(1); asm.storeI32(0)
    // srF
    asm.i32Const(0); asm.loadF64(0); asm.localSet(srF)
    // offset = ev.offset
    asm.localGet(0); asm.loadF64(0); asm.localSet(off)
    // ageF = curI - off, clamp >= 0
    asm.localGet(1); asm.i32ToF64(); asm.localGet(off); asm.sub(); asm.localSet(ageF)
    asm.localGet(ageF); asm.f64Const(0); asm.fcmp("<"); asm.if()
    asm.f64Const(0); asm.localSet(ageF)
    asm.end()
    asm.localGet(base); asm.localGet(ageF); asm.localGet(srF); asm.div(); asm.storeF64(8)
    // dur = ev.dur / sr
    asm.localGet(base); asm.localGet(0); asm.loadF64(24); asm.localGet(srF); asm.div(); asm.storeF64(16)
    // freq = 440 * pow(2, (pitch-69)/12)
    asm.localGet(0); asm.loadF64(8); asm.f64Const(69); asm.sub(); asm.f64Const(12); asm.div(); asm.localSet(arg)
    asm.localGet(base); asm.f64Const(2); asm.localGet(arg); asm.call(impIndex.pow!); asm.f64Const(440); asm.mul(); asm.storeF64(24)
    // pitch = ev.pitch (MIDI note number); unbent Hz and the bend/expression ramps are copied from the event
    asm.localGet(base); asm.localGet(0); asm.loadF64(8); asm.storeF64(VH.pitch)
    asm.localGet(base); asm.localGet(base); asm.loadF64(24); asm.storeF64(VH.unbentHz)
    for (let i = 0; i < 64; i += 8) {
      asm.localGet(base); asm.localGet(0); asm.loadF64(64 + i); asm.storeF64(BEND + i)
    }
    // vel = ev.vel / 127
    asm.localGet(base); asm.localGet(0); asm.loadF64(16); asm.f64Const(127); asm.div(); asm.storeF64(32)
    // rel = 2.0 default tail
    asm.localGet(base); asm.f64Const(2); asm.storeF64(40)
    // note expression: per-note fields reset, brightness inherits CC74, legato/key from the event
    asm.localGet(base); asm.f64Const(0); asm.storeF64(VH.bend)
    asm.localGet(base); asm.f64Const(0); asm.storeF64(VH.pressure)
    asm.localGet(base); asm.i32Const(0); asm.loadF64(CONTROL_SLOT.bright); asm.storeF64(VH.bright)
    asm.localGet(base); asm.f64Const(0); asm.storeF64(VH.pan)
    asm.localGet(base); asm.localGet(0); asm.loadF64(40); asm.storeF64(VH.legato)
    asm.localGet(base); asm.localGet(0); asm.loadF64(8); asm.storeF64(VH.key)
    // noise seed = (chosen+1) * 2654435761 (i32 wrap), in the voice state region
    asm.localGet(base)
    asm.localGet(chosen); asm.i32Const(1); asm.op(0x6a); asm.i32Const(2654435761 | 0); asm.op(0x6c); asm.localSet(seed); asm.localGet(seed)
    asm.storeI32(VOICE_HEADER + sr.noiseOff)
    // state init
    this.state.forEach((s, i) => {
      asm.localGet(base); asm.f64Const(s.initial); asm.storeF64(VOICE_HEADER + i * 8)
    })
    // pink-noise state reset (deterministic per voice)
    for (let k = 0; k < PINK_SLOTS; k++) {
      asm.localGet(base); asm.f64Const(0); asm.storeF64(VOICE_HEADER + sr.pinkOff + k * 8)
    }
    // clear delay pointers + buffers
    for (const d of this.delayLayout) {
      const regionBase = VOICE_HEADER
      asm.localGet(base); asm.i32Const(0); asm.storeI32(regionBase + d.ptrRel)
      asm.i32Const(0); asm.localSet(j)
      asm.block("clrDone"); asm.loop("clr")
      asm.localGet(j); asm.i32Const(d.max); asm.op(0x4e); asm.brIf("clrDone")
      asm.localGet(base); asm.i32Const(regionBase + d.bufRel); asm.op(0x6a); asm.localAddr(j, 8); asm.op(0x6a)
      asm.f64Const(0); asm.storeF64(0)
      asm.localGet(j); asm.i32Const(1); asm.op(0x6a); asm.localSet(j); asm.br("clr")
      asm.end(); asm.end()
    }
    return asm
  }

  /** Non-note events: CC1/11/64/74, pitch bend, and per-note expression (addressed to the newest voice of a key). */
  private emitControl(): Asm {
    const L = this.layout
    const asm = new Asm(2) // evPtr, curI
    const kind = asm.newLocal(F64), a = asm.newLocal(F64), val = asm.newLocal(F64), typ = asm.newLocal(F64)
    const v = asm.newLocal(I32), base = asm.newLocal(I32), best = asm.newLocal(I32), bestAge = asm.newLocal(F64)
    asm.localGet(0); asm.loadF64(32); asm.localSet(kind)
    asm.localGet(0); asm.loadF64(8); asm.localSet(a)
    asm.localGet(0); asm.loadF64(16); asm.localSet(val)
    asm.localGet(0); asm.loadF64(40); asm.localSet(typ)
    const when = (local: number, n: number, body: () => void): void => {
      asm.localGet(local); asm.f64Const(n); asm.fcmp("=="); asm.if(); body(); asm.end()
    }
    const store = (offset: number, value: () => void): void => { asm.i32Const(0); value(); asm.storeF64(offset) }
    const unit = (): void => { asm.localGet(val); asm.f64Const(127); asm.div() }
    const voices = (body: () => void): void => {
      asm.i32Const(0); asm.localSet(v)
      asm.block("vDone"); asm.loop("vLoop")
      asm.localGet(v); asm.i32Const(this.polyphony); asm.op(0x4e); asm.brIf("vDone")
      asm.localGet(v); asm.i32Const(this.regionOffsets.voiceStride); asm.op(0x6c); asm.i32Const(L.stateBase); asm.op(0x6a); asm.localSet(base)
      body()
      asm.localGet(v); asm.i32Const(1); asm.op(0x6a); asm.localSet(v); asm.br("vLoop")
      asm.end(); asm.end()
    }
    when(kind, EVENT_KIND.cc, () => {
      when(a, 1, () => store(CONTROL_SLOT.mod, unit))
      when(a, 11, () => store(CONTROL_SLOT.expr, unit))
      when(a, 64, () => store(CONTROL_SLOT.sustain, () => { asm.localGet(val); asm.f64Const(64); asm.fcmp(">="); asm.i32ToF64() }))
      when(a, 74, () => {
        store(CONTROL_SLOT.bright, unit)
        voices(() => {
          asm.localGet(base); asm.loadI32(0); asm.if()
          asm.localGet(base); unit(); asm.storeF64(VH.bright)
          asm.end()
        })
      })
    })
    when(kind, EVENT_KIND.pitchBend, () => store(CONTROL_SLOT.bend, () => asm.localGet(val)))
    when(kind, EVENT_KIND.noteExpression, () => {
      asm.i32Const(-1); asm.localSet(best); asm.f64Const(1e300); asm.localSet(bestAge)
      voices(() => {
        asm.localGet(base); asm.loadI32(0)
        asm.localGet(base); asm.loadF64(VH.key); asm.localGet(a); asm.fcmp("==")
        asm.op(0x71)
        asm.localGet(base); asm.loadF64(8); asm.localGet(bestAge); asm.fcmp("<")
        asm.op(0x71)
        asm.if()
        asm.localGet(base); asm.loadF64(8); asm.localSet(bestAge); asm.localGet(v); asm.localSet(best)
        asm.end()
      })
      asm.localGet(best); asm.i32Const(0); asm.op(0x4e); asm.if() // best >= 0
      asm.localGet(best); asm.i32Const(this.regionOffsets.voiceStride); asm.op(0x6c); asm.i32Const(L.stateBase); asm.op(0x6a); asm.localSet(base)
      const field = (type: number, slot: number): void =>
        when(typ, type, () => { asm.localGet(base); asm.localGet(val); asm.storeF64(slot) })
      field(EXPR_TYPE.tuning, VH.bend); field(EXPR_TYPE.pan, VH.pan)
      field(EXPR_TYPE.pressure, VH.pressure); field(EXPR_TYPE.brightness, VH.bright)
      asm.end()
    })
    return asm
  }

  private emitInstrumentProcess(modeIndex: number, spawnIndex: number, controlIndex: number): Asm {
    const L = this.layout
    const asm = new Asm(1) // frames
    const i = asm.newLocal(I32), v = asm.newLocal(I32), evIdx = asm.newLocal(I32), evCount = asm.newLocal(I32), evPtr = asm.newLocal(I32), vbase = asm.newLocal(I32)
    const sum = asm.newLocal(F64), invSr = asm.newLocal(F64)
    // stereo voice: separate accumulators + temporaries for the two results
    const sumR = this.stereoVoice ? asm.newLocal(F64) : sum
    const lTmp = this.stereoVoice ? asm.newLocal(F64) : sum
    const rTmp = this.stereoVoice ? asm.newLocal(F64) : sum
    // invSr = 1 / sr
    asm.f64Const(1); asm.i32Const(0); asm.loadF64(0); asm.div(); asm.localSet(invSr)
    asm.i32Const(0); asm.loadI32(16); asm.localSet(evCount)
    asm.i32Const(0); asm.localSet(evIdx)
    asm.i32Const(0); asm.localSet(i)
    asm.block("sampleDone"); asm.loop("sampleLoop")
    asm.localGet(i); asm.localGet(0); asm.op(0x4e); asm.brIf("sampleDone")
    // events due at this sample
    asm.block("evDone"); asm.loop("evLoop")
    asm.localGet(evIdx); asm.localGet(evCount); asm.op(0x4e); asm.brIf("evDone")
    asm.localAddr(evIdx, L.eventStride); asm.i32Const(L.eventsOffset); asm.op(0x6a); asm.localSet(evPtr)
    asm.localGet(evPtr); asm.loadF64(0); asm.localGet(i); asm.i32ToF64(); asm.fcmp(">"); asm.brIf("evDone")
    asm.localGet(evPtr); asm.loadF64(32); asm.f64Const(EVENT_KIND.note); asm.fcmp("==")
    asm.if()
    asm.localGet(evPtr); asm.localGet(i); asm.call(spawnIndex)
    asm.else()
    asm.localGet(evPtr); asm.localGet(i); asm.call(controlIndex)
    asm.end()
    asm.localGet(evIdx); asm.i32Const(1); asm.op(0x6a); asm.localSet(evIdx); asm.br("evLoop")
    asm.end(); asm.end()
    asm.f64Const(0); asm.localSet(sum)
    if (this.stereoVoice) { asm.f64Const(0); asm.localSet(sumR) }
    asm.i32Const(0); asm.localSet(v)
    asm.block("voiceDone"); asm.loop("voiceLoop")
    asm.localGet(v); asm.i32Const(this.polyphony); asm.op(0x4e); asm.brIf("voiceDone")
    asm.localGet(v); asm.i32Const(L.voiceStride); asm.op(0x6c); asm.i32Const(L.stateBase); asm.op(0x6a); asm.localSet(vbase)
    asm.localGet(vbase); asm.loadI32(0); asm.if()
    // if age >= dur + rel deactivate
    asm.localGet(vbase); asm.loadF64(8)
    asm.localGet(vbase); asm.loadF64(16)
    asm.localGet(vbase); asm.loadF64(40)
    asm.add()
    asm.fcmp(">=")
    asm.if()
    asm.localGet(vbase); asm.i32Const(0); asm.storeI32(0)
    asm.else()
    // CC64: a voice reaching note-off while the pedal is down keeps gating (dur trails age by two samples)
    asm.i32Const(0); asm.loadF64(CONTROL_SLOT.sustain); asm.f64Const(0.5); asm.fcmp(">=")
    asm.localGet(vbase); asm.loadF64(8); asm.localGet(invSr); asm.add(); asm.localGet(vbase); asm.loadF64(16); asm.fcmp(">=")
    asm.op(0x71)
    asm.localGet(vbase); asm.loadF64(8); asm.localGet(vbase); asm.loadF64(16); asm.localGet(invSr); asm.add(); asm.fcmp("<=")
    asm.op(0x71)
    asm.if()
    asm.localGet(vbase); asm.localGet(vbase); asm.loadF64(8); asm.localGet(invSr); asm.f64Const(2); asm.mul(); asm.add(); asm.storeF64(16)
    asm.end()
    // Ramps belong to this voice through release, independently of later events.
    const ramp = (offset: number, dest: number) => {
      asm.localGet(vbase)
      asm.localGet(vbase); asm.loadF64(8); asm.i32Const(0); asm.loadF64(0); asm.mul()
      asm.localGet(vbase); asm.loadF64(offset + 16); asm.sub()
      asm.localGet(vbase); asm.loadF64(offset + 24); asm.mul()
      asm.f64Const(0); asm.fmax(); asm.f64Const(1); asm.fmin()
      asm.localGet(vbase); asm.loadF64(offset + 8); asm.mul()
      asm.localGet(vbase); asm.loadF64(offset); asm.add(); asm.storeF64(dest)
    }
    ramp(BEND, VH.bendCents)
    ramp(EXPRESSION, VH.gain)
    asm.localGet(vbase); asm.localGet(vbase); asm.loadF64(VH.unbentHz)
    asm.localGet(vbase); asm.loadF64(VH.bendCents); asm.f64Const(0); asm.fcmp("!=")
    asm.if(F64)
    asm.f64Const(2); asm.localGet(vbase); asm.loadF64(VH.bendCents); asm.f64Const(1200); asm.div(); asm.call(impIndex.pow!)
    asm.else(); asm.f64Const(1); asm.end()
    asm.mul(); asm.storeF64(24)
    if (this.stereoVoice) {
      asm.localGet(vbase); asm.call(modeIndex) // stack: [L, R]
      asm.localSet(rTmp); asm.localSet(lTmp)
      asm.localGet(sum); asm.localGet(lTmp); asm.localGet(vbase); asm.loadF64(VH.gain); asm.mul(); asm.add(); asm.localSet(sum)
      asm.localGet(sumR); asm.localGet(rTmp); asm.localGet(vbase); asm.loadF64(VH.gain); asm.mul(); asm.add(); asm.localSet(sumR)
    } else {
      asm.localGet(sum); asm.localGet(vbase); asm.call(modeIndex); asm.localGet(vbase); asm.loadF64(VH.gain); asm.mul(); asm.add(); asm.localSet(sum)
    }
    asm.localGet(vbase); asm.localGet(vbase); asm.loadF64(8); asm.localGet(invSr); asm.add(); asm.storeF64(8)
    asm.end()
    asm.end()
    asm.localGet(v); asm.i32Const(1); asm.op(0x6a); asm.localSet(v); asm.br("voiceLoop")
    asm.end(); asm.end()
    // out: mono voices write the same sum to both channels; stereo voices write L/R
    asm.i32Const(L.outL); asm.localAddr(i, 8); asm.op(0x6a); asm.localGet(sum); asm.storeF64(0)
    asm.i32Const(L.outR); asm.localAddr(i, 8); asm.op(0x6a); asm.localGet(this.stereoVoice ? sumR : sum); asm.storeF64(0)
    asm.localGet(i); asm.i32Const(1); asm.op(0x6a); asm.localSet(i); asm.br("sampleLoop")
    asm.end(); asm.end()
    return asm
  }

  private emitEffectProcess(modeIndex: number): Asm {
    const asm = new Asm(1) // frames
    const i = asm.newLocal(I32)
    asm.i32Const(0); asm.localSet(i)
    asm.block("sampleDone"); asm.loop("sampleLoop")
    asm.localGet(i); asm.localGet(0); asm.op(0x4e); asm.brIf("sampleDone")
    asm.localGet(i); asm.call(modeIndex)
    asm.localGet(i); asm.i32Const(1); asm.op(0x6a); asm.localSet(i); asm.br("sampleLoop")
    asm.end(); asm.end()
    return asm
  }

  // ---- statements ---------------------------------------------------------

  private compileBlock(ctx: Ctx, node: any, scoped = true): void {
    if (node?.type !== "BlockStatement") this.fail(node, "expected a block")
    if (scoped) ctx.push()
    for (const st of node.body) this.compileStmt(ctx, st)
    if (scoped) ctx.pop()
  }

  private compileSubStatement(ctx: Ctx, node: any): void {
    if (node.type === "BlockStatement") this.compileBlock(ctx, node, true)
    else {
      ctx.push()
      this.compileStmt(ctx, node)
      ctx.pop()
    }
  }

  private compileStmt(ctx: Ctx, node: any): void {
    if (!node) return
    this.bump(node)
    const asm = ctx.asm
    switch (node.type) {
      case "EmptyStatement":
        return
      case "VariableDeclaration":
        return this.compileVarDecl(ctx, node)
      case "BlockStatement":
        return this.compileBlock(ctx, node, true)
      case "ExpressionStatement": {
        const e = node.expression
        if (e.type === "AssignmentExpression") return this.compileAssignment(ctx, e, false)
        if (e.type === "UpdateExpression") return this.compileUpdate(ctx, e, false)
        if (e.type === "CallExpression") {
          this.compileExpr(ctx, e)
          asm.drop()
          return
        }
        this.fail(e, `unsupported expression statement (${e.type})`, "statements may be assignments, ++/--, or built-in calls like writeDelay")
      }
      case "IfStatement":
        return this.compileIf(ctx, node)
      case "ForStatement":
        return this.compileFor(ctx, node)
      case "ReturnStatement":
        return this.compileReturn(ctx, node)
      case "FunctionDeclaration":
        this.fail(node, "nested functions are not allowed in DSP code", "declare helpers at top level")
      case "WhileStatement":
      case "DoWhileStatement":
        this.fail(node, "while loops are not allowed in DSP code", "use a fixed small for loop: for (let i = 0; i < N; i++) with N <= 64")
      case "SwitchStatement":
        this.fail(node, "switch is not allowed in DSP code", "use if / else if / else")
      case "BreakStatement":
      case "ContinueStatement":
        this.fail(node, `${node.type === "BreakStatement" ? "break" : "continue"} is not allowed in DSP code`, "for loops are unrolled; write an if or a helper")
      case "ThrowStatement":
      case "TryStatement":
        this.fail(node, "exceptions are not allowed in DSP code")
      default:
        this.fail(node, `unsupported statement (${node.type})`)
    }
  }

  private compileVarDecl(ctx: Ctx, node: any): void {
    if (node.kind !== "const" && node.kind !== "let")
      this.fail(node, "only const and let declarations are allowed in DSP code")
    for (const d of node.declarations) {
      if (d.id?.type !== "Identifier") this.fail(d.id, "declaration must bind a plain identifier", "destructuring is not allowed")
      const name: string = d.id.name
      if (this.isSpecialName(ctx, name))
        this.fail(d.id, `cannot redeclare DSP object name "${name}"`, "pick another local name")
      if (!d.init) this.fail(d, `local "${name}" needs an initializer`, "const/let declarations require a value")
      const cur = ctx.scopes[ctx.scopes.length - 1]!
      if (cur.has(name)) this.fail(d.id, `duplicate local "${name}"`)
      this.compileExpr(ctx, d.init)
      const idx = ctx.asm.newLocal(F64)
      ctx.asm.localSet(idx)
      ctx.declare(name, idx, node.kind === "let")
    }
  }

  private isSpecialName(ctx: Ctx, name: string): boolean {
    const sp = ctx.special
    return [sp.v, sp.p, sp.s, sp.d, sp.ctx, sp.inL, sp.inR, sp.t].some((x) => x !== "" && x === name)
  }

  private emitApplyBinaryOp(ctx: Ctx, op: string, node: any): void {
    const asm = ctx.asm
    switch (op) {
      case "+": asm.add(); return
      case "-": asm.sub(); return
      case "*": asm.mul(); return
      case "/": asm.div(); return
      case "%": asm.fmod(); return
      case "**": asm.call(impIndex.pow!); return
      default: this.fail(node, `unsupported compound assignment operator ${op}`)
    }
  }

  private emitStateAddr(ctx: Ctx, index?: number): void {
    const asm = ctx.asm
    if (ctx.kind === "voice") {
      asm.localGet(0) // vbase
      asm.i32Const(VOICE_HEADER)
      asm.op(0x6a)
    } else {
      asm.i32Const(this.layout.stateBase)
    }
    if (index !== undefined) { asm.localAddr(index, 8); asm.op(0x6a) }
  }

  private compileAssignment(ctx: Ctx, node: any, wantValue: boolean): void {
    const asm = ctx.asm
    const left = node.left
    let op = node.operator
    if (!["=", "+=", "-=", "*=", "/=", "%=", "**="].includes(op))
      this.fail(node, `unsupported assignment operator ${op}`, "allowed: = += -= *= /= %= **=")
    const baseOp = op === "=" ? "" : op.slice(0, -1)
    if (left.type === "Identifier") {
      const name: string = left.name
      const local = ctx.lookup(name)
      if (!local) {
        if (this.isSpecialName(ctx, name))
          this.fail(left, `cannot assign to "${name}"`, "parameters and voice/context fields are read-only; assign to state s.<name> or a local")
        const hint = closest(name, ctx.allLocals()) ?? undefined
        this.fail(left, `unknown variable "${name}"`, hint ? `did you mean "${hint}"? declare it with const/let` : "declare it with const/let first")
      }
      if (!local.mutable) this.fail(left, `cannot assign to const "${name}"`, "declare it with let")
      if (ctx.i32Locals.has(local.idx)) this.fail(left, `for loop counter "${name}" cannot be assigned inside the loop body`)
      if (op === "=") {
        this.compileExpr(ctx, node.right)
      } else {
        asm.localGet(local.idx)
        this.compileExpr(ctx, node.right)
        this.emitApplyBinaryOp(ctx, baseOp, node)
      }
      if (wantValue) return
      asm.localSet(local.idx)
      return
    }
    if (left.type === "MemberExpression") {
      const ref = this.memberInfo(ctx, left, true)
      if (ref.kind === "state") {
        if (op === "=") {
          const tmp = asm.newLocal(F64)
          this.compileExpr(ctx, node.right)
          asm.localSet(tmp)
          this.emitStateAddr(ctx, ref.index)
          asm.localGet(tmp)
          asm.storeF64(ref.offset)
          if (wantValue) asm.localGet(tmp)
        } else {
          this.emitStateAddr(ctx, ref.index)
          asm.loadF64(ref.offset)
          this.compileExpr(ctx, node.right)
          this.emitApplyBinaryOp(ctx, baseOp, node)
          const tmp = asm.newLocal(F64)
          asm.localSet(tmp)
          this.emitStateAddr(ctx, ref.index)
          asm.localGet(tmp)
          asm.storeF64(ref.offset)
          if (wantValue) asm.localGet(tmp)
        }
        return
      }
      this.fail(left, "only state properties (s.<name>) and local variables are assignable", "parameters p.*, voice fields v.* and ctx.* are read-only")
    }
    this.fail(left, "unsupported assignment target", "assign to a local or s.<stateName>")
  }

  private compileUpdate(ctx: Ctx, node: any, wantValue: boolean): void {
    if (node.argument.type === "Identifier") {
      const local = ctx.lookup(node.argument.name)
      if (!local) this.fail(node.argument, `unknown variable "${node.argument.name}"`, "declare it with const/let first")
      if (!local.mutable) this.fail(node.argument, `cannot modify const "${node.argument.name}"`, "declare it with let")
      if (ctx.i32Locals.has(local.idx)) this.fail(node.argument, "for loop counters cannot be modified inside the loop body")
      const asm = ctx.asm
      const delta = node.operator === "++" ? 1 : -1
      if (!wantValue) {
        asm.localGet(local.idx); asm.f64Const(delta); asm.add(); asm.localSet(local.idx)
        return
      }
      const old = asm.newLocal(F64), neu = asm.newLocal(F64)
      asm.localGet(local.idx); asm.localSet(old)
      asm.localGet(old); asm.f64Const(delta); asm.add(); asm.localSet(neu)
      asm.localGet(neu); asm.localSet(local.idx)
      asm.localGet(node.prefix ? neu : old)
      return
    }
    if (node.argument.type === "MemberExpression") {
      const ref = this.memberInfo(ctx, node.argument, true)
      if (ref.kind !== "state") this.fail(node.argument, "only state properties (s.<name>) can be incremented", "parameters are read-only")
      const asm = ctx.asm
      const delta = node.operator === "++" ? 1 : -1
      const old = asm.newLocal(F64), neu = asm.newLocal(F64)
      this.emitStateAddr(ctx, ref.index); asm.loadF64(ref.offset); asm.localSet(old)
      asm.localGet(old); asm.f64Const(delta); asm.add(); asm.localSet(neu)
      this.emitStateAddr(ctx, ref.index); asm.localGet(neu); asm.storeF64(ref.offset)
      if (wantValue) asm.localGet(node.prefix ? neu : old)
      return
    }
    this.fail(node, "unsupported ++/-- target")
  }

  private compileIf(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    this.compileTruthy(ctx, node.test)
    asm.if()
    this.compileSubStatement(ctx, node.consequent)
    if (node.alternate) {
      asm.else()
      this.compileSubStatement(ctx, node.alternate)
    }
    asm.end()
  }

  private compileFor(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    // Codegen consumes only the normalized loop produced during validation/work accounting.
    const loop = this.normalizedLoops.get(node)
    if (!loop) this.fail(node, "internal error: for loop was not normalized before code generation")
    const count = loopIterations(loop)
    ctx.push()
    const idx = asm.newLocal(I32)
    ctx.declare(loop.var, idx, true)
    ctx.i32Locals.add(idx)
    for (let k = 0; k < count; k++) {
      asm.i32Const(loop.start + k * loop.step)
      asm.localSet(idx)
      this.compileSubStatement(ctx, node.body)
    }
    ctx.i32Locals.delete(idx)
    ctx.pop()
  }

  private compileReturn(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    if (ctx.kind === "helper" || (ctx.kind === "voice" && !this.stereoVoice)) {
      if (!node.argument) this.fail(node, "return needs a numeric expression")
      this.compileExpr(ctx, node.argument)
      asm.ret()
      return
    }
    if (ctx.kind === "voice") {
      // stereo voice: return [outL, outR]; a plain scalar return stays dual-mono
      const arg = node.argument
      if (!arg) this.fail(node, "return needs a numeric expression or [outL, outR]")
      if (arg.type === "ArrayExpression") {
        if (arg.elements.length !== 2 || arg.elements.some((x: any) => !x))
          this.fail(arg, "stereo voice must return [outL, outR]", "example: return [x * 0.8, x * 0.3]")
        this.compileExpr(ctx, arg.elements[0])
        this.compileExpr(ctx, arg.elements[1])
        asm.ret()
        return
      }
      if (arg.type === "ConditionalExpression")
        this.fail(arg, "split a ternary into if/else branches returning [outL, outR]", "the stereo return shape must be visible at each branch")
      const tmp = asm.newLocal(F64)
      this.compileExpr(ctx, arg)
      asm.localSet(tmp)
      asm.localGet(tmp)
      asm.localGet(tmp)
      asm.ret()
      return
    }
    // effect: return [outL, outR]
    const arg = node.argument
    if (arg?.type !== "ArrayExpression" || arg.elements.length !== 2 || arg.elements.some((x: any) => !x))
      this.fail(arg ?? node, "process must return [outL, outR]", "example: return [inL, inR]")
    this.emitStoreOut(ctx, this.layout.outL, 0, () => this.compileExpr(ctx, arg.elements[0]))
    this.emitStoreOut(ctx, this.layout.outR, 0, () => this.compileExpr(ctx, arg.elements[1]))
    asm.ret()
  }

  // ---- expressions --------------------------------------------------------

  private compileTruthy(ctx: Ctx, node: any): void {
    this.compileExpr(ctx, node)
    ctx.asm.f64Const(0)
    ctx.asm.fcmp("!=")
  }

  private compileExpr(ctx: Ctx, node: any): void {
    this.bump(node)
    const asm = ctx.asm
    switch (node?.type) {
      case "Literal": {
        if (typeof node.value === "number") {
          if (!Number.isFinite(node.value)) this.fail(node, "numeric literal must be finite")
          asm.f64Const(node.value)
          return
        }
        if (typeof node.value === "boolean") { asm.f64Const(node.value ? 1 : 0); return }
        if (typeof node.value === "string") this.fail(node, "strings are not allowed in DSP expressions", "strings are only for param unit metadata")
        this.fail(node, `unsupported literal (${String(node.value)})`)
      }
      case "Identifier": {
        const name: string = node.name
        const local = ctx.lookup(name)
        if (local) {
          if (ctx.i32Locals.has(local.idx)) { asm.localGet(local.idx); asm.i32ToF64(); return }
          asm.localGet(local.idx)
          return
        }
        if (ctx.kind === "effect" && name === ctx.special.inL) {
          ctx.cached("inL", () => this.emitImmutableLoad(ctx, "inL")); return
        }
        if (ctx.kind === "effect" && name === ctx.special.inR) {
          ctx.cached("inR", () => this.emitImmutableLoad(ctx, "inR")); return
        }
        if (this.isSpecialName(ctx, name))
          this.fail(node, `"${name}" is a DSP object, not a number`, "read properties such as v.freq, p.cutoff, s.phase, ctx.sr, or pass v to adsr(v, ...)")
        if (name === "undefined" || name === "null")
          this.fail(node, `"${name}" is not allowed in DSP code`, "use numbers; there are no objects or strings at runtime")
        const opts = [...ctx.allLocals(), ...MATH_FUNCS, ...BUILTINS]
        const hint = closest(name, opts)
        this.fail(node, `unknown variable "${name}"`, hint ? `did you mean "${hint}"?` : "declare locals with const/let and access state via s.*, params via p.*")
      }
      case "UnaryExpression": {
        if (node.operator === "-") { this.compileExpr(ctx, node.argument); asm.fneg(); return }
        if (node.operator === "+") { this.compileExpr(ctx, node.argument); return }
        if (node.operator === "!") {
          this.compileExpr(ctx, node.argument); asm.f64Const(0); asm.fcmp("=="); asm.i32ToF64(); return
        }
        this.fail(node, `unsupported unary operator ${node.operator} in DSP code`)
      }
      case "BinaryExpression": {
        const op: string = node.operator
        if (["+", "-", "*", "/", "%", "**"].includes(op)) {
          this.compileExpr(ctx, node.left)
          this.compileExpr(ctx, node.right)
          this.emitApplyBinaryOp(ctx, op, node)
          return
        }
        if (["<", ">", "<=", ">=", "==", "===", "!=", "!=="].includes(op)) {
          this.compileExpr(ctx, node.left)
          this.compileExpr(ctx, node.right)
          asm.fcmp(op === "===" ? "==" : op === "!==" ? "!=" : op)
          asm.i32ToF64()
          return
        }
        if (op === "in" || op === "instanceof")
          this.fail(node, `operator "${op}" is not allowed in DSP code`)
        this.fail(node, `unsupported operator ${op} in DSP code`)
      }
      case "LogicalExpression": {
        const isAnd = node.operator === "&&"
        this.compileTruthy(ctx, node.left)
        asm.if(F64)
        if (isAnd) { this.compileTruthy(ctx, node.right); asm.i32ToF64() } else asm.f64Const(1)
        asm.else()
        if (isAnd) asm.f64Const(0)
        else { this.compileTruthy(ctx, node.right); asm.i32ToF64() }
        asm.end()
        return
      }
      case "ConditionalExpression": {
        this.compileTruthy(ctx, node.test)
        asm.if(F64)
        this.compileExpr(ctx, node.consequent)
        asm.else()
        this.compileExpr(ctx, node.alternate)
        asm.end()
        return
      }
      case "MemberExpression":
        return this.compileMemberExpr(ctx, node)
      case "CallExpression":
        return this.compileCall(ctx, node)
      case "AssignmentExpression": {
        // value-producing assignment (rare, e.g. inside ternary)
        this.compileAssignment(ctx, node, true)
        return
      }
      case "UpdateExpression":
        return this.compileUpdate(ctx, node, true)
      case "ArrayExpression":
        this.fail(node, "arrays are not allowed in DSP expressions", "arrays are not allowed in DSP code except process returning [outL, outR]")
      case "ObjectExpression":
        this.fail(node, "objects cannot be created in DSP code", "no objects at runtime — declare params/state/delays at top level only")
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        this.fail(node, "closures are not allowed in DSP code", "closures are not allowed in DSP code — use a top-level helper function with numeric parameters")
      case "TemplateLiteral":
        this.fail(node, "template strings are not allowed in DSP code", "use numeric expressions only")
      case "SequenceExpression":
        this.fail(node, "comma expressions are not allowed in DSP code")
      case "NewExpression":
      case "ThisExpression":
      case "ClassExpression":
        this.fail(node, `${node.type} is not allowed in DSP code`)
      default:
        this.fail(node, `unsupported expression (${node?.type}) in DSP code`)
    }
  }

  private memberInfo(ctx: Ctx, node: any, forWrite = false): { kind: "param" | "state" | "voice" | "ctx" | "delay" | "table" | "mathconst" | "none"; offset?: number; idx?: number; index?: number; prop?: string } {
    const sp = ctx.special
    const obj = node.object
    if (sp.s && obj?.type === "MemberExpression" && !obj.computed && obj.object?.name === sp.s) {
      const name = obj.property.name
      const array = this.arrays.get(name)
      if (!array || !node.computed) this.fail(node, `expected indexed state array s.${name}[i]`)
      if (node.property.type === "Literal") {
        const i = node.property.value
        if (!Number.isInteger(i) || i < 0 || i >= array.length)
          this.fail(node, `s.${name} index must be an integer in 0..${array.length - 1}`)
        return { kind: "state", offset: array.offset + i * 8 }
      }
      // Evaluate once, even for compound writes. Reject non-integers,
      // infinities and NaN before forming an address in shared Wasm memory.
      const asm = ctx.asm
      const x = this.evalToLocal(ctx, node.property)
      const index = asm.newLocal(I32)
      asm.localGet(x); asm.f64ToI32(); asm.localTee(index)
      asm.i32Const(array.length); asm.op(0x4f) // i32.ge_u (also rejects negative)
      asm.localGet(index); asm.i32ToF64(); asm.localGet(x); asm.fcmp("!=")
      asm.op(0x72); asm.if(); asm.op(0x00); asm.end()
      return { kind: "state", offset: array.offset, index }
    }
    if (node.computed) this.fail(node, "computed property access is not allowed in DSP code", "use dot access like p.cutoff or s.phase")
    if (node.object?.type !== "Identifier") this.fail(node, "unsupported property access in DSP code", "access fields on p (params), s (state), v (voice), d (delays), ctx (effect context) or Math")
    const objName: string = node.object.name
    const propNode = node.property
    if (propNode?.type !== "Identifier") this.fail(propNode ?? node, "property name must be an identifier")
    const prop: string = propNode.name
    if (objName === "Math") {
      if (prop === "PI" || prop === "E") return { kind: "mathconst", prop }
      this.fail(propNode, `Math.${prop} must be called with arguments`, "e.g. Math.sin(x), Math.pow(x, y)")
    }
    if (ctx.kind === "voice" && objName === sp.v) {
      if (VOICE_FIELDS.includes(prop)) return { kind: "voice", prop }
      const hint = closest(prop, VOICE_FIELDS)
      this.fail(propNode, `unknown voice field v.${prop}`, hint ? `did you mean v.${hint}?` : `voice fields: ${VOICE_FIELDS.join(", ")}`)
    }
    if (ctx.kind === "effect" && objName === sp.ctx) {
      if (["sr", "bpm", "sidechainL", "sidechainR"].includes(prop)) return { kind: "ctx", prop }
      const hint = closest(prop, ["sr", "bpm", "sidechainL", "sidechainR"])
      this.fail(propNode, `unknown context field ctx.${prop}`, hint ? `did you mean ctx.${hint}?` : "ctx fields: sr, bpm, sidechainL, sidechainR")
    }
    if (sp.p && objName === sp.p) {
      const idx = this.paramIdx.get(prop)
      if (idx === undefined) {
        const hint = closest(prop, this.params.map((p) => p.name))
        this.fail(propNode, `unknown param "${prop}"`, hint ? `did you mean "${hint}"?` : "declare params in the top-level params object")
      }
      if (forWrite) this.fail(node, `cannot assign to param p.${prop}`, "parameters are read-only; use a state variable s.<name>")
      return { kind: "param", offset: this.layout.paramsOffset + idx * 8, idx }
    }
    if (sp.s && objName === sp.s) {
      if (this.arrays.has(prop)) this.fail(node, `use s.${prop}[i] to access a numeric entry`)
      const idx = this.stateIdx.get(prop)
      if (idx === undefined) {
        const hint = closest(prop, this.state.map((s) => s.name))
        this.fail(propNode, `unknown state "${prop}"`, hint ? `did you mean "${hint}"?` : "declare state variables in the top-level state object")
      }
      return { kind: "state", offset: idx * 8, idx }
    }
    if (sp.t && objName === sp.t) {
      const idx = this.tableIdx.get(prop)
      if (idx === undefined) {
        const hint = closest(prop, this.tables.map((t) => t.name))
        this.fail(propNode, `unknown table "${prop}"`, hint ? `did you mean "${hint}"?` : "declare wavetables in the top-level tables object")
      }
      if (forWrite) this.fail(node, `cannot assign to table t.${prop}`, "tables are read-only")
      return { kind: "table", idx }
    }
    if (sp.d && objName === sp.d) {
      const idx = this.delayIdx.get(prop)
      if (idx === undefined) {
        const hint = closest(prop, this.delays.map((d) => d.name))
        this.fail(propNode, `unknown delay "${prop}"`, hint ? `did you mean "${hint}"?` : "declare delay lines in the top-level delays object")
      }
      return { kind: "delay", idx }
    }
    // local object access → no objects at runtime
    if (ctx.lookup(objName)) this.fail(node, `cannot access properties of local "${objName}"`, "locals are numbers; objects are not allowed in DSP code")
    if (["params", "state", "delays", "tables"].includes(objName))
      this.fail(node, `top-level "${objName}" cannot be read inside DSP functions`, objName === "tables"
        ? "add t as the last parameter of voice/process and use readTable(t.name, phase)"
        : `use the function parameter ${objName === "params" ? "p" : objName === "state" ? "s" : "d"} instead`)
    const opts = [sp.p, sp.s, sp.v, sp.d, sp.ctx, sp.t].filter(Boolean) as string[]
    const hint = closest(objName, opts)
    this.fail(node, `unknown object "${objName}" in property access`, hint ? `did you mean "${hint}.${prop}"?` : "access fields on p, s, v, d, ctx or Math")
  }

  /** Emit the load for an immutable per-sample value (param, voice/ctx field, input). */
  private emitImmutableLoad(ctx: Ctx, key: string): void {
    const asm = ctx.asm
    if (key === "inL" || key === "inR") {
      asm.i32Const(key === "inL" ? this.layout.inL : this.layout.inR)
      asm.localAddr(0, 8); asm.op(0x6a); asm.loadF64(0)
      return
    }
    if (key.startsWith("p:")) {
      const idx = Number(key.slice(2))
      asm.i32Const(this.layout.paramsOffset + idx * 8)
      asm.loadF64(0)
      return
    }
    if (key === "v:sr") { asm.i32Const(0); asm.loadF64(0); return }
    if (key === "v:bpm") { asm.i32Const(0); asm.loadF64(8); return }
    if (key === "v:duration") { asm.localGet(0); asm.loadF64(16); return }
    if (key === "v:bendCents" || key === "v:expression") {
      asm.localGet(0); asm.loadF64(key === "v:bendCents" ? VH.bendCents : VH.gain); return
    }
    if (key === "v:releaseAge") {
      asm.localGet(0); asm.loadF64(8); asm.localGet(0); asm.loadF64(16)
      asm.sub(); asm.f64Const(0); asm.fmax()
      return
    }
    if (key === "v:voiceId") {
      // slot index = (vbase - stateBase) / voiceStride — deterministic integer
      asm.localGet(0)
      asm.i32Const(this.layout.stateBase); asm.op(0x6b)
      asm.i32Const(this.regionOffsets.voiceStride); asm.op(0x6d)
      asm.i32ToF64()
      return
    }
    const slot = ({ "v:expr": CONTROL_SLOT.expr, "v:mod": CONTROL_SLOT.mod, "v:sustain": CONTROL_SLOT.sustain } as Record<string, number>)[key]
    if (slot !== undefined) { asm.i32Const(0); asm.loadF64(slot); return }
    const vslot = ({ "v:pressure": VH.pressure, "v:bright": VH.bright, "v:pan": VH.pan, "v:legato": VH.legato } as Record<string, number>)[key]
    if (vslot !== undefined) { asm.localGet(0); asm.loadF64(vslot); return }
    if (key === "v:bend") { // note bend (detune + expression) plus the track pitch-bend lane, in semitones
      asm.localGet(0); asm.loadF64(VH.bend); asm.i32Const(0); asm.loadF64(CONTROL_SLOT.bend); asm.add()
      return
    }
    if (key === "v:gate") {
      asm.localGet(0); asm.loadF64(8)
      asm.localGet(0); asm.loadF64(16)
      asm.fcmp("<")
      asm.i32ToF64()
      return
    }
    if (key === "v:age" || key === "v:freq" || key === "v:vel" || key === "v:pitch") {
      const off = key === "v:age" ? 8 : key === "v:freq" ? 24 : key === "v:pitch" ? VH.pitch : 32
      asm.localGet(0); asm.loadF64(off)
      return
    }
    if (key === "c:sr") { asm.i32Const(0); asm.loadF64(0); return }
    if (key === "c:bpm") { asm.i32Const(0); asm.loadF64(8); return }
    if (key === "c:sidechainL" || key === "c:sidechainR") {
      const offset = key === "c:sidechainL" ? this.layout.scL : this.layout.scR
      asm.i32Const(offset); asm.localAddr(0, 8); asm.op(0x6a); asm.loadF64(0)
      return
    }
    throw new Error(`internal: unknown immutable load ${key}`)
  }

  /** Collect keys of every immutable value referenced anywhere in the function. */
  private collectImmutableKeys(ctx: Ctx, root: any, out: Set<string>): void {
    const sp = ctx.special
    const walk = (node: any): void => {
      if (!node || typeof node !== "object") return
      if (Array.isArray(node)) { for (const c of node) walk(c); return }
      if (typeof node.type !== "string") return
      if (node.type === "Identifier") {
        if (ctx.kind === "effect" && node.name === sp.inL) out.add("inL")
        if (ctx.kind === "effect" && node.name === sp.inR) out.add("inR")
        return
      }
      if (node.type === "MemberExpression") {
        if (node.computed) walk(node.property)
        if (!node.computed && node.object?.type === "Identifier" && node.property?.type === "Identifier") {
          const obj = node.object.name
          const prop = node.property.name
          if (sp.p && obj === sp.p) {
            const idx = this.paramIdx.get(prop)
            if (idx !== undefined) out.add(`p:${idx}`)
          } else if (ctx.kind === "voice" && obj === sp.v) {
            if (VOICE_FIELDS.includes(prop)) out.add(`v:${prop}`)
          } else if (ctx.kind === "effect" && obj === sp.ctx) {
            if (["sr", "bpm", "sidechainL", "sidechainR"].includes(prop)) out.add(`c:${prop}`)
          }
        }
        return
      }
      if (node.type === "CallExpression") {
        // Skip the callee identifier (function name), walk only arguments.
        walk(node.arguments)
        return
      }
      this.forEachChild(node, walk)
    }
    walk(root)
  }

  /**
   * Hoist every immutable load (inputs, params, voice/context fields) to function entry.
   * Caching at first use is not control-flow safe: a load inside a skipped branch would
   * leave the cached local uninitialized for a later use outside it (F6).
   */
  private hoistImmutable(ctx: Ctx, body: any): void {
    if (ctx.kind === "helper") return
    const keys = new Set<string>()
    this.collectImmutableKeys(ctx, body, keys)
    for (const key of [...keys].sort()) {
      ctx.cached(key, () => this.emitImmutableLoad(ctx, key))
      ctx.asm.drop() // hoisting only fills the cache local; discard the getter's stack value
    }
  }

  private compileMemberExpr(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    const info = this.memberInfo(ctx, node)
    if (info.kind === "mathconst") {
      asm.f64Const(info.prop === "PI" ? Math.PI : Math.E)
      return
    }
    if (info.kind === "param") {
      const key = `p:${info.idx}`
      ctx.cached(key, () => this.emitImmutableLoad(ctx, key))
      return
    }
    if (info.kind === "state") {
      this.emitStateAddr(ctx, info.index)
      asm.loadF64(info.offset!)
      return
    }
    if (info.kind === "table")
      this.fail(node, "tables cannot be read as values", "use readTable(t.name, phase) or readTable2D(t.name, morph, phase)")
    if (info.kind === "delay") {
      this.fail(node, "delay lines cannot be read as values", "use readDelay(d.name, samples) to read and writeDelay(d.name, x) to write")
    }
    if (info.kind === "voice") {
      const key = `v:${info.prop!}`
      ctx.cached(key, () => this.emitImmutableLoad(ctx, key))
      return
    }
    if (info.kind === "ctx") {
      const key = `c:${info.prop!}`
      ctx.cached(key, () => this.emitImmutableLoad(ctx, key))
      return
    }
    this.fail(node, "unsupported property access")
  }

  private evalToLocal(ctx: Ctx, node: any): number {
    this.compileExpr(ctx, node)
    const l = ctx.asm.newLocal(F64)
    ctx.asm.localSet(l)
    return l
  }

  private compileCall(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    const callee = node.callee
    if (node.optional) this.fail(node, "optional calls are not allowed in DSP code")
    if (node.arguments.some((a: any) => a.type === "SpreadElement"))
      this.fail(node, "spread arguments are not allowed in DSP code")
    if (callee.type === "MemberExpression") {
      if (callee.object?.type === "Identifier" && callee.object.name === "Math" && !callee.computed && callee.property?.type === "Identifier")
        return this.compileMathCall(ctx, callee.property.name, node.arguments, node)
      if (callee.object?.type === "Identifier" && callee.object.name === "console")
        this.fail(node, "console is not available in DSP code")
      this.fail(node, "only Math.* and built-in DSP functions can be called with property syntax", "methods on objects are not available")
    }
    if (callee.type !== "Identifier")
      this.fail(node, "closures are not allowed in DSP code", "closures are not allowed in DSP code — call Math.*, a built-in, or a top-level helper function")
    const name: string = callee.name
    const args: any[] = node.arguments
    const arity = (n: number, sig: string): void => {
      if (args.length !== n) this.fail(node, `${name}() expects ${n} argument${n === 1 ? "" : "s"}: ${sig}`)
    }
    switch (name) {
      case "fract": {
        arity(1, "fract(x)")
        const x = this.evalToLocal(ctx, args[0])
        asm.localGet(x); asm.localGet(x); asm.ffloor(); asm.sub()
        return
      }
      case "clamp": {
        arity(3, "clamp(x, lo, hi)")
        const x = this.evalToLocal(ctx, args[0])
        const lo = this.evalToLocal(ctx, args[1])
        const hi = this.evalToLocal(ctx, args[2])
        asm.localGet(x); asm.localGet(lo); asm.fmax(); asm.localGet(hi); asm.fmin()
        return
      }
      case "saw":
      case "square":
      case "tri": {
        arity(2, `${name}(phase, dt)`)
        const p = this.evalToLocal(ctx, args[0])
        const d = this.evalToLocal(ctx, args[1])
        this.emitOsc(ctx, name, p, d)
        return
      }
      case "whiteNoise":
      case "noise": {
        if (name === "whiteNoise" && this.helperMap.has(name)) break
        arity(0, `${name}()`)
        if (ctx.kind === "helper")
          this.fail(node, `${name}() is only available in voice or process mode`, "pass a noise sample as a helper argument instead")
        const seed = asm.newLocal(I32)
        this.emitStateAddr(ctx)
        asm.loadI32(this.regionOffsets.noiseOff)
        asm.localSet(seed)
        asm.localGet(seed); asm.i32Const(1664525); asm.op(0x6c); asm.i32Const(1013904223); asm.op(0x6a); asm.localSet(seed)
        this.emitStateAddr(ctx); asm.localGet(seed); asm.storeI32(this.regionOffsets.noiseOff)
        asm.localGet(seed); asm.i32Const(1); asm.op(0x76); asm.i32ToF64()
        asm.f64Const(name === "whiteNoise" ? 1073741824 : 2147483648); asm.div(); asm.f64Const(1); asm.sub()
        return
      }
      case "adsr": {
        arity(5, "adsr(v, attackS, decayS, sustain, releaseS) in voice mode")
        if (ctx.kind !== "voice")
          this.fail(node, "adsr() is only available in voice mode", "instrument patches use function voice(v, p, s, d)")
        if (args[0]?.type !== "Identifier" || args[0].name !== ctx.special.v)
          this.fail(args[0] ?? node, "adsr() first argument must be v", "usage: adsr(v, 0.005, 0.2, 0.6, 0.3)")
        this.emitAdsr(ctx, node, args[1], args[2], args[3], args[4])
        return
      }
      case "expAdsr": {
        arity(5, "expAdsr(v, attackS, decayS, sustain, releaseS) in voice mode")
        if (ctx.kind !== "voice")
          this.fail(node, "expAdsr() is only available in voice mode", "instrument patches use function voice(v, p, s, d)")
        if (args[0]?.type !== "Identifier" || args[0].name !== ctx.special.v)
          this.fail(args[0] ?? node, "expAdsr() first argument must be v", "usage: expAdsr(v, 0.005, 0.2, 0.6, 0.3)")
        this.emitExpAdsr(ctx, node, args[1], args[2], args[3], args[4])
        return
      }
      case "pinkNoise": {
        arity(0, "pinkNoise()")
        if (ctx.kind === "helper")
          this.fail(node, "pinkNoise() is only available in voice or process mode", "pass a noise sample as a helper argument instead")
        this.emitPinkNoise(ctx)
        return
      }
      case "readTable":
      case "readTable2D": {
        arity(name === "readTable" ? 2 : 3, name === "readTable" ? "readTable(t.name, phase)" : "readTable2D(t.name, morph, phase)")
        this.emitReadTable(ctx, node, name, args)
        return
      }
      case "readDelay":
      case "writeDelay": {
        arity(2, `${name}(d.delayName, ${name === "readDelay" ? "samples" : "x"})`)
        this.emitDelayCall(ctx, node, name, args[0], args[1])
        return
      }
    }
    const helper = this.helperMap.get(name)
    if (helper) {
      if (args.length !== helper.params.length)
        this.fail(node, `${name}() expects ${helper.params.length} argument${helper.params.length === 1 ? "" : "s"}`, `${name}(${helper.params.join(", ")})`)
      for (const a of args) this.compileExpr(ctx, a)
      asm.call(helper.index)
      return
    }
    if (MODEL_OPS.has(name)) {
      arity(name === "coupledBody" ? 8 : name === "reflect" ? 3 : name === "resonate" ? 4 : 5, `see lab for ${name} parameters`)
      return this.emitModel(ctx, node, name)
    }
    if (MATH_FUNCS.includes(name) || BUILTINS.includes(name))
      this.fail(node, `${name} is not callable as a plain global`, `use Math.${name}(...) for math functions or check its DSP built-in spelling`)
    const opts = [...MATH_FUNCS, ...BUILTINS, ...modelHelpers.keys(), ...MODEL_OPS.keys(), ...this.helpers.map((h) => h.name)]
    const hint = closest(name, opts)
    this.fail(node, `unknown function "${name}"`, hint ? `did you mean "${hint}"?` : "use Math.*, a DSP built-in, or a top-level helper function")
  }

  private compileMathCall(ctx: Ctx, name: string, args: any[], node: any): void {
    const asm = ctx.asm
    const need = (n: number, sig: string): void => {
      if (args.length !== n) this.fail(node, `Math.${name}() expects ${n} argument${n === 1 ? "" : "s"}: ${sig}`)
    }
    switch (name) {
      case "sin": case "cos": case "tan": case "tanh": case "exp": case "log":
        need(1, `Math.${name}(x)`)
        this.compileExpr(ctx, args[0]); asm.call(impIndex[name]!)
        return
      case "pow":
        need(2, "Math.pow(x, y)")
        this.compileExpr(ctx, args[0]); this.compileExpr(ctx, args[1]); asm.call(impIndex.pow!)
        return
      case "sqrt":
        need(1, "Math.sqrt(x)"); this.compileExpr(ctx, args[0]); asm.fsqrt(); return
      case "abs":
        need(1, "Math.abs(x)"); this.compileExpr(ctx, args[0]); asm.fabs(); return
      case "sign": {
        // Preserve signed zero and NaN. Evaluate stateful arguments once.
        need(1, "Math.sign(x)")
        const t = asm.newLocal(F64)
        this.compileExpr(ctx, args[0]); asm.localSet(t)
        asm.f64Const(1); asm.localGet(t); asm.op(0xa6) // f64.copysign
        asm.localGet(t)
        asm.localGet(t); asm.fabs(); asm.f64Const(0); asm.fcmp(">")
        asm.op(0x1b) // select copysign(1,t) for nonzero numbers; otherwise t
        return
      }
      case "floor":
        need(1, "Math.floor(x)"); this.compileExpr(ctx, args[0]); asm.ffloor(); return
      case "ceil":
        need(1, "Math.ceil(x)"); this.compileExpr(ctx, args[0]); asm.fceil(); return
      case "round":
        need(1, "Math.round(x)"); this.compileExpr(ctx, args[0]); asm.f64Const(0.5); asm.add(); asm.ffloor(); return
      case "min":
      case "max": {
        if (args.length < 1) this.fail(node, `Math.${name}() needs at least one argument`)
        this.compileExpr(ctx, args[0])
        for (let i = 1; i < args.length; i++) {
          this.compileExpr(ctx, args[i])
          if (name === "min") asm.fmin(); else asm.fmax()
        }
        return
      }
      default:
        this.fail(node, `unsupported Math.${name} in DSP code`, `supported: ${MATH_FUNCS.join(", ")}`)
    }
  }

  /** readTable / readTable2D: wrap phase, then 4-point Hermite per frame (+ linear frame blend). Mirrors tables.ts exactly. */
  private emitReadTable(ctx: Ctx, node: any, name: "readTable" | "readTable2D", args: any[]): void {
    const asm = ctx.asm
    const is2D = name === "readTable2D"
    if (ctx.kind === "helper")
      this.fail(node, `${name}() is only available in voice or process mode`, "tables are reached through the t parameter; compute the phase in a helper and call readTable in voice/process")
    const tNode = args[0]
    if (tNode?.type !== "MemberExpression" || tNode.computed || tNode.object?.type !== "Identifier" || tNode.property?.type !== "Identifier")
      this.fail(tNode ?? node, "table argument must be t.<tableName>", `example: ${name}(t.wt, ${is2D ? "morph, " : ""}phase)`)
    if (!ctx.special.t)
      this.fail(tNode, `${name}() needs the table parameter`, "add t as the last parameter: function voice(v, p, s, d, t) / function process(inL, inR, p, s, d, ctx, t)")
    if (tNode.object.name !== ctx.special.t) this.fail(tNode, "table argument must reference the t parameter", `example: ${name}(t.wt, ${is2D ? "morph, " : ""}phase)`)
    const tbl = this.tables[this.memberInfo(ctx, tNode).idx!]!
    const F = tbl.frames, L = tbl.length / F
    const morph = is2D ? this.evalToLocal(ctx, args[1]) : -1
    const phase = this.evalToLocal(ctx, args[is2D ? 2 : 1])
    const x = asm.newLocal(F64), pos = asm.newLocal(F64), fi = asm.newLocal(F64), f = asm.newLocal(F64)
    const idx = asm.newLocal(I32), taps = [0, 1, 2, 3].map(() => asm.newLocal(I32)), y = [0, 1, 2, 3].map(() => asm.newLocal(F64))
    // x = phase - floor(phase); NaN, +-Infinity and the rounded-up 1.0 read as 0
    asm.localGet(phase); asm.localGet(phase); asm.ffloor(); asm.sub(); asm.localSet(x)
    asm.localGet(x); asm.f64Const(0); asm.fcmp(">="); asm.localGet(x); asm.f64Const(1); asm.fcmp("<"); asm.op(0x71); asm.op(0x45)
    asm.if(); asm.f64Const(0); asm.localSet(x); asm.end()
    asm.localGet(x); asm.f64Const(L); asm.mul(); asm.localSet(pos)
    asm.localGet(pos); asm.ffloor(); asm.f64Const(L - 1); asm.fmin(); asm.localSet(fi)
    asm.localGet(pos); asm.localGet(fi); asm.sub(); asm.localSet(f)
    asm.localGet(fi); asm.f64ToI32(); asm.localSet(idx)
    // byte offsets of taps (i-1, i, i+1, i+2) mod L within a frame
    ;[L - 1, 0, 1, 2].forEach((c, k) => {
      asm.localGet(idx); asm.i32Const(c); asm.op(0x6a); asm.i32Const(L); asm.op(0x70); asm.i32Const(8); asm.op(0x6c); asm.localSet(taps[k]!)
    })
    const frame = (base: () => void): void => {
      taps.forEach((tap, k) => { base(); asm.localGet(tap); asm.op(0x6a); asm.loadF64(0); asm.localSet(y[k]!) })
      const get = (k: number): void => asm.localGet(y[k]!)
      // c3 = 0.5*(y3-y0) + 1.5*(y1-y2); c2 = y0 - 2.5*y1 + 2*y2 - 0.5*y3; c1 = 0.5*(y2-y0)
      asm.f64Const(0.5); get(3); get(0); asm.sub(); asm.mul(); asm.f64Const(1.5); get(1); get(2); asm.sub(); asm.mul(); asm.add()
      asm.localGet(f); asm.mul()
      get(0); asm.f64Const(2.5); get(1); asm.mul(); asm.sub(); asm.f64Const(2); get(2); asm.mul(); asm.add(); asm.f64Const(0.5); get(3); asm.mul(); asm.sub()
      asm.add(); asm.localGet(f); asm.mul()
      asm.f64Const(0.5); get(2); get(0); asm.sub(); asm.mul()
      asm.add(); asm.localGet(f); asm.mul()
      get(1); asm.add()
    }
    if (!is2D || F === 1) { frame(() => asm.i32Const(tbl.offset)); return }
    // morph = morph >= 0 ? min(morph, 1) : 0 (NaN reads 0)
    const m = asm.newLocal(F64), mp = asm.newLocal(F64), fa = asm.newLocal(F64), fb = asm.newLocal(F64)
    const baseA = asm.newLocal(I32), baseB = asm.newLocal(I32), a = asm.newLocal(F64), b = asm.newLocal(F64)
    asm.localGet(morph); asm.localSet(m)
    asm.localGet(m); asm.f64Const(0); asm.fcmp(">="); asm.op(0x45)
    asm.if(); asm.f64Const(0); asm.localSet(m)
    asm.else(); asm.localGet(m); asm.f64Const(1); asm.fcmp(">"); asm.if(); asm.f64Const(1); asm.localSet(m); asm.end()
    asm.end()
    asm.localGet(m); asm.f64Const(F - 1); asm.mul(); asm.localSet(mp)
    asm.localGet(mp); asm.ffloor(); asm.f64Const(F - 1); asm.fmin(); asm.localSet(fa)
    asm.localGet(fa); asm.f64Const(1); asm.add(); asm.f64Const(F - 1); asm.fmin(); asm.localSet(fb)
    for (const [fr, base] of [[fa, baseA], [fb, baseB]] as const) {
      asm.i32Const(tbl.offset); asm.localGet(fr); asm.f64ToI32(); asm.i32Const(L * 8); asm.op(0x6c); asm.op(0x6a); asm.localSet(base)
    }
    frame(() => asm.localGet(baseA)); asm.localSet(a)
    frame(() => asm.localGet(baseB)); asm.localSet(b)
    asm.localGet(a); asm.localGet(b); asm.localGet(a); asm.sub(); asm.localGet(mp); asm.localGet(fa); asm.sub(); asm.mul(); asm.add()
  }

  private emitPolyblep(ctx: Ctx, p: number, d: number): number {
    const asm = ctx.asm
    const res = asm.newLocal(F64), t = asm.newLocal(F64)
    asm.f64Const(0); asm.localSet(res)
    asm.localGet(d); asm.f64Const(0); asm.fcmp(">"); asm.if()
    asm.localGet(p); asm.localGet(d); asm.fcmp("<"); asm.if()
    asm.localGet(p); asm.localGet(d); asm.div(); asm.localSet(t)
    // t*t - 2t - 1? standard: t+t - t*t - 1
    asm.localGet(t); asm.f64Const(2); asm.mul(); asm.localGet(t); asm.localGet(t); asm.mul(); asm.sub(); asm.f64Const(1); asm.sub(); asm.localSet(res)
    asm.else()
    asm.localGet(p); asm.f64Const(1); asm.localGet(d); asm.sub(); asm.fcmp(">"); asm.if()
    asm.localGet(p); asm.f64Const(1); asm.sub(); asm.localGet(d); asm.div(); asm.localSet(t)
    // t*t + 2t + 1
    asm.localGet(t); asm.localGet(t); asm.mul(); asm.localGet(t); asm.f64Const(2); asm.mul(); asm.add(); asm.f64Const(1); asm.add(); asm.localSet(res)
    asm.end()
    asm.end()
    asm.end()
    asm.localGet(res)
    return res
  }

  private emitOsc(ctx: Ctx, kind: "saw" | "square" | "tri", p: number, d: number): void {
    const asm = ctx.asm
    if (kind === "saw") {
      // 2p - 1 - polyblep(p, d)
      asm.localGet(p); asm.f64Const(2); asm.mul(); asm.f64Const(1); asm.sub()
      this.emitPolyblep(ctx, p, d)
      asm.sub()
      return
    }
    if (kind === "square") {
      // naive square + pb(p) - pb(fract(p + 0.5))
      asm.localGet(p); asm.f64Const(0.5); asm.fcmp("<")
      asm.if(F64); asm.f64Const(1); asm.else(); asm.f64Const(-1); asm.end()
      this.emitPolyblep(ctx, p, d)
      asm.add()
      const p2 = asm.newLocal(F64)
      asm.localGet(p); asm.f64Const(0.5); asm.add(); asm.localGet(p); asm.f64Const(0.5); asm.add(); asm.ffloor(); asm.sub(); asm.localSet(p2)
      this.emitPolyblep(ctx, p2, d)
      asm.sub()
      return
    }
    // triangle: 1 - 4*|fract(p + 0.25) - 0.5| (d accepted for uniform built-in signature)
    const x = asm.newLocal(F64), p2 = asm.newLocal(F64)
    asm.localGet(p); asm.f64Const(0.25); asm.add(); asm.localSet(x)
    asm.localGet(x); asm.localGet(x); asm.ffloor(); asm.sub(); asm.localSet(p2)
    asm.f64Const(1)
    asm.localGet(p2); asm.f64Const(0.5); asm.sub(); asm.fabs(); asm.f64Const(4); asm.mul()
    asm.sub()
  }

  private emitAdsr(ctx: Ctx, node: any, aNode: any, dNode: any, sNode: any, rNode: any): void {
    const asm = ctx.asm
    const a = this.evalToLocal(ctx, aNode)
    const d = this.evalToLocal(ctx, dNode)
    const sus = this.evalToLocal(ctx, sNode)
    const r = this.evalToLocal(ctx, rNode)
    // release time is tracked in the voice slot so the runtime knows the release tail
    asm.localGet(0); asm.localGet(r); asm.storeF64(40)
    const age = asm.newLocal(F64), dur = asm.newLocal(F64), val = asm.newLocal(F64), held = asm.newLocal(F64)
    asm.localGet(0); asm.loadF64(8); asm.localSet(age)
    asm.localGet(0); asm.loadF64(16); asm.localSet(dur)
    asm.f64Const(0); asm.localSet(val)
    // if (age < dur) { attack/decay/sustain } else { release }
    asm.localGet(age); asm.localGet(dur); asm.fcmp("<"); asm.if()
      // if age < a
      asm.localGet(age); asm.localGet(a); asm.fcmp("<"); asm.if()
        asm.localGet(a); asm.f64Const(0); asm.fcmp(">"); asm.if()
          asm.localGet(age); asm.localGet(a); asm.div(); asm.localSet(val)
        asm.else()
          asm.f64Const(1); asm.localSet(val)
        asm.end()
      asm.else()
        // if age < a + d
        asm.localGet(age); asm.localGet(a); asm.localGet(d); asm.add(); asm.fcmp("<"); asm.if()
          asm.localGet(d); asm.f64Const(0); asm.fcmp(">"); asm.if()
            // 1 - (1 - s) * (age - a) / d
            asm.f64Const(1)
            asm.f64Const(1); asm.localGet(sus); asm.sub()
            asm.localGet(age); asm.localGet(a); asm.sub()
            asm.mul()
            asm.localGet(d); asm.div()
            asm.sub()
            asm.localSet(val)
          asm.else()
            asm.localGet(sus); asm.localSet(val)
          asm.end()
        asm.else()
          asm.localGet(sus); asm.localSet(val)
        asm.end()
      asm.end()
    asm.else()
      // held = envelope at gate-off time dur
      asm.f64Const(0); asm.localSet(held)
      asm.localGet(dur); asm.localGet(a); asm.fcmp("<"); asm.if()
        asm.localGet(a); asm.f64Const(0); asm.fcmp(">"); asm.if()
          asm.localGet(dur); asm.localGet(a); asm.div(); asm.localSet(held)
        asm.else()
          asm.f64Const(1); asm.localSet(held)
        asm.end()
      asm.else()
        asm.localGet(dur); asm.localGet(a); asm.localGet(d); asm.add(); asm.fcmp("<"); asm.if()
          asm.localGet(d); asm.f64Const(0); asm.fcmp(">"); asm.if()
            asm.f64Const(1)
            asm.f64Const(1); asm.localGet(sus); asm.sub()
            asm.localGet(dur); asm.localGet(a); asm.sub()
            asm.mul()
            asm.localGet(d); asm.div()
            asm.sub()
            asm.localSet(held)
          asm.else()
            asm.localGet(sus); asm.localSet(held)
          asm.end()
        asm.else()
          asm.localGet(sus); asm.localSet(held)
        asm.end()
      asm.end()
      // if r > 0 && age < dur + r: val = held * (1 - (age - dur)/r)
      asm.localGet(r); asm.f64Const(0); asm.fcmp(">"); asm.if()
        asm.localGet(age); asm.localGet(dur); asm.localGet(r); asm.add(); asm.fcmp("<"); asm.if()
          asm.localGet(held)
          asm.f64Const(1)
          asm.localGet(age); asm.localGet(dur); asm.sub()
          asm.localGet(r); asm.div()
          asm.sub()
          asm.mul()
          asm.localSet(val)
        asm.end()
      asm.end()
    asm.end()
    asm.localGet(val)
  }

  private delayInfo(ctx: Ctx, node: any): DelayLayout {
    if (node?.type !== "MemberExpression" || node.computed || node.object?.type !== "Identifier" ||
        node.property?.type !== "Identifier")
      this.fail(node, "delay argument must be d.<delayName>", "example: readDelay(d.echo, 1200)")
    if (node.object.name !== ctx.special.d)
      this.fail(node, "delay argument must reference the d parameter", `example: readDelay(d.echo, 1200)`)
    const idx = this.delayIdx.get(node.property.name)
    if (idx === undefined) {
      const hint = closest(node.property.name, this.delays.map((d) => d.name))
      this.fail(node.property, `unknown delay "${node.property.name}"`, hint ? `did you mean "${hint}"?` : "declare it in the top-level delays object")
    }
    return this.delayLayout[idx]!
  }

  private emitDelayCall(ctx: Ctx, node: any, name: "readDelay" | "writeDelay", delayNode: any, argNode: any): void {
    if (ctx.kind === "helper")
      this.fail(node, `${name}() is only available in voice or process mode`, "pass delay lines through the function arguments")
    const info = this.delayInfo(ctx, delayNode)
    const arg = this.evalToLocal(ctx, argNode)
    if (name === "writeDelay") {
      this.writeLine(ctx, info, arg)
      ctx.asm.localGet(arg)
    } else this.readLine(ctx, info, arg)
  }

  private writeLine(ctx: Ctx, info: DelayLayout, x: number): void {
    const asm = ctx.asm
    const ptr = asm.newLocal(I32)
    this.emitStateAddr(ctx); asm.loadI32(info.ptrRel); asm.localSet(ptr)
    this.emitStateAddr(ctx)
    asm.i32Const(info.bufRel); asm.op(0x6a)
    asm.localAddr(ptr, 8); asm.op(0x6a)
    asm.localGet(x)
    asm.storeF64(0)
    asm.localGet(ptr); asm.i32Const(1); asm.op(0x6a); asm.localSet(ptr)
    asm.localGet(ptr); asm.i32Const(info.max); asm.op(0x4e); asm.if()
    asm.i32Const(0); asm.localSet(ptr)
    asm.end()
    this.emitStateAddr(ctx); asm.localGet(ptr); asm.storeI32(info.ptrRel)
  }

  private readLine(ctx: Ctx, info: DelayLayout, s: number): void {
    const asm = ctx.asm
    const ptr = asm.newLocal(I32)
    const pos = asm.newLocal(F64), frac = asm.newLocal(F64)
    const i0 = asm.newLocal(I32), i1 = asm.newLocal(I32)
    const v0 = asm.newLocal(F64), v1 = asm.newLocal(F64)
    this.emitStateAddr(ctx); asm.loadI32(info.ptrRel); asm.localSet(ptr)
    // clamp samples to [0, max-1]
    asm.localGet(s); asm.f64Const(info.max - 1); asm.fmin(); asm.f64Const(0); asm.fmax(); asm.localSet(s)
    // pos = ptr - s; wrap pos -= max * floor(pos / max)
    asm.localGet(ptr); asm.i32ToF64(); asm.localGet(s); asm.sub(); asm.localSet(pos)
    asm.localGet(pos)
    asm.localGet(pos); asm.f64Const(info.max); asm.div(); asm.ffloor(); asm.f64Const(info.max); asm.mul()
    asm.sub(); asm.localSet(pos)
    // A tiny negative position can round to exactly max when wrapped.
    asm.localGet(pos); asm.f64Const(info.max); asm.fcmp(">="); asm.if()
    asm.f64Const(0); asm.localSet(pos); asm.end()
    // i0 = trunc(pos), frac = pos - floor(pos)
    asm.localGet(pos); asm.f64ToI32(); asm.localSet(i0)
    asm.localGet(pos); asm.localGet(pos); asm.ffloor(); asm.sub(); asm.localSet(frac)
    asm.localGet(i0); asm.i32Const(1); asm.op(0x6a); asm.localSet(i1)
    asm.localGet(i1); asm.i32Const(info.max); asm.op(0x4e); asm.if()
    asm.i32Const(0); asm.localSet(i1)
    asm.end()
    // load v0, v1
    this.emitStateAddr(ctx); asm.i32Const(info.bufRel); asm.op(0x6a); asm.localAddr(i0, 8); asm.op(0x6a); asm.loadF64(0); asm.localSet(v0)
    this.emitStateAddr(ctx); asm.i32Const(info.bufRel); asm.op(0x6a); asm.localAddr(i1, 8); asm.op(0x6a); asm.loadF64(0); asm.localSet(v1)
    // v0*(1-frac) + v1*frac
    asm.localGet(v0); asm.f64Const(1); asm.localGet(frac); asm.sub(); asm.mul()
    asm.localGet(v1); asm.localGet(frac); asm.mul()
    asm.add()
  }

  private emitModel(ctx: Ctx, node: any, name: string): void {
    if (ctx.kind === "helper") this.fail(node, `${name} requires voice or process state`)
    if (name === "svf") return this.emitSvf(ctx, node)
    if (name === "ladder") return this.emitLadder(ctx, node)
    const asm = ctx.asm
    const line = this.delayInfo(ctx, node.arguments[0])
    const min = name === "coupledBody" ? 5 : name === "waveguide" ? 4 : name === "reflect" ? 2 : 3
    if (line.max < min) this.fail(node, `${name} needs a delay line of at least ${min} samples`)
    const save = () => { const i = asm.newLocal(F64); asm.localSet(i); return i }
    const sr = () => { asm.i32Const(0); asm.loadF64(0) }
    const bound = (lo: number, hi: number) => {
      asm.f64Const(lo); asm.fmax(); asm.f64Const(hi); asm.fmin()
    }
    // Evaluate each input once, including stateful expressions like noise().
    const args = node.arguments.slice(1).map((a: any) => this.evalToLocal(ctx, a))
    if (name === "reflect") {
      const [meters, coefficient] = args
      asm.localGet(meters); sr(); asm.mul(); asm.f64Const(343); asm.div(); asm.f64Const(1); asm.fmax()
      this.readLine(ctx, line, save())
      asm.localGet(coefficient); asm.mul(); asm.localGet(meters); asm.f64Const(1); asm.fmax(); asm.div()
      return
    }
    const [input, hz, factor, damping] = args
    if (name === "waveguide") {
      sr(); asm.localGet(hz); asm.f64Const(0.001); asm.fmax(); asm.div()
      bound(2, line.max - 2)
      const period = save()
      // Symmetric three-tap loss filter keeps the round-trip delay unchanged.
      const tap = (offset: number) => {
        asm.localGet(period); asm.f64Const(offset); asm.add()
        this.readLine(ctx, line, save())
      }
      tap(0)
      const center = save()
      tap(-1); tap(1); asm.add(); asm.f64Const(0.5); asm.mul()
      asm.localGet(center); asm.sub(); asm.localGet(damping); bound(0, 1)
      asm.f64Const(0.5); asm.mul(); asm.mul(); asm.localGet(center); asm.add()
      asm.localGet(factor); bound(-0.99999, 0.99999); asm.mul(); asm.localGet(input); asm.add()
      const next = save()
      this.writeLine(ctx, line, next); asm.localGet(next)
      return
    }
    const history = (back: number) => {
      asm.f64Const(back); this.readLine(ctx, line, save()); return save()
    }
    const rotation = (cycles: number) => {
      asm.localGet(cycles); asm.f64Const(2 * Math.PI); asm.mul()
      const angle = save()
      asm.localGet(angle); asm.call(impIndex.sin!); const sin = save()
      asm.localGet(angle); asm.call(impIndex.cos!); const cos = save()
      return (x: number, y: number, radius?: number, drive?: number) => {
        asm.localGet(x); asm.localGet(cos); asm.mul(); asm.localGet(y); asm.localGet(sin); asm.mul(); asm.sub()
        if (radius !== undefined) { asm.localGet(radius); asm.mul() }
        if (drive !== undefined) { asm.localGet(drive); asm.add() }
        const real = save()
        asm.localGet(x); asm.localGet(sin); asm.mul(); asm.localGet(y); asm.localGet(cos); asm.mul(); asm.add()
        if (radius !== undefined) { asm.localGet(radius); asm.mul() }
        return [real, save()]
      }
    }
    // A damped rotation stays contractive even when frequency varies.
    // The material coefficient bends frequency with stored energy E:
    // f_eff = f * (1 + material * E/(1+E)), without injecting energy.
    const pole = (back: number, frequency: number, decay: number, drive?: number, material?: number) => {
      const x = history(back), y = history(back - 1)
      asm.localGet(frequency); sr(); asm.div()
      if (material !== undefined) {
        asm.f64Const(1); asm.localGet(material); bound(-1, 1)
        asm.f64Const(1); asm.f64Const(1); asm.f64Const(1)
        asm.localGet(x); asm.localGet(x); asm.mul(); asm.add()
        asm.localGet(y); asm.localGet(y); asm.mul(); asm.add()
        asm.div(); asm.sub(); asm.mul(); asm.add(); asm.mul()
      }
      bound(0, 0.49999)
      const rotate = rotation(save())
      asm.f64Const(-Math.log(1000)); asm.localGet(decay); bound(0.000001, 120); sr(); asm.mul(); asm.div()
      asm.call(impIndex.exp!)
      return rotate(x, y, save(), drive)
    }
    if (name === "coupledBody") {
      const [drive, sourceHz, sourceDecay, bodyHz, bodyDecay, couplingHz, material] = args
      const [ax, ay] = pole(4, sourceHz, sourceDecay, drive, material)
      const [bx, by] = pole(2, bodyHz, bodyDecay, undefined, material)
      // Exchange both quadratures through the same orthogonal junction.
      // The body feeds the source back, not just a parallel wet output.
      asm.localGet(couplingHz); sr(); asm.div(); bound(-0.25, 0.25)
      const exchange = rotation(save())
      const [x1, x2] = exchange(ax, bx), [y1, y2] = exchange(ay, by)
      for (const state of [x1, y1, x2, y2]) this.writeLine(ctx, line, state)
      asm.localGet(y2)
      return
    }
    const [x, y] = pole(2, hz, factor, input)
    this.writeLine(ctx, line, x); this.writeLine(ctx, line, y)
    asm.localGet(y)
  }

  /** svf(d.line, input, hz, res, mode) — trapezoidal zero-delay-feedback SVF.
   *  State (hp, lp, bp) rides the delay line: reads the previous three samples,
   *  then writes bp, lp, hp so hp lands at ptr-1 for the next frame. */
  private emitSvf(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    const line = this.delayInfo(ctx, node.arguments[0])
    if (line.max < 4) this.fail(node, "svf needs a delay line of at least 4 samples")
    const [input, hz, res, mode] = node.arguments.slice(1).map((x: any) => this.evalToLocal(ctx, x))
    const save = (): number => { const l = asm.newLocal(F64); asm.localSet(l); return l }
    const srLoad = (): void => { asm.i32Const(0); asm.loadF64(0) }
    const constLocal = (value: number): number => { const l = asm.newLocal(F64); asm.f64Const(value); asm.localSet(l); return l }
    // fc = clamp(hz, 10, sr*0.49)
    asm.localGet(hz); asm.f64Const(10); asm.fmax()
    srLoad(); asm.f64Const(0.49); asm.mul(); asm.fmin()
    const fc = save()
    // g = tan(PI*fc/sr)
    asm.localGet(fc); asm.f64Const(Math.PI); asm.mul(); srLoad(); asm.div(); asm.call(impIndex.tan!)
    const g = save()
    // k = 2*(1 - clamp(res, 0, 1)) — res 1 oscillates, res 0 is heavily damped
    asm.f64Const(1)
    asm.localGet(res); asm.f64Const(0); asm.fmax(); asm.f64Const(1); asm.fmin()
    asm.sub(); asm.f64Const(2); asm.mul()
    const k = save()
    // a1 = 1/(1 + g*(g + k))
    asm.f64Const(1)
    asm.localGet(g); asm.localGet(g); asm.localGet(k); asm.add(); asm.mul()
    asm.f64Const(1); asm.add()
    asm.div()
    const a1 = save()
    // previous state, before any write this frame
    this.readLine(ctx, line, constLocal(1)); const hpPrev = save()
    this.readLine(ctx, line, constLocal(2)); const lpPrev = save()
    this.readLine(ctx, line, constLocal(3)); const bpPrev = save()
    // bp = a1 * ((1 - g*g) * bpPrev + g * (input - lpPrev + hpPrev))
    asm.localGet(a1)
    asm.f64Const(1); asm.localGet(g); asm.localGet(g); asm.mul(); asm.sub()
    asm.localGet(bpPrev); asm.mul()
    asm.localGet(g); asm.localGet(input); asm.localGet(lpPrev); asm.sub(); asm.localGet(hpPrev); asm.add(); asm.mul()
    asm.add()
    asm.mul()
    const bp = save()
    // lp = lpPrev + g * (bp + bpPrev)
    asm.localGet(lpPrev); asm.localGet(g); asm.localGet(bp); asm.localGet(bpPrev); asm.add(); asm.mul(); asm.add()
    const lp = save()
    // hp = input - k*bp - lp ; notch = input - k*bp (= hp + lp)
    asm.localGet(input); asm.localGet(k); asm.localGet(bp); asm.mul(); asm.sub(); asm.localGet(lp); asm.sub()
    const hp = save()
    asm.localGet(input); asm.localGet(k); asm.localGet(bp); asm.mul(); asm.sub()
    const notch = save()
    // write order bp, lp, hp — hp ends at ptr-1 for the next frame
    this.writeLine(ctx, line, bp)
    this.writeLine(ctx, line, lp)
    this.writeLine(ctx, line, hp)
    // mode: <0.5 lp, <1.5 hp, <2.5 bp, else notch (each branch yields one f64)
    asm.localGet(mode); asm.f64Const(0.5); asm.fcmp("<"); asm.if(F64)
    asm.localGet(lp)
    asm.else()
    asm.localGet(mode); asm.f64Const(1.5); asm.fcmp("<"); asm.if(F64)
    asm.localGet(hp)
    asm.else()
    asm.localGet(mode); asm.f64Const(2.5); asm.fcmp("<"); asm.if(F64)
    asm.localGet(bp)
    asm.else()
    asm.localGet(notch)
    asm.end()
    asm.end()
    asm.end()
  }

  /** ladder(d.line, input, hz, res, drive) — 4-pole 24 dB/oct one-pole ladder.
   *  tanh drive shapes the input; resonant feedback subtracts clamp(res,0,1)
   *  times the previous lp. State (s1..s4) rides the delay line; lp lands at
   *  ptr-1 as the next frame's feedback source. */
  private emitLadder(ctx: Ctx, node: any): void {
    const asm = ctx.asm
    const line = this.delayInfo(ctx, node.arguments[0])
    if (line.max < 5) this.fail(node, "ladder needs a delay line of at least 5 samples")
    const [input, hz, res, drive] = node.arguments.slice(1).map((x: any) => this.evalToLocal(ctx, x))
    const save = (): number => { const l = asm.newLocal(F64); asm.localSet(l); return l }
    const srLoad = (): void => { asm.i32Const(0); asm.loadF64(0) }
    const constLocal = (value: number): number => { const l = asm.newLocal(F64); asm.f64Const(value); asm.localSet(l); return l }
    // fc = clamp(hz, 10, sr*0.49)
    asm.localGet(hz); asm.f64Const(10); asm.fmax()
    srLoad(); asm.f64Const(0.49); asm.mul(); asm.fmin()
    const fc = save()
    // pole = 1 - exp(-2*PI*fc/sr)
    asm.f64Const(-2 * Math.PI); asm.localGet(fc); asm.mul(); srLoad(); asm.div()
    asm.call(impIndex.exp!)
    const e = save()
    asm.f64Const(1); asm.localGet(e); asm.sub()
    const pole = save()
    // shaped = tanh(input*g)/tanh(clamp(g, 1e-4, 4)), g = clamp(drive, 0, 8)
    asm.localGet(drive); asm.f64Const(0); asm.fmax(); asm.f64Const(8); asm.fmin()
    const g = save()
    asm.localGet(g); asm.f64Const(1e-4); asm.fmax(); asm.f64Const(4); asm.fmin()
    asm.call(impIndex.tanh!)
    const norm = save()
    asm.localGet(input); asm.localGet(g); asm.mul(); asm.call(impIndex.tanh!)
    asm.localGet(norm); asm.div()
    const shaped = save()
    // previous state, before any write this frame
    this.readLine(ctx, line, constLocal(1)); const s4 = save()
    this.readLine(ctx, line, constLocal(2)); const s3 = save()
    this.readLine(ctx, line, constLocal(3)); const s2 = save()
    this.readLine(ctx, line, constLocal(4)); const s1 = save()
    // fed = shaped - clamp(res, 0, 1) * s4
    asm.localGet(shaped); asm.localGet(res); asm.f64Const(0); asm.fmax(); asm.f64Const(1); asm.fmin()
    asm.localGet(s4); asm.mul(); asm.sub()
    const fed = save()
    // four cascaded one-poles: n = prev + pole*(next - prev)
    const stage = (prev: number, incoming: number): number => {
      asm.localGet(prev); asm.localGet(pole); asm.localGet(incoming); asm.localGet(prev); asm.sub(); asm.mul(); asm.add()
      return save()
    }
    const n1 = stage(s1, fed)
    const n2 = stage(s2, n1)
    const n3 = stage(s3, n2)
    const lp = stage(s4, n3)
    // write order s1..lp — lp ends at ptr-1 (next frame's feedback source)
    this.writeLine(ctx, line, n1)
    this.writeLine(ctx, line, n2)
    this.writeLine(ctx, line, n3)
    this.writeLine(ctx, line, lp)
    asm.localGet(lp)
  }

  /** pinkNoise() — Kellet-refined pink noise. White comes from the shared
   *  noise LCG (symmetric mapping); six one-pole bands plus one delayed term
   *  live in the pink state slots, zeroed at every voice spawn. */
  private emitPinkNoise(ctx: Ctx): void {
    const asm = ctx.asm
    const sr = this.regionOffsets
    // white: advance the shared LCG seed (same stream as noise())
    const seed = asm.newLocal(I32)
    this.emitStateAddr(ctx)
    asm.loadI32(sr.noiseOff)
    asm.localSet(seed)
    asm.localGet(seed); asm.i32Const(1664525); asm.op(0x6c); asm.i32Const(1013904223); asm.op(0x6a); asm.localSet(seed)
    this.emitStateAddr(ctx); asm.localGet(seed); asm.storeI32(sr.noiseOff)
    asm.localGet(seed); asm.i32Const(1); asm.op(0x76); asm.i32ToF64()
    asm.f64Const(1073741824); asm.div(); asm.f64Const(1); asm.sub()
    const w = asm.newLocal(F64); asm.localSet(w)
    // load b0..b6
    const b: number[] = []
    for (let k = 0; k < PINK_SLOTS; k++) {
      this.emitStateAddr(ctx)
      asm.i32Const(sr.pinkOff + k * 8)
      asm.op(0x6a)
      asm.loadF64(0)
      const l = asm.newLocal(F64); asm.localSet(l); b.push(l)
    }
    // Kellet refined bands: n = pole*b + white*input
    const POLE = [0.99886, 0.99332, 0.969, 0.8665, 0.55, -0.7616]
    const INPUT = [0.0555179, 0.0750759, 0.153852, 0.3104856, 0.5329522, -0.016898]
    const n: number[] = []
    for (let k = 0; k < 6; k++) {
      asm.localGet(b[k]!); asm.f64Const(POLE[k]!); asm.mul()
      asm.localGet(w); asm.f64Const(INPUT[k]!); asm.mul()
      asm.add()
      const l = asm.newLocal(F64); asm.localSet(l); n.push(l)
    }
    // pink = (bands + b6 + white*0.5362) * PINK_SCALE
    asm.localGet(n[0]!)
    for (let k = 1; k < 6; k++) { asm.localGet(n[k]!); asm.add() }
    asm.localGet(b[6]!); asm.add()
    asm.localGet(w); asm.f64Const(0.5362); asm.mul(); asm.add()
    asm.f64Const(PINK_SCALE); asm.mul()
    const out = asm.newLocal(F64); asm.localSet(out)
    // store the updated state
    for (let k = 0; k < 6; k++) {
      this.emitStateAddr(ctx)
      asm.i32Const(sr.pinkOff + k * 8)
      asm.op(0x6a)
      asm.localGet(n[k]!)
      asm.storeF64(0)
    }
    this.emitStateAddr(ctx)
    asm.i32Const(sr.pinkOff + 6 * 8)
    asm.op(0x6a)
    asm.localGet(w); asm.f64Const(0.115926); asm.mul()
    asm.storeF64(0)
    asm.localGet(out)
  }

  /** expAdsr(v, a, d, sus, r) — analog exponential ADSR. Normalized exponential
   *  rise/decay/release curves (endpoints exact), denormal/tail cutoff, and the
   *  same release-tail bookkeeping as adsr (slot offset 40). */
  private emitExpAdsr(ctx: Ctx, node: any, aNode: any, dNode: any, sNode: any, rNode: any): void {
    const asm = ctx.asm
    const a = this.evalToLocal(ctx, aNode)
    const d = this.evalToLocal(ctx, dNode)
    const sus = this.evalToLocal(ctx, sNode)
    const r = this.evalToLocal(ctx, rNode)
    // release time is tracked in the voice slot so the runtime knows the release tail
    asm.localGet(0); asm.localGet(r); asm.storeF64(40)
    const age = asm.newLocal(F64), dur = asm.newLocal(F64), val = asm.newLocal(F64), held = asm.newLocal(F64)
    asm.localGet(0); asm.loadF64(8); asm.localSet(age)
    asm.localGet(0); asm.loadF64(16); asm.localSet(dur)
    asm.f64Const(0); asm.localSet(val)
    // normalized segments: rise(x) 0→1, fall(x) 1→0 over x ∈ [0,1]
    const tmpLocal = (emit: () => void): number => {
      const l = asm.newLocal(F64); emit(); asm.localSet(l); return l
    }
    const riseInto = (x: number): void => {
      asm.f64Const(-ENV_K); asm.localGet(x); asm.mul(); asm.call(impIndex.exp!)
      const e = asm.newLocal(F64); asm.localSet(e)
      asm.f64Const(1); asm.localGet(e); asm.sub(); asm.f64Const(1 - ENV_E4); asm.div()
    }
    const fallInto = (x: number): void => {
      asm.f64Const(-ENV_K); asm.localGet(x); asm.mul(); asm.call(impIndex.exp!)
      const e = asm.newLocal(F64); asm.localSet(e)
      asm.localGet(e); asm.f64Const(ENV_E4); asm.sub(); asm.f64Const(1 - ENV_E4); asm.div()
    }
    // if (age < dur) { attack/decay/sustain } else { release }
    asm.localGet(age); asm.localGet(dur); asm.fcmp("<"); asm.if()
    // attack
    asm.localGet(age); asm.localGet(a); asm.fcmp("<"); asm.if()
    asm.localGet(a); asm.f64Const(0); asm.fcmp(">"); asm.if()
    riseInto(tmpLocal(() => { asm.localGet(age); asm.localGet(a); asm.div() }))
    asm.localSet(val)
    asm.else()
    asm.f64Const(1); asm.localSet(val)
    asm.end()
    asm.else()
    // decay
    asm.localGet(age); asm.localGet(a); asm.localGet(d); asm.add(); asm.fcmp("<"); asm.if()
    asm.localGet(d); asm.f64Const(0); asm.fcmp(">"); asm.if()
    fallInto(tmpLocal(() => { asm.localGet(age); asm.localGet(a); asm.sub(); asm.localGet(d); asm.div() }))
    asm.f64Const(1); asm.localGet(sus); asm.sub(); asm.mul()
    asm.localGet(sus); asm.add()
    asm.localSet(val)
    asm.else()
    asm.localGet(sus); asm.localSet(val)
    asm.end()
    asm.else()
    asm.localGet(sus); asm.localSet(val)
    asm.end()
    asm.end()
    asm.else()
    // held = the envelope value at gate-off (dur), same segment logic
    asm.f64Const(0); asm.localSet(held)
    asm.localGet(dur); asm.localGet(a); asm.fcmp("<"); asm.if()
    asm.localGet(a); asm.f64Const(0); asm.fcmp(">"); asm.if()
    riseInto(tmpLocal(() => { asm.localGet(dur); asm.localGet(a); asm.div() }))
    asm.localSet(held)
    asm.else()
    asm.f64Const(1); asm.localSet(held)
    asm.end()
    asm.else()
    asm.localGet(dur); asm.localGet(a); asm.localGet(d); asm.add(); asm.fcmp("<"); asm.if()
    asm.localGet(d); asm.f64Const(0); asm.fcmp(">"); asm.if()
    fallInto(tmpLocal(() => { asm.localGet(dur); asm.localGet(a); asm.sub(); asm.localGet(d); asm.div() }))
    asm.f64Const(1); asm.localGet(sus); asm.sub(); asm.mul()
    asm.localGet(sus); asm.add()
    asm.localSet(held)
    asm.else()
    asm.localGet(sus); asm.localSet(held)
    asm.end()
    asm.else()
    asm.localGet(sus); asm.localSet(held)
    asm.end()
    asm.end()
    // release
    asm.localGet(r); asm.f64Const(0); asm.fcmp(">"); asm.if()
    asm.localGet(age); asm.localGet(dur); asm.localGet(r); asm.add(); asm.fcmp("<"); asm.if()
    fallInto(tmpLocal(() => { asm.localGet(age); asm.localGet(dur); asm.sub(); asm.localGet(r); asm.div() }))
    asm.localGet(held); asm.mul()
    asm.localSet(val)
    asm.end()
    asm.end()
    asm.end()
    // denormal/tail cutoff: exact zero below 1e-6
    asm.localGet(val); asm.f64Const(1e-6); asm.fcmp("<"); asm.if(F64)
    asm.f64Const(0)
    asm.else()
    asm.localGet(val)
    asm.end()
  }
}
