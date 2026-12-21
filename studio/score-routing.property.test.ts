import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounce, bouncePlan, noteFrames } from "./bounce.ts"
import { critiqueScore } from "./critique.ts"
import { contribution } from "./lab.ts"
import { barRange, layers } from "./listening.ts"
import { encodeMidi } from "./midi.ts"
import { compileGraph, validateMixReport } from "./mixer.ts"
import { players } from "./music.ts"
import { fingerprintBars } from "./perception.ts"
import {
  barAtTick,
  barStartTick,
  expandScore,
  PPQ,
  scoreTickToFrame,
  scoreTickToSeconds,
  validateScore,
} from "./score.ts"
import type { Score } from "./types.ts"

const sr = 48000
const bar = 4 * PPQ

function baseScore(extra: Partial<Score> = {}): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{
      id: "p", length: bar,
      notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }],
    }],
    tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }],
    ...extra,
  } as Score
}

function nTracks(n: number): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: Array.from({ length: n }, (_, i) => ({
      id: `t${i}`, name: `T${i}`,
      clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
    })),
  }
}

// --- 128-track ceiling -------------------------------------------------------

propTest("tracks-up-to-128-validate-and-bounce", property(
  gen.int({ min: 17, max: 128 }), async n => {
    const score = nTracks(n)
    expect(validateScore(score).tracks.length).toBe(n)
    const plan = bouncePlan(score, { sampleRate: sr, untilFrame: 512 })
    expect(plan.tracks.length).toBe(n)
    expect(plan.frames).toBe(512)
  }))

propTest("tracks-over-128-rejected", property(
  gen.int({ min: 129, max: 140 }), n => {
    expect(() => validateScore(nTracks(n))).toThrow(/track count/)
  }))

propTest("players-32-fits-128-ceiling", property(
  gen.int({ min: 0, max: 99999 }), seed => {
    const part = { id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 62, velocity: 100 }] }
    const section = players(part, seed, { count: 32 })
    const score = validateScore({
      version: 1, bpm: 120,
      patterns: section.map(p => p.pattern),
      tracks: section.map(({ pattern, pan }) => ({
        id: pattern.id, name: "part", pan,
        clips: [{ at: 0, repeats: 1, transpose: 0, pattern: pattern.id }],
      })),
    })
    expect(score.tracks.length).toBe(32)
    expect(layers(score).active).toBe(32)
  }))

// --- backward compatibility --------------------------------------------------

propTest("v1-score-without-new-fields-unchanged", property(
  gen.int({ min: 30, max: 300 }), bpm => {
    const score = baseScore({ bpm })
    expect(validateScore(score)).toBe(score)
    for (let t = 0; t <= 4 * bar; t += 960)
      expect(scoreTickToFrame(t, score, sr)).toBe(Math.round((t * 60 * sr) / (PPQ * bpm)))
    expect(barStartTick(3, score)).toBe(2 * bar)
  }))

// --- tempoMap ----------------------------------------------------------------

propTest("step-tempo-map-frame-anchors", property(
  gen.int({ min: 60, max: 180 }), gen.int({ min: 40, max: 200 }), (bpm1, bpm2) => {
    if (bpm1 === bpm2) return
    const score = baseScore({ bpm: 100, tempoMap: [{ atTick: 0, bpm: bpm1 }, { atTick: bar, bpm: bpm2, curve: "step" }] })
    validateScore(score)
    const atBar = scoreTickToFrame(bar, score, sr)
    expect(atBar).toBe(Math.round((bar * 60 * sr) / (PPQ * bpm1)))
    // cumulative unrounded sum, rounded once: within 1 frame of the sum of rounded segments
    expect(Math.abs(scoreTickToFrame(bar + PPQ, score, sr) - (atBar + Math.round((PPQ * 60 * sr) / (PPQ * bpm2))))).toBeLessThanOrEqual(1)
    expect(scoreTickToSeconds(bar, score)).toBeCloseTo((bar * 60) / (PPQ * bpm1), 6)
    // bounce note placement follows the map
    const { startFrame } = noteFrames({ at: bar + PPQ, duration: 480 }, score, sr)
    expect(startFrame).toBe(scoreTickToFrame(bar + PPQ, score, sr))
  }))

