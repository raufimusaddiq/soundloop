// studio/discovery-orchestra.property.test.ts — native procedural orchestral bank:
// registration, non-silence, determinism, velocity layers, loop/release smoothness and
// pitch/timbre quality across the whole register. Focused checks only.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createDevice, type DeviceEvent } from "./devices.ts"
import {
  BUILTIN_PRESETS, SfzTrigger, builtinInstrument, builtinSample,
} from "./sfz.ts"
import {
  ORCHESTRA, ORCHESTRA_FRAMES, ORCHESTRA_LAYERS, ORCHESTRA_LOOP_END, ORCHESTRA_LOOP_START,
  ORCHESTRA_RATE, isOrchestraSampleName, orchestraSample, orchestraSampleName,
  type OrchestraFamily,
} from "./orchestra.ts"

const SR = 48000
const FAMILIES: OrchestraFamily[] = ["strings", "winds", "brass"]
const PRESETS = { strings: "stock.strings", winds: "stock.winds", brass: "stock.brass" } as const

interface Hit { at: number; pitch: number; velocity: number; dur: number }

function render(preset: string, hits: Hit[], frames: number): [Float32Array, Float32Array] {
  const dev = createDevice("stock.multisampler", {}, SR, { preset, id: "orch" })
  const L = new Float32Array(frames), R = new Float32Array(frames)
  let o = 0
  while (o < frames) {
    const n = Math.min(512, frames - o)
    const events: DeviceEvent[] = hits.filter((h) => h.at >= o && h.at < o + n)
      .map((h) => ({ offset: h.at - o, pitch: h.pitch, velocity: h.velocity, durationFrames: h.dur }))
    dev.process(L.subarray(o, o + n), R.subarray(o, o + n), { events })
    o += n
  }
  return [L, R]
}
const rms = (x: Float32Array, a = 0, b = x.length): number => {
  let s = 0
  for (let i = a; i < b; i++) s += x[i]! * x[i]!
  return Math.sqrt(s / Math.max(1, b - a))
}
const maxAbsDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}

/** In-place radix-2 FFT magnitudes for a 2^k window; returns power-weighted centroid and strongest bin. */
function spectral(L: Float32Array, start: number, size = 8192): { centroid: number; peakHz: number } {
  const re = new Float64Array(size), im = new Float64Array(size)
  for (let i = 0; i < size; i++) re[i] = (L[start + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1)))
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { const tr = re[i]!; re[i] = re[j]!; re[j] = tr; const ti = im[i]!; im[i] = im[j]!; im[j] = ti }
  }
  for (let len = 2; len <= size; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < size; i += len) {
      let cr = 1, ci = 0
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j]!, ui = im[i + j]!
        const vr = re[i + j + len / 2]! * cr - im[i + j + len / 2]! * ci
        const vi = re[i + j + len / 2]! * ci + im[i + j + len / 2]! * cr
        re[i + j] = ur + vr; im[i + j] = ui + vi
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr; cr = ncr
      }
    }
  }
  let num = 0, den = 0, peak = -1, peakHz = 0
  for (let k = 1; k < size / 2; k++) {
    const p = re[k]! * re[k]! + im[k]! * im[k]!
    const f = (k * SR) / size
    num += f * p; den += p
    if (p > peak) { peak = p; peakHz = f }
  }
  return { centroid: num / Math.max(den, 1e-30), peakHz }
}

