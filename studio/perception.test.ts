import { expect, test } from "bun:test"
import { BAND_EDGES_HZ, diff, fingerprint, fingerprintBars, inspect, verify } from "./perception.ts"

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
  expect(r.levels.truePeakDbtp.kind).toBe("measured")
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
  expect(verify([TRAIN], { maxTruePeakDbtp: 1 }, opts)[0].status).toBe("pass") // measured true peak verifies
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
  expect(verify([TONE_LONG], { maxLufs: 0 }, { sampleRate: 44100 })[0].status).toBe("pass") // estimate is still available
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


// ---- new perception checks ------------------------------------------------
const sineBuf = (hz: number, amp: number, durS: number, phaseRad = 0, sr = SR): Float32Array => {
  const x = new Float32Array(Math.round(sr * durS))
  for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr + phaseRad)
  return x
}
const midiHz = (m: number): number => 440 * 2 ** ((m - 69) / 12)
const chordTone = (notes: number[], durS = 0.8, sr = SR): Float32Array => {
  const x = new Float32Array(Math.round(sr * durS))
  for (let i = 0; i < x.length; i++) {
    let v = 0
    for (const m of notes) v += Math.sin((2 * Math.PI * midiHz(m) * i) / sr)
    x[i] = v / notes.length
  }
  return x
}

test("true peak: 12 kHz sine phases are within 0.5 dB of 0 dBTP", () => {
  for (const deg of [0, 30, 45, 77]) {
    const r = inspect([sineBuf(12000, 1, 0.1, (deg * Math.PI) / 180)], opts)
    expect(r.levels.truePeakDbtp.kind).toBe("measured")
    expect(Math.abs(r.levels.truePeakDbtp.value!)).toBeLessThan(0.5)
    expect(r.levels.truePeakDbtp.method).toContain("48-tap")
  }
})

test("true peak: DC and low-frequency sine equal sample peak within 0.1 dB", () => {
  // Smooth raised-cosine edges keep the finite fixture from being an abrupt
  // step: the meter zero-pads outside the buffer (matching the limiter).
  const dcBuf = new Float32Array(4800)
  for (let i = 0; i < dcBuf.length; i++) {
    const edge = Math.min(i, dcBuf.length - 1 - i)
    dcBuf[i] = 0.5 * (edge >= 48 ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / 48))
  }
  const dc = inspect([dcBuf], opts)
  expect(dc.levels.truePeakDbtp.value!).toBeCloseTo(20 * Math.log10(0.5), 1)
  const low = inspect([sineBuf(100, 0.8, 0.1, 0.4)], opts)
  let samplePeak = 0
  const lx = sineBuf(100, 0.8, 0.1, 0.4)
  for (const v of lx) samplePeak = Math.max(samplePeak, Math.abs(v))
  expect(Math.abs(low.levels.truePeakDbtp.value! - 20 * Math.log10(samplePeak))).toBeLessThan(0.1)
})

test("chroma/key: triads and sevenths resolve to the right key with confidence", () => {
  const ceg = inspect([chordTone([60, 64, 67])], opts).chroma.key
  expect(ceg.kind).toBe("estimate")
  expect(ceg.value).toBe("C major")
  expect(ceg.confidence!).toBeGreaterThan(0.4)
  expect(inspect([chordTone([57, 60, 64])], opts).chroma.key.value).toBe("A minor")
  expect(inspect([chordTone([65, 68, 72])], opts).chroma.key.value).toBe("F minor")
  expect(inspect([chordTone([65, 68, 72, 75])], opts).chroma.key.value).toBe("F minor")
  expect(inspect([chordTone([60, 64, 67, 70])], opts).chroma.key.value).toBe("C major")
})

test("chroma/key: I-vi-IV-V progressions in A minor / C major and F minor", () => {
  const seq = (chords: number[][]): Float32Array => cat(...chords.map((c) => chordTone(c, 0.5)))
  expect(inspect([seq([[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]])], opts).chroma.key.value).toBe("A minor")
  expect(inspect([seq([[60, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]])], opts).chroma.key.value).toBe("C major")
  expect(inspect([seq([[65, 68, 72], [61, 65, 68], [68, 72, 75], [63, 67, 70]])], opts).chroma.key.value).toBe("F minor")
})

