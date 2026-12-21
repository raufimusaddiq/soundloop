// studio/voice-cap.property.test.ts — bounded stock-synth/drum/sampler/multisampler polyphony.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createDevice, VoiceAllocator, type Device, type DeviceEvent } from "./devices.ts"

const SR = 48000
const FADE_FRAMES = Math.round(0.006 * SR)
const sample = Float32Array.from({ length: 9600 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR))

interface Hit { at: number; pitch: number; velocity: number; dur: number }

function render(type: string, params: Record<string, number | string>, hits: Hit[], frames: number,
    blocks: number[] = [256]): { dev: Device; l: Float32Array; r: Float32Array } {
  const dev = createDevice(type, params, SR, type === "stock.multisampler" ? { preset: "stock.keys", id: "ms" } : {})
  const cap = typeof params.maxVoices === "number" ? params.maxVoices : type === "stock.multisampler" ? 128 : 64
  const l = new Float32Array(frames), r = new Float32Array(frames)
  let o = 0, k = 0
  while (o < frames) {
    const n = Math.min(blocks[k++ % blocks.length]!, frames - o)
    const events: DeviceEvent[] = hits.filter(h => h.at >= o && h.at < o + n)
      .map(h => ({ offset: h.at - o, pitch: h.pitch, velocity: h.velocity, durationFrames: h.dur }))
    dev.process(l.subarray(o, o + n), r.subarray(o, o + n),
      type === "stock.sampler" ? { events, sample: [sample, sample] } : { events })
    expect(dev.telemetry().voices ?? 0, `${type} voices after block ${o}`).toBeLessThanOrEqual(cap)
    o += n
  }
  return { dev, l, r }
}

const overlapping = (count: number, spacing = 2): Hit[] =>
  Array.from({ length: count }, (_, i) => ({ at: i * spacing, pitch: 60, velocity: 80, dur: 900 }))

const burst = (count: number): Hit[] =>
  Array.from({ length: count }, () => ({ at: 0, pitch: 60, velocity: 80, dur: 900 }))

const maxDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}

const voice = (order: number, level: number, born = 0, releasing = false) => ({ born, order, level, releasing })

