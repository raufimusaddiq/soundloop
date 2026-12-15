import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounce } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { compileDsl } from "./dsp/compiler.ts"
import { createDslDevice } from "./dsp/device.ts"
import { encodeMidi } from "./midi.ts"
import { validateScore } from "./score.ts"
import { audibility, vocalSpace } from "./space.ts"
import type { Score } from "./types.ts"

const sr = 48000
const voice = `const state={ph:[0,0], ratios:[1,2]};
function voice(v,p,s,d){
  let out=0
  for(let i=0;i<2;i++){
    s.ph[i]=fract(s.ph[i]+s.ratios[i]*v.freq/v.sr)
    out+=Math.sin(2*Math.PI*s.ph[i])/(i+1)
  }
  return out*0.1
}`

propTest("note-ramps-are-isolated-through-release-and-segmentation", { maxRuns: 12 }, property(
  gen.int({ min: -1200, max: 1200 }), gen.int({ min: 1, max: 2047 }), (bend, split) => {
    const a = { pitch: 57, velocity: 90, offset: 0, durationFrames: 512 }
    const b = { ...a, pitch: 69, offset: 610, bendCents: { start: 200, frames: 1000, from: bend, to: 0 },
      expression: { start: 0, frames: 800, from: 0, to: 1 } }
    const render = (events: (typeof a)[], block: number) => {
      const d = createDslDevice({ source: voice }, sr)
      const x = new Float32Array(2048)
      for (let i = 0; i < x.length; i += block) {
        const part = x.subarray(i, i + block)
        d.process(part, part.slice(), { events: events.filter(e => e.offset >= i && e.offset < i + block)
          .map(e => ({ ...e, offset: e.offset - i })) })
      }
      return x
    }
    const both = render([a, b], split)
    expect(both).toEqual(render([a, b], 2048))
    const first = render([a], 2048), second = render([b], 2048)
    expect(both.every((x, i) => Math.abs(x - first[i] - second[i]) < 1e-6)).toBe(true)
    expect(second[610]).toBe(0)
    expect(second.some(x => x > 0.05)).toBe(true)
  }))

propTest("note-gestures-survive-repeat-transpose-and-tick-conversion", { maxRuns: 5 }, property(
  gen.int({ min: -12, max: 12 }), async transpose => {
    const note = { id: "n", at: 0, pitch: 69, duration: 240, velocity: 100,
      bendCents: { from: -1200, to: 0, ticks: 120 }, expression: { from: 1, to: 0, at: 120, ticks: 120 } }
    const s: Score = { version: 1, bpm: 120, patterns: [{ id: "p", length: 480, notes: [note] }],
      tracks: [{ id: "t", name: "Part", clips: [{ at: 0, pattern: "p", repeats: 2, transpose }] }],
      devices: [{ id: "v", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.freq/2000}" }],
      chains: [{ id: "chain", owner: "t", order: ["v"] }] }
    const [x] = await bounce(s, { untilFrame: 24000 })
    const hz = 440 * 2 ** (transpose / 12)
    for (const at of [0, 12000]) {
      expect(x[at]).toBeCloseTo(hz / 4000, 5)
      expect(x[at + 1500]).toBeCloseTo(hz / Math.SQRT2 / 2000, 5)
      expect(x[at + 3000]).toBeCloseTo(hz / 2000, 5)
      expect(x[at + 4500]).toBeCloseTo(hz / 4000, 5)
      expect(x[at + 7500]).toBe(0)
    }
    expect(() => encodeMidi(s)).toThrow(/note ramps/)
    note.expression.to = 2
    expect(() => validateScore(s)).toThrow(/expression/)
  }))

propTest("stock-voices-honor-expression-and-transposition", { maxRuns: 8 }, property(
  gen.int({ min: 32, max: 55 }), pitch => {
    for (const type of ["stock.drum", "stock.synth", "stock.sampler"]) {
      const render = (bent: boolean) => {
        const dev = createDevice(type, {}, sr)
        const out = new Float32Array(800), sample = sine(400)
        dev.process(out, out.slice(), { sample: [sample, sample], events: [{
          pitch: bent ? pitch : pitch + 12, offset: 0, durationFrames: 1000, velocity: 96,
          ...(bent && { bendCents: { from: 1200, to: 1200, start: 0, frames: 100 },
            expression: { from: 0.5, to: 0.5, start: 0, frames: 100 } }),
        }] })
        return out
      }
      const a = render(false), b = render(true)
      expect(a.some(x => Math.abs(x) > 0.001)).toBe(true)
      expect(a.every((x, i) => Math.abs(x / 2 - b[i]) < 1e-5)).toBe(true)
    }
  }))

propTest("state-arrays-cannot-index-adjacent-memory", property(
  gen.int({ min: 1, max: 256 }), size => {
    const patch = `const state={a:[${Array(size).fill(0).join(",")}],sentinel:0.75};
      function process(l,r,p,s,d,c){s.a[l]++;return [s.a[l],s.sentinel]}`
    const d = createDslDevice({ source: patch }, sr)
    const left = new Float32Array([size - 1, size - 1]), right = left.slice()
    d.process(left, right)
    expect([...left]).toEqual([1, 2])
    expect(right[1]).toBe(0.75)
    for (const index of [size, -1, 0.5, NaN, Infinity])
      expect(() => d.process(new Float32Array([index]), new Float32Array(1))).toThrow(/index out of bounds/)
    expect(compileDsl(patch.replace("s.a[l]", `s.a[${size}]`)).ok).toBe(false)
  }))

function sine(hz: number) {
  return Float32Array.from({ length: sr / 2 }, (_, i) => Math.sin(2 * Math.PI * hz * i / sr) * 0.3)
}

propTest("audibility-distinguishes-low-level-from-spectral-masking", { maxRuns: 10 }, property(
  gen.int({ min: 400, max: 800 }), frequency => {
    const bed = sine(frequency), rest = [bed, bed]
    const mix = (x: Float32Array) => bed.map((v, i) => v + x[i] * 0.03)
    const hidden = mix(bed), separate = mix(sine(5000))
    expect(audibility(rest, rest, sr, "original").observation).toBe("no change")
    expect(audibility([hidden, hidden], rest, sr, "original").observation).toBe("likely masked")
    expect(audibility([separate, separate], rest, sr, "original").observation).toBe("low relative level")
  }))

propTest("vocal-space-separates-center-side-and-aligned-vocal", { maxRuns: 10 }, property(
  gen.int({ min: 450, max: 1500 }), frequency => {
    const x = sine(frequency), y = x.map(v => -v)
    const center = vocalSpace([x, x], sr), side = vocalSpace([x, y], sr)
    expect(center.centerShareOfBand).toBe(1)
    expect(side.centerShareOfBand).toBe(0)
    expect(side.centerDbfs).toBeNull()
    expect(center.vocalAgainstBed).toBeNull()
    const quiet = x.map(v => v / 10)
    expect(vocalSpace([x, x], sr, 250, 4000, [quiet]).vocalAgainstBed!.atRiskShare!).toBeGreaterThan(0.95)
    expect(vocalSpace([x, y], sr, 250, 4000, [quiet]).vocalAgainstBed!.atRiskShare!).toBe(0)
  }))
