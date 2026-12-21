// studio/synth-oversampling.property.test.ts — 2x half-band oversampling of the
// stock.synth filterDriveDb tanh stage (HbUp/HbDown, shared with stock.saturation).
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { join } from "node:path"
import { rmSync } from "node:fs"
import { createDevice, type DeviceEvent } from "./devices.ts"

const SR = 48000

const renderSynth = (params: Record<string, number | string>, events: DeviceEvent[], frames: number,
    blocks: number[] = [frames]): { l: Float32Array; r: Float32Array } => {
  const dev = createDevice("stock.synth", params, SR)
  const l = new Float32Array(frames), r = new Float32Array(frames)
  let o = 0, k = 0
  while (o < frames) {
    const n = Math.min(blocks[k++ % blocks.length]!, frames - o)
    const evs = events.filter(e => e.offset >= o && e.offset < o + n)
      .map(e => ({ ...e, offset: e.offset - o }))
    dev.process(l.subarray(o, o + n), r.subarray(o, o + n), { events: evs })
    o += n
  }
  return { l, r }
}

const maxDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}

describe("mid-note filterDriveDb automation across 0 (filterOversample 2)", () => {
  const baseParams = { waveform: "sine", cutoffHz: 18000, resonance: 0, attackS: 0, decayS: 0, sustain: 1, releaseS: 0, filterOversample: 2 }
  const transitions = (driveSeq: [number, number][], n = 4800) => {
    const dev = createDevice("stock.synth", { ...baseParams, filterDriveDb: driveSeq[0]![1] }, SR)
    const l = new Float32Array(n), r = new Float32Array(n)
    dev.process(l.subarray(0, 1000), r.subarray(0, 1000), { events: [{ offset: 0, pitch: 69, velocity: 127, durationFrames: n }] })
    for (const [at, dbv] of driveSeq.slice(1)) { dev.setParam("filterDriveDb", dbv); dev.process(l.subarray(at, at + 1000), r.subarray(at, at + 1000)) }
    dev.setParam("filterDriveDb", driveSeq[driveSeq.length - 1]![1]); dev.process(l.subarray(4000), r.subarray(4000))
    const maxDelta = (a: number, b: number) => { let m = 0; for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(l[i]! - l[i - 1]!)); return m }
    return { at1000: maxDelta(1000, 1100), at2000: maxDelta(2000, 2100), at3000: maxDelta(3000, 3100), steady: maxDelta(400, 900) }
  }
  exampleTest("0 -> 0.05 -> 0 -> 0.05 dB: no freeze, no phase jump, no stale-history click", () => {
    const out = transitions([[0, 0], [1000, 0.05], [2000, 0], [3000, 0.05]])
    expect(out.steady).toBeGreaterThan(0.01)
    expect(out.at1000).toBeLessThan(out.steady * 1.5 + 1e-3)
    expect(out.at2000).toBeLessThan(out.steady * 1.5 + 1e-3)
    expect(out.at3000).toBeLessThan(out.steady * 1.5 + 1e-3)
  })
  exampleTest("attackS=0 saw with drive from note start: no 24-sample DC plateau / double transient", () => {
    const { l } = renderSynth({ waveform: "saw", cutoffHz: 20000, resonance: 0, attackS: 0, decayS: 0, sustain: 1, releaseS: 0, filterDriveDb: 12, filterOversample: 2 },
      [{ offset: 0, pitch: 69, velocity: 127, durationFrames: 4800 }], 4800)
    // A constant-seeded HB history froze the first ~24 samples flat; the saw must move.
    const head = l.subarray(0, 24)
    const range = Math.max(...head) - Math.min(...head)
    expect(range).toBeGreaterThan(0.05)
    let step = 0
    for (let i = 1; i < 200; i++) step = Math.max(step, Math.abs(l[i]! - l[i - 1]!))
    let steadyStep = 0
    for (let i = 1000; i < 2000; i++) steadyStep = Math.max(steadyStep, Math.abs(l[i]! - l[i - 1]!))
    expect(step).toBeLessThan(steadyStep * 2 + 1e-3)
  })
})

