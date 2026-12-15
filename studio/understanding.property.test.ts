import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createDslDevice } from "./dsp/device.ts"
import { BandMeter, bandDifference, harmonicProfile } from "./spectral.ts"
import { inspect, logSpectrum } from "./perception.ts"
import { integrity } from "./lab.ts"
import { findings } from "./findings.ts"
import { translation } from "./listening.ts"
import { scoreTickToFrame } from "./score.ts"
import { AudioPreview, dispatch, ImagePreview } from "./mcp.ts"

const sr = 48000
const sine = (freq: number, frames = 12000) =>
  Float32Array.from({ length: frames }, (_, i) => Math.sin(i * freq * 2 * Math.PI / sr) * 0.25)

propTest("text-only-mcp-retains-the-same-evidence-without-media", { maxRuns: 4 }, property(
  gen.int({ min: 1, max: 127 }), async velocity => {
    for (const Preview of [ImagePreview, AudioPreview]) {
      const evidence = { notes: [{ velocity }], measured: true }
      const rpc = async (textOnly: boolean) => {
        const request = { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "test", arguments: { textOnly } } }
        const reply = await dispatch(JSON.stringify(request), { test: { description: "", inputSchema: {} } },
          async () => new Preview(evidence, new Uint8Array([velocity]))) as {
            result: { content: { type: string }[]; structuredContent: unknown }
          }
        return reply.result
      }
      const text = await rpc(true), media = await rpc(false)
      expect(text.content).toEqual(media.content.slice(0, 1))
      expect(media.content.length).toBe(2)
      expect(text.structuredContent).toEqual(evidence)
    }
  }))

propTest("dispersion-preserves-impulse-energy-and-stiffness-anchors-pitch", property(
  gen.int({ min: -95, max: 95 }), coefficient => {
    const source = `const state={x:0,y:0}; function process(l,r,p,s,d,ctx){
      s.y=disperse(l,s.x,s.y,${coefficient / 100});s.x=l
      return [s.y,stiffPartial(100,r,0.01)] }`
    const dev = createDslDevice({ source }, sr)
    const x = new Float32Array(512), y = x.slice()
    x[0] = y[0] = 1; y[1] = 2
    dev.process(x, y)
    expect(x.reduce((sum, v) => sum + v * v, 0)).toBeCloseTo(1, 5)
    expect(y[0]).toBe(100)
    expect(y[1]).toBeGreaterThan(200)
  }))

propTest("known-harmonic-decays-while-fundamental-persists", property(
  gen.int({ min: 50, max: 88 }), gen.int({ min: 1, max: 12 }), (pitch, attenuation) => {
    const hz = 440 * 2 ** ((pitch - 69) / 12)
    const ch = sine(hz, sr)
    const overtone = sine(hz * 2, sr / 2)
    for (let i = 0; i < overtone.length; i++) ch[i] += overtone[i] * 10 ** (-attenuation / 20)
    const n = { at: 0, duration: 1920, velocity: 80, pitch }
    const result = harmonicProfile([ch], sr, 120, [n]).observations[0]
    expect(Math.abs(result.early.harmonicDbRelativeToFundamental![1]! + attenuation)).toBeLessThan(0.15)
    expect(result.late!.fundamentalShare!).toBeGreaterThan(0.99)
    expect(result.late!.upperPartialShare!).toBeLessThan(0.001)
    expect(harmonicProfile([ch], sr, 120, [n, { ...n, pitch: pitch + 3 }]).observations).toHaveLength(0)
  }))

