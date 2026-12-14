import { expect, test } from "bun:test"
import { compileGraph, describe, divisionMs, resolveParams, validateMix } from "./mixer.ts"
import type { Score } from "./types.ts"

const clip = { pattern: "p", at: 0, repeats: 1, transpose: 0 }
const base = (): Score => ({
  version: 1,
  bpm: 128,
  patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 36, velocity: 100 }] }],
  tracks: [
    { id: "kick", name: "Kick", clips: [clip] },
    { id: "bass", name: "Bass", clips: [clip], output: "music" },
    { id: "lead", name: "Lead", clips: [clip] },
    { id: "music", name: "Music", clips: [] },
  ],
  devices: [
    { id: "duck", type: "stock.compressor", params: { thresholdDbfs: -18, ratio: 4 }, key: { track: "kick", tap: "postInsert" } },
    { id: "echo", type: "stock.delay", params: { time: "1/8.", feedback: 0.28, mix: 1 } },
    { id: "glue", type: "stock.limiter", params: { ceilingDbtp: -1 } },
  ],
  chains: [
    { id: "bass-inserts", owner: "bass", order: ["duck"] },
    { id: "echo-inserts", owner: "echo-bus", order: ["echo"] },
    { id: "master-rack", owner: "master", order: ["glue"] },
  ],
  returns: [{ id: "echo-bus", output: "premaster" }],
  sends: [{ id: "lead-echo", from: "lead", to: "echo-bus", tap: "postFader", gainDb: -15 }],
  automation: [{ id: "throw", device: "echo", parameter: "mix", unit: "normalized", curve: "linear", points: [{ tick: 0, value: 1 }, { tick: 960, value: 0 }] }],
})
const node = (g: ReturnType<typeof compileGraph>, id: string) => g.nodes.find((n) => n.id === id)!
const edge = (g: ReturnType<typeof compileGraph>, via: string) => g.edges.find((e) => e.via === via)!

test("compiles the §7 graph with implicit premaster and master", () => {
  const g = compileGraph(base())
  expect(node(g, "premaster").kind).toBe("premaster")
  expect(node(g, "master").kind).toBe("master")
  expect(node(g, "kick").output).toBe("premaster")
  expect(node(g, "bass").output).toBe("music")
  // master rack comes from chain owner "master"; limiter lookahead = 4 ms
  expect(node(g, "master").inserts.map((d) => d.id)).toEqual(["glue"])
  expect(node(g, "master").latencyMs).toBe(4)
  // bass insert chain carries its sidechain key
  expect(node(g, "bass").inserts.map((d) => d.id)).toEqual(["duck"])
  expect(node(g, "bass").inserts[0].key).toEqual({ track: "kick", tap: "postInsert" })
  // automation lanes attach to their device instance
  expect(node(g, "echo-bus").inserts[0].automation.map((a) => a.id)).toEqual(["throw"])
  // edges
  expect(edge(g, "sidechain").from).toBe("kick")
  expect(edge(g, "sidechain").to).toBe("bass")
  expect(edge(g, "sidechain").tap).toBe("postInsert") // key tap is exposed
  expect(edge(g, "sidechain").alignmentMs).toBe(0)
  expect(edge(g, "send").gainDb).toBe(-15)
  expect(edge(g, "send").tap).toBe("postFader")
  expect(edge(g, "send").alignmentMs).toBe(0)
  // order: sources first, premaster before master, master last
  expect(g.order.indexOf("kick")).toBeLessThan(g.order.indexOf("bass"))
  expect(g.order.indexOf("lead")).toBeLessThan(g.order.indexOf("echo-bus"))
  expect(g.order.indexOf("premaster")).toBeLessThan(g.order.indexOf("master"))
  expect(g.order.at(-1)).toBe("master")
  // everything audible by default
  for (const n of g.nodes) expect(n.live).toBe(true)
  expect(edge(g, "send").active).toBe(true)
})