describe("voice cap", () => {
  exampleTest("allocator prefers release, then quietest, then oldest; same-frame bursts may reuse any slot", () => {
    const a = new VoiceAllocator(2)
    const active = voice(0, 0.8)
    const quiet = voice(1, 0.1)
    const releasing = voice(2, 0.7, 0, true)
    expect(a.steal([active, quiet, releasing])).toBe(releasing)
    expect(a.stolenVoices).toBe(1)

    const b = new VoiceAllocator(2)
    const loud = voice(3, 0.9)
    const quietOld = voice(4, 0.2)
    const quietNew = voice(5, 0.2)
    expect(b.steal([loud, quietOld, quietNew])).toBe(quietOld)
    expect(b.steal([voice(6, 0.1)])).toBeUndefined()

    const c = new VoiceAllocator(2)
    const old = voice(7, 0.8, 0)
    const same = voice(8, 0.1, 100)
    expect(c.steal([old, same], undefined, 100)).toBe(old)

    const d = new VoiceAllocator(2)
    const frameOld = voice(9, 0.8, 100)
    const frameQuiet = voice(10, 0.2, 100)
    expect(d.steal([frameOld, frameQuiet], undefined, 100)).toBe(frameQuiet)
  })

  propTest("500 notes on sample 0 never exceed the cap and stay finite", { maxRuns: 3 }, property(
    gen.int({ min: 1, max: 16 }), maxVoices => {
      const hits = burst(500)
      for (const [type, params] of [
        ["stock.synth", { maxVoices }],
        ["stock.drum", { maxVoices }],
        ["stock.sampler", { maxVoices }],
        ["stock.multisampler", { maxVoices }],
      ] as const) {
        const { dev, l, r } = render(type, params, hits, 1200)
        expect((dev.telemetry().voices ?? 0), type).toBeLessThanOrEqual(maxVoices)
        expect(dev.telemetry().voiceSteals ?? 0, type).toBeGreaterThan(0)
        expect(l.every(Number.isFinite), `${type} L`).toBe(true)
        expect(r.every(Number.isFinite), `${type} R`).toBe(true)
      }
    }))

  exampleTest("sub-cap scores are bit-identical when maxVoices never binds", () => {
    const hits = overlapping(60, 3)
    for (const [type, params] of [
      ["stock.synth", {}],
      ["stock.drum", {}],
      ["stock.sampler", {}],
      ["stock.multisampler", {}],
    ] as const) {
      const a = render(type, params, hits, 900)
      const b = render(type, { ...params, maxVoices: 256 }, hits, 900)
      expect(maxDiff(a.l, b.l), `${type} L`).toBe(0)
      expect(maxDiff(a.r, b.r), `${type} R`).toBe(0)
      expect(a.dev.telemetry().voiceSteals ?? 0).toBe(0)
    }
  })

  exampleTest("mid-note unisonVoices 1->4 automation stays finite", () => {
    const dev = createDevice("stock.synth", { maxVoices: 4, unisonVoices: 1 }, SR)
    const l = new Float32Array(600), r = new Float32Array(600)
    dev.process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 500 }] })
    dev.setParam("unisonVoices", 4)
    dev.process(l.subarray(256), r.subarray(256))
    expect(l.every(Number.isFinite)).toBe(true)
    expect(r.every(Number.isFinite)).toBe(true)
  })

  exampleTest("a stolen voice declicks across the steal window", () => {
    const hits: Hit[] = [
      { at: 0, pitch: 60, velocity: 60, dur: 800 },
      { at: 80, pitch: 60, velocity: 60, dur: 800 },
      { at: 160, pitch: 60, velocity: 60, dur: 800 },
    ]
    const { l } = render("stock.synth", {
      maxVoices: 2, waveform: "sine", attackS: 0, decayS: 0.1, sustain: 1, releaseS: 0.2, cutoffHz: 8000,
    }, hits, 900)
    // Victim (note 0) sounded right up to the steal frame; its last sample folds
    // into a 4 ms exponential de-click tail, so the local slope stays smooth.
    let pre = 0
    for (let i = 150; i < 160; i++) pre = Math.max(pre, Math.abs(l[i]!))
    expect(pre).toBeGreaterThan(0.05)
    let step = 0
    for (let i = 161; i < 160 + FADE_FRAMES; i++) step = Math.max(step, Math.abs(l[i]! - l[i - 1]!))
    expect(step).toBeLessThan(0.02)
    // Block-size invariance under stealing: 64 vs 256 vs 512 identical.
    const a = render("stock.synth", { maxVoices: 2, waveform: "sine", attackS: 0, decayS: 0.1, sustain: 1, releaseS: 0.2, cutoffHz: 8000 }, hits, 900, [64])
    const b = render("stock.synth", { maxVoices: 2, waveform: "sine", attackS: 0, decayS: 0.1, sustain: 1, releaseS: 0.2, cutoffHz: 8000 }, hits, 900, [256])
    const c = render("stock.synth", { maxVoices: 2, waveform: "sine", attackS: 0, decayS: 0.1, sustain: 1, releaseS: 0.2, cutoffHz: 8000 }, hits, 900, [512])
    expect(maxDiff(a.l, b.l)).toBe(0)
    expect(maxDiff(a.l, c.l)).toBe(0)
    expect(maxDiff(a.r, b.r)).toBe(0)
    expect(maxDiff(a.r, c.r)).toBe(0)
  })

  exampleTest("maxVoices 1 sounds and N === maxVoices never steals (drum/sampler)", () => {
    for (const type of ["stock.drum", "stock.sampler"]) {
      const one = render(type, { maxVoices: 1 }, [{ at: 0, pitch: 60, velocity: 100, dur: 900 }], 900)
      let peak = 0
      for (const v of one.l) peak = Math.max(peak, Math.abs(v))
      expect(peak, `${type} maxVoices=1 peak`).toBeGreaterThan(0)
      expect(one.dev.telemetry().voiceSteals ?? 0, `${type} steals`).toBe(0)
      const exact = render(type, { maxVoices: 4 }, overlapping(4, 3), 900)
      expect(exact.dev.telemetry().voiceSteals ?? 0, `${type} N===cap steals`).toBe(0)
      expect(exact.dev.telemetry().voices ?? 0, `${type} N===cap voices`).toBe(4)
    }
  })

  exampleTest("legato, chokeGroup and dead-voice pruning are block-invariant", () => {
    const runCustom = (type: string, params: Record<string, number | string>, evs: DeviceEvent[], frames: number, bs: number) => {
      const dev = createDevice(type, params, SR)
      const l = new Float32Array(frames), r = new Float32Array(frames)
      for (let o = 0; o < frames; o += bs) {
        const n = Math.min(bs, frames - o)
        const block = evs.filter(e => e.offset >= o && e.offset < o + n).map(e => ({ ...e, offset: e.offset - o }))
        dev.process(l.subarray(o, o + n), r.subarray(o, o + n), type === "stock.sampler" ? { events: block, sample: [sample, sample] } : { events: block })
      }
      dev.dispose?.()
      return { dev, l, r }
    }
    // Legato mid-block: dur 150, legato at 100 (R2-1 double-count bug).
    const legEvs: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 150 } as DeviceEvent,
      { offset: 100, pitch: 67, velocity: 100, durationFrames: 1000, legato: true } as DeviceEvent,
    ]
    const la = runCustom("stock.synth", { waveform: "saw", attackS: 0.005, decayS: 0.1, sustain: 0.9, releaseS: 0.1, cutoffHz: 4000 }, legEvs, 1024, 100)
    const lb = runCustom("stock.synth", { waveform: "saw", attackS: 0.005, decayS: 0.1, sustain: 0.9, releaseS: 0.1, cutoffHz: 4000 }, legEvs, 1024, 256)
    expect(maxDiff(la.l, lb.l), "legato bs100v256").toBe(0)
    // ChokeGroup mid-block on sampler.
    const chEvs: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 100, durationFrames: 2000 } as DeviceEvent,
      { offset: 100, pitch: 62, velocity: 100, durationFrames: 2000 } as DeviceEvent,
    ]
    const ca = runCustom("stock.sampler", { chokeGroup: 1, rootPitch: 60 }, chEvs, 1024, 100)
    const cb = runCustom("stock.sampler", { chokeGroup: 1, rootPitch: 60 }, chEvs, 1024, 256)
    expect(maxDiff(ca.l, cb.l), "choke bs100v256").toBe(0)
    // R2-2: short note dies at 10, next at 100 with cap 1 must not steal the corpse.
    for (const type of ["stock.synth", "stock.sampler"]) {
      const evs: DeviceEvent[] = [
        { offset: 0, pitch: 60, velocity: 100, durationFrames: 10 } as DeviceEvent,
        { offset: 100, pitch: 62, velocity: 100, durationFrames: 900 } as DeviceEvent,
      ]
      const pp: Record<string, number | string> = type === "stock.sampler"
        ? { maxVoices: 1, releaseMs: 0 }
        : { maxVoices: 1, waveform: "sine", attackS: 0, decayS: 0.001, sustain: 1, releaseS: 0.0001 }
      const a2 = runCustom(type, pp, evs, 1024, 64)
      const b2 = runCustom(type, pp, evs, 1024, 256)
      expect(a2.dev.telemetry().voiceSteals ?? 0, `${type} bs64 steals`).toBe(0)
      expect(b2.dev.telemetry().voiceSteals ?? 0, `${type} bs256 steals`).toBe(0)
      expect(maxDiff(a2.l, b2.l), `${type} prune maxDiff`).toBe(0)
    }
  })

  exampleTest("drum/sampler stealing is block-size invariant", () => {
    const hits: Hit[] = [
      { at: 0, pitch: 60, velocity: 100, dur: 3000 },
      { at: 80, pitch: 62, velocity: 100, dur: 3000 },
      { at: 400, pitch: 64, velocity: 100, dur: 3000 },
    ]
    for (const type of ["stock.drum", "stock.sampler", "stock.synth"]) {
      const a = render(type, { maxVoices: 2 }, hits, 1024, [64])
      const b = render(type, { maxVoices: 2 }, hits, 1024, [256])
      const c = render(type, { maxVoices: 2 }, hits, 1024, [512])
      expect(maxDiff(a.l, b.l), `${type} 64v256`).toBe(0)
      expect(maxDiff(a.l, c.l), `${type} 64v512`).toBe(0)
      expect(maxDiff(a.r, b.r), `${type} R 64v256`).toBe(0)
      expect(maxDiff(a.r, c.r), `${type} R 64v512`).toBe(0)
    }
  })
})