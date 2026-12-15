// studio/dsp/device.ts — runtime wrapper: compiled DSP WASM as a stock Device.
// Sandbox: memory is fixed and only Math functions are imported. Output is deterministic.
import type { Device, DeviceContext, DeviceEvent, FrameRamp, ParamEvent } from "../devices.ts"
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

export function createDslDevice(options: DslDeviceOptions, sampleRate: number): DslDevice {
  if (!(sampleRate > 0)) throw new Error(`invalid sample rate: ${sampleRate}`)
  const r = compileDsl(options.source)
  if (!r.ok) throw new DslCompileError(r.error)
  const compiled = r.compiled
  const L = compiled.layout
  const mode = L.mode
  const inst = makeInstance(compiled)
  const memory = inst.exports.memory as WebAssembly.Memory
  const run = inst.exports.process as (frames: number) => void
  const processFn = (frames: number) => {
    try { run(frames) }
    catch (error) {
      if (error instanceof WebAssembly.RuntimeError && Object.keys(compiled.description.stateArrays).length)
        throw Object.assign(Error(`DSP state array index out of bounds on ${options.id ?? "dsl"}; use integers from zero to length-1`),
          { code: "DSP_ARRAY_INDEX", cause: error })
      throw error
    }
  }
  const buf = memory.buffer
  const dv = new DataView(buf)
  const f64 = new Float64Array(buf)
  const writeRamp = (base: number, ramp: FrameRamp | undefined, fallback: number) => {
    f64[base] = ramp?.from ?? fallback
    f64[base + 1] = ramp ? ramp.to - ramp.from : 0
    f64[base + 2] = ramp?.start ?? 0
    f64[base + 3] = ramp ? 1 / Math.max(1, ramp.frames) : 0
  }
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
        const chunks: {
          start: number
          len: number
          events: DeviceEvent[]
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
              f64[base + 1] = ev.pitch
              f64[base + 2] = ev.velocity
              f64[base + 3] = ev.durationFrames
              writeRamp(base + 4, ev.bendCents, 0)
              writeRamp(base + 8, ev.expression, 1)
            }
            processFn(segLen)
            for (let i = 0; i < segLen; i++) {
              const s = f64[(L.outL >> 3) + i]!
              left[pos + i] = left[pos + i]! + s
              right[pos + i] = right[pos + i]! + s
              const a = Math.abs(s)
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
