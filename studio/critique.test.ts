import { expect, test } from "bun:test"
import { critiqueScore, type CritiqueCheck, type DefaultsLookup } from "./critique.ts"
import { getPatch } from "./dsp/patches.ts"
import type { Note, Score } from "./types.ts"

const BAR = 3840
const note = (id: string, at: number, pitch: number, velocity: number, duration = 180): Note =>
  ({ id, at, pitch, velocity, duration })
const clip = (pattern: string, at: number, repeats: number) => ({ pattern, at, repeats, transpose: 0 })
const chord = (id: string, pitches: number[], velocity = 100): Note[] =>
  pitches.map((pitch, i) => ({ id: `${id}${i}`, at: 0, pitch, velocity, duration: 960 }))

// Stock defaults matching mixer.ts schema defaults (for the signature check).
const STOCK_DEFAULTS: Record<string, Record<string, unknown>> = {
  "stock.drum": { pitchHz: 60, pitchDecayMs: 40, noise: 0.3, noiseDecayMs: 80 },
  "stock.eq": { hpHz: 20, lpHz: 20000, bellGainDb: 0, bellHz: 1000, bellQ: 1 },
  "stock.synth": { waveform: "sine", cutoffHz: 4000, resonance: 0.2, attackS: 0.01, decayS: 0.1, sustain: 0.7, releaseS: 0.3, glideMs: 0 },
  "stock.compressor": { thresholdDbfs: -18, ratio: 4, kneeDb: 0, attackMs: 10, releaseMs: 120, makeupDb: 0, detectorHpHz: 0, mix: 1 },
  "stock.delay": { time: 250, feedback: 0.3, pingPong: false, hpHz: 20, lpHz: 20000, mix: 1 },
}
const lookup: DefaultsLookup = (type) => STOCK_DEFAULTS[type]

// drop.js-like 16-bar fixture: 8 bars build, 8 bars drop, F-minor progression.
function dropFixture(): Score {
  const chords = [
    { id: "Fm7", length: BAR, notes: chord("fm", [65, 68, 72, 75]) },
    { id: "Dbmaj7", length: BAR, notes: chord("db", [61, 65, 68, 72]) },
    { id: "Ab", length: BAR, notes: chord("ab", [68, 72, 75]) },
    { id: "Eb", length: BAR, notes: chord("eb", [63, 67, 70]) },
  ]
  const positions = [0, 960, 1920, 2880]
  return {
    version: 1, bpm: 128,
    patterns: [
      { id: "pulse", length: BAR, notes: positions.map((at, i) => note(`k${i}`, at, 36, 110)) },
      { id: "offbeat", length: BAR, notes: positions.map((at, i) => note(`h${i}`, at + 480, 42, 88)) },
      {
        id: "drop-bass", length: BAR, notes: [
          note("root", 480, 41, 104, 390),
          note("answer", 1440, 48, 94, 210),
          note("last", 2400, 41, 104, 700),
        ],
      },
      ...chords,
    ],
    tracks: [
      { id: "kick", name: "Kick", gainDb: -6, clips: [clip("pulse", 0, 16)] },
      { id: "hat", name: "Hat", gainDb: -14, clips: [clip("offbeat", BAR * 4, 12)] },
      { id: "bass", name: "Bass", gainDb: -9, clips: [clip("drop-bass", BAR * 8, 8)] },
      {
        id: "keys", name: "Keys", gainDb: -18,
        clips: Array.from({ length: 16 }, (_, i) => clip(chords[i % 4].id, i * BAR, 1)),
      },
    ],
    devices: [
      { id: "hatVoice", type: "stock.drum", params: { noise: 1, noiseDecayMs: 45 } },
      { id: "hatEQ", type: "stock.eq", params: { hpHz: 5000 } },
      { id: "sub", type: "stock.synth", params: { waveform: "saw", cutoffHz: 400 } },
      { id: "duck", type: "stock.compressor", params: { thresholdDbfs: -21, attackMs: 2 }, key: { track: "kick", tap: "postFader" } },
      { id: "pad", type: "stock.synth", params: { waveform: "triangle", releaseS: 0.6 } },
      { id: "echo", type: "stock.delay", params: { time: "1/8.", mix: 1, feedback: 0.28 } },
    ],
    chains: [
      { id: "hatFX", owner: "hat", order: ["hatVoice", "hatEQ"] },
      { id: "bassFX", owner: "bass", order: ["sub", "duck"] },
      { id: "keyFX", owner: "keys", order: ["pad"] },
      { id: "returnFX", owner: "space", order: ["echo"] },
    ],
    sends: [{ id: "ambience", from: "keys", to: "space", gainDb: -14, tap: "postFader" }],
    returns: [{ id: "space", output: "premaster" }],
  }
}

