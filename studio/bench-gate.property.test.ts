// studio/bench-gate.property.test.ts — RTF baseline/regression gate + deterministic bench scenarios.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  compareToBaseline,
  formatMarkdownTable,
  parseBenchArgs,
  type BenchReport,
  type BenchScenarioResult,
} from "./dsp/bench-gate.ts"
import { audioClipScenario, buildReport, masteringScenario, stressScenario } from "./dsp/bench.ts"

const scenario = (id: string, rtf: number, extra: Partial<BenchScenarioResult> = {}): BenchScenarioResult => ({
  id,
  name: `scenario ${id}`,
  ms: 1000 / rtf,
  audioSeconds: 1,
  rtf,
  ...extra,
})

const report = (scenarios: BenchScenarioResult[]): BenchReport => ({
  version: 1,
  measuredAt: "2026-01-01T00:00:00.000Z",
  environment: { bun: "1.4.5", platform: "test", arch: "x64", cpuModel: "test-cpu", cpuCount: 8, totalMemMB: 16384 },
  scenarios,
})

describe("baseline regression gate", () => {
  const baseline = report([scenario("a", 10), scenario("b", 20)])

  exampleTest("regression at exactly the 25% threshold passes in strict mode", () => {
    const gate = compareToBaseline(report([scenario("a", 7.5), scenario("b", 20)]), baseline)
    expect(gate.ok).toBe(true)
    expect(gate.comparisons[0]!.regressionPct).toBe(25)
    expect(gate.comparisons[0]!.status).toBe("ok")
  })

  exampleTest("> 25% regression fails strict mode and only warns in --warn-only mode", () => {
    const current = report([scenario("a", 7.4), scenario("b", 20)])
    const strict = compareToBaseline(current, baseline, { maxRegressionPct: 25, warnOnly: false })
    expect(strict.ok).toBe(false)
    expect(strict.comparisons[0]!.regressionPct).toBeCloseTo(26, 0)
    expect(strict.comparisons[0]!.status).toBe("fail")

    const warn = compareToBaseline(current, baseline, { maxRegressionPct: 25, warnOnly: true })
    expect(warn.ok).toBe(true)
    expect(warn.comparisons[0]!.status).toBe("warn")
    expect(warn.comparisons[0]!.message).toContain("26.0% slower")
  })

  exampleTest("faster and new scenarios pass; custom thresholds are honored", () => {
    const gate = compareToBaseline(
      report([scenario("a", 12), scenario("b", 20), scenario("new", 5)]),
      baseline,
      { maxRegressionPct: 15 },
    )
    expect(gate.ok).toBe(true)
    expect(gate.comparisons.map((c) => c.status)).toEqual(["improved", "ok", "new"])
    expect(gate.comparisons[0]!.regressionPct).toBe(-20)
    expect(gate.comparisons[2]!.baselineRtf).toBeNull()

    const failAtCustom = compareToBaseline(report([scenario("a", 8.4), scenario("b", 20)]), baseline, { maxRegressionPct: 15 })
    expect(failAtCustom.ok).toBe(false)
    expect(failAtCustom.comparisons[0]!.regressionPct).toBe(16)
  })

  exampleTest("invalid RTF values and thresholds are rejected", () => {
    expect(() => compareToBaseline(report([scenario("a", 0)]), baseline)).toThrow(/rtf must be finite and positive/)
    expect(() => compareToBaseline(report([scenario("a", Number.NaN)]), baseline)).toThrow(/rtf must be finite and positive/)
    expect(() => compareToBaseline(report([scenario("a", 10)]), baseline, { maxRegressionPct: -1 })).toThrow(/maxRegressionPct/)
  })

  exampleTest("Markdown summary includes RTF, speedup, regression and warning markers", () => {
    const current = report([scenario("a", 7, { speedup: 1.5, tsMs: 150, wasmMs: 100, peakHeapMB: 100, peakRssMB: 250 }), scenario("b", 20)])
    const gate = compareToBaseline(current, baseline, { warnOnly: true })
    const md = formatMarkdownTable(current, gate)
    expect(md).toContain("| Scenario | RTF | Speedup |")
    expect(md).toContain("1.50x")
    expect(md).toContain("⚠️ warn")
    expect(md).toContain("WARN** scenario a: 30.0% slower than baseline")
    expect(md).toContain("Runner: test/x64, test-cpu (8 cores, 16384 MB), Bun 1.4.5")
  })

  exampleTest("CLI argument parsing supports strict and warn-only gate flags", () => {
    expect(parseBenchArgs([])).toEqual({ json: false, maxRegressionPct: 25, warnOnly: false, help: false })
    expect(parseBenchArgs(["--json", "--check-baseline", "b.json", "--max-regression-pct", "10", "--warn-only"])).toEqual({
      json: true, checkBaseline: "b.json", maxRegressionPct: 10, warnOnly: true, help: false,
    })
    expect(parseBenchArgs(["--check-baseline=base.json", "--max-regression-pct=30"])).toEqual({
      json: false, checkBaseline: "base.json", maxRegressionPct: 30, warnOnly: false, help: false,
    })
    expect(() => parseBenchArgs(["--check-baseline"])).toThrow()
    expect(() => parseBenchArgs(["--max-regression-pct", "-2"])).toThrow()
    expect(() => parseBenchArgs(["--bogus"])).toThrow(/unknown bench argument/)
  })
})

