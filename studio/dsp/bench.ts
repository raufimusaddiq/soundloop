// studio/dsp/bench.ts — explicitly invoked deterministic DSP benchmark (`bun run bench`).
// Wall-clock timings are not part of the correctness suite; run this on an idle machine.
// Usage: bun studio/dsp/bench.ts [--json] [--check-baseline <path>] [--max-regression-pct <n>] [--warn-only]
import { appendFileSync, readFileSync } from "node:fs"
import { cpus, totalmem } from "node:os"
import { createHash } from "node:crypto"
import { audioKey, type AudioPcm } from "../audioclip.ts"
import { bounce, masterFinish } from "../bounce.ts"
import {
  benchDevice,
  benchStressBounce,
  type BenchRow,
} from "./kernel-bench.ts"
import {
  compareToBaseline,
  formatMarkdownTable,
  formatPlainSummary,
  parseBenchArgs,
  type BenchReport,
  type BenchScenarioResult,
  type GateResult,
} from "./bench-gate.ts"
import { warpCache } from "../warp.ts"
import type { AudioClip, Score, Track, WarpMode } from "../types.ts"

const SR = 48000

const rowFromKernel = (id: string, r: BenchRow): BenchScenarioResult => ({
  id,
  name: r.name,
  ms: r.wasmMs,
  audioSeconds: r.audioSeconds,
  rtf: r.wasmRealtime,
  tsMs: r.tsMs,
  wasmMs: r.wasmMs,
  speedup: r.speedup,
})

export interface StressScenarioOptions {
  kernelSeconds?: number
  kernelRuns?: number
  tracks?: number
  bars?: number
  bounceRuns?: number
}

/** Scenario 1: 64-track stress full bounce plus the compiled kernel table (convolver, reverb, multiband, limiter, compressor). */
export async function stressScenario(opts: StressScenarioOptions = {}): Promise<BenchScenarioResult[]> {
  const { kernelSeconds = 2, kernelRuns = 3, tracks = 64, bars = 1, bounceRuns = 1 } = opts
  const kernels: BenchScenarioResult[] = [
    rowFromKernel("kernel-convolver", benchDevice("stock.convolver concert_hall (partitioned FFT)", "stock.convolver", { preset: "concert_hall", mix: 1 }, kernelSeconds, kernelRuns)),
    rowFromKernel("kernel-reverb", benchDevice("stock.reverb v2 (8x8 Hadamard FDN)", "stock.reverb", { mix: 1, decayS: 2.2 }, kernelSeconds, kernelRuns)),
    rowFromKernel("kernel-multiband", benchDevice("stock.multiband (LR4 tree + envelopes)", "stock.multiband", { band1ThresholdDb: -30, band2ThresholdDb: -30, band3ThresholdDb: -30 }, kernelSeconds, kernelRuns)),
    rowFromKernel("kernel-limiter", benchDevice("stock.limiter (true-peak lookahead)", "stock.limiter", { inputGainDb: 6, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }, kernelSeconds, kernelRuns)),
    rowFromKernel("kernel-compressor", benchDevice("stock.compressor (detector + knee)", "stock.compressor", { thresholdDbfs: -18, ratio: 4, attackMs: 10, releaseMs: 120, kneeDb: 6, makeupDb: 3 }, kernelSeconds, kernelRuns)),
  ]
  const stress = await benchStressBounce(tracks, bars, bounceRuns)
  if (!Number.isFinite(stress.peak)) throw new Error(`${tracks}-track stress render produced non-finite samples`)
  const full = rowFromKernel("stress-full-bounce", { ...stress, name: `${tracks}-track full bounce (stock.synth x${tracks} + FX, ${bars} bar${bars === 1 ? "" : "s"})` })
  return [full, ...kernels]
}

export interface MasteringScenarioOptions {
  seconds?: number
  iterations?: number
}

/** Deterministic stereo premaster with strong peaks/transients so the limiter does real gain reduction. */
export function masteringFixture(seconds: number): [Float32Array, Float32Array] {
  const n = Math.round(seconds * SR)
  const l = new Float32Array(n), r = new Float32Array(n)
  let seed = 0x12345678
  for (let k = 0; k < n; k++) {
    const t = k / SR
    const beat = k % (SR / 4) // four transients per second
    const hit = beat < 480 ? Math.exp(-beat / 120) * Math.sin(2 * Math.PI * 62 * (beat / SR)) * 1.5 : 0
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const noise = ((seed >>> 8) / 8388608 - 1) * 0.18
    const toneL = 0.32 * Math.sin(2 * Math.PI * 110 * t) + 0.22 * Math.sin(2 * Math.PI * 220 * t + 0.4) + 0.12 * Math.sin(2 * Math.PI * 1318 * t)
    const toneR = 0.30 * Math.sin(2 * Math.PI * 110 * t + 0.2) + 0.20 * Math.sin(2 * Math.PI * 220 * t + 0.9) + 0.12 * Math.sin(2 * Math.PI * 1760 * t)
    l[k] = (toneL + hit) * (0.85 + 0.15 * Math.sin(2 * Math.PI * 0.5 * t)) + noise
    r[k] = (toneR + hit * 0.9) * (0.85 + 0.15 * Math.cos(2 * Math.PI * 0.5 * t)) - noise
  }
  return [l, r]
}

