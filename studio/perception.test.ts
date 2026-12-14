import { expect, test } from "bun:test"
import { BAND_EDGES_HZ, diff, fingerprint, inspect, verify } from "./perception.ts"

const SR = 48000
const opts = { sampleRate: SR }

// Hand-written fixtures only: literal constants plus dup/cat/fill assemblers.
// No loop computes sample values (the old sine()/impulses() generators are gone).
const Z = (n: number): Float32Array => new Float32Array(n)
const dup = (x: Float32Array): Float32Array => {
  const o = new Float32Array(2 * x.length)
  o.set(x, 0)
  o.set(x, x.length)
  return o
}
const cat = (...xs: Float32Array[]): Float32Array => {
  const o = new Float32Array(xs.reduce((a, x) => a + x.length, 0))
  let at = 0
  for (const x of xs) { o.set(x, at); at += x.length }
  return o
}

// One exact 48-sample period of sin(2*pi*k/48) at 48 kHz: f = 1000 Hz, pitch
// class B, seamless under duplication. RMS = -3.01 dBFS, sample peak = 1.
const S48 = Float32Array.of(
  0, 0.1305, 0.2588, 0.3827, 0.5, 0.6088, 0.7071, 0.7934,
  0.866, 0.9239, 0.9659, 0.9914, 1, 0.9914, 0.9659, 0.9239,
  0.866, 0.7934, 0.7071, 0.6088, 0.5, 0.3827, 0.2588, 0.1305,
  0, -0.1305, -0.2588, -0.3827, -0.5, -0.6088, -0.7071, -0.7934,
  -0.866, -0.9239, -0.9659, -0.9914, -1, -0.9914, -0.9659, -0.9239,
  -0.866, -0.7934, -0.7071, -0.6088, -0.5, -0.3827, -0.2588, -0.1305,
)
const TONE = dup(dup(dup(dup(dup(dup(dup(S48))))))) // 128 periods = 6144 samples = 128 ms
// Same tone 4× longer: 512 periods = 24576 samples = 512 ms. Gated LUFS needs
// at least one full 400 ms block, so the 128 ms TONE alone measures unknown.
const TONE_LONG = dup(dup(TONE))

// Impulse fixtures: explicit index writes, no generating loops.
const IMPULSE = (() => { const x = Z(24576); x[24000] = 1; return x })()
const TRAIN = (() => { // 108512 samples; spikes every 24000 = 500 ms = 120 BPM
  const x = Z(108512)
  x[12000] = 1; x[36000] = 1; x[60000] = 1; x[84000] = 1; x[108000] = 1
  return x
})()
const TRAIN2 = (() => {
  const x = Z(108512)
  x[12000] = 2; x[36000] = 2; x[60000] = 2; x[84000] = 2; x[108000] = 2
  return x
})()
const LATE = (() => { const x = Z(132512); x.set(TRAIN, 24000); return x })() // TRAIN preceded by 500 ms silence

// Stereo pair fixtures: hand-written literals.
const PAIR = Float32Array.of(0.3, -0.7, 0.2, 0.8, -0.4, 0.1, -0.9, 0.5)
const PAIR_NEG = Float32Array.of(-0.3, 0.7, -0.2, -0.8, 0.4, -0.1, 0.9, -0.5)
const PAIR_HALF = Float32Array.of(0.15, -0.35, 0.1, 0.4, -0.2, 0.05, -0.45, 0.25)

// Structure fixture: 1000 periods of 1 kHz (48000 samples) then 48000 DC
// samples (0.5) = 96000 = 2 s. Block 1 (frames 47..89) starts at sample 48128,
// entirely inside the DC section; the two blocks' novelty is a tie, stable
// sort keeps order, so the boundary is block 1 = 47*1024/48000 = 1002.667 ms.
const d3 = dup(dup(dup(S48))) // 8 periods
const d5 = dup(dup(dup(dup(dup(S48))))) // 32 periods
const d6 = dup(dup(dup(dup(dup(dup(S48)))))) // 64 periods
const MIX = cat(dup(dup(TONE)), dup(TONE), TONE, d6, d5, d3, new Float32Array(48000).fill(0.5))

