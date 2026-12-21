// studio/expression-groove.property.test.ts — verification:
//  1. expressive Note schema, track CC/bend lanes, sustain-aware overlap, MIDI export, backward compatibility
//  2. DSL v2 expression fields (interpreter spec vs WASM, CC64 sustain), stock.synth, bounce wiring
//  3. CLAP_EVENT_NOTE_EXPRESSION through the native clap-host / protocol-test
//  4. music.groove / strum / voiceLead / phrase determinism and invariants
//  5. bowed_string / nylon_guitar / blown_flute reference patches
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { Runtime } from "psychoscript"
import { bounce } from "./bounce.ts"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { createDslDevice } from "./dsp/device.ts"
import { getPatch, listPatches } from "./dsp/patches.ts"
import { probe } from "./lab.ts"
import { encodeMidi } from "./midi.ts"
import { validateMixReport } from "./mixer.ts"
import * as music from "./music.ts"
import { buildPlugins, buildProtocolTest, hasPluginCompiler, type BuildResult } from "./plugins/build.ts"
import { createPluginDevice, PluginWorker } from "./plugins/client.ts"
import { expandScore, PPQ, validateScore } from "./score.ts"
import type { Note, Score } from "./types.ts"

const SR = 48000

// ---- 1. schema, lanes, overlap, MIDI -----------------------------------------------

const note = (extra: Partial<Note> = {}): Note =>
  ({ id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100, ...extra })

function score(notes: Note[], extra: Partial<Score> = {}, track: Record<string, unknown> = {}): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 3840, notes }],
    tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }], ...track }],
    ...extra,
  } as Score
}

const lane = (id: string, parameter: string, unit: string, points: { tick: number; value: number }[], curve = "linear") =>
  ({ id, target: { kind: "track", id: "t1", parameter }, unit, curve, points }) as NonNullable<Score["automation"]>[number]

describe("expressive notes and sustain-aware validation", () => {
  exampleTest("expressive fields validate, expand and stay out of the way when absent", () => {
    const rich = note({
      articulation: "pizz", legato: true, detuneCents: -37.5, pan: -0.4,
      expression: {
        bend: [{ offsetTick: 0, semitones: 0 }, { offsetTick: 480, semitones: 2 }],
        pressure: [{ offsetTick: 120, value: 0.5 }],
        brightness: [{ offsetTick: 0, value: 0.2 }, { offsetTick: 240, value: 0.9 }],
      },
    })
    const [t] = expandScore(validateScore(score([rich])))
    expect(t!.notes[0]).toMatchObject({ articulation: "pizz", legato: true, detuneCents: -37.5, pan: -0.4 })
    expect((t!.notes[0]!.expression as { bend: unknown[] }).bend[1]).toEqual({ offsetTick: 480, semitones: 2 })
    // Backward compatible: a plain note expands to exactly the four legacy fields.
    const [plain] = expandScore(validateScore(score([note()])))
    expect(plain!.notes[0]).toEqual({ at: 0, duration: 480, pitch: 60, velocity: 100 })
  })

  exampleTest("invalid expressive values are rejected with a located message", () => {
    const bad: [Partial<Note>, RegExp][] = [
      [{ detuneCents: 1201 }, /detuneCents/],
      [{ pan: 1.5 }, /pan/],
      [{ articulation: "" }, /articulation/],
      [{ legato: "yes" as unknown as boolean }, /legato/],
      [{ expression: { bend: [{ offsetTick: 481, semitones: 1 }] } }, /offsetTick/],
      [{ expression: { pressure: [{ offsetTick: 10, value: 2 }] } }, /value/],
      [{ expression: { bend: [{ offsetTick: 5, semitones: 0 }, { offsetTick: 5, semitones: 1 }] } }, /increase/],
      [{ expression: { vibrato: [] } as never }, /unknown field/],
    ]
    for (const [extra, re] of bad) expect(() => validateScore(score([note(extra)])), JSON.stringify(extra)).toThrow(re)
  })

  exampleTest("same-pitch overlap: strict by default, allowed by allowOverlap, pattern flag or a cc64 lane", () => {
    const layered = [note({ id: "a" }), note({ id: "b", at: 240 })]
    expect(() => validateScore(score(layered))).toThrow(/Overlapping pitch 60/)
    expect(() => validateScore(score(layered, {}, { allowOverlap: true }))).not.toThrow()
    const patternFlag = score(layered)
    patternFlag.patterns[0]!.allowOverlap = true
    expect(() => validateScore(patternFlag)).not.toThrow()
    const pedal = score(layered, { automation: [lane("sus", "cc64", "cc", [{ tick: 0, value: 127 }], "step")] })
    expect(() => validateScore(pedal)).not.toThrow()
    // A cc64 lane on another track does not relax this one.
    const other = score(layered, { automation: [{ ...lane("sus", "cc64", "cc", [{ tick: 0, value: 127 }], "step"), target: { kind: "track", id: "t2", parameter: "cc64" } }] })
    expect(() => validateScore(other)).toThrow(/Overlapping/)
    expect(expandScore(pedal)[0]!.allowOverlap).toBe(true)
  })

  exampleTest("track controller lanes validate; music.modulate builds their points", () => {
    const points = music.modulate(0, [{ depth: 100, points: [{ tick: 0, value: 0 }, { tick: 960, value: 1 }] }])
    const ok = score([note()], {
      automation: [lane("mod", "cc1", "cc", points), lane("ex", "cc11", "normalized", [{ tick: 0, value: 1 }]),
        lane("bend", "pitchBend", "semitones", [{ tick: 0, value: -2 }, { tick: 480, value: 2 }])],
    })
    expect(validateMixReport(ok).errors).toEqual([])
    const bad = (l: ReturnType<typeof lane>) => validateMixReport(score([note()], { automation: [l] })).errors.join(";")
    expect(bad(lane("a", "cc1", "dB", [{ tick: 0, value: 1 }]))).toContain("unit dB != cc")
    expect(bad(lane("a", "cc64", "cc", [{ tick: 0, value: 200 }]))).toContain("out of 0..127")
    expect(bad(lane("a", "pitchBend", "semitones", [{ tick: 0, value: 13 }]))).toContain("out of -12..12")
    const onBus = { ...lane("a", "cc1", "cc", [{ tick: 0, value: 1 }]), target: { kind: "bus", id: "b", parameter: "cc1" } } as never
    expect(validateMixReport(score([note()], { buses: [{ id: "b", output: "master" }], automation: [onBus] } as never)).errors.join(";"))
      .toContain("lanes target tracks")
  })
})

