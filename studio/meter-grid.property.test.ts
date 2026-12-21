// One bar grid for every meterMap consumer. A meter change must start on a bar line of the
// meter before it (otherwise a DAW honors it at the tick while bar counting waits for the next
// bar line); mid-bar changes are rejected with the nearest valid ticks, and the renderer's
// plugin transport, live transport, MIDI and DAWproject all read the same validated grid in
// O(log meter points) instead of walking every bar.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { blockTransport } from "./bounce.ts"
import { buildDawproject, parseXml, readZip, xmlAll, type XNode } from "./dawproject.ts"
import { publicError } from "./errors.ts"
import { Soundloop } from "./host.ts"
import { encodeMidi } from "./midi.ts"
import { validate as validateProject, withTimeline } from "./project.ts"
import {
  barAtTick, barStartTick, meterAtTick, meterSegments, PPQ, scoreBarStartFrames, scoreFrameToTick, scoreTickToFrame,
  timingKey, validateScore,
} from "./score.ts"
import { Transport } from "./transport.ts"
import type { MeterPoint, Score } from "./types.ts"

const SR = 48000
const BAR44 = 4 * PPQ
const METERS: [number, number][] = [[4, 4], [3, 4], [6, 8], [7, 8], [5, 4], [2, 2], [9, 16], [1, 1]]
const ticksPerBar = ([n, d]: [number, number]): number => (n * 4 * PPQ) / d

/** Aligned meterMap: `lead` bars of implicit 4/4 before the first point (0 = explicit atTick 0), then up to 5 changes. */
const timingGen = gen.record({
  bpm: gen.int({ min: 40, max: 240 }),
  lead: gen.int({ min: 0, max: 3 }),
  first: gen.int({ min: 0, max: METERS.length - 1 }),
  changes: gen.array(gen.record({ bars: gen.int({ min: 1, max: 4 }), meter: gen.int({ min: 0, max: METERS.length - 1 }) }), { minLength: 0, maxLength: 5 }),
})
type Draw = { bpm: number; lead: number; first: number; changes: { bars: number; meter: number }[] }

function meterMapFrom(d: Draw): MeterPoint[] {
  let tick = d.lead * BAR44
  let cur = METERS[d.first]!
  const map: MeterPoint[] = [{ atTick: tick, numerator: cur[0], denominator: cur[1] }]
  for (const c of d.changes) {
    tick += c.bars * ticksPerBar(cur)
    cur = METERS[c.meter]!
    map.push({ atTick: tick, numerator: cur[0], denominator: cur[1] })
  }
  return map
}

const scoreOf = (meterMap: MeterPoint[], bpm = 120): Score => ({
  version: 1, bpm, meterMap,
  patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }],
}) as Score

/** Independent oracle: bar start ticks by walking bars with the raw map (no score.ts). */
function oracleBars(map: MeterPoint[], count: number): number[] {
  const meterAt = (tick: number): [number, number] => {
    let m: [number, number] = [4, 4]
    for (const p of map) if (p.atTick <= tick) m = [p.numerator, p.denominator]
    return m
  }
  const out = [0]
  for (let b = 1; b < count; b++) out.push(out[b - 1]! + ticksPerBar(meterAt(out[b - 1]!)))
  return out
}
const oracleBarAt = (bars: number[], tick: number): number => {
  let bar = 1
  while (bar < bars.length && bars[bar]! <= tick) bar++
  return bar
}