/** Scenario 2: iterative `masterFinish` limiter gain solve on a multi-second stereo buffer. */
export function masteringScenario(opts: MasteringScenarioOptions = {}): BenchScenarioResult {
  const { seconds = 4, iterations = 6 } = opts
  const premaster = masteringFixture(seconds)
  const ceilingDbtp = -1
  const ceilingLinear = 10 ** (ceilingDbtp / 20)
  let gainDb = 0
  let calls = 0
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) {
    const done = masterFinish(premaster, SR, { gainDb, ceilingDbtp, lookaheadMs: 4, releaseMs: 100 })
    calls++
    let peak = 0
    for (let k = 0; k < done.channels[0].length; k++) {
      const v = Math.max(Math.abs(done.channels[0][k]!), Math.abs(done.channels[1][k]!))
      if (v > peak) peak = v
    }
    if (!Number.isFinite(peak)) throw new Error("masterFinish produced non-finite samples")
    // Secant-ish gain step: bring the post-limiter peak back to the ceiling.
    const trimDb = peak > ceilingLinear ? 20 * Math.log10(ceilingLinear / peak) : 0
    gainDb = Math.max(-24, Math.min(24, Math.round((gainDb + trimDb) * 1000) / 1000))
  }
  const ms = performance.now() - t0
  const audioSeconds = seconds * calls
  return {
    id: "mastering-loop",
    name: `mastering gain solve (${seconds}s stereo, ${calls} masterFinish passes)`,
    ms,
    audioSeconds,
    iterations: calls,
    rtf: (audioSeconds * 1000) / ms,
  }
}

export interface AudioClipScenarioOptions {
  tracks?: number
  sourceSeconds?: number
  runs?: number
}

function clipFixture(i: number, frames: number): [Float32Array, Float32Array] {
  const l = new Float32Array(frames), r = new Float32Array(frames)
  for (let k = 0; k < frames; k++) {
    const t = k / SR
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * (0.7 + 0.03 * i) * t) ** 2
    l[k] = env * (0.34 * Math.sin(2 * Math.PI * (110 + 7 * i) * t) + 0.18 * Math.sin(2 * Math.PI * (660 + 41 * i) * t))
    r[k] = env * (0.32 * Math.sin(2 * Math.PI * (165 + 5 * i) * t) + 0.16 * Math.sin(2 * Math.PI * (990 + 37 * i) * t))
  }
  return [l, r]
}

function audioClipScore(tracks: number, sourceSeconds: number): { score: Score; samples: Map<string, [Float32Array, Float32Array]> } {
  const frames = Math.round(sourceSeconds * SR)
  const samples = new Map<string, [Float32Array, Float32Array]>()
  const modes: WarpMode[] = ["beats", "vocal", "repitch", "poly"]
  const tids = Array.from({ length: tracks }, (_, i) => `clip-track-${i}`)
  for (let i = 0; i < tracks; i++) {
    const digest = createHash("sha256").update(`soundloop-bench-clip-${i}`).digest("hex")
    const [l, r] = clipFixture(i, frames)
    const pcm: AudioPcm = [l, r]
    pcm.sourceRate = SR
    samples.set(audioKey(digest), pcm)
  }
  const scoreTracks: Track[] = tids.map((id, i) => {
    const digest = createHash("sha256").update(`soundloop-bench-clip-${i}`).digest("hex")
    const modeA = modes[i % modes.length]!
    const modeB = modes[(i + 1) % modes.length]!
    const srcEndA = Math.min(frames, Math.round(sourceSeconds * 0.75 * SR))
    const srcStartB = Math.round(sourceSeconds * 0.25 * SR)
    const clips: AudioClip[] = [
      {
        id: `a-${i}`,
        asset: digest,
        anchor: { tick: 0 },
        sourceStartFrame: 0,
        sourceEndFrame: srcEndA,
        fadeInFrames: 2400,
        fadeOutFrames: 2400,
        warp: { mode: modeA, targetTicks: 1920 },
      },
      {
        id: `b-${i}`,
        asset: digest,
        anchor: { tick: 1920 },
        sourceStartFrame: srcStartB,
        sourceEndFrame: frames,
        lane: 1,
        fadeInFrames: 2400,
        fadeOutFrames: 2400,
        warp: { mode: modeB, targetTicks: 1920 },
      },
    ]
    return { id, name: id, clips: [], audioClips: clips }
  })
  // Tempo map has a step inside the clips so warp anchors follow the map.
  const score = {
    version: 1,
    bpm: 120,
    tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: 1920, bpm: 96 }],
    patterns: [],
    tracks: scoreTracks,
  } as unknown as Score
  return { score, samples }
}