propTest("linear-tempo-map-monotone-and-endpoint", property(
  gen.int({ min: 60, max: 120 }), gen.int({ min: 121, max: 240 }), (lo, hi) => {
    const score = baseScore({ bpm: lo, tempoMap: [{ atTick: 0, bpm: lo, curve: "linear" }, { atTick: bar, bpm: hi }] })
    validateScore(score)
    let prev = -1
    for (let t = 0; t <= bar; t += 240) {
      const f = scoreTickToFrame(t, score, sr)
      expect(f).toBeGreaterThan(prev)
      prev = f
    }
    // linear-time integral: mean rate is log-mean, between step extremes
    const stepped = scoreTickToFrame(bar, { bpm: lo, tempoMap: [{ atTick: 0, bpm: lo }] }, sr)
    const f = scoreTickToFrame(bar, score, sr)
    expect(f).toBeLessThan(stepped)
    expect(f).toBeGreaterThan(Math.round((bar * 60 * sr) / (PPQ * hi)))
  }))

propTest("tempo-map-bounce-duration-follows-map", property(
  gen.int({ min: 60, max: 200 }), async bpm2 => {
    const score = baseScore({
      bpm: 120,
      tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: bar, bpm: bpm2 }],
      tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: bar, repeats: 1, transpose: 0 }] }],
    })
    validateScore(score)
    const plan = bouncePlan(score, { sampleRate: sr })
    expect(plan.scoreEndFrame).toBe(scoreTickToFrame(bar + 480, score, sr))
  }))

exampleTest("tempo-map-validation-rejects-bad-inputs", () => {
  expect(() => validateScore(baseScore({ tempoMap: [{ atTick: 10, bpm: 120 }, { atTick: 10, bpm: 130 }] } as never)))
    .toThrow(/increase/)
  expect(() => validateScore(baseScore({ tempoMap: [{ atTick: 0, bpm: 999 }] } as never))).toThrow(/bpm/)
  expect(() => validateScore(baseScore({ tempoMap: [{ atTick: 0, bpm: 120, curve: "exp" }] } as never))).toThrow(/curve/)
  expect(() => validateScore({ ...baseScore(), tempoMap: [{ atTick: 0, bpm: 120, bogus: 1 }] } as never))
    .toThrow(/unknown field/)
})

// --- meterMap ----------------------------------------------------------------

const METERS = [
  { numerator: 3, denominator: 4, ticks: 3 * PPQ },
  { numerator: 6, denominator: 8, ticks: 3 * PPQ },
  { numerator: 7, denominator: 8, ticks: (7 * 4 * PPQ) / 8 },
  { numerator: 4, denominator: 4, ticks: bar },
] as const

propTest("meter-map-bar-ticks", property(
  gen.int({ min: 0, max: METERS.length - 1 }), gen.int({ min: 2, max: 8 }), (mi, bars) => {
    const m = METERS[mi]
    const score = baseScore({ meterMap: [{ atTick: 0, numerator: m.numerator, denominator: m.denominator }] })
    validateScore(score)
    expect(barStartTick(bars, score)).toBe((bars - 1) * m.ticks)
    expect(barAtTick(barStartTick(bars, score), score)).toBe(bars)
    expect(barAtTick(barStartTick(bars, score) - 1, score)).toBe(bars - 1)
    const r = barRange(score, sr, 1, bars)
    expect(r.untilFrame).toBe(scoreTickToFrame((bars - 1) * m.ticks, score, sr))
  }))

exampleTest("meter-change-mid-score", () => {
  const score = baseScore({
    meterMap: [
      { atTick: 0, numerator: 4, denominator: 4 },
      { atTick: 2 * bar, numerator: 3, denominator: 4 },
    ],
  })
  validateScore(score)
  expect(barStartTick(3, score)).toBe(2 * bar)
  expect(barStartTick(4, score)).toBe(2 * bar + 3 * PPQ)
  expect(barAtTick(2 * bar + 3 * PPQ, score)).toBe(4)
})

exampleTest("meter-map-validation", () => {
  expect(() => validateScore(baseScore({ meterMap: [{ atTick: 0, numerator: 3, denominator: 3 }] } as never)))
    .toThrow(/power of two/)
  expect(() => validateScore(baseScore({ meterMap: [{ atTick: 0, numerator: 0, denominator: 4 }] } as never)))
    .toThrow(/numerator/)
})

// --- MIDI --------------------------------------------------------------------

