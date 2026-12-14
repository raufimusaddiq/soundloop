// Drill — 12 bars, C minor, 142 BPM. Palette: studio/palettes/drill.js (DSL variant: drill-bass-synth uses studio/dsp/patches/808.js as sliding 808 bass).
// Sections: 1-4 cold strings + choppy hats + sparse kick; 5-8 drop with sliding sub, snare/clap, bell lead (fill bar 8);
// 9-12 strings/bell breakdown (bars 9-10), then full build return (fill bar 12).
// From-scratch sound: "fromscratch-strings" = wide detuned saw pad through chorus + dark plate.
const bar = 3840
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
const note = (id, at, pitch, duration, velocity) => ({ id, at, duration, pitch, velocity })
const chordHits = (chordNotes, prefix, hits) => {
  const out = []
  hits.forEach((h, hi) => chordNotes.forEach((n, i) =>
    out.push(note(prefix + "-" + hi + "-" + i, h.at, n.pitch, h.duration, h.velocity))))
  return out
}

const chords = [
  { id: "dr-cm", symbol: "Cm9", octave: 3, inv: 1 },
  { id: "dr-ab", symbol: "Abmaj7", octave: 3, inv: 2 },
  { id: "dr-fm", symbol: "Fm7", octave: 3, inv: 1 },
  { id: "dr-g", symbol: "G7", octave: 3, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id, [{ at: 0, duration: 3280, velocity: 80 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 191, { atTicks: 16, velocity: 8 }) })
}

const kickNotes = [note("k0", 0, 36, 130, 114), note("k1", 1200, 36, 100, 98), note("k2", 2880, 36, 120, 106)]
const kick = music.humanize(kickNotes, 901, { atTicks: 2, velocity: 4 })
const snareNotes = [note("s0", 1920, 38, 150, 114)]
const snare = music.humanize(snareNotes, 902, { atTicks: 2, velocity: 4 })
const clapNotes = [note("c0", 960, 39, 110, 90), note("c1", 3360, 39, 90, 80)]
const clap = music.humanize(clapNotes, 903, { atTicks: 4, velocity: 7 })
const hatBase = [
  note("h0", 0, 42, 70, 94), note("h1", 240, 42, 70, 68), note("h2", 480, 42, 70, 84),
  note("h3", 720, 42, 70, 60), note("h4", 960, 42, 70, 88), note("h5", 1200, 42, 70, 62),
  note("h6", 1440, 42, 70, 80), note("h7", 1920, 42, 70, 92), note("h8", 2160, 42, 70, 64),
  note("h9", 2400, 42, 70, 82), note("h10", 2880, 42, 70, 96), note("h11", 3120, 42, 70, 70),
  note("h12", 3360, 42, 70, 86), note("h13", 3600, 42, 70, 68),
]
const hat = music.humanize(hatBase, 904, { atTicks: 5, velocity: 10 })
const bassA = music.humanize([
  note("b0", 0, 36, 620, 110), note("b1", 1920, 36, 480, 102),
  note("b2", 2880, 39, 320, 98), note("b3", 3360, 32, 420, 104),
], 905, { atTicks: 2, velocity: 5 })
const bassB = music.humanize([
  note("b0", 0, 36, 600, 112), note("b1", 1200, 39, 280, 100),
  note("b2", 1920, 36, 440, 106), note("b3", 2880, 44, 300, 102), note("b4", 3360, 39, 420, 108),
], 906, { atTicks: 2, velocity: 5 })
const bellA = music.humanize([
  note("ba0", 0, 72, 360, 100), note("ba1", 480, 75, 300, 90), note("ba2", 1200, 79, 680, 104), note("ba3", 2400, 77, 360, 88),
], 907, { atTicks: 8, velocity: 10 })
const bellB = music.humanize([
  note("bb0", 0, 79, 360, 102), note("bb1", 480, 77, 300, 90), note("bb2", 1200, 75, 620, 98), note("bb3", 2400, 72, 360, 86), note("bb4", 2880, 70, 480, 94),
], 908, { atTicks: 8, velocity: 10 })
const fill = music.humanize([
  note("f0", 2880, 38, 100, 70), note("f1", 3120, 38, 100, 80), note("f2", 3360, 38, 100, 90),
  note("f3", 3480, 38, 80, 96), note("f4", 3600, 38, 80, 106), note("f5", 3720, 38, 90, 116),
], 909, { atTicks: 3, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "snare", length: bar, notes: snare },
  { id: "clap", length: bar, notes: clap },
  { id: "hat", length: bar, notes: hat },
  { id: "bassA", length: bar, notes: bassA },
  { id: "bassB", length: bar, notes: bassB },
  { id: "bellA", length: bar, notes: bellA },
  { id: "bellB", length: bar, notes: bellB },
  { id: "fill", length: bar, notes: fill },
)

