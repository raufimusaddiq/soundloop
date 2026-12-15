// Per-window dynamics telemetry: where in the selection a compressor or limiter
// reduced gain, and which input moment demanded it.
//
// Times are latency-aligned: every frame is a score-timeline frame relative to
// the start of the requested window, so a limiter's 4 ms lookahead does not
// shift its reduction away from the peak that caused it. The window count is
// bounded (<= DYNAMICS_MAX_WINDOWS per device), memory is three small typed
// arrays per reporting device, and the accumulator only records what a device
// reports through DeviceContext.meter.reduction, so devices that are cached
// (their telemetry, windows included, is stored with the stem) or that do not
// reduce gain cost nothing.

export const DYNAMICS_MAX_WINDOWS = 64
export const DYNAMICS_MIN_WINDOW_MS = 100
/** A window counts as active above this much reduction (same threshold as DeviceTelemetry.activeBlocks). */
export const DYNAMICS_ACTIVE_DB = 0.1
/** Compact row layout used by DynamicsTelemetry.rows and by the mix/master reports. */
export const DYNAMICS_FIELDS = ["startMs", "grDb", "atMs", "triggerMs"] as const
export const DYNAMICS_METHOD =
  "Windows partition the selection (<=64, >=100 ms). grDb is the strongest reduction in the window, atMs the output moment that carried it " +
  "and triggerMs the input moment that demanded it (limiter: the inter-sample peak centre; compressor: loudest detector sample in that block), " +
  "all latency-aligned to the score timeline relative to the selection start. Only windows above 0.1 dB are listed."

export interface DynamicsPlan { frames: number; windowFrames: number; count: number; sampleRate: number }

export function dynamicsPlan(frames: number, sampleRate: number): DynamicsPlan {
  const f = Math.max(0, Math.floor(frames))
  const minFrames = Math.max(1, Math.round((DYNAMICS_MIN_WINDOW_MS * sampleRate) / 1000))
  const windowFrames = Math.max(minFrames, Math.ceil(f / DYNAMICS_MAX_WINDOWS) || 1)
  return { frames: f, windowFrames, count: f === 0 ? 0 : Math.ceil(f / windowFrames), sampleRate }
}

/** Plain, JSON-safe, cacheable window summary: rows are [startMs, grDb, atMs, triggerMs] for active windows only. */
export interface DynamicsTelemetry {
  durationMs: number
  windowMs: number
  windows: number
  /** Sidechain key node when the device was keyed externally. */
  key?: string
  rows: number[][]
}

const r1 = (x: number): number => Math.round(x * 10) / 10
const r2 = (x: number): number => Math.round(x * 100) / 100

export class DynamicsWindows {
  private readonly db: Float32Array
  private readonly at: Int32Array
  private readonly trigger: Int32Array
  constructor(readonly plan: DynamicsPlan, readonly key?: string) {
    this.db = new Float32Array(plan.count)
    this.at = new Int32Array(plan.count)
    this.trigger = new Int32Array(plan.count)
  }

  /** Bytes held for one device (planning aid). */
  static bytes(plan: DynamicsPlan): number { return plan.count * 12 }

  /** `at`/`trigger` are selection-relative aligned frames; `trigger` may precede the selection. */
  record(db: number, at: number, trigger: number): void {
    if (!(db > 0) || at < 0 || at >= this.plan.frames) return
    const w = Math.floor(at / this.plan.windowFrames)
    if (w >= this.plan.count || db <= this.db[w]!) return
    this.db[w] = db
    this.at[w] = at
    this.trigger[w] = trigger
  }

  toJSON(): DynamicsTelemetry {
    const { windowFrames, count, sampleRate } = this.plan
    const ms = (frames: number): number => r1((frames * 1000) / sampleRate)
    const rows: number[][] = []
    for (let w = 0; w < count; w++) {
      if (this.db[w]! < DYNAMICS_ACTIVE_DB) continue
      rows.push([ms(w * windowFrames), r2(this.db[w]!), ms(this.at[w]!), ms(this.trigger[w]!)])
    }
    return {
      durationMs: ms(this.plan.frames), windowMs: ms(windowFrames), windows: count,
      ...(this.key !== undefined ? { key: this.key } : {}), rows,
    }
  }
}

export interface DynamicsDeviceInput {
  id: string
  node?: string
  type: string
  windows?: DynamicsTelemetry
}