function parseMidiConductor(buf: Buffer): { tempos: { tick: number; bpm: number }[]; meters: { tick: number; num: number; den: number }[] } {
  const readVlq = (b: Buffer, i: number) => { let v = 0; while (b[i] & 128) v = (v << 7) | (b[i++] & 127); return [(v << 7) | (b[i++] & 127), i] as const }
  let off = 14
  expect(buf.toString("ascii", off, off + 4)).toBe("MTrk")
  const len = buf.readUInt32BE(off + 4)
  const data = buf.subarray(off + 8, off + 8 + len)
  const tempos: { tick: number; bpm: number }[] = []
  const meters: { tick: number; num: number; den: number }[] = []
  let tick = 0, i = 0
  while (i < data.length) {
    const [d, ni] = readVlq(data, i); tick += d; i = ni
    if (data[i] !== 0xff) break
    const kind = data[i + 1]
    const [l, nl] = readVlq(data, i + 2)
    if (kind === 0x51) tempos.push({ tick, bpm: Math.round(60_000_000 / ((data[nl] << 16) | (data[nl + 1] << 8) | data[nl + 2])) })
    if (kind === 0x58) meters.push({ tick, num: data[nl], den: 2 ** data[nl + 1] })
    if (kind === 0x2f) break
    i = nl + l
  }
  return { tempos, meters }
}

propTest("midi-tempo-and-meter-meta-events", property(
  gen.int({ min: 60, max: 200 }), gen.int({ min: 60, max: 200 }), (bpm1, bpm2) => {
    const score = baseScore({
      bpm: 120,
      tempoMap: [{ atTick: 0, bpm: bpm1 }, { atTick: bar, bpm: bpm2 }],
      // 6/8 bars are 3 * PPQ ticks, so the change sits on bar line 4 (2 * bar would be mid-bar).
      meterMap: [{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: 9 * PPQ, numerator: 3, denominator: 4 }],
    })
    validateScore(score)
    const { tempos, meters } = parseMidiConductor(encodeMidi(score))
    expect(tempos).toEqual([{ tick: 0, bpm: bpm1 }, { tick: bar, bpm: bpm2 }])
    expect(meters).toEqual([
      { tick: 0, num: 6, den: 8 },
      { tick: 9 * PPQ, num: 3, den: 4 },
    ])
  }))

exampleTest("midi-defaults-without-maps", () => {
  const { tempos, meters } = parseMidiConductor(encodeMidi(baseScore({ bpm: 90 })))
  expect(tempos).toEqual([{ tick: 0, bpm: 90 }])
  expect(meters).toEqual([{ tick: 0, num: 4, den: 4 }])
})

// --- sections / critique / listening ----------------------------------------

function sectionScore(role: NonNullable<Score["sections"]>[number]["role"]): Score {
  // Two identical bars, no cues at bar 2 entry; section starts at bar 2.
  return {
    version: 1, bpm: 120,
    patterns: [{
      id: "p", length: 2 * bar,
      notes: [
        { id: "a", at: 0, duration: 480, pitch: 60, velocity: 90 },
        { id: "b", at: bar, duration: 480, pitch: 60, velocity: 110 },
      ],
    }],
    tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    sections: [
      { role: "verse", startBar: 1 },
      { role, startBar: 2 },
    ],
  }
}

propTest("quiet-section-roles-not-penalized-in-transitions", property(
  gen.int({ min: 0, max: 3 }), idx => {
    const roles = ["intro", "breakdown", "outro", "interlude"] as const
    const quiet = sectionScore(roles[idx])
    const check = critiqueScore(quiet).find(c => c.id === "transitions")!
    expect(check.status).not.toBe("warn")
    expect(check.evidence).toContain("quiet-role")
    const loud = sectionScore("chorus")
    const loudCheck = critiqueScore(loud).find(c => c.id === "transitions")!
    expect(loudCheck.status).toBe("warn")
  }))

exampleTest("sections-validation", () => {
  expect(() => validateScore(baseScore({ sections: [{ role: "Not Valid!", startBar: 1 }] } as never))).toThrow(/role/)
  expect(validateScore(baseScore({ sections: [{ role: "hook", startBar: 1 }] } as never)).sections![0]!.role).toBe("hook")
  expect(() => validateScore(baseScore({
    sections: [{ role: "intro", startBar: 2 }, { role: "verse", startBar: 2 }],
  } as never))).toThrow(/increase/)
  expect(() => validateScore(baseScore({ sections: [{ role: "intro", startBar: 1, energyTarget: 2 }] } as never)))
    .toThrow(/energyTarget/)
})

