import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { translation, translationAsync } from "./listening.ts"
import { findings } from "./findings.ts"
import { inspect } from "./perception.ts"
import { integrity } from "./lab.ts"
import { RULES, rulesFor } from "./rules.ts"

const sr = 8000
const sine = (hz: number, n: number, amp: number, phase = 0) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / sr + phase))
const rule = RULES["translation.monoBass"]

propTest("stereo bass lost in mono is found even when broadband RMS passes", { maxRuns: 16 },
  property(gen.int({ min: 32, max: 110 }), gen.int({ min: 0, max: 63 }), (hz, phase) => {
    const n = sr
    const bass = sine(hz, n, 0.5, phase * 0.1)
    const high = sine(1000, n, 0.5)
    const left = Float32Array.from({ length: n }, (_, i) => bass[i] + high[i])
    const right = Float32Array.from({ length: n }, (_, i) => -bass[i] + high[i])
    const t = translation([left, right], sr, 0, n)
    const mono = t.profiles.find(p => p.name === "mono")!
    expect(mono.evidence.status).toBe("pass")
    expect(mono.levelChangeDb!).toBeGreaterThan(-6)
    expect(t.monoBass.evidence.rule).toBe("translation.monoBass")
    expect(t.monoBass.originalDbfs!).toBeGreaterThan(rule.minimumSignalDbfs!)
    expect(t.monoBass.lossDb!).toBeLessThan(rule.threshold)
    expect(t.monoBass.evidence.status).toBe("warn")
    expect(mono.warning).toContain("bass")
    expect(mono.warning).toContain("120 Hz")
    expect(mono.monoBass).toBe(t.monoBass)
    const review = findings(inspect([left, right]), integrity([left, right], sr), t, [], [])
    const f = review.find(x => x.id === "translation-mono")!
    expect(f.observation).toContain("bass")
    expect(f.evidence.rule).toBe("translation.monoBass")
    expect((f.evidence.monoBass as { lossDb: number }).lossDb).toBeLessThan(rule.threshold)
    expect(f.rules?.some(e => e.rule === "translation.monoBass" && e.status === "warn")).toBe(true)
  }))

propTest("complete mono bass cancellation warns without broadband RMS", { maxRuns: 10 },
  property(gen.int({ min: 40, max: 95 }), hz => {
    const x = sine(hz, sr, 0.5)
    const t = translation([x, x.map(v => -v)], sr, 0, sr)
    expect(t.monoBass.cancelled).toBe(true)
    expect(t.monoBass.monoDbfs).toBeNull()
    expect(t.monoBass.lossDb).toBeNull()
    expect(t.monoBass.evidence.status).toBe("warn")
    expect(t.monoBass.evidence.note).toContain("cancels")
    expect(t.profiles.find(p => p.name === "mono")!.warning).toContain("bass")
  }))

exampleTest("mono bass rule is shared by translation and review", () => {
  expect(rule.tools).toEqual(["translation", "review"])
  expect(rule.metric).toBe("monoBassLossDb")
  expect(rule.threshold).toBe(-6)
  expect(rule.minimumSignalDbfs).toBe(-60)
  expect(rulesFor("translation").some(r => r.id === "translation.monoBass")).toBe(true)
  expect(rulesFor("review").some(r => r.id === "translation.monoBass")).toBe(true)
  const x = sine(60, sr, 0.25)
  const t = translation([x, x], sr, 0, sr)
  expect(t.rules.some(r => r.id === "translation.monoBass")).toBe(true)
  expect(t.monoBass.minimumBassDbfs).toBeCloseTo(t.profiles[0].rmsDbfs! + rule.minimumRelativeDb, 2)
})

exampleTest("silence, insignificant bass and mono input do not warn", () => {
  const silent = new Float32Array(sr)
  const quiet = translation([silent, silent], sr, 0, sr)
  expect(quiet.monoBass.evidence.status).toBe("unknown")
  expect(quiet.profiles.find(p => p.name === "mono")!.warning).toBeNull()

  // Opposite bass 10 dB below the level gate, with normal centred mid/high content.
  const gate = rule.minimumSignalDbfs!
  const amp = Math.SQRT2 * 10 ** ((gate - 10) / 20)
  const bass = sine(60, sr, amp)
  const high = sine(1000, sr, 0.05)
  const left = Float32Array.from({ length: sr }, (_, i) => bass[i] + high[i])
  const right = Float32Array.from({ length: sr }, (_, i) => -bass[i] + high[i])
  const t = translation([left, right], sr, 0, sr)
  expect(t.monoBass.originalDbfs!).toBeLessThan(gate)
  expect(t.monoBass.evidence.status).toBe("unknown")
  expect(t.monoBass.evidence.note).toContain("gate")
  expect(t.profiles.find(p => p.name === "mono")!.warning).toBeNull()
  const review = findings(inspect([left, right]), integrity([left, right], sr), t, [], [])
  expect(review.some(f => f.id === "translation-mono")).toBe(false)

  const mono = translation([left], sr, 0, sr)
  expect(mono.monoBass.evidence.status).toBe("unknown")
  expect(mono.profiles.find(p => p.name === "mono")!.warning).toBeNull()
})

exampleTest("in-phase bass passes and chunked translation matches synchronous output", async () => {
  const n = sr
  const bass = sine(60, n, 0.5)
  const high = sine(1000, n, 0.25)
  const x = Float32Array.from({ length: n }, (_, i) => bass[i] + high[i])
  const t = translation([x, x], sr, 0, n)
  expect(t.monoBass.evidence.status).toBe("pass")
  expect(Math.abs(t.monoBass.lossDb!)).toBeLessThan(0.1)

  const long = new Float32Array(9 * sr)
  const late = sine(60, 2 * sr, 0.5)
  for (let i = 0; i < late.length; i++) long[7.5 * sr + i] = late[i]
  const stereo = [long, Float32Array.from(long, v => -v)]
  const sync = translation(stereo, sr, 0, long.length)
  let ran = false
  setImmediate(() => { ran = true })
  const asyncResult = await translationAsync(stereo, sr, 0, long.length)
  expect(ran).toBe(true)
  expect(sync.monoBass.evidence.status).toBe("warn")
  expect(asyncResult).toEqual(sync)
})

exampleTest("anti-phase treble by itself does not trigger a bass warning", () => {
  for (const rate of [8000, 48000]) for (const hz of [200, 250, 300, 1000]) {
    const x = Float32Array.from({ length: rate }, (_, i) => .8 * Math.sin(2 * Math.PI * hz * i / rate))
    const t = translation([x, x.map(v => -v)], rate, 0, rate)
    expect(t.monoBass.evidence.status).toBe("unknown")
    expect(t.profiles.find(p => p.name === "mono")!.warning).toBe("Signal cancelled")
  }
})
