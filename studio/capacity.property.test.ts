import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { analyzeTapMetrics, planRenderMemory } from "./bounce.ts"
import { defaultMaskingTracks, MASKING_MAX_TRACKS, MIDI_MAX_TRACKS, soundingTracks } from "./capacity.ts"
import { SCORE_SCHEMA, Soundloop } from "./host.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeMidi } from "./midi.ts"
import { MAX_TRACKS, PPQ, validateScore } from "./score.ts"
import type { Score, Track } from "./types.ts"

const BAR = 4 * PPQ

/** n tracks, each with one one-bar note at its own bar slot: track i sounds in bar i+1 only. */
function staggered(n: number, extra: Partial<Track> = {}): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: BAR, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 90 }] }],
    tracks: Array.from({ length: n }, (_, i) => ({
      id: `t${i}`, name: `Track ${i}`, clips: [{ pattern: "p", at: i * BAR, repeats: 1, transpose: 0 }], ...extra,
    })),
  }
}

/** n tracks sounding together from tick 0. */
function together(n: number): Score {
  const s = staggered(n)
  for (const t of s.tracks) t.clips[0]!.at = 0
  return s
}

propTest("score-validation-accepts-the-full-capacity-and-rejects-one-more", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: MAX_TRACKS + 3 }), n => {
    const score = staggered(n)
    if (n <= MAX_TRACKS) expect(validateScore(score).tracks.length).toBe(n)
    else expect(() => validateScore(score)).toThrow(new RegExp(`track count must be an integer in 1\\.\\.${MAX_TRACKS}`))
  }))

propTest("capacity-is-at-least-64-and-the-host-schema-agrees", { maxRuns: 1 }, property(gen.int({ min: 0, max: 0 }), () => {
  expect(MAX_TRACKS).toBeGreaterThanOrEqual(64)
  expect((SCORE_SCHEMA.properties.tracks as { maxItems: number }).maxItems).toBe(MAX_TRACKS)
}))

propTest("midi-export-never-wraps-channels-it-either-fits-or-states-the-limit", { maxRuns: 20 }, property(
  gen.int({ min: 1, max: MAX_TRACKS }), n => {
    const score = staggered(n)
    if (n > MIDI_MAX_TRACKS) {
      let caught: (Error & { code?: string; details?: { suggestions?: string[] } }) | undefined
      try { encodeMidi(score) } catch (e) { caught = e as typeof caught }
      expect(caught?.code).toBe("MIDI_TRACK_LIMIT")
      expect(caught?.message).toContain(String(n))
      expect(caught?.details?.suggestions?.length).toBeGreaterThan(0)
      return
    }
    const bytes = encodeMidi(score)
    // header says n+1 tracks; every channel-voice status of track i is on channel i
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(dv.getUint16(10)).toBe(n + 1)
    let off = 14, track = -1
    while (off < bytes.length) {
      const len = dv.getUint32(off + 4)
      const end = off + 8 + len
      let i = off + 8
      let statuses = 0
      while (i < end) {
        while (bytes[i]! & 0x80) i++ // delta-time continuation bytes
        i++
        const status = bytes[i++]!
        if (status === 0xff) { i++; let l = 0; while (bytes[i]! & 0x80) l = (l << 7) | (bytes[i++]! & 0x7f); l = (l << 7) | bytes[i++]!; i += l }
        else {
          expect(status & 0xf0).toBeOneOf([0x80, 0x90]) // only note on/off, never a wrapped controller or program change
          expect(status & 15).toBe(track) // track i plays on channel i
          statuses++
          i += 2
        }
      }
      if (track >= 0) expect(statuses).toBe(2) // one note: on + off
      off = end
      track++
    }
    expect(track).toBe(n) // conductor + n track chunks
  }))