describe("orchestral bank registration and voice layout", () => {
  exampleTest("stock.strings, stock.winds, stock.brass are BUILTIN_PRESETS with meaningful descriptions", () => {
    expect(Object.keys(BUILTIN_PRESETS)).toEqual([
      "stock.keys", "stock.kit", "stock.strings", "stock.winds", "stock.brass",
    ])
    for (const family of FAMILIES) {
      const preset = PRESETS[family]
      const entry = BUILTIN_PRESETS[preset]!
      expect(entry.summary.toLowerCase()).toContain(family === "strings" ? "string" : family)
      expect(entry.summary.length).toBeGreaterThan(90)
      expect(entry.summary.toLowerCase()).toContain("velocity layers")
      expect(entry.summary.toLowerCase()).toContain("loop")
      const inst = builtinInstrument(preset, SR)
      expect(inst.warnings).toEqual([])
      const spec = ORCHESTRA[family]
      expect(inst.regions.length).toBe(spec.zones.length * ORCHESTRA_LAYERS.length)
      for (const r of inst.regions) {
        expect(isOrchestraSampleName(r.sample)).toBe(true)
        expect(builtinSample(r.sample)).toBeDefined()
        expect(r.loopMode).toBe("loop_sustain")
        expect(r.loopStartF).toBe(Math.round((ORCHESTRA_LOOP_START * SR) / ORCHESTRA_RATE))
        expect(r.loopEndF).toBe(Math.round((ORCHESTRA_LOOP_END * SR) / ORCHESTRA_RATE) + 1)
        expect(r.ampeg.release).toBeGreaterThanOrEqual(0.1)
        expect(r.ampeg.release).toBeLessThanOrEqual(0.45)
      }
    }
  })

  exampleTest("original names resolve through builtinSample; the bank stays within a bounded memory budget", () => {
    let samples = 0
    for (const family of FAMILIES) {
      for (const zone of ORCHESTRA[family].zones) {
        for (const layer of ORCHESTRA_LAYERS) {
          const name = orchestraSampleName(family, zone.center, layer)
          const s = builtinSample(name)
          expect(s).toBeDefined()
          expect(s!.channels.length).toBe(2)
          expect(s!.sampleRate).toBe(ORCHESTRA_RATE)
          expect(s!.channels[0]!.length).toBe(ORCHESTRA_FRAMES)
          expect(s!.channels[1]!.length).toBe(ORCHESTRA_FRAMES)
          samples++
        }
      }
    }
    expect(samples).toBe(42)
    expect(samples * 2 * ORCHESTRA_FRAMES * 4).toBeLessThan(32 * 1024 * 1024)
    expect(builtinSample("gen/strings_99_soft.wav")).toBeUndefined()
    expect(builtinSample("gen/not_an_orchestra.wav")).toBeUndefined()
  })
})

describe("non-silence, determinism and velocity layers", () => {
  exampleTest("all three presets sound across low, middle and high register, finite and below rails", () => {
    for (const family of FAMILIES) {
      const preset = PRESETS[family]
      const zones = ORCHESTRA[family].zones
      const notes = [zones[0]!.center, zones[Math.floor(zones.length / 2)]!.center, zones[zones.length - 1]!.center]
      for (const pitch of notes) {
        for (const velocity of [35, 110]) {
          const [L, R] = render(preset, [{ at: 0, pitch, velocity, dur: Math.round(0.9 * SR) }], Math.round(1.4 * SR))
          const level = Math.sqrt((rms(L, Math.round(0.2 * SR), Math.round(0.7 * SR)) ** 2 +
            rms(R, Math.round(0.2 * SR), Math.round(0.7 * SR)) ** 2) / 2)
          expect(level, `${preset}@${pitch}/v${velocity}`).toBeGreaterThan(0.008)
          let peak = 0, dcL = 0, dcR = 0, side = 0
          for (let i = 0; i < L.length; i++) {
            expect(Number.isFinite(L[i]) && Number.isFinite(R[i])).toBe(true)
            peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!))
            dcL += L[i]!; dcR += R[i]!; side += (L[i]! - R[i]!) ** 2
          }
          dcL /= L.length; dcR /= R.length
          expect(peak).toBeLessThan(1)
          expect(Math.abs(dcL)).toBeLessThan(0.002)
          expect(Math.abs(dcR)).toBeLessThan(0.002)
          expect(side).toBeGreaterThan(0) // genuine stereo ensemble, not dual mono
        }
      }
    }
  })

  exampleTest("sample generator and device playback are bit-deterministic", () => {
    for (const family of FAMILIES) {
      const zone = ORCHESTRA[family].zones[1]!
      const name = orchestraSampleName(family, zone.center, "mid")
      const a = orchestraSample(name)!, b = orchestraSample(name)!
      expect(a.sampleRate).toBe(b.sampleRate)
      expect(maxAbsDiff(a.channels[0]!, b.channels[0]!)).toBe(0)
      expect(maxAbsDiff(a.channels[1]!, b.channels[1]!)).toBe(0)
      const preset = PRESETS[family]
      const hits: Hit[] = [{ at: 0, pitch: zone.center, velocity: 100, dur: Math.round(0.6 * SR) }]
      const r1 = render(preset, hits, Math.round(1.0 * SR))
      const r2 = render(preset, hits, Math.round(1.0 * SR))
      expect(maxAbsDiff(r1[0], r2[0])).toBe(0)
      expect(maxAbsDiff(r1[1], r2[1])).toBe(0)
    }
  })

  exampleTest("three realistic velocity layers switch and crossfade with equal-power gains", () => {
    for (const family of FAMILIES) {
      const inst = builtinInstrument(PRESETS[family], SR)
      const zone = ORCHESTRA[family].zones[1]!
      const namesAt = (vel: number) => {
        const t = new SfzTrigger(inst.regions)
        return t.noteOn(zone.center, vel).map((h) => h.region.sample.split("_").pop()!.replace(".wav", ""))
      }
      expect(namesAt(30)).toEqual(["soft"])
      expect(namesAt(60)).toEqual(["mid"])
      expect(namesAt(110)).toEqual(["hard"])
      const tSoftMid = new SfzTrigger(inst.regions)
      const splitSM = tSoftMid.noteOn(zone.center, 52)
      expect(splitSM).toHaveLength(2)
      expect(splitSM[0]!.gain ** 2 + splitSM[1]!.gain ** 2).toBeCloseTo(1, 6)
      const tMidHard = new SfzTrigger(inst.regions)
      const splitMH = tMidHard.noteOn(zone.center, 81)
      expect(splitMH).toHaveLength(2)
      expect(splitMH[0]!.gain ** 2 + splitMH[1]!.gain ** 2).toBeCloseTo(1, 6)
    }
  })
})

