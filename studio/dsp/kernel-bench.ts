// studio/dsp/kernel-bench.ts — before/after wall-clock for the compiled kernels (shared by `bun run bench` and the P3 test).
// "before" = pure-TS reference (kernels: "ts"), "after" = WebAssembly. Runs interleave the two modes and keep the best of N.
import { bounce } from "../bounce.ts"
import { createDevice, type Device } from "../devices.ts"
import { stressScore } from "./stress.ts"

const SR = 48000
export interface BenchRow { name: string; tsMs: number; wasmMs: number; speedup: number; audioSeconds: number; wasmRealtime: number }
const row = (name: string, tsMs: number, wasmMs: number, audioSeconds: number): BenchRow =>
  ({ name, tsMs, wasmMs, speedup: tsMs / wasmMs, audioSeconds, wasmRealtime: (audioSeconds * 1000) / wasmMs })

function source(i: number, n: number): [Float32Array, Float32Array] {
  const l = new Float32Array(n), r = new Float32Array(n)
  for (let k = 0; k < n; k++) {
    const t = k / SR
    l[k] = 0.3 * Math.sin(2 * Math.PI * (110 + 7 * i) * t) + 0.15 * Math.sin(2 * Math.PI * (1700 + 31 * i) * t) * (((k >> 13) & 1) ? 1 : 0.2)
    r[k] = 0.28 * Math.sin(2 * Math.PI * (165 + 5 * i) * t) + 0.12 * Math.sin(2 * Math.PI * (2300 + 17 * i) * t)
  }
  return [l, r]
}

/** One device through `seconds` of audio in 256-frame blocks. */
export function benchDevice(name: string, type: string, params: Record<string, number | string | boolean>, seconds = 4, runs = 5): BenchRow {
  const n = Math.round(seconds * SR)
  const [l0, r0] = source(0, n)
  const time = (kernels: "ts" | "wasm"): number => {
    const dev = createDevice(type, params, SR, { kernels })
    const l = l0.slice(), r = r0.slice()
    const t0 = performance.now()
    for (let o = 0; o < n; o += 256) dev.process(l.subarray(o, o + 256), r.subarray(o, o + 256))
    const ms = performance.now() - t0
    dev.dispose?.()
    return ms
  }
  let ts = Infinity, wasm = Infinity
  for (let i = 0; i < runs; i++) { ts = Math.min(ts, time("ts")); wasm = Math.min(wasm, time("wasm")) }
  return row(name, ts, wasm, seconds)
}

/** FX-only 64-track mix: per-track multiband (+ own FDN reverb on every 4th), two shared returns (convolver + FDN reverb). */
export function benchFxChain(tracks = 64, seconds = 4, runs = 3): BenchRow {
  const n = Math.round(seconds * SR)
  const inputs = Array.from({ length: tracks }, (_, i) => source(i, n))
  const time = (kernels: "ts" | "wasm"): number => {
    const devs: Device[][] = inputs.map((_, i) => [
      createDevice("stock.multiband", { band1ThresholdDb: -30, band2ThresholdDb: -30, band3ThresholdDb: -30 }, SR, { kernels }),
      ...(i % 4 === 0 ? [createDevice("stock.reverb", { mix: 0.25 }, SR, { kernels })] : []),
    ])
    const cv = createDevice("stock.convolver", { preset: "concert_hall", mix: 1 }, SR, { kernels })
    const rv = createDevice("stock.reverb", { mix: 1, decayS: 2.2 }, SR, { kernels })
    const bufs = inputs.map(([l, r]) => [l.slice(), r.slice()] as const)
    const sendL = new Float32Array(256), sendR = new Float32Array(256)
    const t0 = performance.now()
    for (let o = 0; o < n; o += 256) {
      sendL.fill(0); sendR.fill(0)
      for (let t = 0; t < tracks; t++) {
        const l = bufs[t]![0].subarray(o, o + 256), r = bufs[t]![1].subarray(o, o + 256)
        for (const d of devs[t]!) d.process(l, r)
        for (let k = 0; k < 256; k++) { sendL[k] += 0.05 * l[k]!; sendR[k] += 0.05 * r[k]! }
      }
      cv.process(sendL, sendR)
      rv.process(sendL.slice(), sendR.slice())
    }
    const ms = performance.now() - t0
    for (const d of [...devs.flat(), cv, rv]) d.dispose?.()
    return ms
  }
  let ts = Infinity, wasm = Infinity
  for (let i = 0; i < runs; i++) { ts = Math.min(ts, time("ts")); wasm = Math.min(wasm, time("wasm")) }
  return row(`${tracks}-track FX chain (multiband+reverb inserts, convolver+reverb returns)`, ts, wasm, seconds)
}

/** Full `bounce` of the 64-track stress score (synths + multiband + reverbs + convolver return), env-switched kernel mode. */
export async function benchStressBounce(tracks = 64, bars = 2, runs = 2): Promise<BenchRow & { peak: number }> {
  const score = stressScore(tracks, bars)
  const frames = Math.round(bars * 2 * SR)
  const prior = process.env.SOUNDLOOP_KERNELS
  const time = async (kernels: "ts" | "wasm"): Promise<[number, number]> => {
    process.env.SOUNDLOOP_KERNELS = kernels
    const t0 = performance.now()
    const ch = await bounce(score, { untilFrame: frames })
    const ms = performance.now() - t0
    let peak = 0
    for (const c of ch) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]!); if (!(v <= peak)) peak = v }
    return [ms, peak]
  }
  let ts = Infinity, wasm = Infinity, peak = 0
  try {
    for (let i = 0; i < runs; i++) {
      ts = Math.min(ts, (await time("ts"))[0])
      const [ms, pk] = await time("wasm")
      wasm = Math.min(wasm, ms); peak = pk
    }
  } finally { if (prior === undefined) delete process.env.SOUNDLOOP_KERNELS; else process.env.SOUNDLOOP_KERNELS = prior }
  return { ...row(`${tracks}-track full bounce (stock.synth x${tracks} + FX)`, ts, wasm, frames / SR), peak }
}

export const formatRow = (r: BenchRow): string =>
  `${r.name.padEnd(62)} ts ${r.tsMs.toFixed(0).padStart(6)} ms  wasm ${r.wasmMs.toFixed(0).padStart(6)} ms  x${r.speedup.toFixed(2)}  (${r.wasmRealtime.toFixed(2)}x real time on ${r.audioSeconds}s)`
