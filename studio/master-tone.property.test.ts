import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { masteringEvidence } from "./mastering.ts"

const sr = 48000
const sine = (hz: number, amplitude: number) =>
  Float32Array.from({ length: sr }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / sr))
const mix = (...parts: Float32Array[]) =>
  parts[0].map((_, i) => parts.reduce((sum, part) => sum + part[i], 0))

exampleTest("master tone warning names frequency/time, stays contextual and matches overall gain", () => {
  const pre = mix(sine(1175, .08), sine(300, .2), sine(1318, .05))
  const post = pre.map(v => v * 2) // +6 dB uniform gain only
  const m = masteringEvidence([pre], [post], sr, "lim", {}, [], 1)
  const peak = m.monoTones.master.peaks[0]
  const warning = m.warnings.find(w => w.includes(`${peak.hz} Hz`) && w.includes(`${peak.atMs} ms`))
  expect(warning).toBeDefined()
  expect(warning).toContain("context")
  expect(warning!.toLowerCase()).toContain("advisory")
  expect(warning).toContain("programme RMS")
  expect(warning).toMatch(/matched same-frequency\/time change -?0(\.0\d*)? dB/i)
  const tone = m.evidence.find(e => e.rule === "translation.monoTone")!
  expect(tone.note).toContain("Advisory context")
  expect(tone.note).toContain("matched tone change 0 dB")
  expect(Object.keys(m).sort()).toEqual([
    "advisory", "alignment", "crest", "evidence", "gainReduction", "interpretation",
    "monoTones", "rules", "transients", "warnings",
  ])
  expect(m.monoTones.matched?.matchedDeltaDb).toBeCloseTo(0, 1)
})

exampleTest("matched comparison measures the master frequency/time even when another premaster note dominates the band", () => {
  const pre = mix(sine(1175, .05), sine(1318, .1), sine(300, .1))
  const post = mix(sine(1175, .25), sine(1318, .1), sine(300, .1))
  const m = masteringEvidence([pre], [post], sr, "lim", {}, [], 1)
  expect(m.monoTones.premaster.peaks[0].hz).toBeCloseTo(1318, -2)
  const peak = m.monoTones.master.peaks[0]
  expect(peak.hz).toBeCloseTo(1175, -2)
  const tone = m.evidence.find(e => e.rule === "translation.monoTone")!
  expect(tone.status).toBe("warn")
  expect(tone.note).toContain(`${peak.hz} Hz at ${peak.atMs} ms`)
  expect(tone.note).toMatch(/matched tone change \d+\.\d+ dB/)
  const matched = Number(tone.note!.match(/matched tone change (-?\d+\.\d+)/)![1])
  expect(matched).toBeGreaterThan(5)
  expect(m.warnings.some(w => w.includes(`${peak.hz} Hz`) && w.includes(`${peak.atMs} ms`) && w.toLowerCase().includes("matched same-frequency/time change"))).toBe(true)
})

exampleTest("master tone warning degrades cleanly when premaster has no measurable programme", () => {
  const post = sine(1175, .25)
  const m = masteringEvidence([new Float32Array(sr)], [post], sr, "lim", {}, [], 1)
  expect(m.monoTones.master.evidence.status).toBe("warn")
  expect(m.evidence.find(e => e.rule === "translation.monoTone")!.note).toBeUndefined()
  expect(m.warnings.some(w => w.includes(`${m.monoTones.master.peaks[0].hz} Hz`) && w.includes("comparison unavailable"))).toBe(true)
})

exampleTest("matched tone uses the measured lag and preserves intermittent context", () => {
  const pre = sine(1200, .08)
  for (let i = 10000; i < 14800; i++) pre[i] += .24 * Math.sin(2 * Math.PI * 2200 * i / sr)
  pre.fill(0, sr - 512)
  pre.fill(0, 0, 512)
  const post = new Float32Array(sr)
  post.set(pre.subarray(0, sr - 310), 310)
  const result = masteringEvidence([pre], [post], sr, "lim", {}, [], 1)
  expect(result.alignment.lagFrames).toBe(310)
  expect(result.monoTones.matched?.matchedDeltaDb).toBeCloseTo(0, 1)
  const note = result.evidence.find(e => e.rule === "translation.monoTone")?.note
  expect(note).toContain("Intermittent")
  expect(note).toContain("matched tone")
})
