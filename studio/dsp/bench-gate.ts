// studio/dsp/bench-gate.ts — pure RTF report / baseline comparison / Markdown table helpers
// (shared by `bun run bench` and studio/p2-bench-gate.property.test.ts).
export interface BenchScenarioResult {
  id: string
  name: string
  ms: number
  audioSeconds: number
  /** Real-time factor: audioSeconds of work per wall-clock second (higher is faster). */
  rtf: number
  iterations?: number
  tsMs?: number
  wasmMs?: number
  /** Pure-TS wall time / WebAssembly wall time for the same workload. */
  speedup?: number
  peakHeapMB?: number
  peakRssMB?: number
}

export interface BenchEnvironment {
  bun: string
  platform: string
  arch: string
  cpuModel: string
  cpuCount: number
  totalMemMB: number
}

export interface BenchReport {
  version: 1
  measuredAt: string
  environment: BenchEnvironment
  scenarios: BenchScenarioResult[]
}

export interface GateOptions {
  maxRegressionPct?: number
  warnOnly?: boolean
}

export type ComparisonStatus = "ok" | "improved" | "new" | "warn" | "fail"

export interface BaselineComparison {
  id: string
  name: string
  currentRtf: number
  baselineRtf: number | null
  /** Positive = slower than baseline; (1 - current/baseline) * 100. */
  regressionPct: number | null
  status: ComparisonStatus
  message: string
}

export interface GateResult {
  ok: boolean
  warnOnly: boolean
  maxRegressionPct: number
  comparisons: BaselineComparison[]
}

export const DEFAULT_MAX_REGRESSION_PCT = 25

export function compareToBaseline(report: BenchReport, baseline: BenchReport, opts: GateOptions = {}): GateResult {
  const maxRegressionPct = opts.maxRegressionPct ?? DEFAULT_MAX_REGRESSION_PCT
  if (!Number.isFinite(maxRegressionPct) || maxRegressionPct < 0)
    throw new RangeError(`maxRegressionPct must be a finite number >= 0, got ${String(maxRegressionPct)}`)
  const warnOnly = opts.warnOnly ?? false
  const baseById = new Map(baseline.scenarios.map((s) => [s.id, s]))
  const comparisons: BaselineComparison[] = []
  let failed = false
  for (const s of report.scenarios) {
    if (!Number.isFinite(s.rtf) || s.rtf <= 0)
      throw new RangeError(`scenario ${s.id}: rtf must be finite and positive, got ${String(s.rtf)}`)
    const base = baseById.get(s.id)
    if (!base) {
      comparisons.push({ id: s.id, name: s.name, currentRtf: s.rtf, baselineRtf: null, regressionPct: null, status: "new", message: "no baseline" })
      continue
    }
    if (!Number.isFinite(base.rtf) || base.rtf <= 0)
      throw new RangeError(`baseline scenario ${s.id}: rtf must be finite and positive, got ${String(base.rtf)}`)
    const regressionPct = round1((1 - s.rtf / base.rtf) * 100)
    // Exactly at the threshold passes; only strictly greater counts as a regression.
    const regressed = regressionPct > maxRegressionPct
    const status: ComparisonStatus = !regressed ? (regressionPct < 0 ? "improved" : "ok") : warnOnly ? "warn" : "fail"
    if (status === "fail") failed = true
    comparisons.push({
      id: s.id,
      name: s.name,
      currentRtf: s.rtf,
      baselineRtf: base.rtf,
      regressionPct,
      status,
      message: regressed
        ? `${regressionPct.toFixed(1)}% slower than baseline (> ${maxRegressionPct}%)`
        : regressionPct < 0
          ? `${Math.abs(regressionPct).toFixed(1)}% faster than baseline`
          : `${regressionPct.toFixed(1)}% slower than baseline`,
    })
  }
  return { ok: !failed, warnOnly, maxRegressionPct, comparisons }
}

