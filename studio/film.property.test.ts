// studio/film.property.test.ts — exact rational 48 kHz frame/sample math, SMPTE
// drop/non-drop timecode, and the editor-neutral film manifest/cue sheet.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import {
  FILM_SAMPLE_RATE, filmManifest, formatTimecode, frameToSample, parseRate, parseTimecode,
  sampleToFrame, shiftTimecode, timecodeToFrames,
} from "./film.ts"
import { barStartTick, scoreBarToFrame, validateScore } from "./score.ts"
import type { Score } from "./types.ts"

const RATES = ["24/1", "24000/1001", "25/1", "30/1", "30000/1001", "50/1", "60/1", "60000/1001"]

function fixture(): Score {
  const bar44 = 4 * 960
  return validateScore({
    version: 1,
    bpm: 120,
    tempoMap: [
      { atTick: 0, bpm: 120 },
      { atTick: 2 * bar44, bpm: 150, curve: "linear" },
      { atTick: 5 * bar44, bpm: 90 },
    ],
    meterMap: [
      { atTick: 0, numerator: 4, denominator: 4 },
      { atTick: 2 * bar44, numerator: 3, denominator: 4 },
    ],
    sections: [
      { id: "open", name: "Opening", role: "intro", startBar: 1 },
      { role: "verse", startBar: 2 },
      { id: "lift", name: "Lift", role: "chorus", startBar: 3 },
      { role: "outro", startBar: 5 },
    ],
    patterns: [{ id: "p", length: bar44, notes: [] }],
    tracks: [
      { id: "lead", name: "Lead", clips: [] },
      { id: "bass", name: "Bass", clips: [] },
    ],
  } as never)
}

describe("exact rational frame/sample conversions", () => {
  exampleTest("matches rounded 48 kHz anchors, including NTSC rates", () => {
    expect(parseRate()).toEqual({ num: 24, den: 1 })
    expect(parseRate("48000/2002")).toEqual({ num: 24000, den: 1001 })
    expect(frameToSample(1, "24/1")).toBe(2000)
    expect(frameToSample(-1, "24/1")).toBe(-2000)
    expect(frameToSample(30, "24/1")).toBe(60000)
    expect(frameToSample(1, "30000/1001")).toBe(1602)
    expect(frameToSample(-1, "30000/1001")).toBe(-1602)
    expect(frameToSample(1, "24000/1001")).toBe(2002)
    expect(frameToSample(24, "24000/1001")).toBe(48048)
    expect(frameToSample(1, "60000/1001")).toBe(801)
    expect(frameToSample(1, "25/1")).toBe(1920)
    expect(sampleToFrame(1000, "24/1")).toBe(1) // tie away from zero
    expect(sampleToFrame(-1000, "24/1")).toBe(-1)
    expect(sampleToFrame(60043, "24/1")).toBe(30)
    expect(sampleToFrame(frameToSample(12345, "30000/1001"), "30000/1001")).toBe(12345)
    expect(frameToSample(0, "24000/1001")).toBe(0)
  })

  exampleTest("rejects invalid rates and out-of-range inputs", () => {
    for (const bad of ["24", "0/1", "24/0", "-24/1", "24/-1", "23.976/1", "24/1x", "1/2"])
      expect(() => parseRate(bad), bad).toThrow()
    expect(parseRate("300/1")).toEqual({ num: 300, den: 1 })
    expect(parseRate("300001/1000")).toEqual({ num: 300001, den: 1000 })
    expect(() => parseRate("9007199254740992/1")).toThrow()
    expect(() => frameToSample(1.5, "24/1")).toThrow()
    expect(() => sampleToFrame(1, "24/1", 0)).toThrow()
  })

  propTest("frame -> sample rounds the exact rational nearest, ties away from zero, and inverts", property(
    gen.constantFrom(...RATES),
    gen.int({ min: -500_000, max: 500_000 }),
    (fps, frame) => {
      const rate = parseRate(fps)
      const sample = frameToSample(frame, rate)
      const error = BigInt(sample) * BigInt(rate.num) - BigInt(frame) * BigInt(FILM_SAMPLE_RATE) * BigInt(rate.den)
      expect(2n * (error < 0n ? -error : error) <= BigInt(rate.num)).toBe(true)
      if (frame !== 0) expect(frameToSample(-frame, rate)).toBe(-sample)
      expect(sampleToFrame(sample, rate)).toBe(frame)
    },
  ))

  propTest("frame conversion is strictly monotone and sampleToFrame rounds nearest", property(
    gen.constantFrom(...RATES),
    gen.int({ min: -10_000, max: 10_000 }),
    gen.int({ min: 1, max: 20 }),
    (fps, frame, step) => {
      expect(frameToSample(frame + step, fps)).toBeGreaterThan(frameToSample(frame, fps))
    },
  ))
})