propTest("default-masking-selection-never-drops-sounding-tracks-silently", { maxRuns: 40 }, property(
  gen.int({ min: 2, max: MAX_TRACKS }), gen.int({ min: 0, max: MAX_TRACKS }), gen.int({ min: 0, max: 3 }),
  (n, activeRaw, mode) => {
    // `active` tracks sound in bar 1; the rest start at bar 10
    const active = Math.min(n, activeRaw)
    const score = staggered(n)
    score.tracks.forEach((t, i) => { t.clips[0]!.at = i < active ? 0 : 9 * BAR })
    if (mode === 1) score.tracks[0]!.mute = true
    const range = { from: 0, until: 4 * 48000 * 0.5 } // bar 1 at 120 bpm
    const sounding = soundingTracks(score, 0, BAR)
    expect(sounding).toEqual(score.tracks.slice(0, active).filter(t => !t.mute).map(t => t.id))
    let sel: ReturnType<typeof defaultMaskingTracks> | undefined, err: (Error & { code?: string }) | undefined
    try { sel = defaultMaskingTracks(score, range.from, range.until, 48000) } catch (e) { err = e as typeof err }
    if (n <= MASKING_MAX_TRACKS) {
      expect(sel?.source).toBe("all")
      expect(sel?.ids.length).toBe(n)
    } else if (sounding.length >= 2 && sounding.length <= MASKING_MAX_TRACKS) {
      expect(sel?.source).toBe("sounding")
      expect(sel?.ids).toEqual(sounding)
    } else {
      expect(err?.code).toBe("TOO_MANY_TRACKS")
      expect(err?.message).toContain(String(n))
    }
    if (sel) expect(sel.ids.length).toBeLessThanOrEqual(Math.max(n, 0))
  }))

propTest("solo-silences-other-tracks-for-selection", { maxRuns: 6 }, property(gen.int({ min: 17, max: 40 }), n => {
  const score = together(n)
  score.tracks[3]!.solo = true
  expect(soundingTracks(score, 0, BAR)).toEqual(["t3"])
  expect(soundingTracks(score, 480, BAR)).toEqual([])
  expect(soundingTracks(score, 479, BAR)).toEqual(["t3"])
  expect(() => defaultMaskingTracks(score, 0, 96000, 48000)).toThrow(/at most 16 tracks per call/)
}))

propTest("sixty-four-tracks-render-stream-deterministically-inside-the-memory-plan", { maxRuns: 2, timeout: 30000 }, property(
  gen.int({ min: 4096, max: 12000 }),
  async untilFrame => {
    const score = together(MAX_TRACKS)
    const ids = [...score.tracks.map(t => t.id), "master"]
    const options = { untilFrame }
    const plan = planRenderMemory(score, options, ids)
    const small = planRenderMemory(together(8), options, ids.slice(0, 8))
    expect(plan.totalBytes).toBeLessThanOrEqual(plan.budgetBytes)
    expect(plan.stateBytes).toBeGreaterThan(small.stateBytes) // state scales with nodes
    const a = await analyzeTapMetrics(score, options, ids)
    const b = await analyzeTapMetrics(score, options, ids)
    expect(Object.keys(a.taps).sort()).toEqual([...ids].sort())
    for (const id of ids) {
      expect(a.taps[id]).toEqual(b.taps[id]!)
      expect(Number.isFinite(a.taps[id]!.samplePeakDbfs ?? -1)).toBe(true)
    }
    expect(a.taps.master!.samplePeakDbfs).not.toBeNull()
  }))

propTest("host-masking-defaults-to-the-sounding-tracks-and-explains-when-it-cannot", { maxRuns: 3 }, property(
  gen.int({ min: 17, max: MAX_TRACKS }),
  async n => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-capacity-"))
    try {
      const host = new Soundloop(root)
      // tracks 0..2 sound in bar 1, the rest enter later
      const score = staggered(n)
      score.tracks.forEach((t, i) => { t.clips[0]!.at = i < 3 ? 0 : (i + 2) * BAR })
      const session = host.sessions.create(validateScore(score))
      const masked = await host.call("masking", { session, fromBar: 1, untilBar: 2 }) as { selection?: { source: string; tracks: string[]; considered: number } }
      expect(masked.selection).toEqual({ source: "sounding", tracks: ["t0", "t1", "t2"], considered: n })
      // everything sounding at once: refuse with guidance instead of dropping tracks
      const crowded = host.sessions.create(validateScore(together(n)))
      let error: (Error & { code?: string; details?: { suggestions?: string[]; actual?: { soundingInRange: number } } }) | undefined
      try { await host.call("masking", { session: crowded, fromBar: 1, untilBar: 2 }) } catch (e) { error = e as typeof error }
      expect(error?.code).toBe("TOO_MANY_TRACKS")
      expect(error?.details?.actual?.soundingInRange).toBe(n)
      expect(error?.details?.suggestions?.[0]).toContain("tracks")
      // explicit selection above the masking cap is still a clear BAD_TRACKS error
      await expect(host.call("masking", { session: crowded, fromBar: 1, untilBar: 2, tracks: score.tracks.map(t => t.id) }))
        .rejects.toThrow(/2–16 distinct track IDs/)
      await expect(host.call("midi", { session: crowded })).rejects.toThrow(/at most 16 tracks/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }))