export function formatMarkdownTable(report: BenchReport, gate?: GateResult): string {
  const byId = new Map(gate?.comparisons.map((c) => [c.id, c]) ?? [])
  const lines: string[] = []
  if (gate) {
    lines.push(`### Soundloop engine benchmark (max regression ${gate.maxRegressionPct}%, ${gate.warnOnly ? "warn-only" : "strict"})`)
    lines.push("")
  } else {
    lines.push("### Soundloop engine benchmark")
    lines.push("")
  }
  lines.push("| Scenario | RTF | Speedup | Wall ms | Audio s | Baseline RTF | Regression | Peak heap / RSS MB | Status |")
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |")
  for (const s of report.scenarios) {
    const c = byId.get(s.id)
    const speedup = s.speedup !== undefined ? `${s.speedup.toFixed(2)}x` : "—"
    const mem = s.peakHeapMB !== undefined || s.peakRssMB !== undefined
      ? `${s.peakHeapMB?.toFixed(1) ?? "—"} / ${s.peakRssMB?.toFixed(1) ?? "—"}`
      : "—"
    const baseRtf = c?.baselineRtf != null ? `${c.baselineRtf.toFixed(2)}x` : "—"
    const reg = c?.regressionPct != null ? `${c.regressionPct >= 0 ? "+" : ""}${c.regressionPct.toFixed(1)}%` : "—"
    const status = c ? (c.status === "fail" ? "❌ fail" : c.status === "warn" ? "⚠️ warn" : c.status === "improved" ? "✅ improved" : c.status === "new" ? "🆕 new" : "✅ ok") : "—"
    lines.push(`| ${s.name.replace(/\|/g, "\\|")} | ${s.rtf.toFixed(2)}x | ${speedup} | ${s.ms.toFixed(0)} | ${s.audioSeconds.toFixed(1)} | ${baseRtf} | ${reg} | ${mem} | ${status} |`)
  }
  const regressions = gate?.comparisons.filter((c) => c.status === "warn" || c.status === "fail") ?? []
  if (regressions.length) {
    lines.push("")
    for (const c of regressions) lines.push(`- **${c.status === "fail" ? "FAIL" : "WARN"}** ${c.name}: ${c.message}`)
  }
  lines.push("")
  const e = report.environment
  lines.push(`Runner: ${e.platform}/${e.arch}, ${e.cpuModel} (${e.cpuCount} cores, ${e.totalMemMB} MB), Bun ${e.bun}, measured ${report.measuredAt}`)
  return lines.join("\n") + "\n"
}

export function formatPlainSummary(report: BenchReport, gate?: GateResult): string {
  const byId = new Map(gate?.comparisons.map((c) => [c.id, c]) ?? [])
  const lines: string[] = []
  for (const s of report.scenarios) {
    const c = byId.get(s.id)
    const parts = [
      `${s.name}: ${s.rtf.toFixed(2)}x RT (${s.ms.toFixed(1)} ms for ${s.audioSeconds}s audio)`,
    ]
    if (s.speedup !== undefined) parts.push(`speedup x${s.speedup.toFixed(2)} (ts ${s.tsMs?.toFixed(0)} ms / wasm ${s.wasmMs?.toFixed(0)} ms)`)
    if (s.peakRssMB !== undefined) parts.push(`peak heap ${s.peakHeapMB?.toFixed(1)} MB / RSS ${s.peakRssMB.toFixed(1)} MB`)
    if (c && c.baselineRtf != null) parts.push(`baseline ${c.baselineRtf.toFixed(2)}x RT (${c.regressionPct! >= 0 ? "+" : ""}${c.regressionPct!.toFixed(1)}% ${c.status})`)
    lines.push(parts.join(" | "))
  }
  return lines.join("\n")
}

export interface ParsedBenchArgs {
  json: boolean
  checkBaseline?: string
  maxRegressionPct: number
  warnOnly: boolean
  help: boolean
}

export function parseBenchArgs(argv: readonly string[]): ParsedBenchArgs {
  const out: ParsedBenchArgs = { json: false, maxRegressionPct: DEFAULT_MAX_REGRESSION_PCT, warnOnly: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--") continue
    if (a === "--json") out.json = true
    else if (a === "--warn-only") out.warnOnly = true
    else if (a === "--help" || a === "-h") out.help = true
    else if (a === "--check-baseline") {
      const v = argv[++i]
      if (!v) throw new Error("--check-baseline requires a path")
      out.checkBaseline = v
    } else if (a === "--max-regression-pct") {
      const v = argv[++i]
      const n = Number(v)
      if (!v || !Number.isFinite(n) || n < 0) throw new Error(`--max-regression-pct needs a finite number >= 0, got ${String(v)}`)
      out.maxRegressionPct = n
    } else if (a.startsWith("--check-baseline=")) {
      const v = a.slice("--check-baseline=".length)
      if (!v) throw new Error("--check-baseline requires a path")
      out.checkBaseline = v
    } else if (a.startsWith("--max-regression-pct=")) {
      const n = Number(a.slice("--max-regression-pct=".length))
      if (!Number.isFinite(n) || n < 0) throw new Error(`--max-regression-pct needs a finite number >= 0, got ${a}`)
      out.maxRegressionPct = n
    } else {
      throw new Error(`unknown bench argument: ${a}`)
    }
  }
  return out
}

const round1 = (x: number) => Math.round(x * 10) / 10
