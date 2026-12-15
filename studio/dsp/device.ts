// studio/dsp/device.ts — runtime wrapper: compiled DSP WASM as a stock Device.
// Sandbox: memory is fixed and only Math functions are imported. Output is deterministic.
import type { Device, DeviceContext } from "../devices.ts"
import type { Params } from "../types.ts"
import {
  compileDsl,
  DslCompileError,
  dslError,
  MAX_EVENTS,
  MAX_SAMPLE_OPS,
  type CompiledDsl,
  type DslDescription,
  type DslParam,
} from "./compiler.ts"

export interface DslDeviceOptions {
  source: string
  params?: Record<string, number>
  id?: string
  /** Optional per-call wall-time budget in ms; exceeding increments telemetry.budgetExceeded. */
  blockBudgetMs?: number
}

export interface DslDevice extends Device {
  description: DslDescription
  memoryBytes: number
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
  const mod = new WebAssembly.Module(compiled.bytes as any)
  const inst = new WebAssembly.Instance(mod, { env: MATH_IMPORTS })
  return inst
}

function checkChunkWork(compiled: CompiledDsl, frames: number, events: number): void {
  const { perFrameOps, spawnOps } = compiled.work
  const ops = perFrameOps * frames + spawnOps * events
  const budget = MAX_SAMPLE_OPS * frames
  if (ops > budget) {
    const perSample = Math.ceil(ops / frames)
    throw new Error(
      `dsl: chunk work ~${perSample} operations per sample (${ops} ops over ${frames} frame${frames === 1 ? "" : "s"}, ` +
      `${events} spawn${events === 1 ? "" : "s"}) exceeds limit ${MAX_SAMPLE_OPS}`,
    )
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

export function createDslDevice(options: DslDeviceOptions, sampleRate: number): DslDevice {
  if (!(sampleRate > 0)) throw new Error(`invalid sample rate: ${sampleRate}`)
  const r = compileDsl(options.source)
  if (!r.ok) throw new DslCompileError(r.error)
  const compiled = r.compiled
  const L = compiled.layout
  const mode = L.mode
  const inst = makeInstance(compiled)
  const memory = inst.exports.memory as WebAssembly.Memory
  const processFn = inst.exports.process as (frames: number) => void
  const buf = memory.buffer
  const dv = new DataView(buf)
  const f64 = new Float64Array(buf)
  const i32 = new Int32Array(buf)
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

  f64[L.srOffset >> 3] = sampleRate
  writeParams()

  function writeParams(): void {
    for (const p of L.params) f64[L.paramOffsets[p.name]! >> 3] = params[p.name] as number
  }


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
    process(left: Float32Array, right: Float32Array, context: DeviceContext = {}): void {
      const n = left.length
      if (n === 0) return
      const t0 = performance.now()
      writeParams()
      f64[L.bpmOffset >> 3] = typeof context.bpm === "number" && context.bpm > 0 ? context.bpm : 120
      const blockFrames = Math.min(L.maxBlock, MAX_BLOCK())
      let totalBlockPeak = 0
      if (mode === "effect") {
        for (let start = 0; start < n; start += blockFrames)
          checkChunkWork(compiled, Math.min(blockFrames, n - start), 0)
        for (let start = 0; start < n; start += blockFrames) {
          const len = Math.min(blockFrames, n - start)
          // copy inputs and sidechain into fixed memory buffers
          for (let i = 0; i < len; i++) {
            f64[(L.inL >> 3) + i] = left[start + i]!
            f64[(L.inR >> 3) + i] = right[start + i]!
            f64[(L.scL >> 3) + i] = context.sidechain?.[0]?.[i] ?? 0
            f64[(L.scR >> 3) + i] = context.sidechain?.[1]?.[i] ?? 0
          }
          i32[L.eventCountOffset >> 2] = 0
          processFn(len)
          for (let i = 0; i < len; i++) {
            const l = f64[(L.outL >> 3) + i]!
            const r = f64[(L.outR >> 3) + i]!
            left[start + i] = l
            right[start + i] = r
            const a = Math.max(Math.abs(l), Math.abs(r))
            if (a > totalBlockPeak) totalBlockPeak = a
          }
        }
      } else {
        // instrument: split block, distribute/sort events and gate every chunk before WASM runs
        const events = context.events ?? []
        const chunks: {
          start: number
          len: number
          events: { offset: number; pitch: number; velocity: number; durationFrames: number }[]
        }[] = []
        for (let start = 0; start < n; start += blockFrames) {
          const len = Math.min(blockFrames, n - start)
          const chunkEvents: typeof chunks[number]["events"] = []
          for (const ev of events) {
            const off = ev.offset
            const inChunk = off < 0 ? start === 0 : off >= start && off < start + len
            if (!inChunk) continue
            chunkEvents.push({ ...ev, offset: off - start })
          }
          chunkEvents.sort((a, b) => a.offset - b.offset)
          if (chunkEvents.length > MAX_EVENTS)
            throw new Error(`dsl: ${chunkEvents.length} events in one ${len}-frame chunk exceeds limit ${MAX_EVENTS}`)
          checkChunkWork(compiled, len, chunkEvents.length)
          chunks.push({ start, len, events: chunkEvents })
        }
        for (const { start, len, events: chunkEvents } of chunks) {
          i32[L.eventCountOffset >> 2] = chunkEvents.length
          for (let j = 0; j < chunkEvents.length; j++) {
            const ev = chunkEvents[j]!
            const base = (L.eventsOffset + j * L.eventStride) >> 3
            f64[base] = ev.offset
            f64[base + 1] = ev.pitch
            f64[base + 2] = ev.velocity
            f64[base + 3] = ev.durationFrames
          }
          processFn(len)
          for (let i = 0; i < len; i++) {
            const s = f64[(L.outL >> 3) + i]!
            left[start + i] = left[start + i]! + s
            right[start + i] = right[start + i]! + s
            const a = Math.abs(s)
            if (a > totalBlockPeak) totalBlockPeak = a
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