/** Scenario 3: multi-track warped/comped AudioClip render (cold warp cache), with peak heap/RSS. */
export async function audioClipScenario(opts: AudioClipScenarioOptions = {}): Promise<BenchScenarioResult> {
  const { tracks = 6, sourceSeconds = 4, runs = 1 } = opts
  const { score, samples } = audioClipScore(tracks, sourceSeconds)
  let bestMs = Infinity
  let audioSeconds = 0
  let peakHeap = 0
  let peakRss = 0
  for (let run = 0; run < runs; run++) {
    warpCache.clear()
    const mem0 = process.memoryUsage()
    peakHeap = Math.max(peakHeap, mem0.heapUsed)
    peakRss = Math.max(peakRss, mem0.rss)
    // Bounce yields to the host, so a short sampler observes peak usage during the render.
    const timer = setInterval(() => {
      const m = process.memoryUsage()
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
      if (m.rss > peakRss) peakRss = m.rss
    }, 5)
    let channels: [Float32Array, Float32Array]
    let ms: number
    try {
      const t0 = performance.now()
      channels = await bounce(score, { samples })
      ms = performance.now() - t0
      const m = process.memoryUsage()
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
      if (m.rss > peakRss) peakRss = m.rss
    } finally {
      clearInterval(timer)
    }
    let peak = 0
    for (const ch of channels) for (let k = 0; k < ch.length; k++) { const v = Math.abs(ch[k]!); if (!(v <= peak)) peak = v }
    if (!Number.isFinite(peak)) throw new Error("AudioClip render produced non-finite samples")
    bestMs = Math.min(bestMs, ms)
    audioSeconds = (channels[0].length / SR) * tracks
  }
  return {
    id: "audioclip-render",
    name: `${tracks}-track warped/comped AudioClip render`,
    ms: bestMs,
    audioSeconds,
    rtf: (audioSeconds * 1000) / bestMs,
    peakHeapMB: peakHeap / (1024 * 1024),
    peakRssMB: peakRss / (1024 * 1024),
  }
}

export async function runScenarios(opts: {
  stress?: StressScenarioOptions
  mastering?: MasteringScenarioOptions
  audioclip?: AudioClipScenarioOptions
} = {}): Promise<BenchScenarioResult[]> {
  // Warm the WASM kernels / JIT once before timed scenarios.
  benchDevice("warmup", "stock.reverb", { mix: 0.25 }, 0.1, 1)
  const stress = await stressScenario(opts.stress)
  const mastering = masteringScenario(opts.mastering)
  const audioclip = await audioClipScenario(opts.audioclip)
  return [...stress, mastering, audioclip]
}

export function environmentInfo(): BenchReport["environment"] {
  const cpu = cpus()[0]
  return {
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpu?.model ?? "unknown",
    cpuCount: cpus().length,
    totalMemMB: Math.round(totalmem() / (1024 * 1024)),
  }
}

export function buildReport(scenarios: BenchScenarioResult[]): BenchReport {
  return { version: 1, measuredAt: new Date().toISOString(), environment: environmentInfo(), scenarios }
}

const USAGE = `Usage: bun studio/dsp/bench.ts [options]
  --json                       print the full benchmark report as JSON
  --check-baseline <path>      compare scenarios against a baseline report
  --max-regression-pct <n>     allowed RTF regression percentage (default 25)
  --warn-only                  regressions warn instead of failing (exit 0)
  --help                       show this help`

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseBenchArgs(argv)
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const scenarios = await runScenarios()
  const report = buildReport(scenarios)
  let gate: GateResult | undefined
  if (args.checkBaseline) {
    const baseline = JSON.parse(readFileSync(args.checkBaseline, "utf8")) as BenchReport
    if (baseline?.version !== 1 || !Array.isArray(baseline.scenarios))
      throw new Error(`${args.checkBaseline}: not a bench report (version 1 expected)`)
    gate = compareToBaseline(report, baseline, { maxRegressionPct: args.maxRegressionPct, warnOnly: args.warnOnly })
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatPlainSummary(report, gate))
    if (gate && gate.comparisons.some((c) => c.status === "warn" || c.status === "fail"))
      for (const c of gate.comparisons) if (c.status === "warn" || c.status === "fail") console.log(`${c.status.toUpperCase()}: ${c.name}: ${c.message}`)
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, formatMarkdownTable(report, gate))
    } catch {
      // summary is best-effort; never fail the benchmark over it
    }
  }
  return gate && !gate.ok ? 1 : 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main()
  } catch (err) {
    console.error(`bench failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
