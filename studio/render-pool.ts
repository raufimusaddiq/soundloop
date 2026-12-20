// studio/render-pool.ts — reusable Bun Worker pool for parallel bounce
// (Item 103). Lazy-spawned, capped, idle-unref'd so `bun test` / CLI
// processes exit cleanly with workers alive. Workers render independent
// level-0 tracks via bounceDetailedRaw on per-track sub-scores; the main
// thread sums results in exact graph.order (see bounce.ts), so parallel
// output is bit-identical to serial. Plugin tracks are never submitted
// here (out-of-process plugins keep per-device bridges on main).
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import type { DynamicsTelemetry } from "./dynamics.ts"
import type { TableBinding } from "./dsp/tables.ts"
import type { NonFiniteFinding } from "./bounce.ts"
import type { Score } from "./types.ts"

export interface TelemetryAccPlain {
  type: string
  blocks: number
  activeBlocks: number
  max: Record<string, number>
  sum: Record<string, number>
}

export interface TrackRenderJob {
  trackId: string
  variant: "post" | "buf"
  /** Pre-built per-track sub-score (automation already filtered main-side). */
  score: Score
  sampleRate: number
  /** Full render range in sub-score coordinates: [0, end - latencyFrames).
   *  Workers render pre-roll and downstream-lookahead tail too (B10). */
  fromFrame: number
  untilFrame: number
  /** Full stream length to render/return (plan.untilFrame + maxLatency). */
  end: number
  /** Track path latency: worker places trimmed channels at fromFrame + this. */
  latencyFrames: number
  /** Serial requested window: telemetry/dynamics meter strictly over it. */
  meterWindow: { fromFrame: number; untilFrame: number }
  /** Serial plan.frames for dynamics binning parity. */
  dynamicsFrames: number
  onNonFinite: "abort" | "contain"
  samples: Record<string, [Float32Array, Float32Array]>
  irAssets: Record<string, [Float32Array, Float32Array]>
  tables: Record<string, Record<string, TableBinding>>
  envKernels?: string
  projectDir?: string
  maxSeconds?: number
}

export interface TrackRenderData {
  postL: Float32Array
  postR: Float32Array
  telemetryAcc: Record<string, TelemetryAccPlain>
  nodeTelemetry: Record<string, Record<string, TelemetryAccPlain>>
  windows: Record<string, DynamicsTelemetry>
  nonFinite: NonFiniteFinding[]
}

export type TrackRenderResult =
  | { trackId: string; variant: "post" | "buf"; ok: true; data: TrackRenderData }
  | { trackId: string; variant: "post" | "buf"; ok: false; code: string; message: string }

interface WorkerReply {
  trackId: string
  variant: "post" | "buf"
  ok: boolean
  data?: TrackRenderData
  code?: string
  message?: string
}

// Same bundled-binary layout as plugins/client.ts.
const BUNDLED = /\/(\$bunfs|~BUN|%7EBUN)\//i.test(import.meta.url)
  || /\/(\$bunfs|~BUN)\//i.test(new URL(import.meta.url).pathname.replace(/%7e/gi, "~"))
const WORKER_FILE: string | URL = BUNDLED
  ? new URL("./render-worker.js", import.meta.url)
  : fileURLToPath(new URL("./render-worker.ts", import.meta.url))

interface Slot {
  worker: Worker
  busy: boolean
  pending: { job: TrackRenderJob; resolve: (r: TrackRenderResult) => void } | null
  dead: boolean
}

const slots: Slot[] = []

function unref(w: Worker): void { try { w.unref() } catch { /* older Bun */ } }
function ref(w: Worker): void { try { w.ref() } catch { /* older Bun */ } }

function retire(slot: Slot, code: string, message: string): void {
  if (slot.dead) return
  slot.dead = true
  const i = slots.indexOf(slot)
  if (i >= 0) slots.splice(i, 1)
  const p = slot.pending
  slot.pending = null
  slot.busy = false
  if (p) p.resolve({ trackId: p.job.trackId, variant: p.job.variant, ok: false, code, message })
  pumpQueue()
}

