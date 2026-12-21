// Signature-sound critique: only authored sources (custom dsl, adapted library
// patch, plugin saved state/non-default params) pass; stock preset tweaks warn.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { critiqueScore, type CritiqueOptions } from "./critique.ts"
import { getPatch } from "./dsp/patches.ts"
import type { Device, Score } from "./types.ts"

const pattern = { id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }
const base: Score = {
  version: 1, bpm: 120, patterns: [pattern],
  tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
}
const scoreWith = (devices: Device[]): Score => ({
  ...base, devices, chains: [{ id: "c", owner: "lead", order: devices.map((d) => d.id) }],
})
const defaults = (type: string): Record<string, unknown> | undefined =>
  type === "stock.filter" ? { cutoff: 1000, resonance: 1, drive: 0, mode: "lp" }
    : type === "stock.multisampler" ? { velCurve: 1, releaseVolDb: 0, roomMicDb: -60, width: 1, outputGainDb: 0, quality: "hermite" }
      : undefined
const signature = (devices: Device[], options: CritiqueOptions = {}) =>
  critiqueScore(scoreWith(devices), defaults, options).find((c) => c.id === "signatureSound")!

const CUSTOM_DSL = "function voice(v,p,s,d){return 0.25*v.gate}"
const stock = (params: Device["params"]): Device => ({ id: "d", type: "stock.filter", params })

exampleTest("stock device with 3+ changed params (including character) warns, not passes", () => {
  const check = signature([stock({ cutoff: 200, resonance: 0.7, drive: 3, mode: "hp" })])
  expect(check.status).toBe("warn")
  expect(check.evidence).toMatch(/stock device tweaks only, not counted/i)
  expect(check.evidence).toContain("cutoff=200")
  expect(check.suggestion).toMatch(/dsl/i)
  expect(check.suggestion).toMatch(/adapt\/retune a library patch/i)
  expect(check.suggestion).toMatch(/plugin saved state/i)
  expect(check.suggestion).not.toMatch(/3\+ params|character param/i)
})

exampleTest("stock device at defaults fails", () => {
  const check = signature([stock({ cutoff: 1000, resonance: 1, drive: 0, mode: "lp" })])
  expect(check.status).toBe("fail")
  expect(check.evidence).toContain("at defaults")
})

exampleTest("custom non-library dsl voice passes", () => {
  const check = signature([{ id: "d", type: "dsl", params: {}, source: CUSTOM_DSL }])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("dsl custom")
})

exampleTest("retuned library patch with meaningful changes passes", () => {
  const check = signature([{
    id: "d", type: "dsl", params: { decay: 3.5, bell: 0.8, bright: 1.6 },
    source: getPatch("rhodes_tine").source,
  }])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("library patch rhodes_tine")
  expect(check.evidence).toContain("3 changed")
})

exampleTest("library patch at defaults fails", () => {
  const check = signature([{ id: "d", type: "dsl", params: {}, source: getPatch("rhodes_tine").source }])
  expect(check.status).toBe("fail")
  expect(check.evidence).toContain("library patch rhodes_tine at defaults")
})

exampleTest("library patch with trailing newline still fails as a library patch at defaults", () => {
  const check = signature([{ id: "d", type: "dsl", params: {}, source: getPatch("rhodes_tine").source + "\n" }])
  expect(check.status).toBe("fail")
  expect(check.evidence).toContain("library patch rhodes_tine at defaults")
})

exampleTest("stock.sampler with a project asset passes as authored material", () => {
  const check = signature([{ id: "d", type: "stock.sampler", asset: "asset-hash", params: {} }])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("stock.sampler: project asset asset-hash")
  expect(check.evidence).toMatch(/audible authored sounds/)
})