const byId = (checks: CritiqueCheck[]) => Object.fromEntries(checks.map((c) => [c.id, c]))

test("drop.js-like fixture: full checklist with musical evidence and suggestions", () => {
  const checks = critiqueScore(dropFixture(), lookup)
  expect(checks.map((c) => c.id)).toEqual([
    "velocityVariation", "microTiming", "chordVoicing", "arrangementContrast",
    "registerSpread", "transitions", "repetition", "signatureSound",
  ])
  for (const c of checks) {
    expect(["pass", "warn", "fail"]).toContain(c.status)
    expect(c.evidence.length).toBeGreaterThan(3)
    expect(c.suggestion.length).toBeGreaterThan(10)
  }
  const c = byId(checks)
  expect(c.velocityVariation.status).toBe("warn") // bass varies, other tracks flat
  expect(c.velocityVariation.evidence).toContain("kick")
  expect(c.microTiming.status).toBe("fail")
  expect(c.chordVoicing.status).toBe("pass") // Fm7/Dbmaj7 are extensions
  expect(c.chordVoicing.evidence).toContain("extension")
  expect(c.arrangementContrast.status).toBe("pass") // changes at bars 5 and 9
  expect(c.registerSpread.status).toBe("pass")
  expect(c.transitions.status).toBe("fail") // no fills in the last bars
  expect(c.repetition.status).toBe("pass")
  expect(c.signatureSound.status).toBe("pass")
  expect(c.signatureSound.evidence).toContain("hatVoice")
})

test("flat all-root-position fixture fails the craft checks and maxRepeats is honored", () => {
  const flat: Score = {
    version: 1, bpm: 120,
    patterns: [
      { id: "lead", length: BAR, notes: [0, 960, 1920, 2880].map((at, i) => note(`n${i}`, at, 60, 100)) },
      { id: "triad", length: BAR, notes: chord("c", [60, 64, 67]) },
    ],
    tracks: [
      { id: "lead", name: "Lead", clips: [clip("lead", 0, 16)] },
      { id: "keys", name: "Keys", clips: [clip("triad", 0, 16)] },
    ],
    devices: [{ id: "synth", type: "stock.synth", params: {} }],
  }
  const c = byId(critiqueScore(flat, lookup))
  expect(c.velocityVariation.status).toBe("fail")
  expect(c.microTiming.status).toBe("fail")
  expect(c.chordVoicing.status).toBe("fail")
  expect(c.arrangementContrast.status).toBe("fail")
  expect(c.registerSpread.status).toBe("fail")
  expect(c.transitions.status).toBe("fail")
  expect(c.repetition.status).toBe("pass") // 4 repeats, not > 4
  expect(c.signatureSound.status).toBe("fail")
  expect(critiqueScore(flat, lookup, { maxRepeats: 3 }).find((x) => x.id === "repetition")!.status).toBe("fail")
})

