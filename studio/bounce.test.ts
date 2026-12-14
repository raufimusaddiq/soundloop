// studio/bounce.test.ts — pure timeline/plan metadata only. bounce() and the
// renderer are never invoked here; no audio, no files.
import { expect, test } from "bun:test"
import { BLOCK_FRAMES, bounce, bouncePlan, defaultInstrument, noteFrames } from "./bounce.ts"
import type { Score } from "./types.ts"

const clip = (pattern: string, at = 0, repeats = 1) => ({ pattern, at, repeats, transpose: 0 })

const base = (): Score => ({
  version: 1,
  bpm: 128,
  patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 36, velocity: 100 }] }],
  tracks: [
    { id: "kick", name: "Kick", clips: [clip("p", 0, 2)] },
    { id: "bass", name: "Bass", clips: [clip("p", 0, 2)] },
  ],
})

test("plan defaults to a full render from frame 0 with tail padding", () => {
  const plan = bouncePlan(base())
  expect(plan.sampleRate).toBe(48000)
  expect(plan.bpm).toBe(128)
  expect(plan.fromFrame).toBe(0)
  expect(plan.scoreEndFrame).toBe(28125) // last note ends at tick 1200 → 28125 frames @128/48k
  expect(plan.tailFrames).toBe(14400) // implicit synth release tail: 300 ms @48 kHz
  expect(plan.latencyFrames).toBe(0)
  expect(plan.untilFrame).toBe(42525) // 28125 + 14400 + 0
  expect(plan.frames).toBe(42525)
  expect(plan.blockFrames).toBe(BLOCK_FRAMES)
  expect(plan.blockCount).toBe(Math.ceil(42525 / BLOCK_FRAMES))
  expect(plan.historyBlocks).toBe(0)
  expect(plan.tap).toBe("master")
})

test("fromFrame/untilFrame slice the output but keep the history render", () => {
  const plan = bouncePlan(base(), { fromFrame: 5625, untilFrame: 11250 })
  expect(plan.fromFrame).toBe(5625)
  expect(plan.untilFrame).toBe(11250)
  expect(plan.frames).toBe(5625)
  expect(plan.blockCount).toBe(Math.ceil(11250 / BLOCK_FRAMES))
  expect(plan.historyBlocks).toBe(Math.floor(5625 / BLOCK_FRAMES))
})

test("note tracks default to drum on kick and synth otherwise", () => {
  const plan = bouncePlan(base())
  const kick = plan.tracks.find((t) => t.id === "kick")!
  const bass = plan.tracks.find((t) => t.id === "bass")!
  expect(kick.instrument).toBe("stock.drum")
  expect(bass.instrument).toBe("stock.synth")
  expect(kick.noteCount).toBe(2) // two repeats of one note
  expect(defaultInstrument("kick")).toBe("stock.drum")
  expect(defaultInstrument("KICKS")).toBe("stock.drum")
  expect(defaultInstrument("bass")).toBe("stock.synth")
  // The name never selects: id "perc" named "Kick Drum" stays synth.
  const s = base()
  s.tracks.push({ id: "perc", name: "Kick Drum", clips: [clip("p", 0, 2)] })
  const named = bouncePlan(s)
  expect(named.tracks.find((t) => t.id === "perc")!.instrument).toBe("stock.synth")
})

test("a chain instrument wins over the default", () => {
  const s = base()
  s.devices = [{ id: "pad", type: "stock.sampler", params: {} }]
  s.chains = [{ id: "c", owner: "bass", order: ["pad"] }]
  const plan = bouncePlan(s)
  expect(plan.tracks.find((t) => t.id === "bass")!.instrument).toBe("stock.sampler")
})

test("tracks without notes get no instrument", () => {
  const s = base()
  s.tracks.push({ id: "verb", name: "Verb", clips: [] })
  const plan = bouncePlan(s)
  const verb = plan.tracks.find((t) => t.id === "verb")!
  expect(verb.instrument).toBeNull()
  expect(verb.noteCount).toBe(0)
})

test("note frames convert start and end separately", () => {
  expect(noteFrames({ at: 0, duration: 240 }, 128, 48000)).toEqual({ startFrame: 0, durationFrames: 5625 })
  expect(noteFrames({ at: 30720, duration: 240 }, 128, 48000).startFrame).toBe(720000) // bar 9
})

