// studio/dsp/bench.ts — explicitly invoked DSP benchmark (`bun run bench`).
// Wall-clock timings are not part of the correctness suite; run this on an idle machine.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createDslDevice } from "./device.ts"
import { benchDevice, benchFxChain, benchStressBounce, formatRow } from "./kernel-bench.ts"

const SR = 48000
const src = readFileSync(join(import.meta.dir, "patches", "fm_ep.js"), "utf8")
const events = Array.from({ length: 8 }, (_, i) => ({
  offset: 0,
  pitch: 48 + i * 2,
  velocity: 96,
  durationFrames: 48000,
}))
const L = new Float32Array(256)
const R = new Float32Array(256)
createDslDevice({ source: src }, SR).process(L, R, { events: events.slice(0, 1) })

// Best of 3 so a busy shared machine doesn't distort the benchmark.
let bestMs = Infinity
let telemetry: Record<string, number> = {}
for (let run = 0; run < 3; run++) {
  const dev = createDslDevice({ source: src }, SR)
  const bl = new Float32Array(256)
  const br = new Float32Array(256)
  const ctx0 = { events }
  const ctxN = { events: [] as typeof events }
  const t0 = performance.now()
  for (let f = 0, k = 0; f < 48000; f += 256, k++) {
    const len = Math.min(256, 48000 - f)
    const l = bl.subarray(0, len)
    const r = br.subarray(0, len)
    l.fill(0)
    r.fill(0)
    dev.process(l, r, k === 0 ? ctx0 : ctxN)
  }
  bestMs = Math.min(bestMs, performance.now() - t0)
  telemetry = dev.telemetry()
}

const realtime = 1000 / bestMs
console.log(
  `1s 8-voice FM EP: best ${bestMs.toFixed(2)} ms (${realtime.toFixed(1)}x real time), cpuRatio ${telemetry.cpuRatio!.toFixed(4)}`,
)
if (bestMs >= 100) throw new Error(`benchmark failed: ${bestMs.toFixed(2)} ms >= 100 ms (need >= 10x real time)`)

// Compiled kernels (studio/dsp/kernels.ts) vs the pure-TS reference, then the 64-track mixed stress.
console.log("\nKernel before (pure TS) vs after (WebAssembly), 4 s of audio, best of 5:")
for (const r of [
  benchDevice("stock.convolver concert_hall (partitioned FFT)", "stock.convolver", { preset: "concert_hall", mix: 1 }),
  benchDevice("stock.reverb v2 (8x8 Hadamard FDN)", "stock.reverb", { mix: 1, decayS: 2.2 }),
  benchDevice("stock.multiband (LR4 tree + envelopes)", "stock.multiband", { band1ThresholdDb: -30, band2ThresholdDb: -30, band3ThresholdDb: -30 }),
  benchDevice("stock.limiter (true-peak lookahead)", "stock.limiter", { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }),
  benchDevice("stock.compressor (detector + knee)", "stock.compressor", { thresholdDbfs: -18, ratio: 4, attackMs: 10, releaseMs: 120, kneeDb: 6, makeupDb: 3 }),
]) console.log(formatRow(r))
console.log("\n64-track mixed stress:")
console.log(formatRow(benchFxChain()))
const stress = await benchStressBounce()
console.log(formatRow(stress))
if (!Number.isFinite(stress.peak)) throw new Error("64-track stress render produced non-finite samples")