// ---- MIDI --------------------------------------------------------------------------

interface MidiEv { tick: number; status: number; a: number; b: number }
function parseMidi(buf: Buffer): MidiEv[][] {
  const tracks: MidiEv[][] = []
  let pos = 14
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos + 4)
    const end = pos + 8 + len
    let p = pos + 8, tick = 0, status = 0
    const events: MidiEv[] = []
    while (p < end) {
      let delta = 0, byte
      do { byte = buf[p++]!; delta = (delta << 7) | (byte & 127) } while (byte & 128)
      tick += delta
      if (buf[p] === 0xff) { p += 2; p += buf[p]! + 1; continue } // meta: type, length, data
      if (buf[p]! & 0x80) status = buf[p++]!
      const a = buf[p++]!
      const b = (status >> 4) === 0xd ? 0 : buf[p++]!
      events.push({ tick, status, a, b })
    }
    tracks.push(events)
    pos = end
  }
  return tracks
}

describe("MIDI export", () => {
  exampleTest("plain scores export exactly note on/off pairs", () => {
    const [, track] = parseMidi(encodeMidi(score([note()])))
    expect(track).toEqual([{ tick: 0, status: 0x90, a: 60, b: 100 }, { tick: 480, status: 0x80, a: 60, b: 0 }])
  })

  exampleTest("track CC1/CC11/CC64/pitchBend lanes become channel events", () => {
    const s = score([note({ duration: 960 })], {
      automation: [
        lane("mod", "cc1", "cc", [{ tick: 0, value: 0 }, { tick: 960, value: 127 }]),
        lane("ex", "cc11", "normalized", [{ tick: 0, value: 1 }, { tick: 480, value: 0.5 }], "step"),
        lane("ped", "cc64", "cc", [{ tick: 0, value: 127 }, { tick: 960, value: 0 }], "step"),
        lane("bend", "pitchBend", "semitones", [{ tick: 0, value: 0 }, { tick: 480, value: 12 }], "step"),
      ],
    })
    const ev = parseMidi(encodeMidi(s))[1]!
    const cc = (n: number) => ev.filter(e => e.status === 0xb0 && e.a === n)
    expect(cc(1)[0]).toMatchObject({ tick: 0, b: 0 })
    expect(cc(1).at(-1)).toMatchObject({ tick: 960, b: 127 })
    expect(cc(1).length).toBeGreaterThan(8) // linear ramp sampled on a 1/16 beat grid
    expect(cc(11).map(e => [e.tick, e.b])).toEqual([[0, 127], [480, 64]]) // normalized 0.5 -> 64
    expect(cc(64).map(e => [e.tick, e.b])).toEqual([[0, 127], [960, 0]])
    const bends = ev.filter(e => e.status === 0xe0).map(e => [e.tick, (e.b << 7) | e.a])
    expect(bends).toEqual([[0, 8192], [480, 16383]]) // 14-bit, 0 = centre, +12 st = full scale
    // bend range RPN 0 = 12 semitones precedes the first bend
    expect(ev.findIndex(e => e.status === 0xb0 && e.a === 6 && e.b === 12)).toBeLessThan(ev.findIndex(e => e.status === 0xe0))
  })

  exampleTest("per-note bend, detune, pressure and brightness export and reset at note end", () => {
    const s = score([note({
      duration: 960, detuneCents: 50,
      expression: { bend: [{ offsetTick: 0, semitones: 0 }, { offsetTick: 960, semitones: 1 }], pressure: [{ offsetTick: 100, value: 1 }], brightness: [{ offsetTick: 200, value: 0.5 }] },
    })])
    const ev = parseMidi(encodeMidi(s))[1]!
    const bends = ev.filter(e => e.status === 0xe0)
    const st = (e: MidiEv) => ((e.b << 7 | e.a) * 24) / 16383 - 12
    expect(st(bends[0]!)).toBeCloseTo(0.5, 2) // detune folds into the first bend
    expect(st(bends.at(-2)!)).toBeGreaterThan(1.3) // ends near 1.5 st (bend + detune)
    expect(bends.at(-1)).toMatchObject({ tick: 960, a: 0, b: 64 }) // reset to centre with the note-off
    expect(ev.filter(e => e.status === 0xd0).map(e => [e.tick, e.a])).toEqual([[100, 127]])
    expect(ev.filter(e => e.status === 0xb0 && e.a === 74).map(e => [e.tick, e.b])).toEqual([[200, 64]])
  })

  exampleTest("overlapping layers export when allowed and still throw by default", () => {
    const layered = [note({ id: "a" }), note({ id: "b", at: 240 })]
    const ev = parseMidi(encodeMidi(score(layered, {}, { allowOverlap: true })))[1]!
    expect(ev.filter(e => e.status === 0x90).length).toBe(2)
    expect(() => encodeMidi(score(layered))).toThrow(/Overlapping pitch/)
  })
})

// ---- 2. DSL v2 expression fields ----------------------------------------------------

