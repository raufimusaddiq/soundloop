// studio/render-worker.ts — Bun Worker thread for parallel bounce (Item 103).
// Each job renders ONE independent level-0 track through the exact serial
// code path (bounceDetailedRaw on a per-track sub-score) so DSP state,
// automation, tempo maps and non-finite containment match serial exactly.
// Audio clips: the main thread pre-resolves the track's warped layer and
// passes it as plain sample PCM in `samples` (warpCache is module-global,
// so warping on main avoids redundant per-worker warps); the worker only
// feeds devices. Plugin tracks are never assigned here (out-of-process
// plugins keep their per-device bridges on the main thread).
// ponytail: whole-track transfer; upgrade to chunked streaming only if
// transfer cost dominates at very long renders.
import { parentPort } from "node:worker_threads"
import { bounceDetailedRaw } from "./bounce.ts"
import type { TrackRenderJob, TrackRenderData } from "./render-pool.ts"
import type { Score } from "./types.ts"

function subScoreFor(score: Score, trackId: string, variant: "post" | "buf"): Score {
  const track = score.tracks.find((t) => t.id === trackId)
  if (!track) throw new Error(`render worker: unknown track ${trackId}`)
  const chains = (score.chains ?? []).filter((c) => c.owner === trackId)
  const chainIds = new Set(chains.flatMap((c) => c.order))
  return {
    ...score,
    tracks: [{ ...track, output: "premaster", gainDb: variant === "buf" ? 0 : track.gainDb, pan: variant === "buf" ? 0 : track.pan }],
    buses: [],
    returns: [],
    devices: (score.devices ?? []).filter((d) => chainIds.has(d.id)),
    chains,
    sends: [],
    patterns: score.patterns.filter((p) => track.clips.some((c) => c.pattern === p.id)),
  }
}

async function renderJob(job: TrackRenderJob): Promise<TrackRenderData> {
  if (job.envKernels !== undefined) process.env.SOUNDLOOP_KERNELS = job.envKernels
  const sub = subScoreFor(job.score, job.trackId, job.variant)
  const samples = new Map<string, [Float32Array, Float32Array]>()
  for (const [k, v] of Object.entries(job.samples)) samples.set(k, v)
  const irAssets = new Map<string, [Float32Array, Float32Array]>()
  for (const [k, v] of Object.entries(job.irAssets)) irAssets.set(k, v)
  const tables = new Map<string, Record<string, import("./dsp/tables.ts").TableBinding>>()
  for (const [k, v] of Object.entries(job.tables)) tables.set(k, v)
  const r = await bounceDetailedRaw(sub, {
    sampleRate: job.sampleRate,
    fromFrame: job.fromFrame,
    untilFrame: job.untilFrame,
    tap: "master",
    onNonFinite: job.onNonFinite,
    samples,
    irAssets,
    tables,
    dynamicsFrames: job.dynamicsFrames,
  })
  const nodeTelemetry: TrackRenderData["nodeTelemetry"] = {}
  for (const [nodeId, inner] of r.nodeTelemetry) {
    const rec: TrackRenderData["nodeTelemetry"][string] = {}
    for (const [devId, acc] of inner) rec[devId] = { ...acc, max: { ...acc.max }, sum: { ...acc.sum } }
    nodeTelemetry[nodeId] = rec
  }
  const windows: TrackRenderData["windows"] = {}
  for (const [devId, w] of r.dynamicsWindows) windows[devId] = w
  // Sub-score tap delivers the latency-trimmed window [fromFrame, untilFrame);
  // re-base onto render coordinates: trimmed frame i sits at render frame
  // fromFrame + latencyFrames + i. Preseed buffers are render-indexed. 
  const postL = new Float32Array(job.end)
  const postR = new Float32Array(job.end)
  postL.set(r.channels[0], job.fromFrame + job.latencyFrames)
  postR.set(r.channels[1], job.fromFrame + job.latencyFrames)
  return {
    postL, postR,
    telemetryAcc: r.telemetryAcc, nodeTelemetry, windows,
    nonFinite: r.nonFinite,
  }
}

if (parentPort) {
  // One job at a time per worker (the pool assigns exclusively).
  parentPort.on("message", async (job: TrackRenderJob) => {
    try {
      const data = await renderJob(job)
      parentPort!.postMessage(
        { trackId: job.trackId, variant: job.variant, ok: true, data },
        [data.postL.buffer as ArrayBuffer, data.postR.buffer as ArrayBuffer],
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

export { renderJob, subScoreFor }
