import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { compileDsl } from "./dsp/compiler.ts"
import { createDslDevice } from "./dsp/device.ts"
import { hearing, impulseResponse } from "./hearing.ts"
import { masking } from "./listening.ts"

const sr = 16000
const tone = (hz: number, gain: number, start = 0, end = sr) =>
  Float32Array.from({ length: sr }, (_, i) => i >= start && i < end ? gain * Math.sin(2 * Math.PI * hz * i / sr) : 0)
const pair = (a: Float32Array, b: Float32Array) => masking(new Map<string, [Float32Array, Float32Array]>([
  ["a", [a, a]], ["b", [b, b]],
]), ["a", "b"], sr).pairs[0]

propTest("coupled-modes-exchange-energy-and-decay-without-drift", property(
  gen.int({ min: 100, max: 1300 }), gen.int({ min: -30, max: 30 }), (frequency, coupling) => {
    const source = `const delays={pair:5};function process(l,r,p,s,d,ctx){
      const y=coupledBody(d.pair,l,${frequency},1,${frequency},1,${coupling},0)
      return [readDelay(d.pair,3),y]
    }`
    const dev = createDslDevice({ source }, sr)
    const x = new Float32Array(2200), y = x.slice()
    x[0] = 1
    dev.process(x, y)
    // Equal poles have an analytic solution. The source must lose energy
    // when the body gains it, including across the runtime chunk boundary.
    for (const i of [1, 97, 1023, 1024, 2011]) {
      const amplitude = 0.001 ** (i / sr) * Math.sin(2 * Math.PI * frequency * i / sr)
      const phase = 2 * Math.PI * coupling * (i + 1) / sr
      expect(x[i]).toBeCloseTo(amplitude * Math.cos(phase), 5)
      expect(y[i]).toBeCloseTo(amplitude * Math.sin(phase), 5)
    }
  }))

propTest("hardening-depends-on-drive-and-the-pair-needs-independent-memory", property(
  gen.int({ min: 1, max: 4 }), gen.int({ min: 10, max: 90 }), (size, strength) => {
    const patch = (length: number) => `const delays={pair:${length}};function process(l,r,p,s,d,ctx){
      coupledBody(d.pair,l,300,1,600,1,0,${strength / 100})
      return [readDelay(d.pair,3),0]
    }`
    expect(compileDsl(patch(size)).ok).toBe(false)
    const crossingCount = (drive: number) => {
      const dev = createDslDevice({ source: patch(5) }, sr)
      const x = new Float32Array(3000)
      x[0] = drive
      dev.process(x, x.slice())
      return x.filter((v, i) => i && v > 0 && x[i - 1] <= 0).length
    }
    expect(crossingCount(1)).toBeGreaterThan(crossingCount(0.01))
  }))

propTest("bridge-scattering-conserves-impedance-weighted-power", property(
  gen.int({ min: 1, max: 60 }), gen.int({ min: 1, max: 60 }), (a, b) => {
    const dev = createDslDevice({ source: `function process(l,r,p,s,d,ctx){
      const v=bridgeVelocity(l,r,${a},${b});return [v-l,v-r]}` }, sr)
    const x = new Float32Array([0.75]), y = new Float32Array([-0.25])
    dev.process(x, y)
    expect(a * x[0] ** 2 + b * y[0] ** 2).toBeCloseTo(a * 0.75 ** 2 + b * 0.25 ** 2, 4)
  }))

propTest("contact-releases-without-adhesion-and-friction-remembers-slip", property(
  gen.int({ min: 1, max: 100 }), load => {
    const dev = createDslDevice({ source: `const state={z:0};function process(l,r,p,s,d,ctx){
      s.z=frictionMemory(s.z,r,0.01,ctx.sr)
      return [contactForce(l,r,${load},1),s.z]}` }, sr)
    const x = new Float32Array([-1, 0, 1, 4, 1]), y = new Float32Array([1, 1, 0, 0, -2])
    dev.process(x, y)
    expect([...x]).toEqual([0, 0, load, 8 * load, 0])
    expect(y[1]).toBeGreaterThan(0)
    expect(y[3]).toBe(y[1])
    expect(y[4]).toBeLessThan(y[3])
  }))

propTest("impulse-depth-recovers-arrival-clarity-and-exponential-decay", property(
  gen.int({ min: 0, max: 500 }), gen.int({ min: 120, max: 680 }), (onset, decayMs) => {
    const x = new Float32Array(sr)
    x[onset] = 1; x[onset + sr / 10] = 0.5
    const echo = impulseResponse([x], sr)!
    expect(echo.firstArrivalMs).toBeCloseTo(onset / 16, 3)
    expect(echo.clarityC80Db).toBeCloseTo(6.02, 2)
    expect(echo.definitionD50).toBe(0.8)
    expect(echo.centerTimeMs).toBe(20)
    expect(echo.estimatedT60Seconds).toBeNull()
    for (let i = onset; i < sr; i++) x[i] = 0.001 ** ((i - onset) / (16 * decayMs))
    expect(impulseResponse([x], sr)!.estimatedT60Seconds).toBeCloseTo(decayMs / 1000, 3)
  }))

propTest("auditory-shape-separates-level-from-timbre-and-stereo-lag", { maxRuns: 12 }, property(
  gen.int({ min: 1, max: 12 }), delay => {
    const x = tone(260, 0.5), y = tone(4100, 0.5)
    const delayed = new Float32Array(sr)
    delayed.set(x.subarray(0, sr - delay), delay)
    const a = hearing([x, delayed], sr)
    expect(a.spatial!.meanAbsoluteLagMs).toBeCloseTo(delay / 16, 3)
    expect(a.spatial!.coherence).toBeCloseTo(1)
    expect(hearing([x], sr).timbre).toEqual(hearing([x.map(v => v / 2)], sr).timbre)
    expect(hearing([y], sr).timbre!.upperExcitationShare).toBeGreaterThan(a.timbre!.upperExcitationShare)
    expect(hearing([new Float32Array(sr)], sr).timbre).toBeNull()
  }))

propTest("masking-is-directional-and-forward-trace-decays", { maxRuns: 12 }, property(
  gen.int({ min: 350, max: 850 }), f => {
    const loud = tone(f, 0.6, 0, 5120)
    const same = pair(loud, tone(f, 0.03, 0, 5120))
    expect(same.bMaskedByA.atRiskShare!).toBeGreaterThan(0.95)
    expect(same.aMaskedByB.atRiskShare!).toBeLessThan(0.01)
    expect(pair(loud, tone(4500, 0.03, 0, 5120)).bMaskedByA.atRiskShare!).toBeLessThan(0.05)
    const close = pair(loud, tone(f, 0.002, 5900, 7100))
    const distant = pair(loud, tone(f, 0.002, 12000, 13200))
    expect(close.bMaskedByA.forwardOnlyShare!).toBeGreaterThan(0.5)
    expect(distant.bMaskedByA.forwardOnlyShare!).toBeLessThan(0.01)
    expect(pair(loud, new Float32Array(sr)).bMaskedByA.atRiskShare).toBeNull()
  }))