test("plan rejects bad options", () => {
  expect(() => bouncePlan(base(), { sampleRate: 0 })).toThrow()
  expect(() => bouncePlan(base(), { sampleRate: 48000.5 })).toThrow()
  expect(() => bouncePlan(base(), { fromFrame: -1 })).toThrow()
  expect(() => bouncePlan(base(), { fromFrame: 100, untilFrame: 50 })).toThrow()
  expect(() => bouncePlan(base(), { untilFrame: 600 * 48000 + 1 })).toThrow()
  expect(() => bouncePlan(base(), { sampleRate: 384000, untilFrame: 200 * 384000 })).toThrow(/budget/)
  expect(() => bouncePlan(base(), { tap: "nope" })).toThrow(/nope/)
})

test("validateMix errors fail the plan", () => {
  const s = base()
  s.returns = [{ id: "kick", output: "master" }] // track/return id collision
  expect(() => bouncePlan(s)).toThrow(/duplicate node id/)
})

test("inherited stock names are not device types", () => {
  const s = base()
  s.devices = [{ id: "d", type: "toString", params: {} }]
  expect(() => bouncePlan(s)).toThrow(/unknown type/)
})

test("fractional automation ticks fail the plan", () => {
  const s = base()
  s.devices = [{ id: "g", type: "stock.gain", params: {} }]
  s.chains = [{ id: "c", owner: "kick", order: ["g"] }]
  s.automation = [{ id: "a", device: "g", parameter: "trimDb", unit: "dB", curve: "linear", points: [{ tick: 0.5, value: 3 }] }]
  expect(() => bouncePlan(s)).toThrow(/tick/)
})

test("plan exposes mute and solo state per track", () => {
  const s = base()
  s.tracks[0].mute = true
  s.tracks[1].solo = true
  const plan = bouncePlan(s)
  expect(plan.tracks.find((t) => t.id === "kick")!.silent).toBe(true)
  expect(plan.tracks.find((t) => t.id === "kick")!.live).toBe(false)
  expect(plan.tracks.find((t) => t.id === "bass")!.silent).toBe(false)
  expect(plan.tracks.find((t) => t.id === "bass")!.live).toBe(true)
})

test("mute kills the sidechain key; solo keeps it", () => {
  const s = base()
  s.devices = [{ id: "duck", type: "stock.compressor", params: {}, key: { track: "kick", tap: "postInsert" } }]
  s.chains = [{ id: "c", owner: "bass", order: ["duck"] }]
  const plan = bouncePlan(s)
  expect(plan.edges.find((e) => e.via === "sidechain")!.active).toBe(true)
  s.tracks[0].mute = true // kick muted: the key carries nothing
  expect(bouncePlan(s).edges.find((e) => e.via === "sidechain")!.active).toBe(false)
  s.tracks[0].mute = false
  s.tracks[1].solo = true // kick soloed out: the detector is still fed
  const plan3 = bouncePlan(s)
  expect(plan3.edges.find((e) => e.via === "sidechain")!.active).toBe(true)
  expect(plan3.tracks.find((t) => t.id === "kick")!.silent).toBe(true)
  expect(plan3.tracks.find((t) => t.id === "kick")!.live).toBe(false)
})

test("edge alignment is reported in frames", () => {
  const s = base()
  s.devices = [{ id: "lim", type: "stock.limiter", params: { lookaheadMs: 4 } }]
  s.chains = [{ id: "c", owner: "kick", order: ["lim"] }]
  const plan = bouncePlan(s)
  // kick carries 4 ms of lookahead; the faster bass path is delayed 4 ms = 192 frames @48k
  expect(plan.edges.find((e) => e.from === "kick" && e.via === "output")!.alignmentFrames).toBe(0)
  expect(plan.edges.find((e) => e.from === "bass" && e.via === "output")!.alignmentFrames).toBe(192)
  // Internal flush does not change the length of delivered stems.
  expect(plan.latencyFrames).toBe(192)
  expect(plan.untilFrame).toBe(plan.scoreEndFrame + plan.tailFrames)
  expect(plan.blockCount).toBe(Math.ceil((plan.untilFrame + 192) / BLOCK_FRAMES))
})

test("default end pads serial path tails", () => {
  const s = base()
  s.devices = [{ id: "rv", type: "stock.reverb", params: { decayS: 1 } }]
  s.chains = [{ id: "c", owner: "master", order: ["rv"] }]
  const plan = bouncePlan(s)
  // Serial: the bass synth release (300 ms) feeds the master reverb (20 ms pre-delay + 1 s decay).
  expect(plan.tailFrames).toBe(63360) // (300 + 1020) ms @48 kHz
  expect(plan.untilFrame).toBe(plan.scoreEndFrame + 63360)
})

