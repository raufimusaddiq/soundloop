import { analyzeTapMetrics } from "./bounce.ts"
import type { Score } from "./types.ts"
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { MONO_TONE_METHOD, MonoToneMeter, monoTones } from "./mono-tones.ts"
import { translation, translationAsync } from "./listening.ts"
import { masteringEvidence } from "./mastering.ts"
import { inspect } from "./perception.ts"
import { findings } from "./findings.ts"
import { integrity } from "./lab.ts"

const tone = (sr: number, hz: number, amplitude = .25) =>
  Float32Array.from({ length: sr }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / sr))

exampleTest("persistent mono peaks recover RMS, frequency and offsets across streaming boundaries", () => {
  for (const sr of [8000, 44100, 48000, 96000, 192000]) {
    const x = tone(sr, 1318.51)
    const whole = monoTones([x], sr, sr)
    const streamed = new MonoToneMeter(sr, sr)
    for (let i = 0; i < sr; i += 251) {
      const block = x.subarray(i, i + 251)
      streamed.push([block, block])
    }
    expect(streamed.report()).toEqual(whole)
    const p = whole.peaks[0]
    expect(Math.abs(p.hz - 1318.51)).toBeLessThan(sr / whole.windowFrames)
    expect(Math.abs(p.rmsDbfs - 20 * Math.log10(.25 / Math.SQRT2))).toBeLessThan(.2)
    expect(p.fromFrame).toBeGreaterThanOrEqual(sr)
    expect(p.untilFrame).toBeLessThanOrEqual(2 * sr)
    expect(whole.evidence.status).toBe("warn")
  }
})

exampleTest("silence, opposite channels, short input and an isolated attack do not establish persistence", () => {
  const sr = 48000, x = tone(sr, 1850)
  const click = new Float32Array(sr)
  click[6200] = 1
  for (const ch of [[click], [x, x.map(v => -v)], [x.slice(0, 3000)], [new Float32Array(sr)]]) {
    const report = monoTones(ch, sr)
    expect(report.peaks).toEqual([])
    expect(report.evidence.status).toBe("unknown")
  }
})

exampleTest("a short exposed note in a long mix is localized even when filtered loss passes", () => {
  const sr = 48000, x = new Float32Array(sr * 10)
  x.set(tone(sr, 2200).subarray(0, sr / 2), 8 * sr - 12000)
  const t = translation([x], sr, 0, x.length)
  expect(t.profiles.find(p => p.name === "phone")?.warning).toBeNull()
  expect(t.profiles[1].monoTones!.evidence.status).toBe("warn")
  const local = translation([x], sr, 7 * sr, 9 * sr)
  expect(local.profiles[1].monoTones!.peaks[0].fromFrame).toBeGreaterThan(7.6 * sr)
  expect(local.profiles[1].monoTones!.peaks[0].untilFrame).toBeLessThan(8.4 * sr)
  const finding = findings(inspect([x]), integrity([x], sr), t, [], []).find(f => f.id === "mono-tone")
  expect(finding?.rules).toEqual([t.profiles[1].monoTones!.evidence])
  expect(finding?.priority).toBe("context")
})

exampleTest("mastering reports absolute pre/post levels without inferring a limiter fault", () => {
  const sr = 48000
  const m = masteringEvidence([tone(sr, 1175, .08)], [tone(sr, 1175, .24)], sr, "lim", {}, [], 1)
  expect(m.monoTones.premaster.evidence.status).toBe("pass")
  expect(m.monoTones.master.evidence.status).toBe("warn")
  expect(m.advisory).toBe(true)
})

exampleTest("vibrato crossing a bin is tracked; sub-bass is excluded", () => {
  const sr = 48000
  const vibrato = Float32Array.from({ length: sr }, (_, i) =>
    .25 * Math.sin(2 * Math.PI * 1177.73 * i / sr + .9 * Math.sin(2 * Math.PI * 5 * i / sr)))
  expect(monoTones([vibrato], sr).evidence.status).toBe("warn")
  expect(monoTones([tone(sr, 55)], sr).evidence.status).not.toBe("warn")
})

exampleTest("filtered phone peaks exclude lead-in, retain the WAV origin and span internal chunks", () => {
  const sr = 48000, x = new Float32Array(sr * 10)
  x[0] = .9
  x.set(tone(sr, 1318).subarray(0, sr / 2), sr * 8.75)
  const phone = translation([x], sr, sr, x.length, true).profiles.find(p => p.name === "phone")!
  expect(phone.samplePeakFrame!).toBeGreaterThanOrEqual(sr * 8.75)
  expect(phone.truePeakDbtp!).toBeGreaterThanOrEqual(phone.samplePeakDbfs!)
  expect(phone.monoTones!.peaks[0].fromFrame).toBeGreaterThan(sr * 8.6)
  expect(phone.crestDb!).toBeGreaterThan(10)
  const silence = translation([x, x.map(v => -v)], sr, 0, sr, true).profiles.find(p => p.name === "phone")!
  expect(silence.samplePeakFrame).toBeNull()
  expect(silence.truePeakDbtp).toBeNull()
  expect(silence.crestDb).toBeNull()
})

