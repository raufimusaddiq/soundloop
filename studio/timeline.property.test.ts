// Shared timeline semantics: every consumer of tempoMap/meterMap (live preview, native
// transport, planBounce, masking selection, MIDI export, compose helpers, stem cache)
// agrees with the authoritative score.ts mapper, including 3/4 and linear tempo ramps.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { buildDaemon } from "./audio/build.ts"
import { bounce, bouncePlan } from "./bounce.ts"
import { StemCache, stemKeys } from "./cache.ts"
import { defaultMaskingTracks, MASKING_MAX_TRACKS, soundingTracksInFrames } from "./capacity.ts"
import { planBounce } from "./host.ts"
import { barRange } from "./listening.ts"
import { compileGraph } from "./mixer.ts"
import { encodeMidi, MIDI_LINEAR_TEMPO_STEPS, MIDI_MAX_TEMPO_EVENTS, midiTempoEvents } from "./midi.ts"
import * as music from "./music.ts"
import { hasCCompiler } from "./plugins/build.ts"
import {
  barAtTick, barStartTick, meterSegments, PPQ, scoreBarFrames, scoreBarStartAtOrAfter, scoreBarStartFrames,
  scoreFrameToTick, scoreTickToFrame, scoreTickToSeconds, tempoSegments, validateScore, type TimingLike,
} from "./score.ts"
import { NativeTransport, Transport } from "./transport.ts"
import type { MeterPoint, Score, TempoPoint } from "./types.ts"

const SR = 48000
const METERS: [number, number][] = [[4, 4], [3, 4], [6, 8], [7, 8], [5, 4], [2, 2]]

/** Random timing: up to 4 tempo points (step or linear) and up to 3 bar-aligned meter changes. */
const timingGen = gen.record({
  bpm: gen.int({ min: 40, max: 240 }),
  tempos: gen.array(gen.record({ gap: gen.int({ min: 1, max: 4 * 3840 }), bpm: gen.int({ min: 40, max: 240 }), linear: gen.bool() }), { minLength: 0, maxLength: 4 }),
  firstLinear: gen.bool(),
  meters: gen.array(gen.record({ bars: gen.int({ min: 1, max: 4 }), meter: gen.int({ min: 0, max: METERS.length - 1 }) }), { minLength: 0, maxLength: 3 }),
  firstMeter: gen.int({ min: 0, max: METERS.length - 1 }),
})
function timingFrom(d: { bpm: number; tempos: { gap: number; bpm: number; linear: boolean }[]; firstLinear: boolean; meters: { bars: number; meter: number }[]; firstMeter: number }): TimingLike {
  const tempoMap: TempoPoint[] = [{ atTick: 0, bpm: d.bpm, ...(d.firstLinear && d.tempos.length ? { curve: "linear" as const } : {}) }]
  let at = 0
  for (const [i, t] of d.tempos.entries()) {
    at += t.gap
    tempoMap.push({ atTick: at, bpm: t.bpm, ...(t.linear && i < d.tempos.length - 1 ? { curve: "linear" as const } : {}) })
  }
  const [n0, d0] = METERS[d.firstMeter]!
  const meterMap: MeterPoint[] = [{ atTick: 0, numerator: n0, denominator: d0 }]
  let tick = 0, cur = meterMap[0]!
  for (const m of d.meters) {
    tick += m.bars * (cur.numerator * 4 * PPQ) / cur.denominator
    const [n, den] = METERS[m.meter]!
    cur = { atTick: tick, numerator: n, denominator: den }
    meterMap.push(cur)
  }
  return { bpm: d.bpm, tempoMap, meterMap }
}

const score = (timing: TimingLike, extra: Partial<Score> = {}): Score => validateScore({
  version: 1, ...timing,
  patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }, { id: "m", at: 960, duration: 480, pitch: 67, velocity: 90 }] }],
  tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 3, transpose: 0 }] }],
  ...extra,
} as Score)

/** Brute-force bar starts (frames) by walking bars with the authoritative mapper. */
function bruteBarFrames(t: TimingLike, upTo: number): number[] {
  const out: number[] = []
  for (let bar = 1; ; bar++) {
    const f = scoreTickToFrame(barStartTick(bar, t), t, SR)
    out.push(f)
    if (f >= upTo) return out
  }
}