export interface DynamicsCluster { fromMs: number; untilMs: number; maxDb: number; device: string; atMs: number; triggerMs: number }

export interface DynamicsReport {
  method: string
  fields: readonly string[] | string[]
  windowMs: number
  windows: number
  devices: { id: string; node?: string; type: string; key?: string; maxDb: number; activeWindows: number; truncated?: true; rows: number[][] }[]
  omittedDevices?: number
  /** Adjacent active windows of the focus devices merged into peak clusters, strongest first. */
  clusters?: DynamicsCluster[]
}

export interface DynamicsReportOptions {
  /** Devices whose windows are merged into `clusters` (e.g. the master chain). */
  focus?: ReadonlySet<string>
  maxDevices?: number
  maxRows?: number
  maxClusters?: number
}

/** Bounded, compact agent-facing summary of device window telemetry. Undefined when nothing reduced gain. */
export function dynamicsReport(inputs: readonly DynamicsDeviceInput[], options: DynamicsReportOptions = {}): DynamicsReport | undefined {
  const maxDevices = options.maxDevices ?? 12
  const maxRows = options.maxRows ?? 24
  const maxClusters = options.maxClusters ?? 12
  const active = inputs.filter(d => d.windows && d.windows.rows.length > 0)
  if (active.length === 0) return undefined
  const strongest = (d: DynamicsDeviceInput): number => Math.max(...d.windows!.rows.map(r => r[1]!))
  const ranked = active.map(d => ({ d, max: strongest(d) }))
    .sort((a, b) => b.max - a.max || (a.d.id < b.d.id ? -1 : 1))
  const first = ranked[0]!.d.windows!
  const devices = ranked.slice(0, maxDevices).map(({ d, max }) => {
    const all = d.windows!.rows
    const rows = all.length > maxRows
      ? [...all].sort((a, b) => b[1]! - a[1]! || a[0]! - b[0]!).slice(0, maxRows).sort((a, b) => a[0]! - b[0]!)
      : all
    return {
      id: d.id, ...(d.node !== undefined ? { node: d.node } : {}), type: d.type,
      ...(d.windows!.key !== undefined ? { key: d.windows!.key } : {}),
      maxDb: max, activeWindows: all.length, ...(rows.length < all.length ? { truncated: true as const } : {}), rows,
    }
  })
  const report: DynamicsReport = {
    method: DYNAMICS_METHOD, fields: DYNAMICS_FIELDS, windowMs: first.windowMs, windows: first.windows, devices,
    ...(ranked.length > devices.length ? { omittedDevices: ranked.length - devices.length } : {}),
  }
  if (options.focus) {
    // Strongest device per window, then merge windows that touch.
    const best = new Map<number, { db: number; device: string; at: number; trigger: number }>()
    for (const d of active) {
      if (!options.focus.has(d.id)) continue
      for (const [start, db, at, trigger] of d.windows!.rows) {
        const cur = best.get(start!)
        if (!cur || db! > cur.db) best.set(start!, { db: db!, device: d.id, at: at!, trigger: trigger! })
      }
    }
    const starts = [...best.keys()].sort((a, b) => a - b)
    const clusters: DynamicsCluster[] = []
    let open: DynamicsCluster | undefined
    let last = -Infinity
    for (const start of starts) {
      const w = best.get(start)!
      const untilMs = Math.min(first.durationMs, r1(start + first.windowMs))
      if (open && start - last <= first.windowMs + 0.11) {
        open.untilMs = untilMs
        if (w.db > open.maxDb) Object.assign(open, { maxDb: w.db, device: w.device, atMs: w.at, triggerMs: w.trigger })
      } else {
        open = { fromMs: start, untilMs, maxDb: w.db, device: w.device, atMs: w.at, triggerMs: w.trigger }
        clusters.push(open)
      }
      last = start
    }
    if (clusters.length) {
      report.clusters = clusters.sort((a, b) => b.maxDb - a.maxDb || a.fromMs - b.fromMs).slice(0, maxClusters)
    }
  }
  return report
}

/** Telemetry without per-window rows (they are reported once, compactly, as `dynamics`). */
export function withoutWindows<T extends { windows?: unknown }>(t: T): Omit<T, "windows"> {
  const { windows: _windows, ...rest } = t
  return rest
}
