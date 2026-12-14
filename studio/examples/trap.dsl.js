// Trap — 12 bars, F# minor, 140 BPM. Palette: studio/palettes/trap.js (DSL variant: trap-bass-synth uses studio/dsp/patches/808.js as 808 bass).
// Sections: 1-4 sparse intro (no bass), 5-8 drop (bass + full kit + fill bar 8), 9-12 breakdown/build (fill bar 12).
// From-scratch sound: "fromscratch-fill-clap" = tuned snare/clap with saturation + EQ for the roll fill.
const bar = 3840
const beat = 960
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
const note = (id, at, pitch, duration, velocity) => ({ id, at, duration, pitch, velocity })
const chordHits = (chordNotes, prefix, hits) => {
  const out = []
  hits.forEach((h, hi) => chordNotes.forEach((n, i) =>
    out.push(note(prefix + "-" + hi + "-" + i, h.at, n.pitch, h.duration, h.velocity))))
  return out
}

const chords = [
  { id: "k-fsharp", symbol: "F#m9", octave: 3, inv: 1 },
  { id: "k-dmaj", symbol: "Dmaj7", octave: 3, inv: 2 },
  { id: "k-csharp", symbol: "C#m7", octave: 3, inv: 1 },
  { id: "k-bm", symbol: "Bm7", octave: 3, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 980, velocity: 82 }, { at: 1440, duration: 720, velocity: 74 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 111, { atTicks: 10, velocity: 8 }) })
}

const kickA = music.humanize([
  note("k1", 0, 36, 160, 112), note("k2", 1680, 36, 140, 94),
], 201, { atTicks: 2, velocity: 4 })
const kickB = music.humanize([
  note("k1", 0, 36, 160, 114), note("k2", 1200, 36, 130, 98), note("k3", 1920, 36, 150, 106),
], 202, { atTicks: 2, velocity: 5 })
const snareMain = music.humanize([
  note("s1", 1920, 38, 150, 112),
], 203, { atTicks: 2, velocity: 3 })
const hatNotes = []
for (let i = 0; i < 8; i++)
  hatNotes.push(note("h" + i, i * 480, 42, 80, i % 2 === 0 ? 96 : 82))
const hatA = music.humanize(hatNotes, 204, { atTicks: 6, velocity: 9 })
const hatRolls = music.humanize([
  note("h0", 0, 42, 70, 98), note("h1", 480, 42, 70, 80), note("h2", 960, 42, 70, 92),
  note("h3", 1440, 42, 70, 78), note("h4", 1920, 42, 70, 100), note("h5", 2400, 42, 70, 82),
  note("h6", 2880, 42, 70, 96), note("h7", 3360, 42, 60, 104), note("h8", 3480, 42, 60, 88),
  note("h9", 3600, 42, 60, 100), note("h10", 3720, 42, 70, 112),
], 205, { atTicks: 4, velocity: 9 })
const bassDrop = music.humanize([
  note("b0", 0, 30, 680, 112), note("b1", 1920, 30, 480, 100),
  note("b2", 2880, 28, 320, 94), note("b3", 3360, 25, 420, 100),
], 206, { atTicks: 2, velocity: 4 })
const bellA = music.humanize([
  note("l0", 0, 66, 300, 100), note("l1", 480, 69, 220, 88),
  note("l2", 1200, 73, 620, 104), note("l3", 2400, 68, 300, 86),
], 207, { atTicks: 8, velocity: 10 })
const bellB = music.humanize([
  note("l0", 0, 73, 300, 102), note("l1", 480, 71, 220, 88),
  note("l2", 1200, 66, 560, 98), note("l3", 2400, 64, 300, 86), note("l4", 2880, 61, 480, 92),
], 208, { atTicks: 8, velocity: 10 })
const fillRoll = music.humanize([
  note("f0", 2880, 38, 110, 64), note("f1", 3120, 38, 110, 74),
  note("f2", 3360, 38, 110, 86), note("f3", 3480, 38, 100, 96),
  note("f4", 3600, 38, 100, 106), note("f5", 3720, 38, 110, 116),
], 209, { atTicks: 3, velocity: 6 })