exampleTest("stock.multisampler with custom sfz, pack or asset passes as authored material", () => {
  const customSample = `${'a'.repeat(64)}.wav`
  const cases: Array<[Partial<Device>, string]> = [
    [{ sfz: `<region> sample=${customSample}` }, "stock.multisampler: custom sfz"],
    [{ pack: "my-pack" }, "stock.multisampler: imported pack my-pack"],
    [{ asset: "sfz-hash" }, "stock.multisampler: custom sfz asset sfz-hash"],
  ]
  for (const [fields, evidence] of cases) {
    const check = signature([{ id: "d", type: "stock.multisampler", params: {}, ...fields }])
    expect(check.status).toBe("pass")
    expect(check.evidence).toContain(evidence)
    expect(check.evidence).toMatch(/audible authored sounds/)
  }
})

exampleTest("inline SFZ using only built-in gen/ samples is stock: fails at defaults and warns on tweaks", () => {
  const sfz = "<region> sample=gen/key_60_mid.wav pitch_keycenter=60"
  const atDefaults = signature([{ id: "d", type: "stock.multisampler", sfz, params: {} }])
  expect(atDefaults.status).toBe("fail")
  expect(atDefaults.evidence).toContain("stock.multisampler): at defaults")
  expect(atDefaults.evidence).not.toContain("custom sfz")
  const tweaked = signature([{ id: "d", type: "stock.multisampler", sfz, params: { width: 1.5 } }])
  expect(tweaked.status).toBe("warn")
  expect(tweaked.evidence).toMatch(/stock device tweaks only, not counted/i)
  expect(tweaked.evidence).toContain("width=1.5")
  expect(tweaked.evidence).not.toContain("custom sfz")
})

exampleTest("inline SFZ with a mix of gen/ and project samples still passes", () => {
  const sfz = `<region> sample=gen/key_60_mid.wav\n<region> sample=${'b'.repeat(64)}.wav`
  const check = signature([{ id: "d", type: "stock.multisampler", sfz, params: {} }])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("stock.multisampler: custom sfz")
})

exampleTest("stock.multisampler with a built-in preset fails at defaults and warns on tweaks", () => {
  const atDefaults = signature([{ id: "d", type: "stock.multisampler", preset: "stock.keys", params: {} }])
  expect(atDefaults.status).toBe("fail")
  expect(atDefaults.evidence).toContain("stock.multisampler): at defaults")
  const tweaked = signature([{ id: "d", type: "stock.multisampler", preset: "stock.keys", params: { width: 1.5 } }])
  expect(tweaked.status).toBe("warn")
  expect(tweaked.evidence).toMatch(/stock device tweaks only, not counted/i)
  expect(tweaked.evidence).toContain("width=1.5")
  expect(tweaked.evidence).not.toContain("audible authored sounds")
})

exampleTest("stock tweaks do not pass even alongside an authored custom dsl voice", () => {
  const check = signature([
    stock({ cutoff: 300, resonance: 0.7, drive: 2, mode: "hp" }),
    { id: "v", type: "dsl", params: {}, source: CUSTOM_DSL },
  ])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("not counted")
  expect(check.evidence).toContain("stock parameter tweaks")
})

exampleTest("plugin saved state passes", () => {
  const check = signature([{ id: "d", type: "plugin", plugin: "com.example.synth", state: "c2F2ZWQ=", params: {} }])
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("saved state")
})

exampleTest("plugin with non-default params passes using known defaults", () => {
  const check = signature(
    [{ id: "d", type: "plugin", plugin: "com.example.synth", params: { cutoff: 800 } }],
    { pluginDefaults: (id) => id === "com.example.synth" ? { cutoff: 5000 } : undefined },
  )
  expect(check.status).toBe("pass")
  expect(check.evidence).toContain("cutoff=800")
})

exampleTest("plugin with unknown defaults keeps unknown behavior", () => {
  const check = signature([{ id: "d", type: "plugin", plugin: "com.example.unknown", params: { cutoff: 800 } }])
  expect(check.status).toBe("unknown")
  expect(check.evidence).toContain("defaults unavailable")
})