function spawnSlot(): Slot | null {
  try {
    const worker = new Worker(WORKER_FILE, {})
    unref(worker)
    const slot: Slot = { worker, busy: false, pending: null, dead: false }
    slots.push(slot)
    worker.on("message", (reply: WorkerReply) => {
      const p = slot.pending
      slot.pending = null
      slot.busy = false
      if (p) {
        if (reply.ok && reply.data) p.resolve({ trackId: reply.trackId, variant: reply.variant, ok: true, data: reply.data })
        else p.resolve({
          trackId: reply.trackId, variant: reply.variant, ok: false,
          code: reply.code ?? "RENDER_WORKER_FAILED", message: reply.message ?? "render worker failed",
        })
      }
      unref(worker)
      pumpQueue()
    })
    worker.on("error", (e) => retire(slot, "RENDER_WORKER_FAILED", e instanceof Error ? e.message : String(e)))
    worker.on("exit", (code) => retire(slot, "RENDER_WORKER_FAILED", `render worker exited code=${code}`))
    worker.on("messageerror", () => retire(slot, "RENDER_WORKER_FAILED", "render worker message error"))
    return slot
  } catch {
    return null
  }
}

interface Queued { job: TrackRenderJob; resolve: (r: TrackRenderResult) => void; maxWorkers: number }
const queue: Queued[] = []

function tryDispatch(q: Queued): boolean {
  // Idle slot first.
  for (const s of slots) {
    if (!s.dead && !s.busy) { dispatch(s, q); return true }
  }
  // Spawn if under cap.
  if (slots.length < q.maxWorkers) {
    const s = spawnSlot()
    if (s) { dispatch(s, q); return true }
  }
  return false
}

function dispatch(slot: Slot, q: Queued): void {
  slot.busy = true
  slot.pending = { job: q.job, resolve: q.resolve }
  ref(slot.worker)
  try {
    slot.worker.postMessage(q.job)
  } catch (e) {
    slot.busy = false
    slot.pending = null
    unref(slot.worker)
    q.resolve({
      trackId: q.job.trackId, variant: q.job.variant, ok: false,
      code: "RENDER_WORKER_FAILED", message: e instanceof Error ? e.message : String(e),
    })
    pumpQueue()
  }
}

function pumpQueue(): void {
  while (queue.length > 0) {
    const q = queue[0]!
    if (!tryDispatch(q)) break
    queue.shift()
  }
}

function submit(job: TrackRenderJob, maxWorkers: number): Promise<TrackRenderResult> {
  return new Promise((resolve) => {
    const q: Queued = { job, resolve, maxWorkers }
    if (!tryDispatch(q)) queue.push(q)
  })
}

/** Run every job (results in job order); infra failures resolve ok:false
 *  so the caller can fall back to serial for those tracks. */
export async function runRenderJobs(jobs: TrackRenderJob[], maxWorkers: number): Promise<TrackRenderResult[]> {
  if (jobs.length === 0) return []
  const cap = Math.max(1, Math.min(8, Math.floor(maxWorkers) || 1))
  return Promise.all(jobs.map((j) => submit(j, cap)))
}

/** Live worker count (diagnostics/tests). */
export function renderPoolSize(): number { return slots.length }

/** Terminate all pooled workers. Idle workers are unref'd, so processes
 *  exit even without this; normal callers never need it. */
export async function closeRenderPool(): Promise<void> {
  const all = slots.splice(0)
  const pending = queue.splice(0)
  for (const q of pending) {
    q.resolve({ trackId: q.job.trackId, variant: q.job.variant, ok: false, code: "RENDER_WORKER_FAILED", message: "render pool closed" })
  }
  await Promise.all(all.map(async (s) => {
    s.dead = true
    const p = s.pending
    s.pending = null
    if (p) p.resolve({ trackId: p.job.trackId, variant: p.job.variant, ok: false, code: "RENDER_WORKER_FAILED", message: "render pool closed" })
    try { await s.worker.terminate() } catch { /* already gone */ }
  }))
}