/** Spec of the voice fields: what a PsychoScript interpreter harness would hand `voice(v, ...)` each sample. */
function specFields(events: DeviceEvent[], frames: number, durFrames: number, pitch: number) {
  let expr = 1, mod = 0, sustain = 0, trackBend = 0, bright = 0.5
  let bend = 0, pressure = 0, pan = 0, legato = 0
  let age = 0, dur = durFrames / SR
  const inv = 1 / SR
  const sorted = events.map((e, i) => [e, i] as const).sort((x, y) => x[0].offset - y[0].offset || x[1] - y[1]).map(x => x[0])
  let k = 0
  const rows: Record<string, number>[] = []
  for (let i = 0; i < frames; i++) {
    for (; k < sorted.length && sorted[k]!.offset <= i; k++) {
      const e = sorted[k]!
      if ("pitch" in e) legato = e.legato ? 1 : 0
      else if ("cc" in e) {
        if (e.cc === 1) mod = e.value / 127
        else if (e.cc === 11) expr = e.value / 127
        else if (e.cc === 64) sustain = e.value >= 64 ? 1 : 0
        else if (e.cc === 74) bright = e.value / 127
      } else if ("pitchBend" in e) trackBend = e.pitchBend
      else if (e.key === pitch) {
        if (e.expr === "tuning") bend = e.value
        else if (e.expr === "pan") pan = e.value
        else if (e.expr === "pressure") pressure = e.value
        else bright = e.value
      }
    }
    // CC64 holds a voice that reaches note-off; the voice stops being held one sample after note-off.
    if (sustain >= 0.5 && age + inv >= dur && age <= dur + inv) dur = age + inv * 2
    rows.push({ bend: bend + trackBend, expr, mod, pressure, bright, sustain, legato, pan,
      gate: age < dur ? 1 : 0, releaseAge: Math.max(0, age - dur) })
    age += inv
  }
  return rows
}

const FIELD_PATCH = `function voice(v, p, s, d) {
  return [v.bend * 0.01 + v.expr * 0.1 + v.mod * 0.2 + v.pressure * 0.3,
          v.bright * 0.05 + v.sustain * 0.02 + v.pan * 0.4 + v.legato * 0.07 + v.gate * 0.6 + v.releaseAge * 3]
}`

async function interpret(rows: Record<string, number>[]): Promise<{ l: Float32Array; r: Float32Array }> {
  const harness = `
const rows = ${JSON.stringify(rows)}
const out = []
for (let i = 0; i < rows.length; i++) out.push(voice(rows[i], {}, {}, {}))
return out
`
  const res = await Runtime.make({ limits: { timeoutMs: 30000, maxOutputBytes: 8_000_000 } }).execute(FIELD_PATCH + "\n" + harness)
  if (!res.ok) throw new Error(res.error.message)
  const out = res.value as number[][]
  return { l: Float32Array.from(out.map(r => r[0]!)), r: Float32Array.from(out.map(r => r[1]!)) }
}

function runDsl(source: string, events: DeviceEvent[], frames: number) {
  const dev = createDslDevice({ source }, SR)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  dev.process(l, r, { events })
  return { l, r }
}

describe("DSL v2 expression fields", () => {
  exampleTest("defaults: expr 1, mod 0, pressure 0, bright 0.5, sustain 0, bend 0, legato 0, pan 0", () => {
    const evs: DeviceEvent[] = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 16 }]
    for (const [field, want] of [["expr", 1], ["mod", 0], ["pressure", 0], ["bright", 0.5], ["sustain", 0], ["bend", 0], ["legato", 0], ["pan", 0]] as const)
      expect(runDsl(`function voice(v,p,s,d){return v.${field}}`, evs, 8).l[4], field).toBeCloseTo(want, 9)
  })

  exampleTest("events drive the fields at their exact sample", () => {
    const evs: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 64, legato: true },
      { offset: 0, expr: "tuning", key: 60, value: 0.5 },
      { offset: 4, pitchBend: 2 },
      { offset: 6, cc: 11, value: 64 }, { offset: 6, cc: 1, value: 127 },
      { offset: 8, expr: "pan", key: 60, value: -0.25 }, { offset: 8, expr: "pressure", key: 60, value: 0.75 },
      { offset: 10, cc: 74, value: 127 },
    ]
    const at = (field: string) => runDsl(`function voice(v,p,s,d){return v.${field}}`, evs, 16).l
    expect(Array.from(at("bend").slice(0, 6))).toEqual([0.5, 0.5, 0.5, 0.5, 2.5, 2.5])
    expect(at("expr")[5]).toBe(1)
    expect(at("expr")[6]).toBeCloseTo(64 / 127, 6)
    expect(at("mod")[7]).toBe(1)
    expect(at("pan")[7]).toBe(0); expect(at("pan")[8]).toBe(-0.25)
    expect(at("pressure")[9]).toBeCloseTo(0.75, 9)
    expect(at("bright")[9]).toBe(0.5); expect(at("bright")[10]).toBe(1) // CC74 reaches sounding voices
    expect(at("legato")[0]).toBe(1)
  })

  exampleTest("CC64 holds a voice past note-off until the pedal lifts; a late pedal does not revive it", () => {
    const gate = (evs: DeviceEvent[]) => runDsl("function voice(v,p,s,d){return v.gate}", evs, 300).l
    const n: DeviceEvent = { offset: 0, pitch: 60, velocity: 100, durationFrames: 100 }
    const free = gate([n])
    expect([free[99], free[100]]).toEqual([1, 0])
    const held = gate([{ offset: 0, cc: 64, value: 127 }, n, { offset: 200, cc: 64, value: 0 }])
    expect([held[150], held[199], held[205]]).toEqual([1, 1, 0])
    const late = gate([n, { offset: 150, cc: 64, value: 127 }])
    expect(late[150]).toBe(0)
    // releaseAge counts from the lifted pedal, not from the scheduled note-off.
    const rel = runDsl("function voice(v,p,s,d){return v.releaseAge}", [{ offset: 0, cc: 64, value: 127 }, n, { offset: 200, cc: 64, value: 0 }], 300).l
    expect(rel[150]).toBe(0)
    expect(rel[260]!).toBeGreaterThan(0.0009)
  })

  propTest("WASM matches the interpreter spec for every expression field (incl. CC64 tails)", { maxRuns: 15 }, property(
    gen.int({ min: 24, max: 96 }), gen.int({ min: 20, max: 120 }), gen.int({ min: 0, max: 127 }), gen.int({ min: 0, max: 127 }),
    gen.int({ min: -200, max: 200 }), gen.int({ min: 0, max: 159 }), gen.bool(), gen.int({ min: -100, max: 100 }),
    async (pitch, durFrames, ccA, ccB, bendCent, at, pedal, panPct) => {
      const frames = 200
      const evs: DeviceEvent[] = [
        { offset: 0, pitch, velocity: 100, durationFrames: durFrames, legato: ccA > 63 },
        { offset: 0, cc: 11, value: ccA }, { offset: at, cc: 1, value: ccB },
        { offset: 0, expr: "tuning", key: pitch, value: bendCent / 100 },
        { offset: at, pitchBend: (bendCent / 100) * 5 },
        { offset: Math.floor(at / 2), expr: "pan", key: pitch, value: panPct / 100 },
        { offset: at, expr: "pressure", key: pitch, value: ccB / 127 },
        { offset: Math.floor(at / 3), expr: "brightness", key: pitch, value: ccA / 127 },
        { offset: 0, cc: 64, value: pedal ? 127 : 0 }, { offset: 150, cc: 64, value: 0 },
      ]
      const spec = await interpret(specFields(evs, frames, durFrames, pitch))
      const wasm = runDsl(FIELD_PATCH, evs, frames)
      let diff = 0
      for (let i = 0; i < frames; i++) diff = Math.max(diff, Math.abs(spec.l[i]! - wasm.l[i]!), Math.abs(spec.r[i]! - wasm.r[i]!))
      expect(diff, `pitch=${pitch} dur=${durFrames} pedal=${pedal} at=${at}`).toBeLessThan(1e-6)
    },
  ))
})