propTest("harmonic-profile-aligns-after-tempo-change-with-score-mapper", property(
  gen.int({ min: 50, max: 88 }), pitch => {
    const hz = 440 * 2 ** ((pitch - 69) / 12)
    // 120 bpm until tick 1920, then 60 bpm: the note at tick 3840 truly
    // starts at frame 144000, not at the constant-tempo frame 96000.
    const score = { bpm: 120, tempoMap: [{ atTick: 1920, bpm: 60 }] }
    const n = { at: 3840, duration: 1920, velocity: 80, pitch }
    const start = scoreTickToFrame(n.at, score, sr), end = scoreTickToFrame(n.at + n.duration, score, sr)
    const ch = Float32Array.from({ length: end }, (_, i) =>
      i >= start ? Math.sin(i * hz * 2 * Math.PI / sr) * 0.25 : 0)
    const mapped = harmonicProfile([ch], sr, (t) => scoreTickToFrame(t, score, sr), [n]).observations[0]
    expect(mapped.early.fundamentalShare!).toBeGreaterThan(0.9)
    // Constant-bpm form keeps legacy behaviour: its window lands before the tone.
    expect(harmonicProfile([ch], sr, 120, [n]).observations[0]?.early.fundamentalShare ?? null).toBeNull()
  }))

propTest("streamed-mix-preserves-band-power-and-cancellation", property(
  gen.int({ min: 1, max: 6000 }), split => {
    const bass = sine(100), lead = sine(1200)
    const full = lead.map((x, i) => x + bass[i] / 2)
    const meter = new BandMeter(sr)
    meter.push([full.subarray(0, split)])
    meter.push([full.subarray(split)])
    const bands = meter.finish()
    expect(bands[1].share!).toBeCloseTo(0.2, 2)
    expect(bands[2].share!).toBeCloseTo(0.8, 2)
    const diff = bandDifference([full], [lead.map((x, i) => x + bass[i])], sr)
    expect(diff[1].fullMinusWithoutDb!).toBeCloseTo(-6.02, 1)
    expect(diff[2].fullMinusWithoutDb!).toBeCloseTo(0, 1)
    expect(diff[1].differenceDbfs!).toBeGreaterThan(diff[2].differenceDbfs! + 30)
  }))

propTest("numeric-log-timeline-captures-brief-right-channel-burst", { maxRuns: 12 }, property(
  gen.int({ min: 5000, max: 80000 }), start => {
    const l = new Float32Array(96000), r = l.slice()
    r.set(sine(3000, 480), start)
    const { axis, columns } = logSpectrum([l, r], sr)
    const j = Math.floor(axis.rows * Math.log(3000 / axis.lowHz) / Math.log(axis.highHz / axis.lowHz))
    expect(Math.max(...columns.map(c => c[j]))).toBe(0)
    expect(axis.timeline.some(t => t.peakDb[3] === 0 && t.fromMs < start / 48 + 60 && t.toMs > start / 48 - 60)).toBe(true)
    expect(axis.timeline.at(-1)!.toMs).toBe(2000)
  }))

propTest("low-concentration-is-advisory-silence-is-unknown", { maxRuns: 10 }, property(
  gen.int({ min: 75, max: 180 }), hz => {
    const diagnose = (x: Float32Array) => findings(inspect([x]), integrity([x], sr),
      translation([x], sr, 0, x.length), [], [])
    expect(diagnose(sine(hz)).find(f => f.id === "low-concentration")?.priority).toBe("investigate")
    const silent = diagnose(new Float32Array(12000))
    expect(silent.some(f => f.id === "unknown-spectrum")).toBe(true)
    expect(silent.some(f => f.id === "low-concentration")).toBe(false)
  }))

propTest("centered-excitation-is-reproducible-with-legacy-stream-intact", { maxRuns: 8 }, property(
  gen.int({ min: 1, max: 1024 }), split => {
    const run = (fn: string, chunk: number) => {
      const dev = createDslDevice({ source: `function process(l,r,p,s,d,ctx){return [${fn}(),0]}` }, sr)
      const x = new Float32Array(12000)
      dev.process(x.subarray(0, chunk), new Float32Array(chunk))
      dev.process(x.subarray(chunk), new Float32Array(x.length - chunk))
      return x
    }
    const noise = run("whiteNoise", split)
    expect(noise).toEqual(run("whiteNoise", 256))
    expect(Math.abs(noise.reduce((a, b) => a + b, 0) / noise.length)).toBeLessThan(0.02)
    const legacy = run("noise", split)
    expect(legacy.every((x, i) => x <= 0 && Math.abs(2 * x + 1 - noise[i]) < 1e-6)).toBe(true)
  }))