test("solo preserves needed buses and keys; mute silences output and taps", () => {
  let s = base()
  s.tracks.find((t) => t.id === "bass")!.solo = true
  let g = compileGraph(s)
  expect(node(g, "bass").live).toBe(true)
  expect(node(g, "music").live).toBe(true) // bus stays live for audition
  expect(node(g, "kick").live).toBe(false)
  expect(edge(g, "sidechain").active).toBe(true) // key preserved
  expect(edge(g, "send").active).toBe(false) // lead not soloed
  expect(node(g, "echo-bus").live).toBe(false)

  s = base()
  s.tracks.find((t) => t.id === "kick")!.mute = true
  g = compileGraph(s)
  expect(edge(g, "sidechain").active).toBe(false) // mute kills the key
  expect(g.edges.find((e) => e.from === "kick" && e.via === "output")!.active).toBe(false)

  s = base()
  s.tracks.find((t) => t.id === "lead")!.mute = true
  g = compileGraph(s)
  expect(edge(g, "send").active).toBe(false) // mute silences post-fader send
  expect(node(g, "echo-bus").live).toBe(false)
})

test("rejects routing cycles and dangling references", () => {
  const s = base()
  s.tracks.find((t) => t.id === "bass")!.output = "kick"
  s.tracks.find((t) => t.id === "kick")!.output = "bass"
  expect(() => compileGraph(s)).toThrow(/cycle/)
  const s2 = base()
  s2.tracks.find((t) => t.id === "bass")!.output = "ghost"
  expect(() => compileGraph(s2)).toThrow(/ghost/)
  const s3 = base()
  s3.devices!.push({ id: "orphan", type: "stock.compressor", params: {}, key: { track: "kick", tap: "postFader" } })
  expect(() => compileGraph(s3)).toThrow(/not in any chain/)
})

test("validateMix reports mix problems and passes a clean mix", () => {
  expect(validateMix(base())).toEqual([])
  const s = base()
  s.tracks.find((t) => t.id === "bass")!.output = "ghost"
  s.devices!.push({ id: "x", type: "stock.magic", params: {} })
  s.automation!.push({ id: "bad", device: "duck", parameter: "nope", unit: "normalized", curve: "linear", points: [] })
  const errs = validateMix(s)
  expect(errs.some((e) => e.includes("ghost"))).toBe(true)
  expect(errs.some((e) => e.includes("stock.magic"))).toBe(true)
  expect(errs.some((e) => e.includes("nope"))).toBe(true)
  const s2 = base()
  s2.devices = [{ id: "echo", type: "stock.delay", params: { time: "1/8.", feedback: 1.2 } }]
  s2.chains = []
  expect(validateMix(s2).some((e) => e.includes("feedback"))).toBe(true)
})

test("describe exposes stock rack contracts", () => {
  for (const id of ["stock.gain", "stock.eq", "stock.compressor", "stock.delay", "stock.reverb",
    "stock.saturation", "stock.limiter", "stock.synth", "stock.drum", "stock.sampler"])
    expect(describe(id)).toBeDefined()
  const c = describe("stock.compressor")!
  expect(c.sidechain).toBe(true)
  expect(c.params.find((p) => p.name === "thresholdDbfs")!.def).toBe(-18)
  expect(c.meters).toContain("gainReduction")
  expect(describe("stock.nope")).toBeUndefined()
})

test("divisionMs and tails match the §7 acceptance checks", () => {
  expect(divisionMs("1/8.", 128)).toBeCloseTo(351.5625, 6) // 16,875 frames at 48 kHz
  expect(divisionMs("1/4", 128)).toBeCloseTo(468.75, 6)
  expect(divisionMs("1/8t", 128)).toBeCloseTo(156.25, 6)
  expect(() => divisionMs("8th", 128)).toThrow()
  expect(() => divisionMs("1/0", 128)).toThrow()
  expect(() => divisionMs("1/8.", 0)).toThrow()
  const s = base()
  s.devices = [{ id: "rv", type: "stock.reverb", params: { decayS: 2, preDelayMs: 100 } }]
  s.chains = [{ id: "c", owner: "kick", order: ["rv"] }]
  s.returns = []
  s.sends = []
  s.automation = []
  const g = compileGraph(s)
  expect(node(g, "kick").tailMs).toBe(2100)
})