describe("compose and helper timing equals the authoritative mapper", () => {
  propTest("music-tick-frame-seconds-bpm-bar-match-score", { maxRuns: 60 }, property(timingGen, gen.int({ min: 0, max: 40 * 3840 }), (d, tick) => {
    const t = timingFrom(d)
    score(t) // the generated timing is a valid score
    const f = scoreTickToFrame(tick, t, SR)
    expect(music.tickToFrame(tick, t, SR)).toBe(f)
    // A bare tempo map array (bpm from its first point) is the same timing.
    expect(music.tickToFrame(tick, t.tempoMap!, SR)).toBe(f)
    expect(music.frameToTick(f, t, SR)).toBe(scoreFrameToTick(f, t, SR))
    expect(Math.abs(music.frameToTick(f, t, SR) - tick)).toBeLessThanOrEqual(1)
    expect(music.tickToSeconds(tick, t)).toBe(scoreTickToSeconds(tick, t))
    expect(music.barAt(tick, t)).toBe(barAtTick(tick, t))
    expect(music.barTick(music.barAt(tick, t), t)).toBeLessThanOrEqual(tick)
    const bpm = music.bpmAt(tick, t)
    expect(bpm).toBeGreaterThanOrEqual(Math.min(...tempoSegments(t).map(s => s.bpm)) - 1e-9)
    expect(bpm).toBeLessThanOrEqual(Math.max(...tempoSegments(t).map(s => s.bpm)) + 1e-9)
  }))

  exampleTest("constant bpm keeps the legacy helper results", () => {
    expect(music.tickToFrame(960, 120, 48000)).toBe(24000)
    expect(music.frameToTick(24000, 120, 48000)).toBe(960)
    expect(music.tickToFrame(3840, [{ atTick: 0, bpm: 120 }, { atTick: 1920, bpm: 60 }], 48000)).toBe(48000 + 96000)
    expect(() => music.tickToFrame(0, [{ atTick: 5, bpm: 120 }], 48000)).toThrow(/tick 0/)
  })
})