test("chroma/key: noise has low confidence and returns unknown", () => {
  const x = new Float32Array(SR)
  let seed = 1
  for (let i = 0; i < x.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    x[i] = seed / 0x7fffffff - 0.5
  }
  const key = inspect([x], opts).chroma.key
  expect(key.kind).toBe("unknown")
  expect(key.reason).toBe("low_confidence")
})

test("tempo: bpmHint resolves the half/double ambiguity", () => {
  expect(inspect([TRAIN], opts).tempo.value!).toBeCloseTo(120, 0)
  const half = inspect([TRAIN], { ...opts, bpmHint: 60 }).tempo
  expect(half.value!).toBeCloseTo(60, 0)
  expect(half.method).toContain("bpmHint")
})

test("verify: unknown keys throw with the valid key list", () => {
  expect(() => verify([TONE_LONG], { nope: 1 } as unknown as Parameters<typeof verify>[1], opts))
    .toThrow(/Unknown limit key "nope".*Valid keys:.*minLufs.*maxTailMs/)
})

test("verify: every limit produces a distinct named verdict including passes", () => {
  const vs = verify([TONE_LONG], {
    minLufs: -10, maxLufs: 0, maxTruePeakDbtp: 1, maxSamplePeakDbfs: 1,
    minDurationMs: 100, maxDurationMs: 1000, maxTailMs: 10,
  }, opts)
  expect(vs.map((v) => v.check)).toEqual([
    "lufsMin", "lufsMax", "truePeakDbtp", "samplePeakDbfs", "durationMin", "durationMax", "tail",
  ])
  for (const v of vs) expect(["pass", "fail"]).toContain(v.status)
  expect(vs.every((v) => v.status === "pass")).toBe(true)
  const durations = verify([TONE_LONG], { maxDurationMs: 50 }, opts)
  expect(durations).toEqual([expect.objectContaining({ check: "durationMax", status: "fail" })])
})

test("verify: lufsTolerance, sample peak, maxDurationMs and tail silence", () => {
  const lu = inspect([TONE_LONG], opts).levels.lufs.value!
  expect(verify([TONE_LONG], { maxLufs: lu - 0.3 }, opts)[0].status).toBe("fail")
  expect(verify([TONE_LONG], { maxLufs: lu - 0.3, lufsTolerance: 0.5 }, opts)[0].status).toBe("pass")
  expect(verify([TONE_LONG], { minLufs: lu + 0.3, lufsTolerance: 0.5 }, opts)[0].status).toBe("pass")
  expect(verify([TONE_LONG], { maxSamplePeakDbfs: -1 }, opts)[0].status).toBe("fail")
  const padded = cat(TONE, Z(960)) // 20 ms of digital silence
  const tail = verify([padded], { maxTailMs: 25 }, opts)[0]
  expect(tail.check).toBe("tail")
  expect(tail.status).toBe("pass")
  expect(tail.value!).toBeGreaterThan(15)
  expect(tail.value!).toBeLessThan(25)
  expect(verify([padded], { maxTailMs: 5 }, opts)[0].status).toBe("fail")
  expect(verify([Z(4800)], { maxDurationMs: 1000 }, opts)[0].status).toBe("pass")
  expect(verify([Z(4800)], { maxLufs: -20 }, opts)[0].status).toBe("unknown")
})

test("diff: positive alignment pads B and clamps to both arrays", () => {
  const off = 480 // 10 ms at 48 kHz
  const A = cat(Z(off), TONE_LONG) // A longer than B (B = TONE_LONG)
  const d = diff([A], [TONE_LONG], { ...opts, alignMs: 10 })
  expect(d.matched).toBe(true)
  expect(d.applied.alignMs).toBe(10)
  expect(Math.abs(d.delta.rmsDbfs!)).toBeLessThan(0.01)
  expect(d.delta.lufs).toBeDefined()
})

test("diff: envelope diff is time-resolved and zeroed by loudness matching", () => {
  const d0 = diff([TRAIN], [TRAIN2], opts)
  expect(d0.envelope.windowMs).toBe(50)
  expect(d0.envelope.frames.length).toBeGreaterThan(10)
  expect(d0.envelope.maxAbsDiffDb!).toBeCloseTo(6.02, 1)
  expect(d0.envelope.correlation!).toBeCloseTo(1, 2)
  const dm = diff([TRAIN], [TRAIN2], { ...opts, match: "integrated-loudness" })
  expect(dm.envelope.maxAbsDiffDb!).toBeLessThan(0.05)
  expect(dm.envelope.correlation!).toBeCloseTo(1, 2)
  // time-resolved: b quieter only in the second half
  const half = TRAIN.length >> 1
  const B = Float32Array.from(TRAIN, (v, i) => (i >= half ? v * 0.5 : v))
  const dh = diff([TRAIN], [B], opts)
  const active = dh.envelope.frames.filter((f) => f.diffDb !== null && f.aDbfs! > -80)
  const firstActive = active[0]
  const lastActive = active[active.length - 1]
  expect(Math.abs(firstActive.fromMs < 1000 ? firstActive.diffDb! : 0)).toBeLessThan(0.2)
  expect(lastActive.diffDb!).toBeLessThan(-5)
})

