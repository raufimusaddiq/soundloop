// studio/dsp/device.ts — runtime wrapper: compiled DSP WASM as a stock Device.
// Sandbox: memory is fixed and only Math functions are imported. Output is deterministic.
import type { Device, DeviceContext, DeviceEvent, FrameRamp, ParamEvent } from "../devices.ts"
import type { Params } from "../types.ts"
import {
  compileDsl,
  CONTROL_SLOT,
  dslModule,
  EVENT_KIND,
  EXPR_TYPE,
  DslCompileError,
  dslError,
  MAX_EVENTS,
  MAX_SAMPLE_OPS,
  type CompiledDsl,
  type DslDescription,
  type DslParam,
} from "./compiler.ts"
import { tryGetPatchSource } from "./patches.ts"
import { materializeTables, type ResolvedTable, type TableBinding, type TableShape } from "./tables.ts"

export interface DslDeviceOptions {
  source: string
  params?: Record<string, number>
  id?: string
  /** Optional per-call wall-time budget in ms; exceeding increments telemetry.budgetExceeded. */
  blockBudgetMs?: number
  /** Bind `const tables` names: "builtin:<name>", a decoded { data, frames }, a literal sample array, or an
   *  asset ref the caller has already resolved to data. A binding replaces the declaration in the source. */
  tables?: Record<string, TableBinding>
}

export interface DslDevice extends Device {
  description: DslDescription
  memoryBytes: number
  reset(): void
}

const MATH_IMPORTS = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  pow: Math.pow,
}

function makeInstance(compiled: CompiledDsl): { exports: WebAssembly.Exports } {
  return new WebAssembly.Instance(dslModule(compiled), { env: MATH_IMPORTS })
}

function checkChunkWork(compiled: CompiledDsl, frames: number, events: number): void {
  const { perFrameOps, spawnOps } = compiled.work
  const ops = perFrameOps * frames + spawnOps * events
  const budget = MAX_SAMPLE_OPS * frames
  if (ops > budget) {
    const perSample = Math.ceil(ops / frames)
    throw Object.assign(new Error(
      `dsl: chunk work ~${perSample} operations per sample (${ops} ops over ${frames} frame${frames === 1 ? "" : "s"}, ` +
      `${events} spawn${events === 1 ? "" : "s"}) exceeds limit ${MAX_SAMPLE_OPS}`,
    ), { code: "DSP_WORK_LIMIT", frames, events, ops, budget })
  }
}

function resolveValues(compiled: CompiledDsl, input: Record<string, number> | undefined): Params {
  const out: Params = {}
  const specs = new Map<string, DslParam>(compiled.layout.params.map((p) => [p.name, p]))
  for (const p of compiled.layout.params) out[p.name] = p.default
  if (input) {
    for (const [k, v] of Object.entries(input)) {
      if (!specs.has(k)) throw new Error(`dsl: unknown param ${k}`)
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`dsl: ${k} must be a finite number`)
      const s = specs.get(k)!
      out[k] = Math.min(s.max, Math.max(s.min, v))
    }
  }
  return out
}

/** Resolve a built-in patch name ("rhodes_tine" or "patch:rhodes_tine") to its source. */
export function resolvePatchSource(source: string): string {
  if (typeof source !== "string") return source
  const name = source.startsWith("patch:") ? source.slice(6) : source
  if (source.startsWith("patch:") || /^[A-Za-z0-9_-]+$/.test(source)) {
    const patched = tryGetPatchSource(name)
    if (patched !== undefined) return patched
    if (source.startsWith("patch:")) throw new Error(`unknown built-in patch ${JSON.stringify(name)}; see patches`)
  }
  return source
}

/** Score-level reference: `patch: "rhodes_tine"` or `source: "patch:rhodes_tine"`. */
export function resolveDeviceSource(source?: string, patch?: string): string | undefined {
  if (patch !== undefined) {
    const patched = tryGetPatchSource(patch)
    if (patched === undefined) throw new Error(`unknown built-in patch ${JSON.stringify(patch)}; see patches`)
    return patched
  }
  return source === undefined ? undefined : resolvePatchSource(source)
}

export interface PatchRefDevice { type?: string; source?: string; patch?: string }

/** True for a dsl device that names a built-in patch (`patch: "x"`, `source: "patch:x"`, or a bare built-in name)
 *  instead of carrying its source, i.e. one whose sound follows the built-in library at render time. */
export function isPatchRef(device: PatchRefDevice): boolean {
  if (typeof device !== "object" || device === null || device.type !== "dsl") return false
  if (device.patch !== undefined) return true
  if (typeof device.source !== "string") return false
  try { return resolvePatchSource(device.source) !== device.source } catch { return true }
}