test("silence yields unknowns, never passes", () => {
  const r = inspect([Z(4800)], opts)
  expect(r.levels.lufs.kind).toBe("unknown")
  expect(r.levels.truePeakDbtp.kind).toBe("unknown")
  expect(r.levels.rmsDbfs.kind).toBe("unknown")
  expect(r.levels.crestDb.kind).toBe("unknown")
  expect(r.tone.centroidHz.kind).toBe("unknown")
  expect(r.tempo.kind).toBe("unknown")
  expect(r.tempo.reason).toBe("insufficient_onsets")
  expect(r.chroma.key.kind).toBe("unknown")
  expect(r.timing.onsetCount).toBe(0)
  expect(r.structure.sectionsMs.length).toBe(1)
  expect(verify([Z(4800)], { maxLufs: -20 }, opts)[0].status).toBe("unknown")
})

test("impulse: true peak is an estimate near 0 dBTP, one onset near its time", () => {
  const r = inspect([IMPULSE], opts)
  expect(r.levels.truePeakDbtp.kind).toBe("estimate")
  expect(r.levels.truePeakDbtp.value).toBeCloseTo(0, 0)
  expect(r.timing.onsetCount).toBe(1)
  expect(Math.abs(r.timing.onsetsMs[0] - 500)).toBeLessThan(40)
})

test("impulse train at 500 ms spacing estimates ~120 BPM", () => {
  const r = inspect([TRAIN], opts)
  expect(r.timing.onsetCount).toBe(5)
  expect(r.tempo.kind).toBe("estimate")
  expect(Math.abs(r.tempo.value! - 120)).toBeLessThan(2)
  expect(r.tempo.candidates!.length).toBeGreaterThanOrEqual(2) // half/double time offered
})

test("known 1 kHz sine: level, tone, chroma key, tempo unknown", () => {
  const r = inspect([TONE_LONG], opts)
  expect(r.levels.rmsDbfs.value).toBeCloseTo(-3.01, 1)
  expect(r.levels.crestDb.value).toBeCloseTo(3.01, 1)
  expect(r.levels.lufs.kind).toBe("measured")
  expect(r.levels.lufs.value).toBeCloseTo(-3.01, 0) // BS.1770: 0 dBFS sine ~ -3.01 LKFS
  expect(inspect([TONE], opts).levels.lufs.kind).toBe("unknown") // 128 ms < one 400 ms block
  expect(r.levels.truePeakDbtp.value).toBeCloseTo(0, 0)
  expect(r.tone.centroidHz.value!).toBeGreaterThan(900)
  expect(r.tone.centroidHz.value!).toBeLessThan(1100)
  const band = BAND_EDGES_HZ.findIndex((e) => 1000 < e) // 250-2000 Hz band
  expect(r.tone.bandFractions[band].value!).toBeGreaterThan(0.99)
  expect(r.chroma.key.value).toMatch(/^B (major|minor)$/) // single pitch class: root only
  expect(r.tempo.kind).toBe("unknown") // steady tone: not enough onsets
})

test("polarity-inverted stereo pair: correlation -1, no mid energy", () => {
  const r = inspect([PAIR, PAIR_NEG], opts)
  expect(r.stereo.correlation.value).toBeCloseTo(-1, 3)
  expect(r.stereo.midSideDb.kind).toBe("unknown")
  expect(r.stereo.midSideDb.reason).toBe("no_mid_energy")
})

test("stereo sine: correlation +1 and mid/side ratio measured", () => {
  const same = inspect([PAIR, PAIR], opts)
  expect(same.stereo.correlation.value).toBeCloseTo(1, 3)
  expect(same.stereo.midSideDb.reason).toBe("no_side_energy")
  // mid = 0.75*PAIR, side = 0.25*PAIR -> energy ratio 9
  const w = inspect([PAIR, PAIR_HALF], opts)
  expect(w.stereo.midSideDb.value).toBeCloseTo(10 * Math.log10(9), 2)
})

test("gain-only edit: +6 dB everywhere, tone unchanged", () => {
  const d = diff([TRAIN], [TRAIN2], opts)
  expect(d.delta.rmsDbfs).toBeCloseTo(6.02, 1)
  expect(d.delta.truePeakDbtp).toBeCloseTo(6.02, 1)
  expect(d.delta.lufs).toBeCloseTo(6.02, 1)
  expect(Math.abs(d.delta.centroidHz!)).toBeLessThan(1)
  expect(d.raw.rmsDbfs[0]).toBeCloseTo(-43.37, 1)
  expect(d.raw.rmsDbfs[1]).toBeCloseTo(-37.34, 1)
  expect(d.unknown).toEqual([])
})

