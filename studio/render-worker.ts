// studio/render-worker.ts — Bun Worker thread for parallel bounce (Item 103).
// Each job renders ONE independent level-0 track through the exact serial
// code path (bounceDetailed on a per-track sub-score built+filtered on the
// main thread) so DSP state, automation, tempo maps and non-finite
// containment match serial exactly. Workers render the full range
// [0, end-latency) so downstream pre-roll/lookahead history is complete
// (B10); telemetry is metered over job.meterWindow only.
// Plugin tracks are never assigned here (out-of-process plugins keep their
// per-device bridges on the main thread).
// ponytail: whole-track transfer; upgrade to chunked streaming only if
// transfer cost dominates at very long renders.
import { parentPort } from "node:worker_threads"
import { bounceDetailedRaw } from "./bounce.ts"
import type { TrackRenderJob, TrackRenderData } from "./render-pool.ts"

async function renderJob(job: TrackRenderJob): Promise<TrackRenderData> {
  if (job.envKernels !== undefined) process.env.SOUNDLOOP_KERNELS = job.envKernels
  const sub = job.score // main thread already built+filtered the sub-score (B8)
  const samples = new Map<string, [Float32Array, Float32Array]>()
  for (const [k, v] of Object.entries(job.samples)) samples.set(k, v)
  const irAssets = new Map<string, [Float32Array, Float32Array]>()
  for (const [k, v] of Object.entries(job.irAssets)) irAssets.set(k, v)
  const tables = new Map<string, Record<string, import("./dsp/tables.ts").TableBinding>>()
  for (const [k, v] of Object.entries(job.tables)) tables.set(k, v)
  const baseOpts = {
    sampleRate: job.sampleRate,
    fromFrame: job.fromFrame,
    untilFrame: job.untilFrame,
    onNonFinite: job.onNonFinite,
    samples,
    irAssets,
    tables,
    dynamicsFrames: job.dynamicsFrames,
    meterWindow: job.meterWindow,
    ...(job.projectDir !== undefined ? { projectDir: job.projectDir } : {}),
    ...(job.maxSeconds !== undefined ? { maxSeconds: job.maxSeconds } : {}),
  }
  const detailed = await bounceDetailedRaw(sub, { ...baseOpts, tap: "master" })
  const post = detailed.channels
  const nodeTelemetry: TrackRenderData["nodeTelemetry"] = {}
  for (const [nodeId, inner] of detailed.nodeTelemetry ?? []) {
    const rec: TrackRenderData["nodeTelemetry"][string] = {}
    for (const [devId, acc] of inner) rec[devId] = { ...acc, max: { ...acc.max }, sum: { ...acc.sum } }
    nodeTelemetry[nodeId] = rec
  }
  const windows: TrackRenderData["windows"] = {}
  for (const [devId, w] of detailed.dynamicsWindows ?? []) windows[devId] = w
  const telemetryAcc: TrackRenderData["telemetryAcc"] = {}
  for (const [id, acc] of Object.entries(detailed.telemetryAcc ?? {})) telemetryAcc[id] = { type: acc.type, blocks: acc.blocks, activeBlocks: acc.activeBlocks, max: { ...acc.max }, sum: { ...acc.sum } }
  // Sub-score tap delivers the latency-trimmed window [fromFrame, untilFrame);
  // re-base onto render coordinates at fromFrame + latencyFrames.
  const postL = new Float32Array(job.end)
  const postR = new Float32Array(job.end)
  postL.set(post[0], job.fromFrame + job.latencyFrames)
  postR.set(post[1], job.fromFrame + job.latencyFrames)
  return {
    postL, postR,
    telemetryAcc, nodeTelemetry, windows,
    nonFinite: detailed.nonFinite,
  }
}

if (parentPort) {
  // One job at a time per worker (the pool assigns exclusively).
  parentPort.on("message", async (job: TrackRenderJob) => {
    try {
      const data = await renderJob(job)
      const transfers: ArrayBuffer[] = [data.postL.buffer as ArrayBuffer, data.postR.buffer as ArrayBuffer]
      parentPort!.postMessage(
        { trackId: job.trackId, variant: job.variant, ok: true, data },
        transfers,
      )
    } catch (e) {
      const err = e as { code?: string; message?: string }
      parentPort!.postMessage({
        trackId: job.trackId, variant: job.variant, ok: false,
        code: err.code ?? "RENDER_WORKER_FAILED",
        message: err.message ?? String(e),
      })
    }
  })
}

export { renderJob }