test("latency alignment delays faster paths merging at one output", () => {
  const s: Score = {
    version: 1, bpm: 128, patterns: [],
    tracks: [
      { id: "a", name: "A", clips: [clip] },
      { id: "b", name: "B", clips: [clip] },
    ],
    devices: [{ id: "lim", type: "stock.limiter", params: { lookaheadMs: 4 } }],
    chains: [{ id: "c", owner: "a", order: ["lim"] }],
  }
  const g = compileGraph(s)
  expect(node(g, "a").pathMs).toBe(4)
  expect(node(g, "b").pathMs).toBe(0)
  expect(node(g, "a").alignmentMs).toBe(0)
  expect(node(g, "b").alignmentMs).toBe(4)
  const outEdge = (id: string) => g.edges.find((e) => e.from === id && e.via === "output")!
  expect(outEdge("a").alignmentMs).toBe(0)
  expect(outEdge("b").alignmentMs).toBe(4)
})

test("resolveParams populates typed defaults and keeps valid values", () => {
  const ids = ["stock.gain", "stock.eq", "stock.compressor", "stock.delay", "stock.reverb",
    "stock.saturation", "stock.limiter", "stock.synth", "stock.drum", "stock.sampler"]
  for (const id of ids) {
    const r = resolveParams(id, {})
    const spec = describe(id)!
    expect(Object.keys(r).sort()).toEqual(spec.params.map((p) => p.name).sort())
    for (const p of spec.params) {
      const v = r[p.name]
      if (p.unit === "bool") expect(typeof v).toBe("boolean")
      else if (p.auto === "step" && p.unit !== "bool") expect(typeof v).toBe("string")
      else expect(typeof v).toBe("number")
    }
  }
  // Delay time: ms number or division string; invalid falls back to the default.
  expect(resolveParams("stock.delay", {})).toEqual(
    { time: 250, feedback: 0.3, pingPong: false, hpHz: 20, lpHz: 20000, mix: 1 })
  expect(resolveParams("stock.delay", { time: "1/8.", feedback: 0.5 }).time).toBe("1/8.")
  expect(resolveParams("stock.delay", { time: 300 }).time).toBe(300)
  expect(resolveParams("stock.delay", { time: "8th" }).time).toBe(250)
  // Invalid values fall back per param; valid ones survive.
  expect(resolveParams("stock.compressor", { ratio: 99, thresholdDbfs: -30 })).toEqual(
    { thresholdDbfs: -30, ratio: 4, kneeDb: 0, attackMs: 10, releaseMs: 120, makeupDb: 0,
      detectorHpHz: 0, mix: 1 })
  expect(resolveParams("stock.gain", { mono: 1, invertL: true })).toEqual(
    { trimDb: 0, width: 1, mono: false, invertL: true, invertR: false })
  expect(resolveParams("stock.gain", { trimDb: Number.NaN }).trimDb).toBe(0)
  // Choices resolve to their names; unknown keys pass through.
  expect(resolveParams("stock.reverb", {}).algorithm).toBe("room")
  expect(resolveParams("stock.saturation", { mode: "hard" }).mode).toBe("hard")
  expect(resolveParams("stock.gain", { trimDb: 3, extra: 7 }).extra).toBe(7)
  expect(() => resolveParams("stock.nope", {})).toThrow(/unknown device type/)
})