test("crafted fixture passes every check", () => {
  // Two 4-bar sections: intro (kick + keys) then full (adds bass + lead),
  // humanized velocities/timing, inversions/extensions, fills at section ends,
  // all three registers, and a redesigned synth.
  const human = (id: string, at: number, pitch: number, vel: number) => note(id, at + 7, pitch, vel, 400)
  const kickPat = (prefix: string) => ({
    id: `${prefix}kick`, length: BAR,
    notes: [0, 960, 1920, 2880].map((at, i) => human(`${prefix}k${i}`, at, 36, 100 + (i % 2) * 20)),
  })
  const fillPat = {
    id: "fill", length: BAR,
    notes: [0, 480, 960, 1200, 1440, 1680, 1920, 2160, 2400, 2640, 2880, 3120, 3360, 3600]
      .map((at, i) => human(`f${i}`, at, 84, 70 + (i % 3) * 15)),
  }
  const keysA = { id: "keysA", length: BAR, notes: [human("a0", 0, 48, 80), human("a1", 0, 64, 85), human("a2", 0, 71, 75), human("a3", 0, 76, 90)] } // inversion/extension
  const keysB = { id: "keysB", length: BAR, notes: [human("b0", 0, 43, 75), human("b1", 0, 64, 88), human("b2", 0, 72, 72)] } // spread
  const bass = { id: "bass", length: BAR, notes: [human("bass0", 0, 31, 110), human("bass1", 960, 33, 90), human("bass2", 1920, 36, 105), human("bass3", 2880, 38, 85)] }
  const lead = { id: "lead", length: BAR, notes: [human("l0", 0, 72, 90), human("l1", 960, 76, 78), human("l2", 1920, 79, 96), human("l3", 2880, 84, 82)] }
  const full: Score = {
    version: 1, bpm: 120,
    patterns: [kickPat("a"), kickPat("b"), fillPat, keysA, keysB, bass, lead],
    tracks: [
      { id: "kick", name: "Kick", clips: [
        clip("akick", 0, 3), clip("fill", BAR * 3, 1),
        clip("bkick", BAR * 4, 3), clip("fill", BAR * 7, 1),
      ] },
      { id: "keys", name: "Keys", clips: [
        clip("keysA", 0, 4), clip("keysB", BAR * 4, 4),
      ] },
      { id: "bass", name: "Bass", clips: [clip("bass", BAR * 4, 4)] },
      { id: "lead", name: "Lead", clips: [clip("lead", BAR * 4, 4)] },
    ],
    devices: [
      { id: "sig", type: "stock.synth", params: { waveform: "saw", cutoffHz: 900, resonance: 0.8, releaseS: 1.2 } },
    ],
    chains: [{ id: "sigFX", owner: "keys", order: ["sig"] }],
  }
  const checks = critiqueScore(full, lookup)
  for (const c of checks) {
    if (c.status !== "pass") console.log("NON PASS", c.id, c.status, c.evidence)
    expect(c.status).toBe("pass")
  }
})

test("signature check without defaults lookup does not falsely pass stock devices", () => {
  const score = dropFixture()
  const c = critiqueScore(score).find((x) => x.id === "signatureSound")!
  expect(["warn", "fail"]).toContain(c.status)
  expect(() => critiqueScore(score, lookup, { maxRepeats: 0 })).toThrow("maxRepeats")
})

const oneTrack = (extra: Partial<Score> = {}): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: BAR, notes: [note("n0", 0, 60, 100), note("n1", 960, 64, 90)] }],
  tracks: [{ id: "lead", name: "Lead", clips: [clip("p", 0, 1)] }],
  ...extra,
})
const sig = (score: Score, options = {}) =>
  critiqueScore(score, lookup, options).find((x) => x.id === "signatureSound")!

// F21 regressions: these passed before the fix because any non-stock type or
// any chain device counted as a signature sound.
test("F21: unconnected custom dsl device fails signature check", () => {
  const c = sig(oneTrack({ devices: [{ id: "custom", type: "dsl", source: getPatch("808").source, params: {} }] }))
  expect(c.status).toBe("fail")
  expect(c.evidence).toContain("custom")
  expect(c.evidence).toContain("not in any chain")
})

test("F21: device on a muted track fails signature check", () => {
  const c = sig(oneTrack({
    tracks: [{ id: "lead", name: "Lead", clips: [clip("p", 0, 1)], mute: true }],
    devices: [{ id: "sig", type: "stock.synth", params: { waveform: "saw", cutoffHz: 900, resonance: 0.8, releaseS: 1.2 } }],
    chains: [{ id: "fx", owner: "lead", order: ["sig"] }],
  }))
  expect(c.status).toBe("fail")
  expect(c.evidence).toContain("sig")
  expect(c.evidence).toContain("track muted")
})

test("F21: return chain with no audible send fails signature check", () => {
  const c = sig(oneTrack({
    returns: [{ id: "space", output: "premaster" }],
    devices: [{ id: "verb", type: "stock.reverb", params: { algorithm: "plate", decayS: 4, dampingDb: 10 } }],
    chains: [{ id: "fx", owner: "space", order: ["verb"] }],
  }))
  expect(c.status).toBe("fail")
  expect(c.evidence).toContain("verb")
})

test("F21: library dsl patch at defaults fails; edited patch or custom source passes", () => {
  const patch = getPatch("808").source
  const base = oneTrack({
    devices: [{ id: "bass808", type: "dsl", source: patch, params: {} }],
    chains: [{ id: "fx", owner: "lead", order: ["bass808"] }],
  })
  const atDefaults = sig(base)
  expect(["warn", "fail"]).toContain(atDefaults.status)
  expect(atDefaults.evidence).toContain("808")
  expect(atDefaults.evidence).toContain("at defaults")

  const edited = structuredClone(base)
  edited.devices![0]!.params = { pitchDrop: 3.5, decay: 0.9, drive: 4 }
  const passed = sig(edited)
  expect(passed.status).toBe("pass")
  expect(passed.evidence).toContain("bass808")
  expect(passed.evidence).toContain("pitchDrop")

  const custom = structuredClone(base)
  custom.devices![0]!.source = patch + "\n// retuned envelope\n"
  expect(sig(custom).status).toBe("pass")
})