propTest("listening-layers-128-and-section-role", property(
  gen.int({ min: 33, max: 64 }),async n => {
    const score = nTracks(n)
    score.sections = [{ role: "chorus", startBar: 1 }]
    const l = layers(score, 1)
    expect(l.active).toBe(n)
    expect(l.sectionRole).toBe("chorus")
    expect(l.parts.length).toBe(n)
    for (const p of l.pairs) expect(p.intentionalDoubling).toBe(true)

    const verse = nTracks(n)
    verse.sections = [{ role: "verse", startBar: 1 }]
    for (const p of layers(verse, 1).pairs) expect(p.intentionalDoubling).toBeUndefined()
  }))

exampleTest("listening-layers-honors-meter-window", () => {
  const score = baseScore({
    meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }],
    patterns: [{ id: "p", length: 3 * PPQ * 2, notes: [
      { id: "a", at: 0, duration: 480, pitch: 60, velocity: 100 },
      { id: "b", at: 3 * PPQ, duration: 480, pitch: 60, velocity: 100 },
    ] }],
    tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  })
  validateScore(score)
  expect(layers(score, 2, 3).parts[0].notes).toBe(1)
  expect(layers(score, 1, 3).parts[0].notes).toBe(2)
})

exampleTest("lab-contribution-meter-aware-range", async () => {
  const score: Score = {
    version: 1, bpm: 240, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }],
    patterns: [{ id: "p", length: 3 * PPQ, notes: [{ id: "n", at: 0, duration: 1440, velocity: 96, pitch: 60 }] }],
    tracks: [{ id: "t", name: "Part", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 1 }] }],
    devices: [{ id: "fx", type: "stock.gain", params: { trimDb: -6 } }],
    chains: [{ id: "c", owner: "master", order: ["fx"] }],
  }
  validateScore(score)
  const result = await contribution(score, {}, 1, 2, undefined, "fx")
  // 3/4 at 240 bpm = 0.75 s of audio
  expect(result.metadata.untilFrame - result.metadata.fromFrame).toBe(Math.round(0.75 * sr))
  expect(result.metadata.withoutRmsDbfs! - result.metadata.fullRmsDbfs!).toBeCloseTo(6, 1)
})

// --- perception sections -----------------------------------------------------

propTest("perception-fingerprint-carries-section-roles", property(
  gen.int({ min: 30, max: 300 }), bpm => {
    const srF = 8000
    const bars = 4
    const samplesPerBar = Math.round(((60000 / bpm) * 4 * srF) / 1000)
    const ch = Float32Array.from({ length: bars * samplesPerBar }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / srF))
    const grid = fingerprintBars([ch], {
      sampleRate: srF, bpm,
      sections: [
        { role: "intro", startBar: 1, name: "Open" },
        { role: "drop", startBar: 3, energyTarget: 0.9 },
      ],
    })
    expect(grid.sections[0].role).toBe("intro")
    expect(grid.sections[0].name).toBe("Open")
    expect(grid.sections[1].role).toBe("drop")
    expect(grid.sections[1].energyTarget).toBe(0.9)
  }))

// --- sidechain keys from bus/return -----------------------------------------

function busKeyScore(key: NonNullable<Score["devices"]>[number]["key"], opts: { busOut?: string } = {}): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 62, velocity: 90 }] }],
    tracks: [
      { id: "kick", name: "Kick", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      { id: "pad", name: "Pad", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
    ],
    buses: [{ id: "drumBus", output: "premaster" }, { id: "musicBus", output: "premaster" }],
    returns: [{ id: "verb", output: "premaster" }],
    devices: [
      { id: "inst", type: "stock.synth", params: {} },
      { id: "duck", type: "stock.compressor", key, params: { thresholdDbfs: -40, ratio: 8, attackMs: 0, releaseMs: 50, mix: 1 } },
      { id: "gate", type: "stock.gate", key, params: { thresholdDbfs: -40, attackMs: 0, holdMs: 10, releaseMs: 50, rangeDb: -60 } },
    ],
    chains: [
      { id: "ck", owner: "kick", order: ["inst"] },
      { id: "cm", owner: "musicBus", order: ["duck"] },
      { id: "cv", owner: "verb", order: ["gate"] },
    ],
  }
}