patterns.push(
  { id: "kickA", length: bar, notes: kickA },
  { id: "kickB", length: bar, notes: kickB },
  { id: "snareMain", length: bar, notes: snareMain },
  { id: "hatA", length: bar, notes: hatA },
  { id: "hatRolls", length: bar, notes: hatRolls },
  { id: "bassDrop", length: bar, notes: bassDrop },
  { id: "bellA", length: bar, notes: bellA },
  { id: "bellB", length: bar, notes: bellB },
  { id: "fillRoll", length: bar, notes: fillRoll },
)

const chordClips = []
for (let i = 0; i < 12; i++)
  chordClips.push(clip(chords[i % 4].id, i * bar, 1))

const devices = [
  { id: "trap-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 50, pitchDecayMs: 55, bodyDecayMs: 245, noise: 0.06, noiseDecayMs: 22, toneHz: 1100, velPitch: 6, velDecay: 0.35 } },
  { id: "trap-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 188, pitchDecayMs: 85, bodyDecayMs: 120, noise: 0.82, noiseDecayMs: 150, toneHz: 1900, velPitch: 3, velDecay: 0.3 } },
  { id: "trap-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 7800, pitchDecayMs: 22, bodyDecayMs: 30, noise: 0.96, noiseDecayMs: 30, toneHz: 9000, velPitch: 2.5, velDecay: 0.25 } },
  { id: "trap-hat-eq", type: "stock.eq", params: { hpHz: 5200, bellHz: 9200, bellGainDb: 3, bellQ: 1.4 } },
  { id: "trap-bass-synth", type: "dsl", source: "// 808 bass / kick voice with pitch envelope and soft clipping.\n// Character: deep long sine sub with a fast pitch drop and warm tape-ish saturation; boomy, round, monophonic-ish.\n// Suits: trap, hip-hop, modern R&B, drill, electro.\nconst params = {\n  pitchDecay: { default: 0.045, min: 0.005, max: 0.4, unit: \"s\" },\n  pitchDrop:  { default: 1.8,   min: 0,     max: 6,   unit: \"oct\" },\n  decay:      { default: 0.5,   min: 0.05,  max: 3,   unit: \"s\" },\n  drive:      { default: 2.2,   min: 0,     max: 8,   unit: \"x\" },\n}\nconst state = { phase: 0 }\nfunction voice(v, p, s, d) {\n  const bend = 1 + p.pitchDrop * Math.exp(-v.age / p.pitchDecay)\n  s.phase = fract(s.phase + v.freq * bend / v.sr)\n  const env = Math.exp(-v.age / p.decay) * adsr(v, 0.0008, 0.03, 1, 0.12)\n  const body = Math.sin(2 * Math.PI * s.phase) + 0.22 * Math.sin(4 * Math.PI * s.phase)\n  return Math.tanh(body * env * (1 + p.drive * 2)) * 0.9 * v.vel\n}\n", params: {"pitchDecay":0.05,"pitchDrop":1.7,"decay":0.62,"drive":1.8} },
  { id: "trap-bass-synth-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3, toneHz: 3000, outputDb: -1, mix: 0.7 } },
  { id: "trap-keys-synth", type: "stock.synth", params: { waveform: "triangle", cutoffHz: 1250, resonance: 0.22, attackS: 0.02, decayS: 0.55, sustain: 0.34, releaseS: 0.7, osc2Wave: "saw", osc2DetuneCents: -9, osc2Level: 0.34, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.5, filterEnvAmount: 900, filterDecayS: 0.4, filterSustain: 0.2 } },
  { id: "trap-keys-chorus", type: "stock.chorus", params: { rateHz: 0.35, depthMs: 3.4, voices: 2, mix: 0.3, stereo: true } },
  { id: "trap-lead-whistle", type: "stock.synth", params: { waveform: "sine", cutoffHz: 5200, resonance: 0.1, attackS: 0.04, decayS: 0.2, sustain: 0.8, releaseS: 0.25, glideMs: 55, osc2Wave: "triangle", osc2DetuneCents: 6, osc2Level: 0.2, lfoRate: 5.5, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 35, filterEnvAmount: 800, filterDecayS: 0.15, filterSustain: 0.5 } },
  { id: "trap-lead-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 30, decayS: 1.5, dampingDb: 9, lowCutHz: 400, width: 1.15, mix: 0.22 } },
  { id: "fromscratch-fill-drum", type: "stock.drum", params: { mode: "clap", pitchHz: 228, pitchDecayMs: 42, bodyDecayMs: 70, noise: 0.92, noiseDecayMs: 96, toneHz: 2600, velPitch: 4, velDecay: 0.4 } },
  { id: "fromscratch-fill-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 5.5, toneHz: 6500, outputDb: -1, mix: 0.7 } },
  { id: "fromscratch-fill-eq", type: "stock.eq", params: { hpHz: 320, lpHz: 8500, bellHz: 2400, bellGainDb: 3, bellQ: 1.6 } },
  { id: "trap-glue", type: "stock.compressor", params: { thresholdDbfs: -16, ratio: 2.5, kneeDb: 4, attackMs: 20, releaseMs: 140, makeupDb: 1, mix: 0.7 } },
  { id: "trap-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 } },
]

const kickClips = []
for (let i = 0; i < 12; i++)
  if (i < 4) kickClips.push(clip("kickA", i * bar, 1))
  else if (i >= 4 && i <= 7 || i >= 10) kickClips.push(clip("kickB", i * bar, 1))
const hatClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7 || i >= 10) hatClips.push(clip("hatRolls", i * bar, 1))
  else hatClips.push(clip("hatA", i * bar, 1))
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7 || i >= 10) bassClips.push(clip("bassDrop", i * bar, 1))

const tracks = [
  { id: "kick", name: "808 Kick", gainDb: -5, clips: kickClips },
  { id: "snare", name: "Snare", gainDb: -6, clips: [1, 2, 3, 4, 5, 6, 7].map((i) => clip("snareMain", i * bar, 1)) },
  { id: "hat", name: "Metallic Hats", gainDb: -13, pan: 0.18, clips: hatClips },
  { id: "bass", name: "808 Bass", gainDb: -4, clips: bassClips },
  { id: "keys", name: "Detuned Dark Keys", gainDb: -11, pan: -0.15, clips: chordClips },
  { id: "lead", name: "Sparse Bell/Whistle", gainDb: -10, pan: 0.22, clips: [
    clip("bellA", 2 * bar, 1), clip("bellA", 3 * bar, 1),
    clip("bellA", 4 * bar, 1), clip("bellB", 5 * bar, 1), clip("bellA", 6 * bar, 1), clip("bellB", 7 * bar, 1),
    clip("bellB", 8 * bar, 1), clip("bellA", 9 * bar, 1), clip("bellA", 10 * bar, 1), clip("bellB", 11 * bar, 1),
  ] },
  { id: "fill", name: "Fill Roll", gainDb: -8, pan: -0.1, clips: [clip("fillRoll", 7 * bar, 1), clip("fillRoll", 11 * bar, 1)] },
]

const chains = [
  { id: "trap-kick-chain", owner: "kick", order: ["trap-kick"] },
  { id: "trap-snare-chain", owner: "snare", order: ["trap-snare"] },
  { id: "trap-hat-chain", owner: "hat", order: ["trap-hat", "trap-hat-eq"] },
  { id: "trap-bass-chain", owner: "bass", order: ["trap-bass-synth", "trap-bass-synth-sat"] },
  { id: "trap-keys-chain", owner: "keys", order: ["trap-keys-synth", "trap-keys-chorus"] },
  { id: "trap-lead-chain", owner: "lead", order: ["trap-lead-whistle", "trap-lead-plate"] },
  { id: "fromscratch-fill-chain", owner: "fill", order: ["fromscratch-fill-drum", "fromscratch-fill-sat", "fromscratch-fill-eq"] },
  { id: "trap-master-chain", owner: "master", order: ["trap-glue", "trap-limiter"] },
]

const automation = [
  { id: "fill-sat-drive", device: "fromscratch-fill-sat", parameter: "driveDb", unit: "dB", curve: "exp",
    points: [{ tick: 7 * bar, value: 2 }, { tick: 7 * bar + 2880, value: 9 }, { tick: 8 * bar - 1, value: 9 }] },
  { id: "keys-cutoff-build", device: "trap-keys-synth", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 10 * bar, value: 650 }, { tick: 12 * bar, value: 2200 }] },
]

return { version: 1, bpm: 140, patterns, tracks, devices, chains, automation }