describe("bar ranges, live preview windows and planBounce tails follow tempoMap + meterMap", () => {
  propTest("bar-range-and-next-bar-start-match-brute-force", { maxRuns: 60 }, property(timingGen, gen.int({ min: 1, max: 12 }), gen.int({ min: 1, max: 6 }), gen.int({ min: 0, max: 30 * SR }),
    (d, fromBar, len, frame) => {
      const t = timingFrom(d)
      const r = scoreBarFrames(t, fromBar, fromBar + len, SR)
      expect(r.fromFrame).toBe(scoreTickToFrame(barStartTick(fromBar, t), t, SR))
      expect(r.untilFrame).toBe(scoreTickToFrame(barStartTick(fromBar + len, t), t, SR))
      // listening.barRange (used by masking/phase/audition) is the same window live.prepare renders
      expect(barRange({ ...t }, SR, fromBar, fromBar + len)).toEqual({ fromFrame: r.fromFrame, untilFrame: r.untilFrame })
      const starts = bruteBarFrames(t, frame)
      const next = scoreBarStartAtOrAfter(frame, t, SR)
      expect(next).toBe(starts.find(f => f >= frame)!)
      const listed = scoreBarStartFrames(t, SR, frame)
      if (listed) expect(listed.find(f => f >= frame)).toBe(next)
    }))

  exampleTest("planBounce tail warning measures from the real last bar end in 3/4 with a linear ramp", () => {
    const t: TimingLike = { bpm: 90, tempoMap: [{ atTick: 0, bpm: 90, curve: "linear" }, { atTick: 2880 * 2, bpm: 150 }], meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] }
    // Last note ends exactly on the downbeat of bar 3 (3/4): no partial bar.
    const s = score(t, {
      patterns: [{ id: "p", length: 2880 * 2, notes: [{ id: "n", at: 2880 * 2 - 480, duration: 480, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    })
    const bar3 = scoreTickToFrame(barStartTick(3, s), s, SR)
    const exact = planBounce(s, { untilFrame: bar3 })
    expect(exact.plan.scoreEndFrame).toBe(bar3)
    const { plan, warning } = planBounce(s, {})
    expect(plan.untilFrame).toBeGreaterThan(bar3)
    // The old constant 4/4 grid at 90 bpm put the "last bar end" at 256000, beyond the tail, and stayed silent.
    expect(warning).toBe(`default tail extends the render ${((plan.untilFrame - bar3) / SR).toFixed(3)}s beyond the last bar; pass maxSeconds or untilFrame to trim`)
  })
})

describe("transport bar boundaries follow the meterMap", () => {
  exampleTest("revision swaps flush on 3/4 bar lines, not on the 4/4 grid", () => {
    const t = new Transport({ meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] })
    t.setRevision("a")
    t.play()
    t.setRevision("b")
    t.advance(2880 - 1) // still inside 3/4 bar 1
    expect(t.status().pendingRevision).toBe("b")
    t.advance(1) // the 3/4 downbeat (tick 2880 is not a 4/4 bar line)
    expect([t.status().revision, t.status().pendingRevision]).toEqual(["b", null])
    t.setRevision("c")
    t.advance(3840 - 2880) // tick 3840: a 4/4 bar line, but mid-bar in 3/4
    expect(t.status().pendingRevision).toBe("c")
    t.align(5760) // daemon telemetry crossing the next 3/4 line
    expect(t.status().revision).toBe("c")
  })

  exampleTest("default Transport keeps the 4/4 grid", () => {
    const t = new Transport()
    t.setRevision("a"); t.play(); t.setRevision("b")
    t.advance(2880)
    expect(t.status().pendingRevision).toBe("b")
    t.advance(960)
    expect(t.status().revision).toBe("b")
  })
})

describe("MIDI export approximates linear tempo with bounded, exact-at-boundary events", () => {
  propTest("midi-tempo-events-track-score-seconds", { maxRuns: 60 }, property(timingGen, d => {
    const t = timingFrom(d)
    const events = midiTempoEvents(t)
    const segs = tempoSegments(t)
    expect(events[0]!.tick).toBe(0)
    for (let i = 1; i < events.length; i++) expect(events[i]!.tick).toBeGreaterThan(events[i - 1]!.tick)
    expect(events.length).toBeLessThanOrEqual(segs.length * MIDI_LINEAR_TEMPO_STEPS)
    // Step maps (and constant tempo) export exactly one event per segment, as before.
    if (!segs.some((s, i) => s.curve === "linear" && segs[i + 1] && segs[i + 1]!.bpm !== s.bpm)) {
      expect(events.map(e => e.tick)).toEqual(segs.map(s => s.atTick))
      expect(events.map(e => e.usPerQuarter)).toEqual(segs.map(s => Math.round(60_000_000 / s.bpm)))
    }
    // Integrating the exported tempo lands every event boundary on the score's own time.
    let seconds = 0
    for (let i = 0; i < events.length; i++) {
      expect(Math.abs(seconds - scoreTickToSeconds(events[i]!.tick, t))).toBeLessThan(1e-4)
      const next = events[i + 1]?.tick ?? events[i]!.tick + 3840
      seconds += ((next - events[i]!.tick) / PPQ) * events[i]!.usPerQuarter / 1e6
      // Inside a sub-step the drift is bounded by the ramp curvature over that sub-step (well under 1 ms for 40..240 bpm ramps).
      const mid = Math.floor((events[i]!.tick + next) / 2)
      const midSeconds = scoreTickToSeconds(events[i]!.tick, t) + ((mid - events[i]!.tick) / PPQ) * events[i]!.usPerQuarter / 1e6
      expect(Math.abs(midSeconds - scoreTickToSeconds(mid, t))).toBeLessThan(1e-3)
    }
  }))

  exampleTest("a linear ramp is no longer exported as a single step", () => {
    const s = score({ bpm: 60, tempoMap: [{ atTick: 0, bpm: 60, curve: "linear" }, { atTick: 3840, bpm: 180 }] })
    const events = midiTempoEvents(s)
    expect(events.length).toBeGreaterThan(2)
    expect(events.at(-1)).toEqual({ tick: 3840, usPerQuarter: Math.round(60_000_000 / 180) })
    const bytes = encodeMidi(s)
    const setTempo = [...bytes.keys()].filter(i => bytes[i] === 0xff && bytes[i + 1] === 0x51 && bytes[i + 2] === 3).length
    expect(setTempo).toBe(events.length)
  })

  exampleTest("a map needing too many tempo events is rejected with guidance", () => {
    const tempoMap: TempoPoint[] = []
    for (let i = 0; i < 200; i++) tempoMap.push({ atTick: i * 3840 * 4, bpm: i % 2 ? 180 : 60, curve: "linear" })
    let err: (Error & { code?: string; details?: { suggestions?: string[] } }) | undefined
    try { midiTempoEvents({ bpm: 60, tempoMap }) } catch (e) { err = e as typeof err }
    expect(err?.code).toBe("MIDI_TEMPO_EVENTS")
    expect(err?.message).toContain(String(MIDI_MAX_TEMPO_EVENTS))
    expect(err?.details?.suggestions?.join(" ")).toMatch(/dawproject/)
  })
})

describe("masking default selection uses mapped frames and audio clips", () => {
  const many = (timing: TimingLike, audioAt?: { tick?: number; frame?: number }): Score => {
    const tracks = Array.from({ length: MASKING_MAX_TRACKS + 2 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, clips: [{ pattern: "p", at: 40 * 3840, repeats: 1, transpose: 0 }] }))
    tracks[0]!.clips[0]!.at = 0
    tracks[1]!.clips[0]!.at = 0
    const s = score(timing, { tracks, patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 100 }] }] })
    if (audioAt) {
      ;(s.tracks[2] as Score["tracks"][number]).clips = []
      s.tracks[2]!.audioClips = [{ id: "c", asset: "a".repeat(64), anchor: audioAt as { tick: number } }]
      s.assets = [{ id: "a".repeat(64), hash: "a".repeat(64) }]
    }
    return s
  }

  exampleTest("tracks are selected by the score's tempo map, not a constant bpm", () => {
    // Bar 2 starts at 2 s under 120 bpm; at 60 bpm from tick 0 it starts at 4 s. A note at bar 41 never sounds.
    const t: TimingLike = { bpm: 120, tempoMap: [{ atTick: 0, bpm: 60 }] }
    const s = many(t)
    s.tracks[3]!.clips[0]!.at = 3840 // bar 2
    const bar1 = scoreBarFrames(s, 1, 2, SR)
    expect(defaultMaskingTracks(s, bar1.fromFrame, bar1.untilFrame, SR).ids).toEqual(["t0", "t1"])
    const bar2 = scoreBarFrames(s, 2, 3, SR)
    expect(soundingTracksInFrames(s, bar2.fromFrame, bar2.untilFrame, SR)).toEqual(["t3"])
  })

  exampleTest("audio clips count as sounding (known length, unknown length conservatively)", () => {
    const t: TimingLike = { bpm: 100, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] }
    const s = many(t, { tick: 2880 }) // bar 2 in 3/4
    const bar2 = scoreBarFrames(s, 2, 3, SR)
    const bar1 = scoreBarFrames(s, 1, 2, SR)
    const bar3 = scoreBarFrames(s, 3, 4, SR)
    const short = (asset: string) => asset === "a".repeat(64) ? { frames: 1000, rate: SR } : undefined
    expect(soundingTracksInFrames(s, bar1.fromFrame, bar1.untilFrame, SR, short)).toEqual(["t0", "t1"])
    expect(soundingTracksInFrames(s, bar2.fromFrame, bar2.untilFrame, SR, short)).toEqual(["t2"])
    expect(soundingTracksInFrames(s, bar3.fromFrame, bar3.untilFrame, SR, short)).toEqual([]) // 1000-frame clip ended
    // Unknown asset length: counted from its start onward rather than dropped.
    expect(soundingTracksInFrames(s, bar3.fromFrame, bar3.untilFrame, SR)).toEqual(["t2"])
    const both = scoreBarFrames(s, 1, 3, SR)
    expect(defaultMaskingTracks(s, both.fromFrame, both.untilFrame, SR, short)).toEqual({ ids: ["t0", "t1", "t2"], source: "sounding", considered: MASKING_MAX_TRACKS + 2 })
  })
})