describe("quality over the register, seamless loop and natural release", () => {
  exampleTest("register: strong fundamental pitch, controlled spectral centroid, brighter harder layers", () => {
    for (const family of FAMILIES) {
      const preset = PRESETS[family]
      const zones = ORCHESTRA[family].zones
      const probes = [zones[0]!.center, zones[Math.floor(zones.length / 2)]!.center, zones[zones.length - 1]!.center]
      for (const pitch of probes) {
        const f0 = 440 * 2 ** ((pitch - 69) / 12)
        const soft = render(preset, [{ at: 0, pitch, velocity: 35, dur: Math.round(1.0 * SR) }], Math.round(1.2 * SR))[0]
        const hard = render(preset, [{ at: 0, pitch, velocity: 110, dur: Math.round(1.0 * SR) }], Math.round(1.2 * SR))[0]
        const sSoft = spectral(soft, Math.round(0.35 * SR))
        const sHard = spectral(hard, Math.round(0.35 * SR))
        const tol = Math.max(12, f0 * 0.035)
        expect(Math.abs(sSoft.peakHz - f0), `${preset}@${pitch} soft peak ${sSoft.peakHz}`).toBeLessThanOrEqual(tol)
        expect(Math.abs(sHard.peakHz - f0), `${preset}@${pitch} hard peak ${sHard.peakHz}`).toBeLessThanOrEqual(tol)
        expect(sSoft.centroid, `${preset}@${pitch} soft centroid`).toBeGreaterThan(f0 * 0.6)
        expect(sHard.centroid, `${preset}@${pitch} hard centroid`).toBeLessThan(6000)
        expect(sHard.centroid, `${preset}@${pitch} brighter at higher velocity`).toBeGreaterThan(sSoft.centroid * 1.05)
      }
    }
  })

  exampleTest("sustain loops are continuous at the wrap point for every sample", () => {
    for (const family of FAMILIES) {
      for (const zone of ORCHESTRA[family].zones) {
        for (const layer of ORCHESTRA_LAYERS) {
          const s = builtinSample(orchestraSampleName(family, zone.center, layer))!
          for (const ch of s.channels) {
            expect(ORCHESTRA_LOOP_START).toBeGreaterThan(0)
            expect(ORCHESTRA_LOOP_END).toBeLessThan(ch.length - 1)
            const wrapJump = Math.abs(ch[ORCHESTRA_LOOP_END]! - ch[ORCHESTRA_LOOP_START]!)
            let localMaxStep = 0, loopMaxStep = 0, peak = 0
            for (let i = ORCHESTRA_LOOP_START; i < ORCHESTRA_LOOP_END; i++) {
              const step = Math.abs(ch[i + 1]! - ch[i]!)
              if (i < ORCHESTRA_LOOP_START + 512) localMaxStep = Math.max(localMaxStep, step)
              loopMaxStep = Math.max(loopMaxStep, step)
            }
            for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]!))
            expect(wrapJump).toBeLessThanOrEqual(Math.max(localMaxStep, loopMaxStep * 0.5) * 1.25 + 1e-4)
            expect(wrapJump).toBeLessThan(peak * 0.15) // still inside the waveform's own slope envelope
          }
        }
      }
    }
  })

  exampleTest("release: note-off decays smoothly to silence without an abrupt cliff", () => {
    for (const family of FAMILIES) {
      const preset = PRESETS[family]
      const pitch = ORCHESTRA[family].zones[1]!.center
      const off = Math.round(0.5 * SR)
      const [L] = render(preset, [{ at: 0, pitch, velocity: 90, dur: off }], Math.round(1.6 * SR))
      const before = rms(L, off - 2048, off)
      const justAfter = rms(L, off, off + 512)
      const lateTail = rms(L, off + Math.round(0.8 * SR), off + Math.round(1.0 * SR))
      expect(before).toBeGreaterThan(0.01)
      expect(justAfter).toBeGreaterThan(before * 0.25) // exponential release, no click/cliff
      expect(lateTail).toBeLessThan(before * 0.01)
    }
  })
})