test("diff level matching: integrated-loudness match zeroes the deltas", () => {
  const d = diff([TRAIN], [TRAIN2], { ...opts, match: "integrated-loudness" })
  expect(d.applied.gainDb).toBeCloseTo(-6.02, 1)
  expect(d.delta.rmsDbfs).toBeCloseTo(0, 2)
  expect(d.delta.lufs).toBeCloseTo(0, 2)
  expect(d.delta.truePeakDbtp).toBeCloseTo(0, 2)
  expect(d.raw.rmsDbfs[1]).toBeCloseTo(-37.34, 1) // raw levels preserved
})

test("diff alignment: explicit marker re-aligns a late start", () => {
  const d = diff([TRAIN], [LATE], { ...opts, alignMs: -500 })
  expect(d.applied.alignMs).toBe(-500)
  expect(d.applied.gainDb).toBe(null)
  expect(d.delta.rmsDbfs).toBe(0)
  expect(d.delta.lufs).toBe(0)
  expect(d.raw.rmsDbfs[1]).toBeCloseTo(-44.23, 1) // raw still shows the padded copy
})

test("verify: pass, fail and unknown per limit", () => {
  const lu = inspect([TRAIN], opts).levels.lufs.value!
  expect(verify([TRAIN], { maxLufs: lu }, opts)[0].status).toBe("pass")
  expect(verify([TRAIN], { maxLufs: lu - 0.5 }, opts)[0].status).toBe("fail")
  expect(verify([TRAIN], { minDurationMs: 99999 }, opts)[0].status).toBe("fail")
  expect(verify([TRAIN], {})).toEqual([])
  expect(verify([TRAIN], { maxTruePeakDbtp: 0 }, opts)[0].status).toBe("unknown") // estimate never verifies
})

test("fingerprint: sections tile the signal, energy shares sum to 1", () => {
  const fs = fingerprint([MIX], opts)
  expect(fs.length).toBeGreaterThanOrEqual(2)
  expect(fs[0].fromMs).toBe(0)
  expect(fs[fs.length - 1].toMs).toBeCloseTo(2000, 0)
  for (let i = 1; i < fs.length; i++) expect(fs[i].fromMs).toBe(fs[i - 1].toMs)
  expect(fs.reduce((a, s) => a + s.energyShare, 0)).toBeCloseTo(1, 2)
  expect(fs[0].rmsDbfs).toBeCloseTo(-3.01, 1)
  expect(fs[1].rmsDbfs).toBeCloseTo(-6.02, 1) // DC-only tail
  expect(fs[1].centroidHz!).toBeLessThan(50)
})

test("structure splits a two-section signal near the change", () => {
  const r = inspect([MIX], opts)
  expect(r.structure.sectionsMs.length).toBe(2)
  expect(r.structure.sectionsMs[0][1]).toBeCloseTo(1002.67, 1)
})

test("LUFS off 48 kHz is labelled estimate (K-weighting table is 48 kHz)", () => {
  const r = inspect([TONE_LONG], { sampleRate: 44100 })
  expect(r.levels.lufs.kind).toBe("estimate")
  expect(r.levels.lufs.reason).toBe("k_weighting_fixed_48k")
  expect(verify([TONE_LONG], { maxLufs: 0 }, { sampleRate: 44100 })[0].status).toBe("unknown")
})

test("options, limits and samples are validated at the boundary", () => {
  expect(() => inspect([], { sampleRate: 0 })).toThrow("sampleRate")
  expect(() => inspect([], { sampleRate: NaN })).toThrow("sampleRate")
  expect(() => inspect([], { sampleRate: -8000 })).toThrow("sampleRate")
  expect(() => inspect([Float32Array.of(1, NaN)], opts)).toThrow("finite")
  expect(() => inspect([Float32Array.of(1, Infinity)], opts)).toThrow("finite")
  expect(() => diff([TONE], [TONE], { alignMs: NaN })).toThrow("alignMs")
  expect(() => diff([TONE], [TONE], { match: "loud" as "none" })).toThrow("match")
  expect(() => verify([], { maxLufs: NaN }, opts)).toThrow("maxLufs")
  expect(() => fingerprint([], { sampleRate: 0 })).toThrow("sampleRate")
})