describe("stem cache keys fold in timing and other sound-changing state", () => {
  const keysOf = (s: Score, aux?: Map<string, string[]>) => stemKeys(s, compileGraph(s), SR, SR, undefined, 0, SR, aux)

  propTest("any tempo or meter change changes every stem key at a fixed end", { maxRuns: 30 }, property(timingGen, timingGen, (a, b) => {
    const ta = timingFrom(a), tb = timingFrom(b)
    const sa = score(ta), sb = score(tb)
    const same = JSON.stringify([ta.bpm, ta.tempoMap, ta.meterMap]) === JSON.stringify([tb.bpm, tb.tempoMap, tb.meterMap])
    const ka = keysOf(sa), kb = keysOf(sb)
    expect(ka.size).toBeGreaterThan(0)
    for (const [id, k] of ka) expect(k === kb.get(id)).toBe(same)
  }))

  exampleTest("meter-only changes (4/4 -> 3/4) and requested aux buses change keys", () => {
    const s = score({ bpm: 120 })
    const m = score({ bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] })
    expect(keysOf(s).get("lead")).not.toBe(keysOf(m).get("lead"))
    const aux = new Map([["lead", ["aux:x#1"]]])
    expect(keysOf(s).get("lead")).not.toBe(keysOf(s, aux).get("lead"))
    expect(keysOf(s).get("master")).not.toBe(keysOf(s, aux).get("master")) // downstream inherits through input keys
  })

  exampleTest("cross-track choke peers fold in node state (mute) and frozen track state", () => {
    const ms = (id: string) => ({ id, type: "stock.multisampler", preset: "stock.keys", params: {} })
    const base = score({ bpm: 120 }, {
      tracks: [
        { id: "a", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { id: "b", name: "B", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      ],
      devices: [ms("ma"), ms("mb")] as Score["devices"],
      chains: [{ id: "ca", owner: "a", order: ["ma"] }, { id: "cb", owner: "b", order: ["mb"] }],
    })
    const muted = structuredClone(base)
    muted.tracks[1]!.mute = true
    expect(keysOf(base).get("a")).not.toBe(keysOf(muted).get("a"))
    const overlap = structuredClone(base)
    overlap.tracks[0]!.allowOverlap = true
    expect(keysOf(base).get("a")).not.toBe(keysOf(overlap).get("a"))
  })

  exampleTest("warm StemCache never replays a stale stem after a tempo change at a fixed end (regression)", async () => {
    const s = score({ bpm: 120 })
    const cache = new StemCache()
    const opts = { sampleRate: SR, untilFrame: SR }
    await bounce(s, { ...opts, cache })
    for (const t of [
      { bpm: 120, tempoMap: [{ atTick: 0, bpm: 120 }, { atTick: 480, bpm: 60 }] },
      { bpm: 120, tempoMap: [{ atTick: 0, bpm: 120, curve: "linear" as const }, { atTick: 3840, bpm: 200 }], meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] },
      { bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] },
    ]) {
      const next = { ...s, ...t } as Score
      expect(bouncePlan(next, opts).untilFrame).toBe(SR) // fixed end: same frame count as the cached render
      const warm = await bounce(next, { ...opts, cache }), cold = await bounce(next, opts)
      expect(Buffer.from(warm[0].buffer).equals(Buffer.from(cold[0].buffer))).toBe(true)
      expect(Buffer.from(warm[1].buffer).equals(Buffer.from(cold[1].buffer))).toBe(true)
    }
  })
})