/** Replace a built-in patch reference with the exact source it resolves to now, so the committed score no longer
 *  depends on the library at render time. Precedence matches rendering (`patch` wins over `source`). Anything
 *  else is returned as is: inline source, non-dsl devices, and references that do not resolve (validation reports
 *  those with the unknown-patch message). */
export function pinPatchRef<T extends PatchRefDevice>(device: T): T {
  if (!isPatchRef(device)) return device
  let resolved: string | undefined
  try { resolved = resolveDeviceSource(device.source, device.patch) } catch { return device }
  if (typeof resolved !== "string") return device
  const { patch: _patch, ...rest } = device
  return { ...rest, source: resolved } as T
}

/** Compile with exact table dimensions. Sample data is resolved here and returned beside the (shared, cached)
 *  module; it is never part of the cache key. Throws for an unbound or invalid table. */
export function compileWithTables(
  source: string, bindings?: Record<string, TableBinding>, loadAsset?: (hash: string) => ArrayLike<number>,
): { compiled: CompiledDsl; tables: Record<string, ResolvedTable> } {
  const base = compileDsl(source)
  if (!base.ok) throw new DslCompileError(base.error)
  const decls = base.compiled.layout.tables
  if (!decls.length && !bindings) return { compiled: base.compiled, tables: {} }
  const tables = materializeTables(decls, bindings, loadAsset)
  // Declared sizes of built-in/literal tables are already exact; only report real differences.
  const sizes: Record<string, TableShape> = {}
  for (const d of decls) {
    const t = tables[d.name]!
    if (!d.resolved || d.length !== t.data.length || d.frames !== t.frames) sizes[d.name] = { length: t.data.length, frames: t.frames }
  }
  if (!Object.keys(sizes).length) return { compiled: base.compiled, tables }
  const sized = compileDsl(source, sizes)
  if (!sized.ok) throw new DslCompileError(sized.error)
  return { compiled: sized.compiled, tables }
}

