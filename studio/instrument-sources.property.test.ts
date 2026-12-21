import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { getPatch } from "./dsp/patches.ts"
import { classifyDevice, emptyCounts, formatText, run, scanHome, scanHomes } from "./instrument-sources.ts"

function writeSession(home: string, name: string, score: unknown, head = "r1"): void {
  const dir = join(home, "sessions", name)
  mkdirSync(join(dir, "revisions"), { recursive: true })
  mkdirSync(join(dir, "objects"), { recursive: true })
  writeFileSync(join(dir, "project.json"), JSON.stringify({ format: 1, head }))
  writeFileSync(join(dir, "revisions", head + ".json"), JSON.stringify({ parent: null, score: "score-" + head }))
  writeFileSync(join(dir, "objects", "score-" + head), JSON.stringify(score))
}

describe("instrument-sources", () => {
  exampleTest("classifies devices", () => {
    expect(classifyDevice({ type: "dsl", source: "const x = 1" })).toBe("dslCustom")
    expect(classifyDevice({ type: "dsl", patch: "rhodes_tine" })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: "patch:rhodes_tine" })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: "  " })).toBe("missingEmpty")
    expect(classifyDevice({ type: "dsl", source: getPatch("rhodes_tine").source })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: getPatch("rhodes_tine").source + "\r\n" })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: getPatch("rhodes_tine").source.replaceAll("\n", "\r\n") + "\n" })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: "rhodes_tine" })).toBe("dslPatch")
    expect(classifyDevice({ type: "dsl", source: "not_a_real_patch" })).toBe("dslCustom")
    expect(classifyDevice({ type: "dsl", patch: "rhodes_tine", source: "voice()" })).toBe("dslPatch")
    expect(classifyDevice({ type: "stock.multisampler", preset: "stock.keys" })).toBe("multisamplerPreset")
    expect(classifyDevice({ type: "stock.multisampler", sfz: "<region>" })).toBe("multisamplerSfz")
    expect(classifyDevice({ type: "stock.multisampler", pack: "piano" })).toBe("multisamplerPackAsset")
    expect(classifyDevice({ type: "stock.multisampler", asset: "abc" })).toBe("multisamplerPackAsset")
    expect(classifyDevice({ type: "stock.multisampler" })).toBe("missingEmpty")
    expect(classifyDevice({ type: "stock.synth" })).toBe("stockSynth")
    expect(classifyDevice({ type: "stock.drum" })).toBe("stockDrum")
    expect(classifyDevice({ type: "stock.sampler", asset: "abc" })).toBe("stockSampler")
    expect(classifyDevice({ type: "stock.sampler" })).toBe("missingEmpty")
    expect(classifyDevice({ type: "stock.eq" })).toBe("mix")
    expect(classifyDevice({ type: "plugin", plugin: "x" })).toBe("plugin")
  })

  exampleTest("scans head only and tolerates missing or corrupt sessions", () => {
    const home = mkdtempSync(join(tmpdir(), "soundloop-sources-"))
    try {
      writeSession(home, "s1", { devices: [
        { type: "dsl", source: "voice()" },
        { type: "stock.multisampler", preset: "stock.keys" },
        { type: "stock.eq" },
      ] })
      writeSession(home, "s2", { devices: [{ type: "dsl", patch: "legacy" }] })
      mkdirSync(join(home, "sessions", "missing-object", "revisions"), { recursive: true })
      writeFileSync(join(home, "sessions", "missing-object", "project.json"), JSON.stringify({ format: 1, head: "r1" }))
      writeFileSync(join(home, "sessions", "missing-object", "revisions", "r1.json"), JSON.stringify({ score: "gone" }))
      mkdirSync(join(home, "sessions", "corrupt"), { recursive: true })
      writeFileSync(join(home, "sessions", "corrupt", "project.json"), "{not json")

      const store = scanHome(home)
      expect(store.sessionsScanned).toBe(4)
      expect(store.invalidSessions).toBe(2)
      expect(store.sessionsWithAuthoredDsl).toBe(1)
      expect(store.devices).toBe(4)
      expect(store.mixDevices).toBe(1)
      expect(store.sources).toEqual({ ...emptyCounts(), dslCustom: 1, multisamplerPreset: 1, dslPatch: 1 })

      const report = scanHomes([home, join(home, "nope")])
      expect(report.totals.devices).toBe(4)
      expect(report.homes[1].sessionsScanned).toBe(0)
      expect(formatText(report)).toContain("totals")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  exampleTest("CLI rejects unknown flags and keeps commas in SOUNDLOOP_HOMES paths", () => {
    expect(() => run(["--bogus"])).toThrow(/unknown flag: --bogus/)
    const report = run([], { SOUNDLOOP_HOMES: join("/tmp", "a,b") + delimiter + join("/tmp", "c") })
    expect(report.homes.map((h) => h.home)).toEqual([resolve(join("/tmp", "a,b")), resolve(join("/tmp", "c"))])
  })
})