const run = hasCCompiler() ? describe : describe.skip
run("NativeTransport places bars with the score mapper", () => {
  const audio = (frames: number): [Float32Array, Float32Array] => {
    const x = Float32Array.from({ length: frames }, (_, i) => 0.25 * Math.sin(i / 20))
    return [x, x]
  }
  const fails = async (p: Promise<unknown>): Promise<Error & { code?: string }> => { try { await p } catch (e) { return e as Error } throw new Error("expected rejection") }

  exampleTest("3/4 at constant tempo: ticks/frames match score.ts and swaps quantize per 3/4 bar", async () => {
    const bin = buildDaemon().bin
    const timing: TimingLike = { bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] }
    const nt = await NativeTransport.open({ bpm: 120, timing, fromBar: 2, device: "offline", bin, bufferFrames: 512 })
    try {
      const r = scoreBarFrames(timing, 2, 5, SR)
      expect(nt.barTick(3)).toBe(barStartTick(3, timing))
      expect(nt.frameOf(nt.barTick(3))).toBe(scoreTickToFrame(barStartTick(3, timing), timing, SR) - r.fromFrame)
      expect(nt.tickOf(nt.frameOf(5000))).toBe(5000)
      let st = await nt.hotSwapRevision(audio(r.untilFrame - r.fromFrame), { revision: "a" })
      expect(st.swapQuantum).toBe("bar")
      expect(st.durationTicks).toBe(r.untilTick)
      await nt.setLoop(2, 5)
      await nt.play()
      await nt.daemon.call({ cmd: "pump", frames: 1000 })
      await nt.hotSwapRevision(audio(r.untilFrame - r.fromFrame), { revision: "b" })
      const bar = nt.frameOf(nt.barTick(3)) // 1.5 s = 72000 frames (a 4/4 grid would say 96000)
      await nt.daemon.call({ cmd: "pump", frames: bar - 1000 - 600 })
      st = await nt.status()
      expect(st.activeRevision).toBe("a")
      await nt.daemon.call({ cmd: "pump", frames: 1200 })
      st = await nt.status()
      expect(st.activeRevision).toBe("b")
    } finally { await nt.close() }
  }, 60_000)

  exampleTest("linear tempo: unequal bars swap on the loop wrap, and without a loop a quantized swap is refused", async () => {
    const bin = buildDaemon().bin
    const timing: TimingLike = { bpm: 90, tempoMap: [{ atTick: 0, bpm: 90, curve: "linear" }, { atTick: 2880 * 3, bpm: 180 }], meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }] }
    const nt = await NativeTransport.open({ bpm: 90, timing, device: "offline", bin, bufferFrames: 512 })
    try {
      const r = scoreBarFrames(timing, 1, 4, SR)
      for (const tick of [0, 1000, 2880, 5000, 8640]) expect(nt.frameOf(tick)).toBe(scoreTickToFrame(tick, timing, SR))
      let st = await nt.hotSwapRevision(audio(r.untilFrame), { revision: "a" })
      expect(st.swapQuantum).toBe("loop")
      await nt.play()
      const refused = await fails(nt.hotSwapRevision(audio(r.untilFrame), { revision: "b" }))
      expect(refused.code).toBe("TRANSPORT_SWAP_UNQUANTIZABLE")
      // Even a one-bar replacement would be scheduled on the active unequal grid.
      const shorter = await fails(nt.hotSwapRevision(audio(nt.frameOf(nt.barTick(2))), { revision: "short" }))
      expect(shorter.code).toBe("TRANSPORT_SWAP_UNQUANTIZABLE")
      // An unquantized swap still works without a loop.
      st = await nt.hotSwapRevision(audio(r.untilFrame), { revision: "b", quantizeToBar: false })
      expect(st.activeRevision).toBe("b")
      await nt.setLoop(2, 4)
      await nt.seek({ tick: nt.barTick(2) })
      await nt.play()
      await nt.hotSwapRevision(audio(r.untilFrame), { revision: "c" })
      const toWrap = r.untilFrame - nt.frameOf(nt.barTick(2))
      await nt.daemon.call({ cmd: "pump", frames: toWrap - 600 })
      expect((await nt.status()).activeRevision).toBe("b")
      await nt.daemon.call({ cmd: "pump", frames: 1200 })
      expect((await nt.status()).activeRevision).toBe("c")
    } finally { await nt.close() }
  }, 60_000)
})