describe("stock.synth filter-drive oversampling", () => {
  // 5 kHz saw via a fractional pitch: noteHz lands on 5000 Hz, and the measurement window
  // below holds 4000 whole cycles with a flat envelope (attack 0, sustain 1, pre-note-off),
  // so a rectangular DFT has no leakage and harmonic/alias bins are exact.
  const PITCH = 69 + 12 * Math.log2(5000 / 440)
  const NOTE: DeviceEvent = { offset: 0, pitch: PITCH, velocity: 127, durationFrames: 43200 }
  const base: Record<string, number | string> = {
    waveform: "saw", cutoffHz: 20000, resonance: 0, filterDriveDb: 12,
    attackS: 0, decayS: 0.05, sustain: 1, releaseS: 0.05, unisonVoices: 1,
  }
  const N = 38400, FROM = 4800 // window [4800, 43200)

  /** Power at rectangular-DFT bin k of x[FROM, FROM+N); bin k = k * 1.25 Hz. */
  const binPower = (x: Float32Array, k: number): number => {
    let re = 0, im = 0
    for (let i = 0; i < N; i++) {
      const w = (2 * Math.PI * k * i) / N
      re += x[FROM + i]! * Math.cos(w); im -= x[FROM + i]! * Math.sin(w)
    }
    return (2 * (re * re + im * im)) / N
  }
  /** Everything but DC and the first four harmonics (5/10/15/20 kHz = bins 4000/8000/12000/16000). */
  const aliasEnergy = (x: Float32Array): number => {
    let total = 0, mean = 0
    for (let i = 0; i < N; i++) { const v = x[FROM + i]!; total += v * v; mean += v }
    mean /= N
    let harm = 0
    for (const k of [4000, 8000, 12000, 16000]) harm += binPower(x, k)
    return total - N * mean * mean - harm
  }

  exampleTest("5 kHz saw with filterDriveDb 12: alias energy drops >= 40 dB vs naive tanh", () => {
    const naive = renderSynth({ ...base, filterOversample: 1 }, [NOTE], 48000).l
    const os = renderSynth({ ...base, filterOversample: 2 }, [NOTE], 48000).l
    // The dominant alias component: aliasing lives at fold images — harmonics k*5 kHz above
    // Nyquist (24 kHz) mirror to 48 kHz - f. Scan those bins; the dominant one here is the
    // 6th harmonic's fold (~18 kHz). Its energy drop is the aliasing the 2x stage removes;
    // the sum over all non-harmonic bins is floor-limited by the sampled saw's own
    // comb/intermod (present with or without drive), so it moves less.
    const HARM = new Set([4000, 8000, 12000, 16000])
    const mirrorBins: number[] = []
    for (let k = 5; k <= 24; k++) {
      const fr = (k * 5000) % 48000
      const fm = fr > 24000 ? 48000 - fr : fr
      const b = Math.round((fm * N) / SR)
      if (b > 0 && b < N / 2 && !HARM.has(b) && !mirrorBins.includes(b)) mirrorBins.push(b)
    }
    let peakBin = 0, peakNaive = 0
    for (const b of mirrorBins) {
      const v = binPower(naive, b)
      if (v > peakNaive) { peakNaive = v; peakBin = b }
    }
    const peakDropDb = 20 * Math.log10(peakNaive / binPower(os, peakBin))
    const sumDropDb = 10 * Math.log10(aliasEnergy(naive) / aliasEnergy(os))
    expect(peakNaive).toBeGreaterThan(0)
    expect(peakDropDb).toBeGreaterThanOrEqual(40)
    expect(sumDropDb).toBeGreaterThanOrEqual(10)
    console.log(`alias: dominant component ${peakDropDb.toFixed(1)} dB (bin ${peakBin}), all non-harmonic bins ${sumDropDb.toFixed(1)} dB`)
  })

  exampleTest("filterDriveDb 0 is bit-identical to the baseline (a158074)", async () => {
    // Materialise the base-commit device next to this file so its relative imports resolve.
    const p0Path = join(import.meta.dir, ".p0-devices.ts")
    const src = Bun.spawnSync(["git", "show", "a158074:studio/devices.ts"], { cwd: join(import.meta.dir, "..") }).stdout.toString()
    expect(src.length).toBeGreaterThan(0)
    await Bun.write(p0Path, src)
    try {
      const p0PathRel = "./.p0-devices.ts"
      const p0 = (await import(p0PathRel)) as { createDevice: typeof createDevice }
      const params = { waveform: "saw", cutoffHz: 4000, attackS: 0.002, decayS: 0.05, sustain: 0.7, releaseS: 0.1 }
      const events: DeviceEvent[] = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 120 }]
      const run = (cd: typeof createDevice): Float32Array => {
        const dev = cd("stock.synth", params, SR)
        const l = new Float32Array(512), r = new Float32Array(512)
        dev.process(l, r, { events })
        return l
      }
      expect(Array.from(run(createDevice))).toEqual(Array.from(run(p0.createDevice)))
    } finally {
      rmSync(p0Path, { force: true })
    }
  })

  exampleTest("filterDriveDb 12 is block-subdivision invariant (64 vs 256 frames)", () => {
    const events: DeviceEvent[] = [
      { offset: 0, pitch: 60, velocity: 110, durationFrames: 900 },
      { offset: 100, pitch: 67, velocity: 90, durationFrames: 500 },
      { offset: 600, pitch: 72, velocity: 120, durationFrames: 700 },
    ]
    for (const [bs, other] of [[64, 256], [1, 481]] as const) {
      const a = renderSynth({ ...base, filterOversample: 2 }, events, 4800, [bs])
      const b = renderSynth({ ...base, filterOversample: 2 }, events, 4800, [other])
      expect(maxDiff(a.l, b.l), `L ${bs} vs ${other}`).toBeLessThanOrEqual(1e-6)
      expect(maxDiff(a.r, b.r), `R ${bs} vs ${other}`).toBeLessThanOrEqual(1e-6)
    }
  })

  exampleTest("Device.reset() clears half-band state; replay equals a fresh render", () => {
    const dev = createDevice("stock.synth", { ...base, filterOversample: 2 }, SR)
    expect(dev.latency).toBe(0) // generator: the drive stage adds no PDC latency
    const frames = 2400 // NOTE still ringing: reset lands mid-voice
    const l1 = new Float32Array(frames), r1 = new Float32Array(frames)
    dev.process(l1, r1, { events: [NOTE] })
    dev.reset?.()
    const l2 = new Float32Array(frames), r2 = new Float32Array(frames)
    dev.process(l2, r2, { events: [NOTE] })
    expect(Array.from(l2)).toEqual(Array.from(l1))
    expect(Array.from(r2)).toEqual(Array.from(r1))
    const fresh = renderSynth({ ...base, filterOversample: 2 }, [NOTE], frames)
    expect(Array.from(l2)).toEqual(Array.from(fresh.l))
    expect(Array.from(r2)).toEqual(Array.from(fresh.r))
  })

  exampleTest("drive case CPU overhead <= 1.6x vs naive tanh", () => {
    const events: DeviceEvent[] = Array.from({ length: 8 }, (_, i) =>
      ({ offset: i * 120, pitch: 60 + (i % 12), velocity: 100, durationFrames: 2400 }))
    const frames = 16384
    const once = (os: number): number => {
      const t0 = performance.now()
      renderSynth({ ...base, filterOversample: os }, events, frames)
      return performance.now() - t0
    }
    // Warm both paths, then compare adjacent renders. Alternate which goes
    // first so scheduling and JIT noise don't consistently favor one path.
    for (let i = 0; i < 4; i++) { once(1); once(2) }
    const pairs = []
    for (let i = 0; i < 9; i++) {
      const naiveFirst = i % 2 === 0
      const first = once(naiveFirst ? 1 : 2)
      const second = once(naiveFirst ? 2 : 1)
      const naive = naiveFirst ? first : second
      const oversampled = naiveFirst ? second : first
      pairs.push({ naive, oversampled, ratio: oversampled / naive })
    }
    const { naive, oversampled, ratio } = pairs.sort((a, b) => a.ratio - b.ratio)[Math.floor(pairs.length / 2)]!
    console.log(`cpu: median pair naive ${naive.toFixed(1)} ms, 2x ${oversampled.toFixed(1)} ms -> ${ratio.toFixed(2)}x`)
    expect(ratio).toBeLessThanOrEqual(1.6)
  })
})