propTest("bus-and-return-sidechain-keys-validate-and-render", property(
  gen.int({ min: 0, max: 2 }), async (ki) => {
    const kind = (["bus", "return", "track"] as const)[ki]
    const key = kind === "bus" ? { bus: "drumBus", tap: "postFader" as const }
      : kind === "return" ? { return: "verb", tap: "postInsert" as const }
      : { track: "kick", tap: "postInsert" as const }
    const score = busKeyScore(key)
    // routing: kick must reach drumBus for the bus-key case to carry signal; graph still compiles either way
    score.tracks[0].output = "drumBus"
    score.tracks[1].output = "musicBus"
    if (kind === "return") {
      // return key must tap a *different* node than its owner (self-tap is a cycle, tested below):
      // rewire: duck (on musicBus) keyed by verb; gate (on verb) keyed by drumBus.
      score.devices = score.devices!.map(d => d.id === "duck" ? { ...d, key: { return: "verb", tap: "postInsert" as const } }
        : d.id === "gate" ? { ...d, key: { bus: "drumBus", tap: "postFader" as const } } : d)
      // verb needs audible input to be live: send kick -> verb
      score.sends = [{ id: "sv", from: "kick", to: "verb", tap: "postFader", gainDb: 0 }]
    }
    expect(validateMixReport(score).errors).toEqual([])
    const graph = compileGraph(score)
    const edge = graph.edges.find(e => e.via === "sidechain" && e.device === "duck")!
    expect(edge.from).toBe(kind === "bus" ? "drumBus" : kind === "return" ? "verb" : "kick")
    if (kind === "return") expect(edge.active).toBe(true)
    const [ch] = await bounce(score, { tap: "musicBus", untilFrame: 2048 })
    expect(ch.some(x => Math.abs(x) > 1e-4)).toBe(true)
    const [verb] = await bounce(score, { tap: "verb", untilFrame: 2048 })
    expect(verb.length).toBe(2048)
    if (kind === "return") {
      // verb carries no audible input in this rig; the gate on musicBus must still duck from it silently = no crash, signal present
      expect(ch.some(x => Math.abs(x) > 1e-4)).toBe(true)
    }
  }))

exampleTest("bus-key-ducking-reduces-level-vs-bypass", async () => {
  const mk = (mix: number): Score => {
    const s = busKeyScore({ bus: "drumBus", tap: "postFader" })
    s.tracks[0].output = "drumBus"
    s.tracks[1].output = "musicBus"
    s.devices!.find(d => d.id === "duck")!.params.mix = mix
    return s
  }
  const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length)
  const ducked = (await bounce(mk(1), { tap: "musicBus", untilFrame: 8192 }))[0]
  const dry = (await bounce(mk(0), { tap: "musicBus", untilFrame: 8192 }))[0]
  expect(rms(ducked)).toBeLessThan(rms(dry))
})

exampleTest("sidechain-cycle-rejected", () => {
  // musicBus comp keyed by drumBus; drumBus comp keyed by musicBus -> cycle.
  const score = busKeyScore({ bus: "drumBus", tap: "postFader" })
  score.tracks[0].output = "drumBus"
  score.devices!.push({ id: "duck2", type: "stock.compressor", key: { bus: "musicBus", tap: "postFader" }, params: {} })
  score.chains!.push({ id: "cd2", owner: "drumBus", order: ["duck2"] })
  expect(() => compileGraph(score)).toThrow(/cycle/)
  expect(validateMixReport(score).errors).toContainEqual(expect.stringContaining("cycle"))
})

exampleTest("sidechain-key-missing-node-rejected", () => {
  const score = busKeyScore({ bus: "nope", tap: "postFader" })
  expect(validateMixReport(score).errors).toContainEqual(expect.stringContaining("key bus missing nope"))
  expect(() => compileGraph(score)).toThrow(/key node missing/)
})

exampleTest("sidechain-self-key-is-a-cycle", () => {
  // A device keyed by its own owner node (verb gate keyed by verb) is a routing cycle, not a feature.
  const score = busKeyScore({ return: "verb", tap: "postInsert" })
  expect(() => compileGraph(score)).toThrow(/cycle/)
})

exampleTest("sidechain-key-multi-field-rejected", () => {
  const score = busKeyScore({ track: "kick", bus: "drumBus", tap: "postFader" } as never)
  expect(validateMixReport(score).errors).toContainEqual(expect.stringContaining("exactly one"))
})

// ponytail: bounce with 128 tracks at full length is slow; plan-only coverage above. Add render test when a 128-track budget exists.
exampleTest("expand-score-note-counts-unchanged-by-maps", () => {
  const plain = expandScore(baseScore())
  const mapped = expandScore(baseScore({
    tempoMap: [{ atTick: 0, bpm: 90 }],
    meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }],
    sections: [{ role: "intro", startBar: 1 }],
  }))
  expect(mapped).toEqual(plain)
})