test("validateMix rejects reserved, duplicate, non-finite and mis-typed inputs", () => {
  let s = base()
  s.tracks.push({ id: "master", name: "M", clips: [] })
  s.tracks.push({ id: "echo-bus", name: "X", clips: [] })
  let errs = validateMix(s)
  expect(errs.some((e) => e.includes("reserved"))).toBe(true)
  expect(errs.some((e) => e.includes("duplicate node id"))).toBe(true)

  s = base()
  s.bpm = 0
  expect(validateMix(s).some((e) => e.includes("bpm"))).toBe(true)

  s = base()
  s.devices!.push({ id: "g", type: "stock.gain", params: { trimDb: Number.NaN, mono: 1 } })
  errs = validateMix(s)
  expect(errs.some((e) => e.includes("trimDb"))).toBe(true)
  expect(errs.some((e) => e.includes("mono"))).toBe(true)

  s = base()
  s.devices!.push({ id: "sat", type: "stock.saturation", params: { mode: 0 } })
  expect(validateMix(s).some((e) => e.includes("mode"))).toBe(true)

  s = base()
  s.devices!.push(
    { id: "a1", type: "stock.compressor", params: {} },
    { id: "a2", type: "stock.compressor", params: {} },
  )
  s.chains!.push({ id: "c2", owner: "kick", order: ["a1"] })
  s.chains!.push({ id: "c3", owner: "lead", order: ["a2", "a1"] })
  expect(validateMix(s).some((e) => e.includes("a1") && e.includes("chains"))).toBe(true)

  s = base()
  ;(s.sends![0] as { tap: string }).tap = "pre-insert"
  expect(validateMix(s).some((e) => e.includes("tap"))).toBe(true)

  s = base()
  s.tracks.find((t) => t.id === "bass")!.pan = 2
  expect(validateMix(s).some((e) => e.includes("pan"))).toBe(true)

  s = base()
  s.automation![0].points[0].value = Number.NaN
  expect(validateMix(s).some((e) => e.includes("non-finite"))).toBe(true)

  // Clean boundary values pass.
  s = base()
  s.devices!.push({ id: "lim2", type: "stock.limiter", params: { lookaheadMs: 0, releaseMs: 1000 } })
  s.chains!.push({ id: "c4", owner: "music", order: ["lim2"] })
  expect(validateMix(s)).toEqual([])
})

test("sidechain follows key signal, not audibility; an empty key carries nothing", () => {
  const s = base()
  s.tracks.find((t) => t.id === "bass")!.solo = true
  const g = compileGraph(s)
  const kick = node(g, "kick")
  expect(kick.silent).toBe(true)
  expect(kick.live).toBe(false)
  expect(edge(g, "sidechain").active).toBe(true) // detector still hears the key
  expect(g.edges.find((e) => e.from === "kick" && e.via === "output")!.active).toBe(false)

  const s2 = base()
  s2.tracks.find((t) => t.id === "kick")!.clips = []
  const g2 = compileGraph(s2)
  expect(edge(g2, "sidechain").active).toBe(false) // no signal, nothing to detect
})

test("edges carry alignmentMs; sends align with the slower source", () => {
  const s: Score = {
    version: 1, bpm: 128, patterns: [],
    tracks: [
      { id: "a", name: "A", clips: [clip] },
      { id: "b", name: "B", clips: [clip] },
    ],
    devices: [{ id: "lim", type: "stock.limiter", params: { lookaheadMs: 4 } }],
    chains: [{ id: "c", owner: "a", order: ["lim"] }],
    returns: [{ id: "bus", output: "premaster" }],
    sends: [
      { id: "s1", from: "a", to: "bus", tap: "postFader", gainDb: -6 },
      { id: "s2", from: "b", to: "bus", tap: "postFader", gainDb: -6 },
    ],
  }
  const g = compileGraph(s)
  const e = (from: string, to: string, via: string) =>
    g.edges.find((x) => x.from === from && x.to === to && x.via === via)!
  expect(e("a", "bus", "send").alignmentMs).toBe(0)
  expect(e("b", "bus", "send").alignmentMs).toBe(4)
  expect(e("b", "premaster", "output").alignmentMs).toBe(4)
  expect(e("a", "premaster", "output").alignmentMs).toBe(0)
  expect(node(g, "bus").pathMs).toBe(4)
  expect(e("bus", "premaster", "output").alignmentMs).toBe(0)
  expect(validateMix(s)).toEqual([])
})