describe("JSON report schema and committed baseline", () => {
  exampleTest("report JSON round-trips with required fields", () => {
    const r = buildReport([scenario("a", 10, { speedup: 2, tsMs: 200, wasmMs: 100, peakHeapMB: 50, peakRssMB: 120 })])
    const parsed = JSON.parse(JSON.stringify(r)) as BenchReport
    expect(parsed.version).toBe(1)
    expect(typeof parsed.measuredAt).toBe("string")
    expect(Object.keys(parsed.environment).sort()).toEqual(["arch", "bun", "cpuCount", "cpuModel", "platform", "totalMemMB"])
    expect(parsed.scenarios).toHaveLength(1)
    for (const key of ["id", "name", "ms", "audioSeconds", "rtf"] as const)
      expect(parsed.scenarios[0]![key]).toBeDefined()
    expect(parsed.scenarios[0]!.rtf).toBe(10)
    expect(Number.isFinite(parsed.scenarios[0]!.ms)).toBe(true)
  })

  exampleTest("studio/dsp/bench-baseline.json is a valid report with all tracked scenarios", () => {
    const baseline = JSON.parse(readFileSync(join(import.meta.dir, "dsp", "bench-baseline.json"), "utf8")) as BenchReport
    expect(baseline.version).toBe(1)
    expect(baseline.environment.platform.length).toBeGreaterThan(0)
    expect(baseline.environment.bun.length).toBeGreaterThan(0)
    const ids = baseline.scenarios.map((s) => s.id).sort()
    expect(ids).toEqual([
      "audioclip-render", "kernel-compressor", "kernel-convolver", "kernel-limiter", "kernel-multiband", "kernel-reverb", "mastering-loop", "stress-full-bounce",
    ])
    for (const s of baseline.scenarios) {
      expect(Number.isFinite(s.rtf) && s.rtf > 0, s.id).toBe(true)
      expect(Number.isFinite(s.ms) && s.ms > 0, s.id).toBe(true)
      expect(Number.isFinite(s.audioSeconds) && s.audioSeconds > 0, s.id).toBe(true)
    }
  })
})

describe("deterministic bench scenarios", () => {
  exampleTest("all scenarios produce finite positive RTFs (reduced-scale run)", async () => {
    const stress = await stressScenario({ kernelSeconds: 0.25, kernelRuns: 1, tracks: 4, bars: 1, bounceRuns: 1 })
    expect(stress.map((s) => s.id)).toEqual(["stress-full-bounce", "kernel-convolver", "kernel-reverb", "kernel-multiband", "kernel-limiter", "kernel-compressor"])
    for (const s of stress) {
      expect(Number.isFinite(s.rtf) && s.rtf > 0, s.id).toBe(true)
      expect(Number.isFinite(s.speedup!) && s.speedup! > 0, s.id).toBe(true)
      expect(Number.isFinite(s.ms) && s.ms > 0, s.id).toBe(true)
      expect(Number.isFinite(s.audioSeconds) && s.audioSeconds > 0, s.id).toBe(true)
    }
    const master = masteringScenario({ seconds: 0.5, iterations: 2 })
    expect(master.id).toBe("mastering-loop")
    expect(master.iterations).toBe(2)
    expect(master.audioSeconds).toBe(1)
    expect(Number.isFinite(master.rtf) && master.rtf > 0).toBe(true)
    expect(Number.isFinite(master.ms) && master.ms > 0).toBe(true)

    const clip = await audioClipScenario({ tracks: 1, sourceSeconds: 0.5, runs: 1 })
    expect(clip.id).toBe("audioclip-render")
    expect(Number.isFinite(clip.rtf) && clip.rtf > 0).toBe(true)
    expect(Number.isFinite(clip.peakHeapMB!) && clip.peakHeapMB! > 0).toBe(true)
    expect(Number.isFinite(clip.peakRssMB!) && clip.peakRssMB! > 0).toBe(true)
  })
})