const stringClips = []
for (let i = 0; i < 12; i++) stringClips.push(clip(chords[i % 4].id, i * bar, 1))
const bassClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7) bassClips.push(clip(i % 2 === 0 ? "bassA" : "bassB", i * bar, 1))
  if (i >= 10) bassClips.push(clip(i % 2 === 0 ? "bassB" : "bassA", i * bar, 1))
}
const bellClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7) bellClips.push(clip(i % 2 === 0 ? "bellA" : "bellB", i * bar, 1))
  if (i >= 8 && i <= 9) bellClips.push(clip(i % 2 === 0 ? "bellA" : "bellB", i * bar, 1))
  if (i >= 10) bellClips.push(clip(i % 2 === 0 ? "bellB" : "bellA", i * bar, 1))
}

const devices = [
  { id: "drill-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 55, pitchDecayMs: 48, bodyDecayMs: 150, noise: 0.1, noiseDecayMs: 18, toneHz: 1450, velPitch: 3, velDecay: 0.2 } },
  { id: "drill-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 200, pitchDecayMs: 75, bodyDecayMs: 100, noise: 0.84, noiseDecayMs: 112, toneHz: 2050, velPitch: 3, velDecay: 0.25 } },
  { id: "drill-clap", type: "stock.drum", params: { mode: "clap", pitchHz: 235, pitchDecayMs: 55, bodyDecayMs: 78, noise: 0.8, noiseDecayMs: 95, toneHz: 1800, velDecay: 0.25 } },
  { id: "drill-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 8200, pitchDecayMs: 18, bodyDecayMs: 22, noise: 0.94, noiseDecayMs: 26, toneHz: 9800, velPitch: 2, velDecay: 0.15 } },
  { id: "drill-hat-eq", type: "stock.eq", params: { hpHz: 6000, bellHz: 9800, bellGainDb: 2, bellQ: 1.5 } },
  { id: "drill-bass-synth", type: "dsl", source: "// 808 bass / kick voice with pitch envelope and soft clipping.\n// Character: deep long sine sub with a fast pitch drop and warm tape-ish saturation; boomy, round, monophonic-ish.\n// Suits: trap, hip-hop, modern R&B, drill, electro.\nconst params = {\n  pitchDecay: { default: 0.045, min: 0.005, max: 0.4, unit: \"s\" },\n  pitchDrop:  { default: 1.8,   min: 0,     max: 6,   unit: \"oct\" },\n  decay:      { default: 0.5,   min: 0.05,  max: 3,   unit: \"s\" },\n  drive:      { default: 2.2,   min: 0,     max: 8,   unit: \"x\" },\n}\nconst state = { phase: 0 }\nfunction voice(v, p, s, d) {\n  const bend = 1 + p.pitchDrop * Math.exp(-v.age / p.pitchDecay)\n  s.phase = fract(s.phase + v.freq * bend / v.sr)\n  const env = Math.exp(-v.age / p.decay) * adsr(v, 0.0008, 0.03, 1, 0.12)\n  const body = Math.sin(2 * Math.PI * s.phase) + 0.22 * Math.sin(4 * Math.PI * s.phase)\n  return Math.tanh(body * env * (1 + p.drive * 2)) * 0.9 * v.vel\n}\n", params: {"pitchDecay":0.09,"pitchDrop":2.6,"decay":0.44,"drive":3.2} },
  { id: "drill-bass-synth-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 4.5, toneHz: 2800, outputDb: -1.2, mix: 0.75 } },
  { id: "fromscratch-strings", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1050, resonance: 0.22, attackS: 0.16, decayS: 0.5, sustain: 0.82, releaseS: 1.2, osc2Wave: "saw", osc2DetuneCents: -8, osc2Level: 0.4, unisonVoices: 4, unisonDetuneCents: 10, unisonSpread: 0.6, filterEnvAmount: 700, filterDecayS: 0.6, filterSustain: 0.4, lfoRate: 0.25, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 130 } },
  { id: "drill-strings-chorus", type: "stock.chorus", params: { rateHz: 0.3, depthMs: 5.5, voices: 3, mix: 0.34, stereo: true } },
  { id: "drill-strings-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 40, decayS: 2.6, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.34 } },
  { id: "drill-lead-whistle", type: "stock.synth", params: { waveform: "triangle", cutoffHz: 4200, resonance: 0.1, attackS: 0.04, decayS: 0.3, sustain: 0.7, releaseS: 0.35, glideMs: 70, osc2Wave: "sine", osc2DetuneCents: 5, osc2Level: 0.25, lfoRate: 5, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 30, noiseLevel: 0.05 } },
  { id: "drill-lead-delay", type: "stock.delay", params: { time: "1/8", feedback: 0.36, pingPong: true, hpHz: 500, lpHz: 4200, mix: 0.3 } },
  { id: "drill-fill-snare", type: "stock.drum", params: { mode: "clap", pitchHz: 250, pitchDecayMs: 44, bodyDecayMs: 62, noise: 0.94, noiseDecayMs: 78, toneHz: 2900, velPitch: 4, velDecay: 0.4 } },
  { id: "drill-glue", type: "stock.compressor", params: { thresholdDbfs: -17, ratio: 3, kneeDb: 4, attackMs: 14, releaseMs: 120, makeupDb: 1.5, mix: 0.7 } },
  { id: "drill-bus-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3.5, toneHz: 6000, oversample: true, outputDb: -1, mix: 0.7 } },
  { id: "drill-limiter", type: "stock.limiter", params: { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 95 } },
]

const kickClips = []
const snareClips = []
const clapClips = []
const hatClips = []
for (let i = 0; i < 12; i++) {
  if (i <= 7 || i >= 10) kickClips.push(clip("kick", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) snareClips.push(clip("snare", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) clapClips.push(clip("clap", i * bar, 1))
  if (i <= 3 || i >= 4 && i <= 7 || i >= 11) hatClips.push(clip("hat", i * bar, 1))
}

const tracks = [
  { id: "kick", name: "Drill Kick", gainDb: -5, clips: kickClips },
  { id: "snare", name: "Drill Snare", gainDb: -5, clips: snareClips },
  { id: "clap", name: "Ghost Clap", gainDb: -13, pan: 0.2, clips: clapClips },
  { id: "hat", name: "Choppy Metallic Hats", gainDb: -14, pan: 0.12, clips: hatClips },
  { id: "bass", name: "Sliding Sub", gainDb: -4, clips: bassClips },
  { id: "strings", name: "Cold Minor Strings", gainDb: -11, pan: -0.14, clips: stringClips },
  { id: "lead", name: "Eerie Whistle", gainDb: -12, pan: 0.22, clips: bellClips },
  { id: "fill", name: "Clap Roll Fill", gainDb: -10, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "drill-kick-chain", owner: "kick", order: ["drill-kick"] },
  { id: "drill-snare-chain", owner: "snare", order: ["drill-snare"] },
  { id: "drill-clap-chain", owner: "clap", order: ["drill-clap"] },
  { id: "drill-hat-chain", owner: "hat", order: ["drill-hat", "drill-hat-eq"] },
  { id: "drill-bass-chain", owner: "bass", order: ["drill-bass-synth", "drill-bass-synth-sat"] },
  { id: "fromscratch-strings-chain", owner: "strings", order: ["fromscratch-strings", "drill-strings-chorus", "drill-strings-plate"] },
  { id: "drill-lead-chain", owner: "lead", order: ["drill-lead-whistle", "drill-lead-delay"] },
  { id: "drill-fill-chain", owner: "fill", order: ["drill-fill-snare"] },
  { id: "drill-master-chain", owner: "master", order: ["drill-glue", "drill-bus-sat", "drill-limiter"] },
]

const automation = [
  { id: "strings-open", device: "fromscratch-strings", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 680 }, { tick: 10 * bar, value: 2400 }] },
  { id: "bass-sat-drive", device: "drill-bass-synth-sat", parameter: "driveDb", unit: "dB", curve: "exp",
    points: [{ tick: 4 * bar, value: 3 }, { tick: 8 * bar, value: 8 }, { tick: 10 * bar, value: 4 }, { tick: 12 * bar, value: 9 }] },
  { id: "lead-delay-throw", device: "drill-lead-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 7 * bar + 2880, value: 0.3 }, { tick: 7 * bar + 3600, value: 0.65 }, { tick: 8 * bar, value: 0.38 }] },
]

return { version: 1, bpm: 142, patterns, tracks, devices, chains, automation }