test("sidechain edge aligns the key to the owner's main input and exposes its tap", () => {
  const s: Score = {
    version: 1, bpm: 128, patterns: [],
    tracks: [
      { id: "key", name: "K", clips: [clip] },
      { id: "feed", name: "F", clips: [clip] },
      { id: "owner", name: "O", clips: [clip] },
    ],
    devices: [
      { id: "comp", type: "stock.compressor", params: {}, key: { track: "key", tap: "postInsert" } },
      { id: "lim", type: "stock.limiter", params: { lookaheadMs: 4 } },
    ],
    chains: [
      { id: "ck", owner: "feed", order: ["lim"] },
      { id: "co", owner: "owner", order: ["comp"] },
    ],
    sends: [{ id: "sd", from: "feed", to: "owner", tap: "postFader", gainDb: 0 }],
  }
  const g = compileGraph(s)
  const sc = edge(g, "sidechain")
  expect(sc.tap).toBe("postInsert")
  expect(sc.device).toBe("comp")
  expect(sc.alignmentMs).toBe(4) // key delayed to meet feed's slower arrival
  expect(sc.active).toBe(true)
  expect(node(g, "owner").pathMs).toBe(4)
  expect(validateMix(s)).toEqual([])
})
test("new stock devices and expanded params describe and resolve", () => {
  for (const id of ["stock.gate", "stock.chorus", "stock.tape", "stock.bitcrusher"]) {
    expect(describe(id)).toBeDefined()
    const r = resolveParams(id, {})
    const spec = describe(id)!
    expect(Object.keys(r).sort()).toEqual(spec.params.map((p) => p.name).sort())
  }
  expect(describe("stock.gate")!.sidechain).toBe(true)
  expect(describe("stock.drum")!.params.find((p) => p.name === "bodyDecayMs")!.def).toBe(80)
  expect(describe("stock.drum")!.params.find((p) => p.name === "pitchHz")!.max).toBe(12000)
  expect(describe("stock.drum")!.params.find((p) => p.name === "mode")!.unit).toBe("kick|snare|clap|hat|tom")
  expect(describe("stock.sampler")!.params.find((p) => p.name === "rootPitch")!.def).toBe(60)
  expect(describe("stock.synth")!.params.find((p) => p.name === "unisonVoices")!.def).toBe(1)
  expect(resolveParams("stock.synth", { lfoRate: "1/8" }).lfoRate).toBe("1/8")
  expect(resolveParams("stock.synth", { lfoRate: "8th" }).lfoRate).toBe(5)
  expect(validateMix(base())).toEqual([])
  const s = base()
  s.devices!.push({ id: "gate", type: "stock.gate", params: { thresholdDbfs: -30, rangeDb: -40 }, key: { track: "kick", tap: "postInsert" } })
  s.chains!.push({ id: "gate-chain", owner: "lead", order: ["gate"] })
  s.automation!.push({ id: "gate-hold", device: "gate", parameter: "holdMs", unit: "ms", curve: "linear", points: [{ tick: 0, value: 50 }] })
  expect(validateMix(s)).toEqual([])
})

test("automation validates linear/exp/log/scurve/hold curves", () => {
  for (const curve of ["linear", "exp", "log", "scurve", "hold", "step"]) {
    const s = base()
    ;(s.automation![0] as { curve: string }).curve = curve
    expect(validateMix(s)).toEqual([])
  }
  const bad = base()
  ;(bad.automation![0] as { curve: string }).curve = "bogus"
  expect(validateMix(bad).some((e) => e.includes("bad curve"))).toBe(true)
  // Step params still require the step curve.
  const step = base()
  step.devices!.push({ id: "g", type: "stock.gain", params: {} })
  step.chains!.push({ id: "c-g", owner: "lead", order: ["g"] })
  step.automation!.push({ id: "a-mono", device: "g", parameter: "mono", unit: "bool", curve: "linear", points: [{ tick: 0, value: 1 }] })
  expect(validateMix(step).some((e) => e.includes("requires step curve"))).toBe(true)
  ;(step.automation!.at(-1) as { curve: string }).curve = "step"
  expect(validateMix(step)).toEqual([])
})