exampleTest("detailed profiles measure both channels after filtering, independently of mono cancellation", () => {
  const sr = 48000, x = tone(sr, 1500)
  const t = translation([x, x.map(v => -v)], sr, 0, sr, true)
  for (const p of t.profiles) {
    expect(p.monoTones!.peaks).toEqual([])
    if (p.mono) {
      expect(p.truePeakDbtp).toBeNull()
      expect(p.monoTones!.channels).toBeUndefined()
    } else {
      expect(p.truePeakDbtp!).toBeGreaterThan(-13)
      expect(p.crestDb!).toBeGreaterThan(2.9)
      expect(p.monoTones!.channels!.left.evidence.status).toBe("warn")
      expect(p.monoTones!.channels!.right.evidence.status).toBe("warn")
    }
  }
})

exampleTest("default translation is light and runs one mono tone analysis reused by original", () => {
  const sr = 48000, x = tone(sr, 1500)
  const t = translation([x, x], sr, 0, sr)
  expect(t.monoToneMethod).toBe(MONO_TONE_METHOD)
  const mono = t.profiles.find(p => p.name === "mono")!
  const original = t.profiles.find(p => p.name === "original")!
  expect(mono.monoTones!.evidence.status).toBe("warn")
  expect("method" in mono.monoTones!).toBe(false)
  expect(original.monoTones).toBe(mono.monoTones)
  for (const name of ["phone", "laptop", "bassLight"]) {
    const p = t.profiles.find(profile => profile.name === name)!
    expect(p.monoTones).toBeUndefined()
  }
  for (const p of t.profiles) {
    expect(p.truePeakDbtp).toBeUndefined()
    expect(p.samplePeakDbfs).toBeUndefined()
    expect(p.samplePeakFrame).toBeUndefined()
    expect(p.crestDb).toBeUndefined()
  }
})

exampleTest("detailed stereo profiles expose channel tones for hard-panned sources", () => {
  const sr = 48000, x = tone(sr, 1500)
  const input = [x, new Float32Array(sr)]
  const laptop = translation(input, sr, 0, sr, true).profiles.find(p => p.name === "laptop")!
  expect(laptop.monoTones!.evidence.status).toBe("pass")
  expect(laptop.monoTones!.channels!.left.evidence.status).toBe("warn")
  expect(laptop.monoTones!.channels!.right.peaks).toEqual([])
  expect(laptop.monoTones!.channels!.right.evidence.status).toBe("unknown")
  const original = translation(input, sr, 0, sr, true).profiles.find(p => p.name === "original")!
  expect(original.monoTones!.channels!.left.evidence.status).toBe("warn")
  expect(original.monoTones!.channels!.right.peaks).toEqual([])
})

exampleTest("mix tone measurements are opt-in and use absolute frames for partial renders", async () => {
  const score: Score = {
    version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n", pitch: 60, velocity: 80, at: 0, duration: 3000 }] }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [{ id: "tone", type: "dsl", params: {}, source:
      "const state={i:0}; function process(l,r,p,s,d,ctx){s.i=s.i+1;const x=0.3*Math.sin(s.i*0.15708);return [x,x]}" }],
    chains: [{ id: "lead-chain", owner: "lead", order: ["tone"] }],
  }
  const options = { fromFrame: 12000, untilFrame: 36000 }
  const plain = await analyzeTapMetrics(score, options, ["lead"])
  expect(plain.monoTones).toBeUndefined()
  const measured = await analyzeTapMetrics(score, options, ["lead"], true)
  for (const id of ["lead", "master"]) {
    const p = measured.monoTones!.get(id)!.peaks[0]
    expect(p.fromFrame).toBeGreaterThanOrEqual(options.fromFrame)
    expect(p.untilFrame).toBeLessThanOrEqual(options.untilFrame)
    expect(Math.abs(p.hz - 1200)).toBeLessThan(12)
  }
})

exampleTest("detailed review surfaces hard-panned and intermittent cues as context", () => {
  const sr = 48000, left = tone(sr, 1500), right = new Float32Array(sr)
  const ch = [left, right]
  const review = () => findings(inspect(ch), integrity(ch, sr), translation(ch, sr, 0, sr, true), [], [])
  const panned = review()
  expect(panned.find(f => f.id === "left-tone")?.observation).toContain("Left channel")
  expect(panned.some(f => f.id === "right-tone")).toBe(false)
  left.fill(0, sr / 10)
  const short = review().find(f => f.id === "left-tone")
  expect(short?.priority).toBe("context")
  expect(short?.observation).toContain("Intermittent")
})

exampleTest("chunked host translation yields and matches synchronous DSP at an eight-second boundary", async () => {
  const sr = 8000, x = new Float32Array(9 * sr)
  x.set(tone(sr, 1500).subarray(0, sr / 2), sr * 7.75)
  const expected = translation([x], sr, 0, x.length, true)
  let ran = false
  setImmediate(() => { ran = true })
  const result = await translationAsync([x], sr, 0, x.length, true)
  expect(ran).toBe(true)
  expect(result).toEqual(expected)
})