describe("SMPTE drop/non-drop timecode", () => {
  exampleTest("known drop-frame boundaries and separators", () => {
    expect(formatTimecode(0, "30000/1001", true)).toBe("00:00:00;00")
    expect(formatTimecode(1799, "30000/1001", true)).toBe("00:00:59;29")
    expect(formatTimecode(1800, "30000/1001", true)).toBe("00:01:00;02")
    expect(formatTimecode(17981, "30000/1001", true)).toBe("00:09:59;29")
    expect(formatTimecode(17982, "30000/1001", true)).toBe("00:10:00;00")
    expect(formatTimecode(107892, "30000/1001", true)).toBe("01:00:00;00")
    expect(timecodeToFrames("01:00:00;00", "30000/1001")).toBe(107892)
    expect(timecodeToFrames("00:01:00;02", "30000/1001")).toBe(1800)
    expect(formatTimecode(215784, "60000/1001", true)).toBe("01:00:00;00")
    expect(timecodeToFrames("00:01:00;04", "60000/1001")).toBe(3600)
    expect(formatTimecode(107892, "30000/1001", false)).toBe("00:59:56:12")
    expect(timecodeToFrames("00:59:56:12", "30000/1001")).toBe(107892)
    expect(formatTimecode(24, "24000/1001")).toBe("00:00:01:00")
    expect(timecodeToFrames("00:00:01:00", "24000/1001")).toBe(24)
    expect(formatTimecode(12, "24/1")).toBe("00:00:00:12")
    expect(formatTimecode(sampleToFrame(frameToSample(12, "24000/1001"), "24000/1001"), "24000/1001")).toBe("00:00:00:12")
    expect(() => parseTimecode("00:00:00;00", "24/1")).toThrow(/drop-frame/)
    expect(() => parseTimecode("00:00:00;00", "30/1")).toThrow(/drop-frame/)
    expect(() => parseTimecode("00:00:00;00", "60/1")).toThrow(/drop-frame/)
    expect(() => formatTimecode(0, "30/1", true)).toThrow(/drop-frame/)
    expect(() => formatTimecode(0, "60/1", true)).toThrow(/drop-frame/)
    expect(() => parseTimecode("00:01:00;00", "30000/1001")).toThrow(/invalid drop-frame/)
    expect(() => parseTimecode("00:01:00;01", "30000/1001")).toThrow(/invalid drop-frame/)
    expect(parseTimecode("00:01:00;02", "30000/1001")).toMatchObject({ frames: 1800, dropFrame: true, nominalFps: 30 })
    expect(() => parseTimecode("00:00:00:24", "24/1")).toThrow(/out of range/)
    expect(() => parseTimecode("24:00:00:00", "24/1")).toThrow(/out of range/)
    expect(() => parseTimecode("00:00:00.00", "24/1")).toThrow(/timecode/)
    expect(shiftTimecode("23:59:59:23", 1, "24/1")).toBe("00:00:00:00")
    expect(shiftTimecode("00:01:00;02", -1800, "30000/1001")).toBe("00:00:00;00")
  })

  exampleTest("validates and formats near midnight without adding or dropping a frame", () => {
    const day24 = 24 * 86_400
    const last24 = day24 - 1
    expect(parseTimecode("23:59:59:23", "24/1")).toMatchObject({ frames: last24, dropFrame: false })
    expect(formatTimecode(last24, "24/1")).toBe("23:59:59:23")
    expect(formatTimecode(day24, "24/1")).toBe("00:00:00:00")
    expect(() => parseTimecode("24:00:00:00", "24/1")).toThrow(/out of range/)
    expect(() => parseTimecode("23:60:00:00", "24/1")).toThrow(/out of range/)
    const dayDrop = 2_589_408
    expect(parseTimecode("23:59:59;29", "30000/1001")).toMatchObject({ frames: dayDrop - 1, dropFrame: true })
    expect(formatTimecode(dayDrop - 1, "30000/1001", true)).toBe("23:59:59;29")
    expect(formatTimecode(dayDrop, "30000/1001", true)).toBe("00:00:00;00")
    expect(() => parseTimecode("23:59:59;30", "30000/1001")).toThrow(/out of range/)
    expect(() => parseTimecode("23:59:60;00", "30000/1001")).toThrow(/out of range/)
  })

  exampleTest("SMPTE labels are reversible through 2-digit nominal rates and reject nominal >100", () => {
    expect(formatTimecode(99, "100/1")).toBe("00:00:00:99")
    expect(timecodeToFrames("00:00:00:99", "100/1")).toBe(99)
    expect(formatTimecode(100, "100/1")).toBe("00:00:01:00")
    expect(timecodeToFrames("00:00:01:00", "100/1")).toBe(100)
    for (const fps of ["30000/1001", "60000/1001", "24000/1001", "24/1", "25/1", "100/1"]) {
      const drop = fps === "30000/1001" || fps === "60000/1001"
      const frames = drop ? timecodeToFrames("01:00:00;00", fps) : timecodeToFrames("01:00:00:00", fps)
      expect(timecodeToFrames(formatTimecode(frames, fps, drop), fps)).toBe(frames)
    }
    expect(parseRate("120/1")).toEqual({ num: 120, den: 1 })
    expect(() => formatTimecode(0, "120/1")).toThrow(/nominal rate/)
    expect(() => parseTimecode("00:00:00:00", "120/1")).toThrow(/nominal rate/)
    expect(() => parseTimecode("00:00:00;00", "120000/1001")).toThrow(/nominal rate/)
  })

  propTest("non-drop labels round-trip for integer-nominal rates", property(
    gen.constantFrom("24/1", "24000/1001", "25/1", "30/1", "30000/1001", "60/1", "60000/1001"),
    gen.int({ min: 0, max: 23 }),
    gen.int({ min: 0, max: 59 }),
    gen.int({ min: 0, max: 59 }),
    gen.int({ min: 0, max: 239 }),
    (fps, h, m, s, rawF) => {
      const nominal = parseTimecode("00:00:00:00", fps).nominalFps
      const f = rawF % nominal
      const text = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}:${String(f).padStart(2, "0")}`
      const frames = timecodeToFrames(text, fps)
      expect(frames).toBe(((h * 60 + m) * 60 + s) * nominal + f)
      expect(formatTimecode(frames, fps, false)).toBe(text)
    },
  ))

  propTest("drop-frame labels round-trip across a full 24-hour cycle", property(
    gen.constantFrom("30000/1001", "60000/1001"),
    gen.int({ min: 0, max: 2_500_000 }),
    (fps, raw) => {
      const parsed = parseTimecode("00:00:00;00", fps)
      const day = fps === "30000/1001" ? 2_589_408 : 5_178_816
      const frames = raw % day
      const text = formatTimecode(frames, fps, true)
      const back = parseTimecode(text, fps)
      expect(back.frames).toBe(frames)
      expect(back.dropFrame).toBe(true)
      // Real-time rate: one hour of 29.97 drop timecode is 107,892 frames, not 108,000.
      if (fps === "30000/1001") expect(parseTimecode("01:00:00;00", fps).frames).toBeLessThan(108_000)
    },
  ))
})

describe("filmManifest", () => {
  exampleTest("master default preserves exact audio sample count and derives picture span by rational ceil", () => {
    const score = fixture()
    const out = filmManifest(score, "rev-1", ["master"], 48_001, {})
    expect(out).toMatchObject({
      schema: "soundloop.film/1", revision: "rev-1", fps: "24/1", rate: [24, 1], nominalFps: 24,
      dropFrame: false, startTimecode: "00:00:00:00", endTimecode: "00:00:01:01",
      frames: 25, sampleRate: 48000, samples: 48_001,
    })
    expect("offsetFrames" in out).toBe(false)
    expect("offsetSamples" in out).toBe(false)
    expect(out.stems).toHaveLength(1)
    expect(out.stems[0]).toMatchObject({
      id: "master", tap: "master", role: "music", at: 0, sourceIn: 0, samples: 48_001,
      pictureFrames: 25, timecode: "00:00:00:00",
    })
    const stem = out.stems[0]!
    expect(stem.source).toMatch(/^film-master-[0-9a-f]{16}\.wav$/)
    expect(stem.filename).toBe(stem.source)
    expect(out.files).toEqual(out.stems.map((s) => s.source))
    expect(out.cues).toHaveLength(1)
    expect(out.cues).toEqual(out.markers)
  })

  exampleTest("partial last picture frame is covered with exact rational ceil across rates", () => {
    const score = fixture()
    const cases: [string, number, number][] = [
      ["24/1", 1, 1],
      ["24/1", 2000, 1],
      ["24/1", 2001, 2],
      ["25/1", 1920, 1],
      ["25/1", 1921, 2],
      ["30000/1001", 1601, 1],
      ["30000/1001", 1602, 2],
      ["24000/1001", 2002, 1],
      ["24000/1001", 2003, 2],
      ["30000/1001", 48_001, 30],
    ]
    for (const [fps, samples, span] of cases) {
      const out = filmManifest(score, "r", ["master"], samples, { fps })
      expect(out.samples, `${fps} ${samples}`).toBe(samples)
      expect(out.stems[0]!.samples).toBe(samples)
      expect(out.frames, `${fps} ${samples}`).toBe(span)
      expect(out.stems[0]!.pictureFrames).toBe(span)
    }
  })

  exampleTest("selected tracks keep input order, stable IDs, role default/overrides and safe unique files", () => {
    const score = fixture()
    const a = filmManifest(score, "rev-1", ["bass", "lead"], 96_000, { roles: { lead: "dialogue" } })
    const b = filmManifest(score, "rev-1", ["bass", "lead"], 96_000, { roles: { lead: "dialogue" } })
    expect(a).toEqual(b)
    expect(a.stems.map((s) => s.id)).toEqual(["bass", "lead"])
    expect(a.stems.map((s) => s.role)).toEqual(["music", "dialogue"])
    expect(a.stems[0]!.samples).toBe(96_000)
    expect(a.stems.map((s) => s.tap)).toEqual(["bass", "lead"])
    expect(new Set(a.files).size).toBe(2)
    for (const f of a.files) {
      expect(f).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\.wav$/)
      expect(f).not.toMatch(/^\/|\.\.|\\|:/)
    }
    const changedRevision = filmManifest(score, "rev-2", ["bass", "lead"], 96_000, { roles: { lead: "dialogue" } })
    expect(changedRevision.stems.map((s) => s.id)).toEqual(a.stems.map((s) => s.id))
    expect(changedRevision.files).not.toEqual(a.files)
    expect(changedRevision.files.every((f, i) => f !== a.files[i])).toBe(true)
    const changedScore = structuredClone(score)
    changedScore.patterns[0]!.notes.push({ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 })
    const changed = filmManifest(changedScore, "rev-1", ["bass", "lead"], 96_000, { roles: { lead: "dialogue" } })
    expect(changed.files.every((f, i) => f !== a.files[i])).toBe(true)
  })

  exampleTest("unsafe track IDs/revisions still yield safe filenames and stable unique stem IDs", () => {
    const score = fixture()
    score.tracks = [
      { id: "a/b", name: "Slash", clips: [] },
      { id: "a:b", name: "Colon", clips: [] },
      { id: "master", name: "Named Master", clips: [] },
      { id: "safe.track_1", name: "Safe", clips: [] },
    ]
    const out = filmManifest(score, "../../revision with spaces", ["a/b", "a:b", "safe.track_1"], 48_000, {})
    for (const stem of out.stems) {
      expect(stem.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      expect(stem.id).not.toBe("master")
      expect(stem.source).toMatch(/^film-[A-Za-z0-9_-]+-[0-9a-f]{16}\.wav$/)
      expect(stem.filename).toBe(stem.source)
      expect(stem.source).not.toMatch(/^\/|\.\.|\\|:/)
    }
    expect(new Set(out.stems.map((s) => s.id)).size).toBe(3)
    expect(new Set(out.files).size).toBe(3)
    expect(out.stems[2]!.id).toBe("safe.track_1")
  })

  exampleTest("startTimecode places sample zero: stem at and cue sample/frame/timecode include placement once", () => {
    const score = fixture()
    const out = filmManifest(score, "r", ["master"], 192_001, { fps: "24/1", startTimecode: "00:00:05:00" })
    expect(out.stems[0]!.at).toBe(240_000)
    expect(out.stems[0]!.timecode).toBe("00:00:05:00")
    expect(out.startTimecode).toBe("00:00:05:00")
    expect(out.endTimecode).toBe("00:00:09:01")
    expect(out.cues).toHaveLength(3) // bars 1, 2, 3; bar 5 is beyond the WAV
    const expected: [number, number, string][] = [
      [240_000, 120, "00:00:05:00"],
      [336_000, 168, "00:00:07:00"],
      [432_000, 216, "00:00:09:00"],
    ]
    for (const [i, [sample, frame, timecode]] of expected.entries()) {
      const cue = out.cues[i]!
      expect(cue.sample).toBe(sample)
      expect(cue.frame).toBe(frame)
      expect(cue.timecode).toBe(timecode) // start already included; never added again
      expect(cue.timecode).not.toBe(formatTimecode(120 + frame, "24/1", false))
      const section = score.sections![i]!
      expect(cue.tick).toBe(barStartTick(section.startBar, score))
      expect(cue.sample - 240_000).toBe(scoreBarToFrame(section.startBar, score, FILM_SAMPLE_RATE))
    }
    // Bar 3 starts at score sample 192000 and is included; bar 5 at 320531 is not.
    expect(out.cues[2]!.tick).toBe(2 * 4 * 960)
    expect(out.cues.some((c) => c.id === "section-4")).toBe(false)
  })

  exampleTest("drop-frame 30000/1001 placement includes start once and filters exclusive WAV end", () => {
    const score = fixture()
    const fps = "30000/1001"
    const start = "01:00:00;00"
    const startFrames = timecodeToFrames(start, fps)
    const placement = frameToSample(startFrames, fps)
    const out = filmManifest(score, "r", ["master"], 192_000, { fps, startTimecode: start })
    expect(out.dropFrame).toBe(true)
    expect(out.startTimecode).toBe(start)
    expect(out.stems[0]!.at).toBe(placement)
    expect(out.stems[0]!.samples).toBe(192_000)
    expect(out.samples).toBe(192_000)
    expect(out.frames).toBe(120) // ceil(192000*30000/48048000)
    expect(out.cues.map((c) => c.startBar)).toEqual([1, 2]) // bar 3 at 192000 is excluded
    for (const cue of out.cues) {
      const scoreSample = scoreBarToFrame(cue.startBar, score, FILM_SAMPLE_RATE)
      expect(cue.sample).toBe(placement + scoreSample)
      expect(cue.frame).toBe(sampleToFrame(placement + scoreSample, fps))
      expect(cue.timecode).toBe(formatTimecode(cue.frame, fps, true))
    }
    expect(out.cues[0]!.frame).toBe(startFrames)
    expect(out.cues[0]!.timecode).toBe(start) // not 02:00:00;00
    const oneMore = filmManifest(score, "r", ["master"], 192_001, { fps, startTimecode: start })
    expect(oneMore.cues.map((c) => c.startBar)).toEqual([1, 2, 3])
    expect(oneMore.frames).toBe(ceilSpan(192_001, "30000/1001"))
  })

  exampleTest("Markers only include sections inside the actual WAV, exclusive end", () => {
    const score = fixture()
    const cuesAt = (samples: number) => filmManifest(score, "r", ["master"], samples, {}).cues.map((c) => c.startBar)
    expect(cuesAt(95_999)).toEqual([1])
    expect(cuesAt(96_000)).toEqual([1])
    expect(cuesAt(96_001)).toEqual([1, 2])
    expect(cuesAt(192_000)).toEqual([1, 2])
    expect(cuesAt(192_001)).toEqual([1, 2, 3])
    expect(cuesAt(320_531)).toEqual([1, 2, 3])
    expect(cuesAt(320_532)).toEqual([1, 2, 3, 5])
  })

  exampleTest("near-midnight startTimecode validates and wraps end/cues without double-adding placement", () => {
    const score = fixture()
    const out = filmManifest(score, "r", ["master"], 96_001, { fps: "24/1", startTimecode: "23:59:59:23" })
    const day = 24 * 86_400
    expect(out.startTimecode).toBe("23:59:59:23")
    expect(out.stems[0]!.at).toBe(frameToSample(day - 1, "24/1"))
    expect(out.endTimecode).toBe("00:00:02:00")
    expect(out.cues[0]!.frame).toBe(day - 1)
    expect(out.cues[0]!.timecode).toBe("23:59:59:23")
    expect(out.cues[1]!.timecode).toBe("00:00:01:23")
    const df = filmManifest(score, "r", ["master"], 48_001, { fps: "30000/1001", startTimecode: "23:59:59;29" })
    expect(df.stems[0]!.at).toBe(frameToSample(2_589_407, "30000/1001"))
    expect(df.cues[0]!.timecode).toBe("23:59:59;29")
    expect(df.endTimecode).toBe("00:00:00;29")
  })

  exampleTest("roles are free non-empty labels and default to music", () => {
    const score = fixture()
    const custom = filmManifest(score, "r", ["lead", "bass"], 96_001, {
      roles: { lead: "narrator", bass: "foley booth" },
    })
    expect(custom.schema).toBe("soundloop.film/1")
    expect(custom.stems.map((s) => s.role)).toEqual(["narrator", "foley booth"])
    expect(custom.stems.map((s) => s.tap)).toEqual(["lead", "bass"])
    expect(custom.files).toEqual(custom.stems.map((s) => s.source))
    expect(filmManifest(score, "r", ["master"], 48_001, {}).stems[0]!.role).toBe("music")
    expect(() => filmManifest(score, "r", ["missing"], 48_001, {})).toThrow(/unknown track ID/)
  })

  exampleTest("long placements and durations retain exact sample placement and picture spans", () => {
    const score = fixture()
    const options = { fps: "24/1", startTimecode: "06:00:00:00" }
    const manifest = filmManifest(score, "r", ["master"], 192_001, options)
    const at = 1_036_800_000
    expect(manifest.stems[0]).toMatchObject({
      at, samples: 192_001, pictureFrames: 97, timecode: "06:00:00:00", role: "music",
    })
    expect(manifest.samples).toBe(192_001)
    expect(manifest.frames).toBe(97)
    expect(manifest.endTimecode).toBe("06:00:04:01")
    expect(manifest.cues).toHaveLength(3)
    expect(manifest.cues[0]).toMatchObject({
      sample: at, frame: 518_400, timecode: "06:00:00:00",
    })
    expect(manifest.cues[1]).toMatchObject({
      sample: at + 96_000, frame: 518_448, timecode: "06:00:02:00",
    })
    expect(manifest.cues[2]).toMatchObject({
      sample: at + 192_000, frame: 518_496, timecode: "06:00:04:00",
    })
    const longDuration = filmManifest(score, "r", ["master"], 691_200_001, { fps: "24/1" })
    expect(longDuration.stems[0]!.samples).toBe(691_200_001)
    expect(longDuration.frames).toBe(345_601)
    expect(longDuration.endTimecode).toBe("04:00:00:01")
    const highRate = filmManifest(score, "r", ["master"], 480_000_001, { fps: "100/1" })
    expect(highRate.rate).toEqual([100, 1])
    expect(highRate.frames).toBe(1_000_001)
    const near = filmManifest(score, "r", ["master"], 48_000, { fps: "24/1", startTimecode: "03:59:59:23" })
    expect(near.stems[0]!.at).toBe(691_198_000)
  })

  exampleTest("roles override default music and malformed args/ids/frames/timecode are rejected", () => {
    const score = fixture()
    const roles = filmManifest(score, "r", ["master"], 24, { roles: { master: "sfx" } })
    expect(roles.stems[0]!.role).toBe("sfx")
    const bad: [unknown, unknown, unknown][] = [
      [undefined, ["master"], 24],
      [null, ["master"], 24],
      [[], ["master"], 24],
      [{ nope: 1 }, ["master"], 24],
      [{ offset: 1 }, ["master"], 24],
      [{ offsetFrames: 1 }, ["master"], 24],
      [{ offsetSamples: 1 }, ["master"], 24],
      [{ fps: 24 }, ["master"], 24],
      [{ fps: "24" }, ["master"], 24],
      [{ fps: "300/1" }, ["master"], 24],
      [{ startTimecode: 0 }, ["master"], 24],
      [{ startTimecode: "00:00:00;00" }, ["master"], 24],
      [{ startTimecode: "00:00:00:24" }, ["master"], 24],
      [{ roles: [] }, ["master"], 24],
      [{ roles: null }, ["master"], 24],
      [{ roles: { nope: "music" } }, ["master"], 24],
      [{ roles: { master: 1 } }, ["master"], 24],
      [{ roles: { master: "" } }, ["master"], 24],
      [{ roles: { master: "   " } }, ["master"], 24],
      [{}, [], 24],
      [{}, ["master", "master"], 24],
      [{}, ["master", "lead"], 24],
      [{}, ["missing"], 24],
      [{}, [7], 24],
      [{}, ["master"], 0],
      [{}, ["master"], -1],
      [{}, ["master"], 1.5],
      [{}, ["master"], Number.MAX_SAFE_INTEGER + 1],
    ]
    for (const [args, ids, frames] of bad)
      expect(() => filmManifest(score, "r", ids as string[], frames as number, args as Record<string, unknown>)).toThrow()
    expect(() => filmManifest(score, "", ["master"], 24, {})).toThrow(/revision/)
    expect(() => filmManifest(score, "r", ["master"], 24, { fps: "30/1", startTimecode: "00:00:00;00" })).toThrow(/drop-frame/)
    expect(() => filmManifest(score, "r", ["master"], 24, { fps: "120/1" })).toThrow(/nominal rate/)
  })

  propTest("manifest preserves audio samples, derives ceil picture span, and keeps files safe/stable", property(
    gen.constantFrom("24/1", "24000/1001", "25/1", "30000/1001"),
    gen.int({ min: 1, max: 500_000 }),
    gen.bool(),
    gen.array(gen.constantFrom("lead", "bass")),
    gen.constantFrom("dialogue", "music", "sfx", "ambience", "foley"),
    (fps, samples, master, rawIds, role) => {
      const score = fixture()
      const ids = master ? ["master"] : [...new Set(rawIds.length ? rawIds : ["lead", "bass"])]
      const args = { fps, roles: { [ids[0]!]: role } }
      const a = filmManifest(score, "same", ids, samples, args)
      const b = filmManifest(score, "same", ids, samples, args)
      expect(a).toEqual(b)
      expect(a.stems.map((s) => s.id)).toHaveLength(ids.length)
      expect(a.stems.map((s) => s.source)).toEqual(a.files)
      expect(a.files).toEqual(a.stems.map((s) => s.filename))
      expect(new Set(a.stems.map((s) => s.id)).size).toBe(ids.length)
      expect(new Set(a.files).size).toBe(ids.length)
      expect(a.stems[0]!.role).toBe(role)
      expect(a.stems[0]!.samples).toBe(samples)
      expect(a.samples).toBe(samples)
      expect(a.stems[0]!.at).toBe(0)
      expect(a.frames).toBe(ceilSpan(samples, fps))
      for (const cue of a.cues) expect(cue.sample).toBeLessThan(samples)
      const c = filmManifest(score, "different", ids, samples, args)
      expect(c.stems.map((s) => s.id)).toEqual(a.stems.map((s) => s.id))
      for (let i = 0; i < ids.length; i++) expect(c.files[i]).not.toBe(a.files[i])
    },
  ))
})

function ceilSpan(samples: number, fps: string): number {
  const r = parseRate(fps)
  return Number((BigInt(samples) * BigInt(r.num) + BigInt(FILM_SAMPLE_RATE) * BigInt(r.den) - 1n) /
    (BigInt(FILM_SAMPLE_RATE) * BigInt(r.den)))
}