export function createDslDevice(options: DslDeviceOptions, sampleRate: number): DslDevice {
  if (!(sampleRate > 0)) throw new Error(`invalid sample rate: ${sampleRate}`)
  options = { ...options, source: resolvePatchSource(options.source) }
  const { compiled, tables } = compileWithTables(options.source, options.tables)
  const L = compiled.layout
  const mode = L.mode
  let inst = makeInstance(compiled)
  let memory = inst.exports.memory as WebAssembly.Memory
  let run = inst.exports.process as (frames: number) => void
  const processFn = (frames: number) => {
    try { run(frames) }
    catch (error) {
      if (error instanceof WebAssembly.RuntimeError && Object.keys(compiled.description.stateArrays).length)
        throw Object.assign(Error(`DSP state array index out of bounds on ${options.id ?? "dsl"}; use integers from zero to length-1`),
          { code: "DSP_ARRAY_INDEX", cause: error })
      throw error
    }
  }
  let f64 = new Float64Array(memory.buffer)
  const writeRamp = (base: number, ramp: FrameRamp | undefined, fallback: number) => {
    f64[base] = ramp?.from ?? fallback
    f64[base + 1] = ramp ? ramp.to - ramp.from : 0
    f64[base + 2] = ramp?.start ?? 0
    f64[base + 3] = ramp ? 1 / Math.max(1, ramp.frames) : 0
  }
  let i32 = new Int32Array(memory.buffer)
  const params = resolveValues(compiled, options.params)
  const pSpecs = new Map<string, DslParam>(L.params.map((p) => [p.name, p]))
  const id = options.id ?? "dsl"
  const description: DslDescription = compiled.description

  let lastCpuRatio = 0
  let peakCpuRatio = 0
  let budgetExceeded = 0
  let peak = 0
  let activeVoices = 0
  let calls = 0

  function writeParams(): void {
    for (const p of L.params) f64[L.paramOffsets[p.name]! >> 3] = params[p.name] as number
  }
  function initMemory(): void {
    f64 = new Float64Array(memory.buffer)
    i32 = new Int32Array(memory.buffer)
    for (const t of L.tables) {
      const data = tables[t.name]!.data
      const at = t.offset >> 3
      for (let i = 0; i < data.length; i++) f64[at + i] = data[i]!
    }
    f64[L.srOffset >> 3] = sampleRate
    f64[CONTROL_SLOT.expr >> 3] = 1 // CC11 default: full expression
    f64[CONTROL_SLOT.bright >> 3] = 0.5 // CC74 default
    writeParams()
  }
  initMemory()


  function countVoices(): number {
    if (mode !== "instrument") return 0
    let n = 0
    for (let v = 0; v < L.polyphony; v++) {
      if (i32[(L.stateBase + v * L.voiceStride) >> 2] !== 0) n++
    }
    return n
  }

  return {
    id,
    type: "dsl",
    params,
    latency: 0,
    description,
    memoryBytes: L.memoryBytes,
    setParam(name: string, value: number): void {
      const s = pSpecs.get(name)
      if (!s) throw new Error(`dsl: unknown param ${name}`)
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`dsl: ${name} must be a finite number`)
      params[name] = Math.min(s.max, Math.max(s.min, value))
    },
    reset(): void {
      // Fresh WASM instance clears all state/delay/voice memory; restore fixed inputs (tables, sr, params).
      inst = makeInstance(compiled)
      memory = inst.exports.memory as WebAssembly.Memory
      run = inst.exports.process as (frames: number) => void
      initMemory()
      lastCpuRatio = 0; peakCpuRatio = 0; budgetExceeded = 0; peak = 0; activeVoices = 0; calls = 0
    },
    process(left: Float32Array, right: Float32Array, context: DeviceContext = {}): void {
      const n = left.length
      if (n === 0) return
      const t0 = performance.now()
      f64[L.bpmOffset >> 3] = typeof context.bpm === "number" && context.bpm > 0 ? context.bpm : 120
      const timed: { offset: number; parameter: string; value: number }[] = []
      const rawEvents: ParamEvent[] | undefined = context.paramEvents
      if (rawEvents) {
        for (let i = 0; i < rawEvents.length; i++) {
          const ev = rawEvents[i]!
          const s = pSpecs.get(ev.parameter)
          if (!s) throw new Error(`dsl: unknown param ${ev.parameter}`)
          if (typeof ev.value !== "number" || !Number.isFinite(ev.value))
            throw new Error(`dsl: ${ev.parameter} must be a finite number`)
          if (typeof ev.offset !== "number" || !Number.isFinite(ev.offset))
            throw new Error(`dsl: ${ev.parameter} offset must be a finite number`)
          const offset = Math.max(0, Math.floor(ev.offset))
          if (offset >= n) continue
          timed.push({ offset, parameter: ev.parameter, value: Math.min(s.max, Math.max(s.min, ev.value)) })
        }
        timed.sort((a, b) => a.offset - b.offset)
      }
      const blockFrames = Math.min(L.maxBlock, MAX_BLOCK())
      let totalBlockPeak = 0
      if (mode === "effect") {
        // Preflight the real caller block (maxBlock chunks) before touching WASM.
        // Internal timed-automation segments do not re-run the work gate.
        for (let start = 0; start < n; start += blockFrames)
          checkChunkWork(compiled, Math.min(blockFrames, n - start), 0)
        let ti = 0
        for (let start = 0; start < n; start += blockFrames) {
          const end = Math.min(n, start + blockFrames)
          let pos = start
          while (pos < end) {
            while (ti < timed.length && timed[ti]!.offset <= pos) {
              const ev = timed[ti++]!
              params[ev.parameter] = ev.value
            }
            let next = end
            if (ti < timed.length && timed[ti]!.offset < next) next = timed[ti]!.offset
            writeParams()
            const len = next - pos
            for (let i = 0; i < len; i++) {
              f64[(L.inL >> 3) + i] = left[pos + i]!
              f64[(L.inR >> 3) + i] = right[pos + i]!
              f64[(L.scL >> 3) + i] = context.sidechain?.[0]?.[pos + i] ?? 0
              f64[(L.scR >> 3) + i] = context.sidechain?.[1]?.[pos + i] ?? 0
            }
            i32[L.eventCountOffset >> 2] = 0
            processFn(len)
            for (let i = 0; i < len; i++) {
              const l = f64[(L.outL >> 3) + i]!
              const r = f64[(L.outR >> 3) + i]!
              left[pos + i] = l
              right[pos + i] = r
              const a = Math.max(Math.abs(l), Math.abs(r))
              if (a > totalBlockPeak) totalBlockPeak = a
            }
            pos = next
          }
        }
      } else {
        // instrument: split into maxBlock chunks, distribute/sort events and gate the
        // whole real chunk before any WASM runs. Timed parameter changes subdivide
        // playback inside the chunk without weakening that per-call work bound.
        const events = context.events ?? []
        // Wire record: kind 0 note (a=pitch, b=velocity, c=legato, plus bend/expression ramps), 1 cc (a=cc, b=0..127), 2 bend (b=semitones),
        // 3 expression (a=key, b=value, c=type). Control events share the sorted queue so a note's
        // tuning/pan lands right after its spawn.
        interface Wire { offset: number; kind: number; a: number; b: number; dur: number; c: number; bendCents?: FrameRamp; expression?: FrameRamp }
        const chunks: { start: number; len: number; events: Wire[] }[] = []
        for (let start = 0; start < n; start += blockFrames) {
          const len = Math.min(blockFrames, n - start)
          const chunkEvents: typeof chunks[number]["events"] = []
          for (const ev of events) {
            const off = ev.offset
            const inChunk = off < 0 ? start === 0 : off >= start && off < start + len
            if (!inChunk) continue
            const w: Wire = "pitch" in ev
              ? { offset: off - start, kind: EVENT_KIND.note, a: ev.pitch, b: ev.velocity, dur: ev.durationFrames, c: ev.legato ? 1 : 0, bendCents: ev.bendCents, expression: ev.expression }
              : "cc" in ev
                ? { offset: off - start, kind: EVENT_KIND.cc, a: ev.cc, b: ev.value, dur: 0, c: 0 }
                : "pitchBend" in ev
                  ? { offset: off - start, kind: EVENT_KIND.pitchBend, a: 0, b: ev.pitchBend, dur: 0, c: 0 }
                  : { offset: off - start, kind: EVENT_KIND.noteExpression, a: ev.key, b: ev.value, dur: 0, c: EXPR_TYPE[ev.expr] }
            chunkEvents.push(w)
          }
          chunkEvents.sort((a, b) => a.offset - b.offset)
          if (chunkEvents.length > MAX_EVENTS)
            throw new Error(`dsl: ${chunkEvents.length} events in one ${len}-frame chunk exceeds limit ${MAX_EVENTS}`)
          checkChunkWork(compiled, len, chunkEvents.filter(e => e.kind === EVENT_KIND.note).length)
          chunks.push({ start, len, events: chunkEvents })
        }
        let ti = 0
        for (const { start, len: chunkLen, events: chunkEvents } of chunks) {
          const end = start + chunkLen
          let pos = start
          let ep = 0
          while (pos < end) {
            while (ti < timed.length && timed[ti]!.offset <= pos) {
              const ev = timed[ti++]!
              params[ev.parameter] = ev.value
            }
            let next = end
            if (ti < timed.length && timed[ti]!.offset < next) next = timed[ti]!.offset
            writeParams()
            const sub = pos - start
            const segLen = next - pos
            const segEvents: typeof chunkEvents = []
            while (ep < chunkEvents.length) {
              const ev = chunkEvents[ep]!
              if (ev.offset < 0) {
                if (pos === start) segEvents.push({ ...ev })
                ep++
                continue
              }
              const abs = start + ev.offset
              if (abs >= next) break
              ep++
              if (abs < pos) continue
              segEvents.push({ ...ev, offset: ev.offset - sub })
            }
            i32[L.eventCountOffset >> 2] = segEvents.length
            for (let j = 0; j < segEvents.length; j++) {
              const ev = segEvents[j]!
              const base = (L.eventsOffset + j * L.eventStride) >> 3
              f64[base] = ev.offset
              f64[base + 1] = ev.a
              f64[base + 2] = ev.b
              f64[base + 3] = ev.dur
              f64[base + 4] = ev.kind
              f64[base + 5] = ev.c
              writeRamp(base + 8, ev.bendCents, 0)
              writeRamp(base + 12, ev.expression, 1)
            }
            processFn(segLen)
            for (let i = 0; i < segLen; i++) {
              // mono voices write the same sum to outL/outR; stereo voices differ
              const sl = f64[(L.outL >> 3) + i]!
              const srOut = f64[(L.outR >> 3) + i]!
              left[pos + i] = left[pos + i]! + sl
              right[pos + i] = right[pos + i]! + srOut
              const a = Math.max(Math.abs(sl), Math.abs(srOut))
              if (a > totalBlockPeak) totalBlockPeak = a
            }
            pos = next
          }
        }
      }
      const elapsed = performance.now() - t0
      const audioMs = (n / sampleRate) * 1000
      lastCpuRatio = elapsed / audioMs
      if (lastCpuRatio > peakCpuRatio) peakCpuRatio = lastCpuRatio
      if ((options.blockBudgetMs !== undefined && elapsed > options.blockBudgetMs) || lastCpuRatio > 1) budgetExceeded++
      if (totalBlockPeak > peak) peak = totalBlockPeak
      activeVoices = countVoices()
      calls++
    },
    telemetry(): Record<string, number> {
      return {
        voices: activeVoices,
        cpuRatio: lastCpuRatio,
        peakCpuRatio,
        budgetExceeded,
        peak,
        calls,
      }
    },
  }
}

function MAX_BLOCK(): number {
  return 1024
}