test("diff: pumping metric measures beat-rate gain modulation", () => {
  const n = SR * 3
  const a = new Float32Array(n), b = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const v = 0.5 * Math.sin((2 * Math.PI * 200 * i) / SR)
    a[i] = v
    const beat = ((i / SR) * 2) % 1 // 2 Hz = 120 BPM
    b[i] = v * (beat < 0.5 ? 1 : 0.5)
  }
  const none = diff([a], [b], opts)
  expect(none.pumping).toBe(null)
  const pumped = diff([a], [b], { ...opts, bpm: 120 })
  expect(pumped.pumping!.depthDb!).toBeGreaterThan(3)
  expect(pumped.pumping!.beatPeriodMs).toBe(500)
  const flat = diff([a], [a], { ...opts, bpm: 120 })
  expect(flat.pumping!.depthDb!).toBeLessThan(0.5)
})

test("band fractions keep the legacy array and add Hz-labelled bands", () => {
  const r = inspect([TONE_LONG], opts)
  expect(r.tone.bandFractions.length).toBe(BAND_EDGES_HZ.length + 1)
  expect(r.tone.bands.length).toBe(r.tone.bandFractions.length)
  expect(r.tone.bands[0]).toEqual({ loHz: 0, hiHz: 60, fraction: r.tone.bandFractions[0].value ?? null })
  for (let i = 1; i < r.tone.bands.length; i++) {
    expect(r.tone.bands[i].loHz).toBe(BAND_EDGES_HZ[i - 1])
    expect(r.tone.bands[i].hiHz).toBe(i === BAND_EDGES_HZ.length ? SR / 2 : BAND_EDGES_HZ[i])
  }
  expect(r.tone.bands.reduce((a, b) => a + b.fraction!, 0)).toBeCloseTo(1, 2)
  expect(inspect([Z(4800)], opts).tone.bands.every((b) => b.fraction === null)).toBe(true)
})

test("fingerprint bars: 4-bar breakdown is detected on the bar grid with per-bar features", () => {
  const sr = 8000, bpm = 240, barN = sr // 4 beats at 240 BPM = 1 s = 1 bar
  const n = 12 * barN
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const bar = Math.floor(i / barN)
    const full = bar < 4 || bar >= 8
    let v = 0.1 * Math.sin(2 * Math.PI * 500 * t)
    if (full) v += 0.5 * Math.sin(2 * Math.PI * 100 * t)
    x[i] = v
  }
  const grid = fingerprintBars([x], { sampleRate: sr, bpm, beatsPerBar: 4, barsPerSection: 4 })
  expect(grid.bpm).toBe(240)
  expect(grid.bars.length).toBe(12)
  for (const b of grid.bars) {
    expect(b.bands.length).toBe(BAND_EDGES_HZ.length + 1)
    expect(b.bands[0].loHz).toBe(0)
    expect(b.lufs === null || Number.isFinite(b.lufs)).toBe(true)
    expect(b.fromMs < b.toMs).toBe(true)
  }
  expect(grid.sections.length).toBe(3)
  expect(grid.sections.map((s) => s.toBar)).toEqual([4, 8, 12])
  expect(grid.sections[1].fromBar).toBe(5)
  expect(grid.sections[1].lufs!).toBeLessThan(grid.sections[0].lufs! - 5)
  expect(grid.sections.reduce((a, s) => a + s.energyShare, 0)).toBeCloseTo(1, 2)
  const viaFp = fingerprint([x], { sampleRate: sr, bpm, beatsPerBar: 4, barsPerSection: 4 })
  expect(viaFp.map((s) => s.fromBar)).toEqual([1, 5, 9])
  expect(() => fingerprintBars([x], { sampleRate: sr, bpm, barsPerSection: 0 })).toThrow("barsPerSection")
})