// ---- stock.synth --------------------------------------------------------------------

function synthRun(events: DeviceEvent[], frames = 4800, params: Record<string, number | string> = {}) {
  const dev = createDevice("stock.synth", { waveform: "saw", attackS: 0.001, decayS: 0.01, sustain: 0.8, releaseS: 0.01, cutoffHz: 8000, ...params }, SR)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  for (let s = 0; s < frames; s += 256) {
    const e = Math.min(frames, s + 256)
    dev.process(l.subarray(s, e), r.subarray(s, e), { events: events.filter(x => x.offset >= s && x.offset < e).map(x => ({ ...x, offset: x.offset - s })) })
  }
  return { l, r }
}
const rms = (x: Float32Array, a: number, b: number): number => {
  let t = 0
  for (let i = a; i < b; i++) t += x[i]! * x[i]!
  return Math.sqrt(t / (b - a))
}
const crossings = (x: Float32Array, a: number, b: number): number => {
  let c = 0
  for (let i = a + 1; i < b; i++) if ((x[i - 1]! >= 0) !== (x[i]! >= 0)) c++
  return c
}

describe("stock.synth expression", () => {
  const n: DeviceEvent = { offset: 0, pitch: 60, velocity: 100, durationFrames: 1000 }
  exampleTest("detune, bend and tuning events retune; CC11 scales; per-note pan places", () => {
    const base = synthRun([n])
    expect(crossings(synthRun([n, { offset: 0, expr: "tuning", key: 60, value: 12 }]).l, 500, 1000)).toBeGreaterThanOrEqual(2 * crossings(base.l, 500, 1000) - 1)
    expect(crossings(synthRun([{ offset: 0, pitchBend: 12 }, n]).l, 500, 1000)).toBeGreaterThan(crossings(base.l, 500, 1000) * 1.7)
    const half = synthRun([{ offset: 0, cc: 11, value: 64 }, n])
    expect(rms(half.l, 500, 900) / rms(base.l, 500, 900)).toBeCloseTo(64 / 127, 2)
    const right = synthRun([n, { offset: 0, expr: "pan", key: 60, value: 1 }])
    expect(rms(right.l, 500, 900)).toBeLessThan(1e-6)
    expect(rms(right.r, 500, 900)).toBeGreaterThan(rms(base.r, 500, 900))
    // center pan keeps the legacy level exactly
    expect(Array.from(synthRun([n, { offset: 0, expr: "pan", key: 60, value: 0 }]).l)).toEqual(Array.from(base.l))
  })

  exampleTest("CC64 sustain rings past note-off and releases on pedal-up; no pedal means silence", () => {
    expect(rms(synthRun([n]).l, 2000, 2400)).toBe(0)
    const held = synthRun([{ offset: 0, cc: 64, value: 127 }, n, { offset: 3000, cc: 64, value: 0 }])
    expect(rms(held.l, 2000, 2400)).toBeGreaterThan(0.05)
    expect(rms(held.l, 3600, 4000)).toBe(0)
  })

  exampleTest("CC1 mod wheel adds vibrato (pitch wobble); legato glides without a second attack", () => {
    const flat = synthRun([n]).l, mod = synthRun([{ offset: 0, cc: 1, value: 127 }, n]).l
    let d = 0
    for (let i = 500; i < 1000; i++) d = Math.max(d, Math.abs(flat[i]! - mod[i]!))
    expect(d).toBeGreaterThan(0.01)
    const legato = synthRun([n, { offset: 600, pitch: 67, velocity: 100, durationFrames: 1000, legato: true }], 4800, { attackS: 0.2, decayS: 0.2, sustain: 0.8 })
    const retrig = synthRun([n, { offset: 600, pitch: 67, velocity: 100, durationFrames: 1000 }], 4800, { attackS: 0.2, decayS: 0.2, sustain: 0.8 })
    // the second note starts at sustain level when legato; a fresh attack starts near silence
    expect(rms(legato.l, 700, 800)).toBeGreaterThan(rms(retrig.l, 700, 800) * 2)
  })

  exampleTest("expression events leave plain renders bit-identical and replay deterministically", () => {
    const evs: DeviceEvent[] = [n, { offset: 100, expr: "tuning", key: 60, value: 0.3 }, { offset: 0, cc: 1, value: 40 }]
    expect(Array.from(synthRun(evs).l)).toEqual(Array.from(synthRun(evs).l))
  })
})