test("F21: edited stock synth passes; stock at defaults fails", () => {
  const edited = sig(oneTrack({
    devices: [{ id: "sig", type: "stock.synth", params: { waveform: "saw", cutoffHz: 900, resonance: 0.8 } }],
    chains: [{ id: "fx", owner: "lead", order: ["sig"] }],
  }))
  expect(edited.status).toBe("pass")
  expect(edited.evidence).toContain("sig")
  expect(edited.evidence).toContain("waveform")
  expect(edited.evidence).toContain("cutoffHz")

  const defaults = sig(oneTrack({
    devices: [{ id: "plain", type: "stock.synth", params: {} }],
    chains: [{ id: "fx", owner: "lead", order: ["plain"] }],
  }))
  expect(defaults.status).toBe("fail")
  expect(defaults.evidence).toContain("plain")
})

test("F21/G-M5: plugin needs saved state or non-default params; unknown defaults report unknown", () => {
  const defaults = { pluginDefaults: () => ({ cutoff: 0.5 }) }
  const plain = sig(oneTrack({
    devices: [{ id: "plug", type: "plugin", plugin: "clap:com.vendor.fx", params: {} }],
    chains: [{ id: "fx", owner: "lead", order: ["plug"] }],
  }), defaults)
  expect(plain.status).toBe("fail")
  const explicitDefault = sig(oneTrack({
    devices: [{ id: "plug", type: "plugin", plugin: "clap:com.vendor.fx", params: { cutoff: 0.5 } }],
    chains: [{ id: "fx", owner: "lead", order: ["plug"] }],
  }), defaults)
  expect(explicitDefault.status).toBe("fail")
  expect(explicitDefault.evidence).toContain("defaults")
  const state = sig(oneTrack({
    devices: [{ id: "plug", type: "plugin", plugin: "clap:com.vendor.fx", params: {}, state: "sha256-abcd" }],
    chains: [{ id: "fx", owner: "lead", order: ["plug"] }],
  }))
  expect(state.status).toBe("pass")
  expect(state.evidence).toContain("saved state")
  const param = sig(oneTrack({
    devices: [{ id: "plug", type: "plugin", plugin: "clap:com.vendor.fx", params: { cutoff: 0.7 } }],
    chains: [{ id: "fx", owner: "lead", order: ["plug"] }],
  }), defaults)
  expect(param.status).toBe("pass")
  expect(param.evidence).toContain("cutoff")
  const unknown = sig(oneTrack({
    devices: [{ id: "plug", type: "plugin", plugin: "clap:com.vendor.fx", params: { cutoff: 0.7 } }],
    chains: [{ id: "fx", owner: "lead", order: ["plug"] }],
  }))
  expect(unknown.status).toBe("unknown")
  expect(unknown.evidence).toContain("defaults unavailable")
})

test("muted tracks do not satisfy variety, register, voicing or contrast checks", () => {
  const audible: Score = {
    version: 1, bpm: 120,
    patterns: [{ id: "flat", length: BAR, notes: [0, 960, 1920, 2880].map((at, i) => note(`n${i}`, at, 60, 100)) }],
    tracks: [{ id: "lead", name: "Lead", clips: [clip("flat", 0, 8)] }],
  }
  const withMuted = structuredClone(audible)
  withMuted.patterns.push(
    { id: "muted-varied", length: BAR, notes: [note("bass", 0, 36, 120), note("air", 480, 84, 60)] },
    { id: "muted-chord", length: BAR, notes: chord("c", [60, 64, 67]) },
  )
  withMuted.tracks.push({ id: "hidden", name: "Hidden", mute: true, clips: [clip("muted-varied", 0, 4), clip("muted-chord", BAR * 4, 4)] })
  const base = byId(critiqueScore(audible, lookup))
  const muted = byId(critiqueScore(withMuted, lookup))
  for (const id of ["velocityVariation", "chordVoicing", "arrangementContrast", "registerSpread"]) {
    expect(muted[id].status).toBe(base[id].status)
  }
  expect(muted.velocityVariation.status).toBe("fail")
  expect(muted.registerSpread.status).toBe("fail")
  expect(muted.arrangementContrast.status).toBe("fail")
  expect(muted.chordVoicing.evidence).toContain("no stacked chord events")
})