describe("one bar grid for aligned meter maps", () => {
  propTest("grid-equals-sequential-bar-walk", { maxRuns: 80 }, property(timingGen, gen.int({ min: 0, max: 1_000_000 }), (d, seed) => {
    const map = meterMapFrom(d)
    const score = validateScore(scoreOf(map, d.bpm))
    expect(score.meterMap).toEqual(map) // valid scores are preserved untouched
    const bars = oracleBars(map, 60)
    for (let b = 1; b <= bars.length; b++) {
      expect(barStartTick(b, score)).toBe(bars[b - 1]!)
      expect(barAtTick(bars[b - 1]!, score)).toBe(b)
      if (b > 1) expect(barAtTick(bars[b - 1]! - 1, score)).toBe(b - 1)
    }
    const tick = seed % bars[bars.length - 1]!
    expect(barAtTick(tick, score)).toBe(oracleBarAt(bars, tick))
    // The meter in force at a tick is the meter its bar started with (changes only land on bar lines).
    const barStart = bars[oracleBarAt(bars, tick) - 1]!
    expect(meterAtTick(tick, score)).toEqual(meterAtTick(barStart, score))
    expect(meterSegments(score)[0]!.atTick).toBe(0)
    // Independent of how the call is made: the same answer for a bare meterMap and a full score.
    expect(barStartTick(7, { meterMap: map })).toBe(barStartTick(7, score))
  }))

  propTest("far-away-bars-are-closed-form-not-walked", { maxRuns: 40 }, property(timingGen, gen.int({ min: 1, max: 200_000_000 }), (d, bar) => {
    // A per-bar walk would take hundreds of millions of steps here; the grid answers directly.
    const map = meterMapFrom(d)
    const score = { meterMap: map }
    const last = map[map.length - 1]!
    const lastBar = oracleBars(map, 1 + d.lead + d.changes.reduce((a, c) => a + c.bars, 0) + 1).length
    const lastStart = barStartTick(lastBar, score)
    const tpb = (last.numerator * 4 * PPQ) / last.denominator
    const room = Math.floor((0x0fffffff - lastStart) / tpb) - 1 // stay inside the MAX_TICK timeline
    const far = lastBar + (bar % room)
    expect(barStartTick(far, score)).toBe(lastStart + (far - lastBar) * tpb)
    expect(barAtTick(lastStart + (far - lastBar) * tpb + tpb - 1, score)).toBe(far)
  }))

  exampleTest("a thousand lookups two million bars into a mixed-meter score finish in milliseconds", () => {
    // The old sequential walk is O(bars) per call (~2M steps each: minutes in total); the grid is O(log points).
    const map: MeterPoint[] = [{ atTick: 0, numerator: 3, denominator: 4 }, { atTick: 6 * 2880, numerator: 7, denominator: 8 }, { atTick: 6 * 2880 + 4 * 3360, numerator: 1, denominator: 32 }]
    const score = { meterMap: map }
    const started = performance.now()
    for (let k = 0; k < 1000; k++) {
      const bar = 2_000_000 + k
      const start = barStartTick(bar, score)
      expect(start).toBe(6 * 2880 + 4 * 3360 + (bar - 11) * 120) // bars 11+ are 1/32 (120 ticks)
      expect(barAtTick(start + 119, score)).toBe(bar)
    }
    expect(performance.now() - started).toBeLessThan(5000)
  })

  exampleTest("in-place edits to a meterMap are never served from a stale grid", () => {
    const map: MeterPoint[] = [{ atTick: 0, numerator: 3, denominator: 4 }, { atTick: 3 * 2880, numerator: 4, denominator: 4 }]
    const score = { meterMap: map }
    expect(barStartTick(5, score)).toBe(3 * 2880 + BAR44)
    map[1] = { atTick: 4 * 2880, numerator: 4, denominator: 4 }
    expect(barStartTick(5, score)).toBe(4 * 2880)
    map[1]!.atTick = 5000 // mid-bar now: the next lookup must reject, not reuse the old grid
    expect(() => barStartTick(5, score)).toThrow(/mid-bar/)
    map[1]!.atTick = 5760 // bar 3 is now the first 4/4 bar
    expect(barStartTick(5, score)).toBe(5760 + 2 * BAR44)
  })
})