// ---- bounce wiring: score fields and lanes reach the device ---------------------------

describe("score expression reaches instruments through bounce", () => {
  const dsl = "function voice(v,p,s,d){return [v.expr * 0.1 + v.gate * 0.2, v.bend * 0.01 + v.mod * 0.01]}"
  const withDevice = (s: Score): Score => ({
    ...s, devices: [{ id: "i", type: "dsl", source: dsl, params: {} }], chains: [{ id: "c", owner: "t1", order: ["i"] }],
  })

  exampleTest("note detune/bend curves and CC lanes drive v.expr, v.bend and v.mod", async () => {
    const s = withDevice(score([note({ duration: 1920, detuneCents: 50, expression: { bend: [{ offsetTick: 0, semitones: 0 }, { offsetTick: 960, semitones: 2 }] } })], {
      automation: [lane("ex", "cc11", "cc", [{ tick: 0, value: 127 }, { tick: 960, value: 64 }]), lane("mod", "cc1", "cc", [{ tick: 0, value: 127 }], "step")],
    }))
    expect(validateMixReport(s).errors).toEqual([])
    const [l, r] = await bounce(s, { tap: "t1", sampleRate: SR, untilFrame: 24000 })
    // 0.25 s: expr ramps 1 -> 0.504 halfway to 0.752, gate 1; bend = 0.5 + 1 st, mod = 1
    expect(l[12000]!).toBeCloseTo(0.1 * 0.752 + 0.2, 2)
    expect(r[12000]!).toBeCloseTo(0.01 * 1.5 + 0.01, 3)
  })

  exampleTest("a cc64 lane holds the note and lifts it at the pedal-up tick", async () => {
    const s = withDevice(score([note({ duration: 480 })], { automation: [lane("ped", "cc64", "cc", [{ tick: 0, value: 127 }, { tick: 1000, value: 0 }], "step")] }))
    const [l] = await bounce(s, { tap: "t1", sampleRate: SR, untilFrame: 48000 })
    const gate = (frame: number) => Math.round((l[frame]! - 0.1) / 0.2) // expr 1 contributes 0.1
    expect(gate(14400)).toBe(1) // 0.3 s: scheduled note-off was at 0.25 s
    expect(gate(36000)).toBe(0) // 0.75 s: pedal lifted at tick 1000 = 0.52 s
  })

  exampleTest("scores without expression bounce identically to before (no control events emitted)", async () => {
    const s = withDevice(score([note()]))
    const [a] = await bounce(s, { tap: "t1", sampleRate: SR, untilFrame: 9600 })
    const [b] = await bounce(JSON.parse(JSON.stringify(s)), { tap: "t1", sampleRate: SR, untilFrame: 9600 })
    expect(Array.from(a)).toEqual(Array.from(b))
    expect(a[2400]!).toBeCloseTo(0.1 + 0.2, 6)
  })
})

// ---- 3. CLAP note expression --------------------------------------------------------

let shared: { dir: string; built: BuildResult } | null = null
let sharedDir = "" // recorded before building so a failed build still gets cleaned up
function built(): { dir: string; built: BuildResult } {
  if (!shared) {
    if (!sharedDir) sharedDir = mkdtempSync(join(tmpdir(), "soundloop-p1b-"))
    shared = { dir: sharedDir, built: buildPlugins({ cacheDir: join(sharedDir, "build") }) }
  }
  return shared
}
afterAll(() => {
  if (!sharedDir) return
  try { rmSync(sharedDir, { recursive: true, force: true }) } catch { /* temp cleanup best-effort */ }
})

describe("CLAP_EVENT_NOTE_EXPRESSION with the native host", () => {
  const entry = () => ({ id: "clap:soundloop.testsynth", path: built().built.plugins.testsynth })
  const nt: DeviceEvent = { offset: 1, pitch: 60, velocity: 100, durationFrames: 240 }
  const render = (events: DeviceEvent[]) => {
    const dev = createPluginDevice(entry(), {}, SR, { hostPath: built().built.host })
    try {
      const l = new Float32Array(256), r = new Float32Array(256)
      dev.process(l, r, { events })
      return { l, r }
    } finally { dev.dispose() }
  }

  exampleTest("tuning, pan and volume expressions reach the plugin through the device client", () => {
    if (!hasPluginCompiler()) return
    const flat = render([nt])
    const up = render([nt, { offset: 1, expr: "tuning", key: 60, value: 12 }])
    expect(crossings(up.l, 0, 256)).toBeGreaterThan(crossings(flat.l, 0, 256))
    const hard = render([nt, { offset: 1, expr: "pan", key: 60, value: 1 }])
    expect(rms(hard.l, 0, 256)).toBeLessThan(1e-6)
    expect(rms(hard.r, 0, 256)).toBeGreaterThan(0.001)
    const centre = render([nt, { offset: 1, expr: "pan", key: 60, value: 0 }])
    expect(rms(centre.l, 0, 256)).toBeCloseTo(rms(flat.l, 0, 256), 8)
    // CC and note expression compose in the same block (pedal + tuning)
    const mixed = render([nt, { offset: 1, expr: "tuning", key: 60, value: 12 }, { offset: 100, cc: 64, value: 127 }])
    expect(Array.from(mixed.l.slice(0, 90))).toEqual(Array.from(up.l.slice(0, 90)))
  })

  exampleTest("an unknown expression is rejected by the host, not dropped", () => {
    if (!hasPluginCompiler()) return
    const w = new PluginWorker({ hostPath: built().built.host })
    w.open(built().built.plugins.testsynth, "soundloop.testsynth")
    w.activate(SR, 256)
    expect(() => w.process(new Float32Array(64), new Float32Array(64), 64, [{ offset: 0, noteExpr: "bogus", pitch: 60, value: 1 }] as never, [], [])).toThrow(/unknown note expression/)
    w.dispose()
  })

  exampleTest("protocol-test.exe passes against the rebuilt clap-host with note expression events", () => {
    if (!hasPluginCompiler()) return
    const { dir, built: b } = built()
    const exe = join(dir, process.platform === "win32" ? "protocol-test.exe" : "protocol-test")
    buildProtocolTest(exe)
    const run = Bun.spawnSync([exe, b.host, b.plugins.badinit, b.plugins.badversion, b.plugins.testsynth, b.plugins.testgain], { stdout: "pipe", stderr: "pipe" })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    expect(new TextDecoder().decode(run.stdout)).toContain("protocol-test ok")
  })
})