test("implicit drum tails pad the default end", () => {
  const s: Score = {
    version: 1,
    bpm: 128,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 36, velocity: 100 }] }],
    tracks: [{ id: "kick", name: "Kick", clips: [clip("p", 0, 2)] }],
  }
  const plan = bouncePlan(s)
  expect(plan.tailFrames).toBe(11520) // three 80 ms drum decay constants
  expect(plan.untilFrame).toBe(plan.scoreEndFrame + 11520)
})

test("a track's own clips align with latent incoming sends instead of shifting its tap", async () => {
  const make = (look: number): Score => ({
    version: 1, bpm: 120,
    patterns: [
      { id: "pa", length: 960, notes: [{ id: "n", at: 0, duration: 4, pitch: 69, velocity: 100 }] },
      { id: "pb", length: 960, notes: [{ id: "m", at: 0, duration: 4, pitch: 57, velocity: 100 }] },
    ],
    tracks: [
      { id: "A", name: "A", clips: [clip("pa")] },
      { id: "B", name: "B", clips: [clip("pb")] },
    ],
    devices: [{ id: "lim", type: "stock.limiter", params: { lookaheadMs: look, ceilingDbtp: 0, releaseMs: 50 } }],
    chains: [{ id: "c", owner: "A", order: ["lim"] }],
    sends: [{ id: "s", from: "A", to: "B", tap: "postFader", gainDb: -6 }],
    returns: [],
  })
  const s0 = make(0); const s4 = make(4)
  const p0 = bouncePlan(s0, { tap: "B", untilFrame: 400 })
  const p4 = bouncePlan(s4, { tap: "B", untilFrame: 400 })
  expect(p0.latencyFrames).toBe(0)
  expect(p4.latencyFrames).toBe(192)
  const [l0] = await bounce(s0, { tap: "B", untilFrame: 400 })
  const [l4] = await bounce(s4, { tap: "B", untilFrame: 400 })
  expect(l0.findIndex((x) => Math.abs(x) > 1e-7)).toBe(l4.findIndex((x) => Math.abs(x) > 1e-7))
  for (let i = 0; i < l0.length; i++) expect(l4[i]).toBeCloseTo(l0[i]!, 6)
})

test("bounce automation resolves 16-frame sub-blocks and all curve shapes deterministically", async () => {
  const db = (d: number): number => 10 ** (d / 20)
  const sample = new Float32Array(400).fill(1)
  const render = async (curve: string): Promise<Float32Array> => {
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 127 }] }],
      tracks: [{ id: "t", name: "T", clips: [clip("p")] }],
      devices: [
        { id: "s", type: "stock.sampler", params: { attackMs: 0, releaseMs: 0 } },
        { id: "g", type: "stock.gain", params: {} },
      ],
      chains: [{ id: "c", owner: "t", order: ["s", "g"] }],
      automation: [{
        id: "a", device: "g", parameter: "trimDb", unit: "dB",
        curve: curve as unknown as "linear",
        points: [{ tick: 0, value: -24 }, { tick: 4, value: 0 }],
      }],
    }
    const [l] = await bounce(score, { untilFrame: 112, samples: new Map([["t", [sample, sample]]]) })
    return l
  }
  const linear = await render("linear")
  expect(linear[0]).toBeCloseTo(db(-24), 5)
  expect(linear[15]).toBeCloseTo(linear[0]!, 6)
  expect(linear[16]).toBeCloseTo(db(-24 + 24 * 16 / 100), 4)
  expect(linear[32]).toBeCloseTo(db(-24 + 24 * 32 / 100), 4)
  expect(linear[96]).toBeCloseTo(db(-24 + 24 * 96 / 100), 4)
  const hold = await render("hold")
  for (const i of [0, 16, 48, 95]) expect(hold[i]).toBeCloseTo(db(-24), 5)
  const exp = await render("exp")
  const log = await render("log")
  const scurve = await render("scurve")
  const t = 0.32
  const expU = (Math.exp(4 * t) - 1) / (Math.exp(4) - 1)
  const logU = Math.log1p(15 * t) / Math.log(16)
  const scU = t * t * (3 - 2 * t)
  expect(exp[32]).toBeCloseTo(db(-24 + 24 * expU), 3)
  expect(log[32]).toBeCloseTo(db(-24 + 24 * logU), 3)
  expect(scurve[32]).toBeCloseTo(db(-24 + 24 * scU), 3)
  const again = await render("linear")
  expect(Array.from(again)).toEqual(Array.from(linear))
})