describe("mid-bar meter changes are rejected with the nearest valid tick", () => {
  const offGrid = gen.record({ d: timingGen, point: gen.int({ min: 0, max: 5 }), off: gen.int({ min: 1, max: 1_000_000 }) })

  /** Shift one aligned point mid-bar of the meter before it; the expected answer comes from the oracle. */
  function shifted({ d, point, off }: { d: Draw; point: number; off: number }) {
    const map = meterMapFrom(d)
    const i = point % map.length
    const prevMeter: [number, number] = i === 0 ? [4, 4] : [map[i - 1]!.numerator, map[i - 1]!.denominator]
    const tpb = ticksPerBar(prevMeter)
    const nextAt = i + 1 < map.length ? map[i + 1]!.atTick : Infinity
    const limit = Math.min(tpb, nextAt - map[i]!.atTick) - 1 // stay between neighbours so only alignment can fail
    const offset = 1 + (off % limit)
    const lineBefore = map[i]!.atTick // already a bar line of the previous meter
    const bad = map.map((p, k) => k === i ? { ...p, atTick: lineBefore + offset } : { ...p })
    const nearest = offset * 2 < tpb ? lineBefore : lineBefore + tpb // ties go to the later bar line
    return { map, bad, i, offset, tpb, lineBefore, nearest }
  }
  const caught = (fn: () => unknown): { code?: string; details?: Record<string, any>; message: string } => {
    try { fn() } catch (e) { return e as never }
    throw Error("expected a throw")
  }

  propTest("validateScore-names-the-nearest-bar-line", { maxRuns: 120 }, property(offGrid, g => {
    const { map, bad, i, nearest, lineBefore, tpb } = shifted(g)
    const err = caught(() => validateScore(scoreOf(bad, g.d.bpm)))
    expect(err.code).toBe("METER_NOT_ON_BAR_LINE")
    expect(err.message).toContain("mid-bar")
    expect(err.message).toContain(`nearest valid atTick is ${nearest}`)
    expect(err.details).toMatchObject({ entity: { kind: "meterMap", index: i, atTick: bad[i]!.atTick }, actual: bad[i]!.atTick, ticksPerBar: tpb })
    expect(err.details!.expected.atTick).toBe(nearest)
    expect(err.details!.barLines.before.atTick).toBe(lineBefore)
    expect(err.details!.barLines.after.atTick).toBe(lineBefore + tpb)
    // The bar number it reports is the real bar of that line.
    // (bars before point i keep the meters before it; a bar is at least 120 ticks long)
    const priorBars = oracleBars(map.slice(0, i), Math.floor(nearest / 120) + 2)
    expect(priorBars).toContain(nearest)
    expect(err.details!.expected.bar).toBe(oracleBarAt(priorBars, nearest))
    // The shared error projection keeps the recovery data.
    expect(publicError(err)).toMatchObject({ code: "METER_NOT_ON_BAR_LINE", expected: { atTick: nearest } })
    // Applying the suggestion (dropping the now-shifted tail) is a valid score.
    const fixed = [...bad.slice(0, i), { ...bad[i]!, atTick: err.details!.expected.atTick }]
    expect(() => validateScore(scoreOf(fixed, g.d.bpm))).not.toThrow()
  }))

  propTest("every-consumer-rejects-the-same-grid-violation", { maxRuns: 40 }, property(offGrid, g => {
    const { bad, i, nearest } = shifted(g)
    const score = scoreOf(bad, g.d.bpm)
    const consumers: Record<string, () => unknown> = {
      barAtTick: () => barAtTick(0, score),
      barStartTick: () => barStartTick(2, score),
      meterAtTick: () => meterAtTick(0, score),
      meterSegments: () => meterSegments(score),
      timingKey: () => timingKey(score),
      scoreBarStartFrames: () => scoreBarStartFrames(score, SR, SR),
      pluginTransport: () => blockTransport(score, SR, 0),
      liveTransport: () => new Transport({ meterMap: bad }),
      midi: () => encodeMidi(score),
      dawproject: () => buildDawproject(score),
    }
    for (const [name, run] of Object.entries(consumers)) {
      const err = caught(run)
      expect(`${name}:${err.code}`).toBe(`${name}:METER_NOT_ON_BAR_LINE`)
      expect(err.details?.entity).toEqual({ kind: "meterMap", index: i, atTick: bad[i]!.atTick })
      expect(err.details?.expected.atTick).toBe(nearest)
    }
  }))

  exampleTest("a first point after tick 0 must sit on a bar line of the default 4/4", () => {
    const err = caught(() => validateScore(scoreOf([{ atTick: 1000, numerator: 3, denominator: 4 }])))
    expect(err.code).toBe("METER_NOT_ON_BAR_LINE")
    expect(err.details).toMatchObject({ entity: { index: 0 }, expected: { atTick: 0, bar: 1 }, barLines: { before: { atTick: 0 }, after: { atTick: BAR44, bar: 2 } } })
    expect(err.message).toContain("default 4/4")
    expect(() => validateScore(scoreOf([{ atTick: 2 * BAR44, numerator: 3, denominator: 4 }]))).not.toThrow()
  })

  exampleTest("6/8 then 3/4 at tick 7680 names bar line 8640 (the old sequential rule silently used it)", () => {
    const err = caught(() => validateScore(scoreOf([{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: 7680, numerator: 3, denominator: 4 }])))
    expect(err.details).toMatchObject({ expected: { atTick: 8640, bar: 4 }, barLines: { before: { atTick: 5760, bar: 3 }, after: { atTick: 8640, bar: 4 } } })
    expect(err.message).toContain("spans ticks 5760..8640 (2880 ticks per bar)")
  })

  exampleTest("the suggested tick does not duplicate the previous meter change", () => {
    const map = [{ atTick: 0, numerator: 4, denominator: 4 }, { atTick: 1, numerator: 3, denominator: 4 }]
    expect(caught(() => validateScore(scoreOf(map))).details?.expected.atTick).toBe(3840)
  })

  exampleTest("a score saved with a mid-bar change is repaired by one meterMap edit using the suggested tick", () => {
    // Revisions are read without validation, so an old session loads; only use of the grid (or the next write) rejects it.
    const old = scoreOf([{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: 7680, numerator: 3, denominator: 4 }])
    const err = caught(() => validateProject(old))
    expect(err.code).toBe("METER_NOT_ON_BAR_LINE")
    const repaired = withTimeline(old, { base: "head", requestId: "repair", meterMap: [{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: err.details!.expected.atTick, numerator: 3, denominator: 4 }] })
    expect(() => validateProject(repaired)).not.toThrow()
    expect(barStartTick(5, repaired)).toBe(3 * 2880 + 2880)
  })

  exampleTest("the host edit path rejects a mid-bar change with recovery details and leaves the head alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "sl-meter-grid-"))
    try {
      const host = new Soundloop(root)
      const { session, revision } = await host.call("create", { source: `return {
        version:1,bpm:120,tracks:[{id:"a",name:"A",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
        patterns:[{id:"p",length:1920,notes:[{id:"n",at:0,duration:240,pitch:60,velocity:84}]}] }` }) as { session: string; revision: string }
      const err = await host.call("edit", { session, base: revision, requestId: "mid-bar", meterMap: [{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: 7680, numerator: 3, denominator: 4 }] })
        .then(() => undefined, e => e as { code?: string })
      expect(publicError(err)).toMatchObject({ code: "METER_NOT_ON_BAR_LINE", expected: { atTick: 8640, bar: 4 } })
      expect(host.sessions.attach(session).head()).toBe(revision)
      await host.call("edit", { session, base: revision, requestId: "aligned", meterMap: [{ atTick: 0, numerator: 6, denominator: 8 }, { atTick: 8640, numerator: 3, denominator: 4 }] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe("renderer, plugin transport, live transport, MIDI and DAWproject share the grid", () => {
  const fullGen = gen.record({ d: timingGen, tempo: gen.int({ min: 40, max: 240 }), frame: gen.int({ min: 0, max: 200 * SR }) })

  propTest("plugin-transport-is-on-the-bar-grid", { maxRuns: 80 }, property(fullGen, ({ d, tempo, frame }) => {
    const score = validateScore({ ...scoreOf(meterMapFrom(d), d.bpm), tempoMap: [{ atTick: 0, bpm: d.bpm }, { atTick: 2 * BAR44, bpm: tempo }] })
    const maxFrame = scoreTickToFrame(40 * BAR44, score, SR)
    const t = blockTransport(score, SR, frame % maxFrame)
    const tick = Math.round(t.songPosBeats * PPQ)
    expect(tick).toBe(scoreFrameToTick(frame % maxFrame, score, SR))
    const bar = barAtTick(tick, score)
    expect(t.barNumber).toBe(bar - 1)
    const start = barStartTick(bar, score)
    expect(t.barStartBeats * PPQ).toBe(start)
    // The meter reported to the plugin is the meter of the bar it is in, and the position sits inside that bar.
    const m = meterAtTick(start, score)
    expect([t.tsigNum, t.tsigDenom]).toEqual([m.numerator, m.denominator])
    expect(tick - start).toBeGreaterThanOrEqual(0)
    expect(tick - start).toBeLessThan(ticksPerBar([m.numerator, m.denominator]))
    expect(t.playing).toBe(true)
  }))

  const parseConductor = (buf: Buffer): { tick: number; num: number; den: number }[] => {
    const readVlq = (b: Buffer, i: number) => { let v = 0; while (b[i]! & 128) v = (v << 7) | (b[i++]! & 127); return [(v << 7) | (b[i++]! & 127), i] as const }
    const off = 14
    const data = buf.subarray(off + 8, off + 8 + buf.readUInt32BE(off + 4))
    const meters: { tick: number; num: number; den: number }[] = []
    let tick = 0, i = 0
    while (i < data.length) {
      const [dt, ni] = readVlq(data, i); tick += dt; i = ni
      if (data[i] !== 0xff) break
      const kind = data[i + 1]
      const [len, nl] = readVlq(data, i + 2)
      if (kind === 0x58) meters.push({ tick, num: data[nl]!, den: 2 ** data[nl + 1]! })
      if (kind === 0x2f) break
      i = nl + len
    }
    return meters
  }

  propTest("midi-and-dawproject-meter-events-sit-on-bar-lines", { maxRuns: 40 }, property(timingGen, d => {
    const score = validateScore(scoreOf(meterMapFrom(d), d.bpm))
    const segs = meterSegments(score)
    const midi = parseConductor(encodeMidi(score))
    expect(midi.map(m => [m.tick, m.num, m.den])).toEqual(segs.map(s => [s.atTick, s.numerator, s.denominator]))
    for (const m of midi) expect(barStartTick(barAtTick(m.tick, score), score)).toBe(m.tick)

    const project = parseXml(new TextDecoder().decode(readZip(buildDawproject(score).archive).find(e => e.name === "project.xml")!.data))
    const auto = xmlAll(project, "TimeSignatureAutomation")[0] as XNode
    const points = auto.kids.map(p => ({ tick: Number(p.attrs.time) * PPQ, num: Number(p.attrs.numerator), den: Number(p.attrs.denominator) }))
    expect(points).toEqual(midi.map(m => ({ tick: m.tick, num: m.num, den: m.den })))
    for (const p of points) expect(barStartTick(barAtTick(p.tick, score), score)).toBe(p.tick)
  }))

  propTest("live-transport-flushes-exactly-on-the-bar-lines", { maxRuns: 60 }, property(timingGen, gen.array(gen.int({ min: 1, max: 2 * BAR44 }), { minLength: 1, maxLength: 12 }), (d, steps) => {
    const map = meterMapFrom(d)
    const score = validateScore(scoreOf(map, d.bpm))
    const t = new Transport({ meterMap: score.meterMap })
    t.play()
    let at = 0
    let applied: string | null = null
    for (const step of steps) {
      const name = `r${at}`
      t.setRevision(name) // held until the playhead crosses a bar line of the score's grid
      const crossed = barAtTick(at + step, score) !== barAtTick(at, score)
      t.advance(step)
      at += step
      if (crossed) applied = name
      expect(t.status().pendingRevision).toBe(crossed ? null : name)
      expect(t.status().revision).toBe(applied)
    }
    expect(t.status().playheadTick).toBe(at)
  }))
})