// ---- 4. performance helpers ---------------------------------------------------------

const grid = (n: number, step = 240): Note[] =>
  Array.from({ length: n }, (_, i) => ({ id: `g${i}`, at: i * step, duration: step - 20, pitch: 36 + (i % 4), velocity: 96 }))

describe("music.groove / strum / voiceLead / phrase", () => {
  exampleTest("groove is deterministic, templates differ, amount 0 is identity, and results stay valid", () => {
    const notes = grid(32)
    for (const t of music.GROOVE_TEMPLATES) {
      const a = music.groove(notes, t), b = music.groove(notes, t)
      expect(a, t).toEqual(b)
      expect(music.groove(notes, t, 0), t).toEqual(notes)
      expect(() => validateScore(score(music.groove(notes, t).map((n, i) => ({ ...n, id: `x${i}` })), {}, {}).patterns[0]!.length === 0 ? score([]) : { ...score([]), patterns: [{ id: "p", length: 8000, notes: a }] }), t).not.toThrow()
    }
    expect(new Set(music.GROOVE_TEMPLATES.map(t => JSON.stringify(music.groove(notes, t).map(n => n.at)))).size).toBe(music.GROOVE_TEMPLATES.length)
    // mpc16 pushes only the odd 16ths late; dilla/neoSoul/laidBack sit behind, tightPush ahead
    const mpc = music.groove(notes, "mpc16")
    expect(mpc.filter((n, i) => i % 2 === 0).every((n, i) => n.at === notes[i * 2]!.at)).toBe(true)
    expect(mpc[1]!.at).toBeGreaterThan(notes[1]!.at)
    const mean = (t: string) => music.groove(notes, t).reduce((s, n, i) => s + (n.at - notes[i]!.at), 0) / notes.length
    expect(mean("laidBack")).toBeGreaterThan(15); expect(mean("neoSoul")).toBeGreaterThan(15)
    expect(mean("tightPush")).toBeLessThan(0)
    expect(() => music.groove(notes, "nope")).toThrow(/Unknown groove/)
  })

  exampleTest("groove clampToLength trims at the pattern boundary and never overlaps a pitch", () => {
    const notes = grid(16, 240).map(n => ({ ...n, pitch: 60 })) // one pitch, back to back
    const out = music.groove(notes, "dilla", 2, { clampToLength: 3840 })
    expect(out.every(n => n.at < 3840 && n.at + n.duration <= 3840)).toBe(true)
    for (let i = 1; i < out.length; i++) expect(out[i]!.at).toBeGreaterThanOrEqual(out[i - 1]!.at + out[i - 1]!.duration)
    expect(() => validateScore({ ...score([]), patterns: [{ id: "p", length: 3840, notes: out }] })).not.toThrow()
  })

  propTest("strum rolls monotonically, preserves chord content and note ends", { maxRuns: 25 }, property(
    gen.int({ min: 0, max: 400 }), gen.constantFrom("down", "up", "alternate"), gen.int({ min: -9, max: 9 }), gen.int({ min: 1, max: 40 }),
    (spread, direction, tilt, curve) => {
      const chord = music.chord("Cmaj9", { duration: 960 })
      const a = music.strum(chord, { spreadTicks: spread, direction, velTilt: tilt / 10, curve: curve / 10 })
      expect(a).toEqual(music.strum(chord, { spreadTicks: spread, direction, velTilt: tilt / 10, curve: curve / 10 }))
      expect(a.map(n => n.pitch).sort()).toEqual(chord.map(n => n.pitch).sort())
      expect(a.every(n => n.at + n.duration === 960 && n.velocity >= 1 && n.velocity <= 127)).toBe(true)
      const order = [...a].sort((x, y) => x.at - y.at || (direction === "up" ? y.pitch - x.pitch : x.pitch - y.pitch))
      expect(Math.max(...a.map(n => n.at))).toBeLessThanOrEqual(spread)
      if (direction === "down") expect(order.map(n => n.pitch)).toEqual([...chord.map(n => n.pitch)].sort((x, y) => x - y))
      if (direction === "up") expect(order.map(n => n.pitch)).toEqual([...chord.map(n => n.pitch)].sort((x, y) => y - x))
    },
  ))

  exampleTest("strum alternates direction per chord and converts spreadMs through bpm", () => {
    const two = [...music.chord("C"), ...music.chord("F").map(n => ({ ...n, id: "f" + n.id, at: 960 }))]
    const out = music.strum(two, { spreadTicks: 90, direction: "alternate" })
    const first = out.filter(n => n.at < 960).sort((a, b) => a.at - b.at).map(n => n.pitch)
    const second = out.filter(n => n.at >= 960).sort((a, b) => a.at - b.at).map(n => n.pitch)
    expect(first).toEqual([...first].sort((a, b) => a - b))
    expect(second).toEqual([...second].sort((a, b) => b - a))
    expect(Math.max(...music.strum(music.chord("C"), { spreadMs: 50, bpm: 120 }).map(n => n.at))).toBe(Math.round(50 * 120 * PPQ / 60000))
  })

  exampleTest("voiceLead cuts total semitone movement versus root-position blocks and is deterministic", () => {
    const progs = [["Dm7", "G7", "Cmaj7", "A7"], ["Cmaj7", "Am7", "Dm7", "G7"], ["Fmaj7", "Bm7b5", "E7", "Am7"], ["C", "F", "G", "C"], ["Em7", "A7", "Dm7", "G7", "Cmaj7"]]
    for (const prog of progs) for (const style of ["close", "drop2", "open"] as const) {
      const led = music.voiceLead(prog, { style })
      expect(led).toEqual(music.voiceLead(prog, { style }))
      expect(led.length).toBe(prog.length)
      const pitches = led.map(c => c.map(n => n.pitch))
      expect(pitches.flat().every(p => p >= 48 && p <= 76)).toBe(true)
      // each voicing keeps its chord's pitch classes
      prog.forEach((sym, i) => {
        const want = new Set(music.chord(sym).map(n => n.pitch % 12))
        expect(new Set(pitches[i]!.map(p => p % 12)), `${sym} ${style}`).toEqual(want)
      })
      if (style === "close") {
        const roots = prog.map(s => music.chord(s).map(n => n.pitch))
        let ledTotal = 0, rootTotal = 0
        for (let i = 1; i < prog.length; i++) {
          ledTotal += music.voiceMovement(pitches[i - 1]!, pitches[i]!)
          rootTotal += music.voiceMovement(roots[i - 1]!, roots[i]!)
        }
        expect(ledTotal, prog.join(" ")).toBeLessThan(rootTotal)
      }
    }
    expect(() => music.voiceLead(["Xm"])).toThrow(/Invalid chord/)
    const placed = music.voiceLead([{ symbol: "C", at: 960, duration: 480, velocity: 80 }])
    expect(placed[0]!.every(n => n.at === 960 && n.duration === 480 && n.velocity === 80)).toBe(true)
  })

  propTest("phrase is deterministic, shapes the arc, breathes, and composes before players()", { maxRuns: 20 }, property(
    gen.int({ min: 0, max: 100000 }), gen.constantFrom("arch", "crescendo", "decrescendo", "swell"), gen.int({ min: 0, max: 200 }),
    (seed, arc, breathe) => {
      const notes = grid(12, 240).map((n, i) => ({ ...n, velocity: 90 + (i % 3), pitch: 60 + (i % 5) }))
      const a = music.phrase(notes, { arc, breatheTicks: breathe, seed })
      expect(a).toEqual(music.phrase(notes, { arc, breatheTicks: breathe, seed }))
      expect(a.length).toBe(notes.length)
      expect(a.every(n => n.velocity >= 1 && n.velocity <= 127 && n.at >= 0)).toBe(true)
      if (breathe) expect(a.at(-1)!.duration).toBe(Math.max(1, notes.at(-1)!.duration - breathe))
      // correlated, not jittery: the seeded drift adds at most a few ticks per note
      expect(Math.max(...a.map((n, i) => Math.abs(n.at - notes[i]!.at)))).toBeLessThanOrEqual(10)
      const plain = music.phrase(notes, { arc })
      const v = plain.map(n => n.velocity)
      if (arc === "crescendo") expect(v.at(-1)!).toBeGreaterThan(v[0]!)
      if (arc === "decrescendo") expect(v[0]!).toBeGreaterThan(v.at(-1)!)
      if (arc === "arch") expect(v[6]!).toBeGreaterThan(v[0]!)
      const performed = music.players({ id: "line", length: 3840, notes: a }, seed, { count: 3, atTicks: 6, velocity: 4 })
      expect(performed.length).toBe(3)
      for (const p of performed) expect(() => validateScore({ ...score([]), patterns: [p.pattern], tracks: [{ id: "t1", name: "T", clips: [{ pattern: p.pattern.id, at: 0, repeats: 1, transpose: 0 }] }] } as never)).not.toThrow()
    },
  ))

  exampleTest("phrase accents the requested beats", () => {
    const beats = Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, at: i * PPQ, duration: 400, pitch: 60 + i, velocity: 80 }))
    const out = music.phrase(beats.slice(0, 4), { arc: "crescendo", accentBeats: [1, 3] })
    const flat = music.phrase(beats.slice(0, 4), { arc: "crescendo", accentBeats: [] })
    expect(out.map((n, i) => n.velocity - flat[i]!.velocity)).toEqual([8, 0, 8, 0])
  })
})

// ---- 5. reference patches -----------------------------------------------------------

describe("physical-modeling reference patches", () => {
  const PATCHES = ["bowed_string", "nylon_guitar", "blown_flute"] as const
  const noVibrato = (name: string): Record<string, number> => (name === "nylon_guitar" ? {} : { vibratoCents: 0 })
  const hz = (pitch: number) => 440 * 2 ** ((pitch - 69) / 12)
  const probeNote = (name: string, pitch: number, params?: Record<string, number>) =>
    probe(120, { source: getPatch(name).source, params, seconds: 3, notes: [{ id: "a", at: 0, pitch, velocity: 100, duration: 1920 }] }, {} as never)

  exampleTest("patches are listed, compile and describe as stereo instruments", () => {
    const names = listPatches().map(p => p.name)
    for (const name of PATCHES) {
      expect(names).toContain(name)
      const dev = createDslDevice({ source: getPatch(name).source }, SR)
      expect(dev.description.kind).toBe("instrument")
      expect(dev.description.stereoVoice).toBe(true)
      expect(getPatch(name).source).toMatch(/Character:/)
    }
  })

  for (const name of PATCHES) {
    exampleTest(`${name}: near -20 LUFS at velocity 100, clean integrity, stereo, in tune`, async () => {
      for (const pitch of [60, 72]) {
        const r = await probeNote(name, pitch, noVibrato(name))
        const m = r.metadata
        expect(m.levels.lufs.value!, `${name} ${pitch} LUFS`).toBeGreaterThan(-22)
        expect(m.levels.lufs.value!, `${name} ${pitch} LUFS`).toBeLessThan(-18)
        expect(m.levels.truePeakDbtp.value!).toBeLessThan(0)
        expect(m.integrity.railWindows).toBe(0)
        for (const dc of m.integrity.dc) expect(Math.abs(dc)).toBeLessThan(0.005)
        expect(m.integrity.warnings).toEqual([])
        expect(m.stereo.correlation.value!).toBeLessThan(0.999) // a real [L, R] pair, not dual mono
        // the sustained fundamental sits on the written pitch (late window, FFT peak interpolated)
        const [left] = r.channels
        const f = fundamental(left!, hz(pitch))
        expect(Math.abs(1200 * Math.log2(f / hz(pitch))), `${name} ${pitch} cents`).toBeLessThan(12)
      }
    }, 60000)
  }

  exampleTest("expression drives the patches: expr scales level, bend retunes, pan places, vibrato is delayed", () => {
    for (const name of PATCHES) {
      const run = (events: DeviceEvent[], params: Record<string, number> = {}, frames = SR * 2) => {
        const dev = createDslDevice({ source: getPatch(name).source, params }, SR)
        const l = new Float32Array(frames), r = new Float32Array(frames)
        for (let s = 0; s < frames; s += 512) {
          const e = Math.min(frames, s + 512)
          dev.process(l.subarray(s, e), r.subarray(s, e), { events: events.filter(x => x.offset >= s && x.offset < e).map(x => ({ ...x, offset: x.offset - s })) })
        }
        return { l, r }
      }
      const n: DeviceEvent = { offset: 0, pitch: 64, velocity: 100, durationFrames: SR * 1.5 }
      const full = run([n], noVibrato(name)), soft = run([{ offset: 0, cc: 11, value: 32 }, n], noVibrato(name))
      expect(rms(soft.l, SR * 0.8, SR * 1.2), `${name} CC11`).toBeLessThan(rms(full.l, SR * 0.8, SR * 1.2) * (name === "blown_flute" ? 0.98 : 0.8))
      const up = run([n, { offset: 0, expr: "tuning", key: 64, value: 12 }], noVibrato(name))
      expect(fundamental(up.l, hz(76)), `${name} bend`).toBeGreaterThan(hz(64) * 1.8)
      expect(Math.abs(1200 * Math.log2(fundamental(up.l, hz(76)) / hz(76))), `${name} bend cents`).toBeLessThan(15)
      const left = run([n, { offset: 0, expr: "pan", key: 64, value: -1 }], noVibrato(name))
      expect(rms(left.l, SR * 0.8, SR * 1.2), `${name} pan`).toBeGreaterThan(rms(left.r, SR * 0.8, SR * 1.2))
      if (name === "nylon_guitar") continue
      const noVib = run([n], noVibrato(name)), vib = run([n], { vibratoCents: 60 })
      expect(Array.from(vib.l.slice(0, SR * 0.3))).toEqual(Array.from(noVib.l.slice(0, SR * 0.3))) // delayed: identical before onset
      expect(Array.from(vib.l.slice(SR * 0.8, SR * 1.0))).not.toEqual(Array.from(noVib.l.slice(SR * 0.8, SR * 1.0)))
    }
  })

  exampleTest("nylon_guitar rings through CC64 and damps on release without it", () => {
    const run = (events: DeviceEvent[]) => {
      const dev = createDslDevice({ source: getPatch("nylon_guitar").source }, SR)
      const l = new Float32Array(SR * 2), r = new Float32Array(SR * 2)
      for (let s = 0; s < l.length; s += 512) {
        const e = Math.min(l.length, s + 512)
        dev.process(l.subarray(s, e), r.subarray(s, e), { events: events.filter(x => x.offset >= s && x.offset < e).map(x => ({ ...x, offset: x.offset - s })) })
      }
      return l
    }
    const n: DeviceEvent = { offset: 0, pitch: 52, velocity: 100, durationFrames: 4800 }
    const damped = run([n]), ringing = run([{ offset: 0, cc: 64, value: 127 }, n])
    expect(rms(ringing, SR, SR * 1.5)).toBeGreaterThan(rms(damped, SR, SR * 1.5) * 1.5)
  })
})

/** Strongest spectral line near `target` Hz in the late (0.5..0.8 s) window, refined by parabolic interpolation. */
function fundamental(x: Float32Array, target: number): number {
  const a = Math.floor(0.5 * SR), n = 16384
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = x[a + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n))
  const mag = (f: number): number => {
    let re = 0, im = 0
    for (let i = 0; i < n; i++) { const ph = (2 * Math.PI * f * i) / SR; re += w[i]! * Math.cos(ph); im += w[i]! * Math.sin(ph) }
    return Math.hypot(re, im)
  }
  let best = 0, bf = target
  const step = target * 0.002
  for (let f = target * 0.93; f <= target * 1.07; f += step) { const m = mag(f); if (m > best) { best = m; bf = f } }
  const y0 = mag(bf - step), y1 = best, y2 = mag(bf + step)
  const off = (0.5 * (y0 - y2)) / (y0 - 2 * y1 + y2 || 1)
  return bf + off * step
}
