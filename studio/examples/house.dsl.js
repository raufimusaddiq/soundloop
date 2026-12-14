// House — 12 bars, C minor, 124 BPM. Palette: studio/palettes/house.js (DSL variant: house-lead-piano uses studio/dsp/patches/formant_vox.js as vocal lead).
// Sections: 1-4 groove intro, 5-8 full drop with stabs + bass + lead (fill bar 8), 9-12 breakdown/build then full return (fill bar 12).
// From-scratch sound: "hook-organ-stab" (custom stock synth stab through chorus + dotted delay, 5 params changed).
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
  { id: "hh-cm", symbol: "Cm9", octave: 4, inv: 1 },
  { id: "hh-fm", symbol: "Fm9", octave: 4, inv: 1 },
  { id: "hh-ab", symbol: "Abmaj7", octave: 4, inv: 2 },
  { id: "hh-g", symbol: "G7", octave: 4, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 280, velocity: 94 }, { at: 1680, duration: 240, velocity: 84 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 121, { atTicks: 8, velocity: 8 }) })
}

const kick = music.humanize([0, 960, 1920, 2880].map((at, i) =>
  note("k" + i, at, 36, 140, i % 2 === 0 ? 114 : 108)), 301, { atTicks: 1, velocity: 3 })
const hatOpen = music.humanize([480, 1440, 2400, 3360].map((at, i) =>
  note("ho" + i, at, 42, 160, i % 2 === 0 ? 92 : 86)), 302, { atTicks: 4, velocity: 8 })
const closedNotes = []
for (let i = 0; i < 16; i++)
  closedNotes.push(note("hc" + i, i * 240, 44, 70, i % 4 === 2 ? 84 : i % 2 === 0 ? 70 : 58))
const hatClosed = music.humanize(closedNotes, 303, { atTicks: 8, velocity: 10 })
const shakerNotes = []
for (let i = 0; i < 16; i++)
  shakerNotes.push(note("sh" + i, i * 240, 46, 90, i % 4 === 2 ? 88 : i % 4 === 0 ? 76 : 64))
const shaker = music.humanize(shakerNotes, 304, { atTicks: 10, velocity: 12 })
const clap = music.humanize([note("c0", 960, 38, 130, 100), note("c1", 2880, 38, 130, 96)], 305, { atTicks: 3, velocity: 6 })
const bassLine = music.humanize([
  note("b0", 480, 36, 190, 106), note("b1", 1440, 36, 190, 100),
  note("b2", 2400, 39, 200, 102), note("b3", 3360, 43, 220, 96),
], 306, { atTicks: 3, velocity: 5 })
const leadLine = music.humanize([
  note("l0", 0, 67, 220, 100), note("l1", 480, 70, 220, 92),
  note("l2", 960, 75, 440, 104), note("l3", 1920, 74, 220, 94), note("l4", 2400, 70, 400, 92),
], 307, { atTicks: 8, velocity: 10 })
const fillClap = music.humanize([
  note("fc0", 2880, 38, 100, 72), note("fc1", 3120, 38, 100, 80),
  note("fc2", 3360, 38, 100, 90), note("fc3", 3480, 38, 80, 96),
  note("fc4", 3600, 38, 80, 104), note("fc5", 3720, 38, 100, 112),
], 308, { atTicks: 3, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "hatOpen", length: bar, notes: music.swing(hatOpen, 0.12) },
  { id: "hatClosed", length: bar, notes: music.swing(hatClosed, 0.16) },
  { id: "shaker", length: bar, notes: music.swing(shaker, 0.18) },
  { id: "clap", length: bar, notes: clap },
  { id: "bassLine", length: bar, notes: bassLine },
  { id: "leadLine", length: bar, notes: leadLine },
  { id: "fillClap", length: bar, notes: fillClap },
)

const chordClips = []
for (let i = 0; i < 12; i++) {
  const p = chords[i % 4].id
  if (i >= 4 && i <= 7 || i >= 10) chordClips.push(clip(p, i * bar, 1))
}

const devices = [
  { id: "house-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 54, pitchDecayMs: 62, bodyDecayMs: 135, noise: 0.18, noiseDecayMs: 26, toneHz: 1500, velPitch: 2, velDecay: 0.15 } },
  { id: "house-hat-open", type: "stock.drum", params: { mode: "hat", pitchHz: 7200, pitchDecayMs: 55, bodyDecayMs: 45, noise: 0.9, noiseDecayMs: 130, toneHz: 9800, velPitch: 1.5, velDecay: 0.2 } },
  { id: "house-hat-closed", type: "stock.drum", params: { mode: "hat", pitchHz: 8500, pitchDecayMs: 20, bodyDecayMs: 24, noise: 0.92, noiseDecayMs: 34, toneHz: 10500, velPitch: 1, velDecay: 0.15 } },
  { id: "house-clap", type: "stock.drum", params: { mode: "clap", pitchHz: 220, pitchDecayMs: 60, bodyDecayMs: 85, noise: 0.86, noiseDecayMs: 120, toneHz: 1700, velPitch: 1, velDecay: 0.2 } },
  { id: "house-shaker", type: "stock.drum", params: { mode: "hat", pitchHz: 5200, pitchDecayMs: 35, bodyDecayMs: 55, noise: 0.72, noiseDecayMs: 70, toneHz: 6800, velPitch: 4, velDecay: 0.35 } },
  { id: "house-shaker-eq", type: "stock.eq", params: { hpHz: 2800, bellHz: 5600, bellGainDb: 1.5, bellQ: 1 } },
  { id: "house-bass-saw", type: "stock.synth", params: { waveform: "saw", cutoffHz: 430, resonance: 0.42, attackS: 0.004, decayS: 0.15, sustain: 0.22, releaseS: 0.1, subLevel: 0.4, filterEnvAmount: 1100, filterDecayS: 0.12, filterSustain: 0.15, velCutoff: 600 } },
  { id: "house-bass-eq", type: "stock.eq", params: { hpHz: 38, lpHz: 3500, bellHz: 95, bellGainDb: 1.5, bellQ: 1.2 } },
  { id: "hook-organ-stab", type: "stock.synth", params: { waveform: "square", cutoffHz: 1650, resonance: 0.24, attackS: 0.012, decayS: 0.26, sustain: 0.32, releaseS: 0.24, osc2Wave: "saw", osc2DetuneCents: 9, osc2Level: 0.42, unisonVoices: 2, unisonDetuneCents: 7, unisonSpread: 0.45, filterEnvAmount: 1700, filterDecayS: 0.22, filterSustain: 0.22, velCutoff: 600 } },
  { id: "house-stab-chorus", type: "stock.chorus", params: { rateHz: 0.68, depthMs: 4.2, voices: 3, mix: 0.38, stereo: true } },
  { id: "house-stab-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 320, lpHz: 4200, mix: 0.26 } },
  { id: "house-lead-piano", type: "dsl", source: "// Vocal-ish formant synth: glottal saw/square source through three morphing bandpass formants with breath.\n// Character: breathy, talking \"ah/oh/ee\" choir-ish voice that morphs vowel colour slowly; human and eerie.\n// Suits: house vocal chops, ambient choirs, DnB rave stabs, pop topline pads, afro-fusion hooks.\nconst params = {\n  morph:    { default: 0.35, min: 0,    max: 1 },\n  morphRate:{ default: 0.7,  min: 0,    max: 4, unit: \"Hz\" },\n  morphDepth:{ default: 0.2, min: 0,    max: 0.5 },\n  breath:   { default: 0.22, min: 0,    max: 0.8 },\n  formantQ: { default: 5.5,  min: 2,    max: 12, unit: \"x\" },\n  vibrato:  { default: 0.008, min: 0,   max: 0.03 },\n  attack:   { default: 0.04, min: 0.004, max: 4, unit: \"s\" },\n  release:  { default: 0.25, min: 0.03, max: 8, unit: \"s\" },\n}\nconst state = { ph: 0, l1: 0, b1: 0, l2: 0, b2: 0, l3: 0, b3: 0 }\nfunction voice(v, p, s, d) {\n  const sr = v.sr\n  const vibPitch = 1 + p.vibrato * Math.sin(v.age * 2 * Math.PI * 5.2) * clamp(v.age * 4, 0, 1)\n  const dt = v.freq * vibPitch / sr\n  s.ph = fract(s.ph + dt)\n  const w = 2 * Math.PI\n  const source = saw(s.ph, dt) * 0.55 + square(s.ph, dt) * 0.2 + noise() * p.breath * 0.35\n  const lfo = Math.sin(v.age * 2 * Math.PI * p.morphRate) * p.morphDepth\n  const m = clamp(p.morph + lfo, 0, 1)\n  const f1 = 320 + 480 * m\n  const f2 = 780 + 620 * m\n  const f3 = 2350 + 600 * (1 - m)\n  const q = p.formantQ\n  const fc1 = 2 * Math.sin(Math.PI * Math.min(f1, sr * 0.45) / sr)\n  const hp1 = source - s.l1 - s.b1 / q\n  s.b1 = s.b1 + fc1 * hp1\n  s.l1 = s.l1 + fc1 * s.b1\n  const fc2 = 2 * Math.sin(Math.PI * Math.min(f2, sr * 0.45) / sr)\n  const hp2 = source - s.l2 - s.b2 / q\n  s.b2 = s.b2 + fc2 * hp2\n  s.l2 = s.l2 + fc2 * s.b2\n  const fc3 = 2 * Math.sin(Math.PI * Math.min(f3, sr * 0.45) / sr)\n  const hp3 = source - s.l3 - s.b3 / (q * 0.7)\n  s.b3 = s.b3 + fc3 * hp3\n  s.l3 = s.l3 + fc3 * s.b3\n  const voiced = s.b1 * 1.0 + s.b2 * 0.75 + s.b3 * 0.35 + source * 0.08\n  return Math.tanh(voiced * 2.2) * adsr(v, p.attack, 0.15, 0.85, p.release) * v.vel * 0.65\n}\n", params: {"morph":0.55,"morphRate":0.9,"morphDepth":0.28,"breath":0.18,"formantQ":6,"vibrato":0.007,"attack":0.03,"release":0.22} },
  { id: "house-lead-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 22, decayS: 1.3, dampingDb: 7, lowCutHz: 350, width: 1.15, mix: 0.22 } },
  { id: "house-fill-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 205, pitchDecayMs: 70, bodyDecayMs: 90, noise: 0.78, noiseDecayMs: 105, toneHz: 2100, velPitch: 2, velDecay: 0.25 } },
  { id: "house-dup", type: "stock.compressor", params: { thresholdDbfs: -22, ratio: 4, kneeDb: 6, attackMs: 3, releaseMs: 90, makeupDb: 1.5, mix: 0.65 }, key: { track: "kick", tap: "postInsert" } },
  { id: "house-glue", type: "stock.compressor", params: { thresholdDbfs: -15, ratio: 2.2, kneeDb: 6, attackMs: 15, releaseMs: 160, makeupDb: 1.5, mix: 0.7 } },
  { id: "house-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 120 } },
]

const tracks = [
  { id: "kick", name: "Kick", gainDb: -5, clips: [0, 1, 2, 3, 4, 5, 6, 7, 10, 11].map((i) => clip("kick", i * bar, 1)) },
  { id: "hatOpen", name: "Offbeat Open Hat", gainDb: -13, pan: 0.12, clips: [1, 2, 3, 4, 5, 6, 7, 10, 11].map((i) => clip("hatOpen", i * bar, 1)) },
  { id: "hatClosed", name: "Closed Hat", gainDb: -17, pan: -0.2, clips: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => clip("hatClosed", i * bar, 1)) },
  { id: "shaker", name: "Shaker", gainDb: -15, pan: 0.28, clips: [0, 1, 2, 3, 8, 9].map((i) => clip("shaker", i * bar, 1)) },
  { id: "clap", name: "Clap", gainDb: -9, pan: -0.05, clips: [4, 5, 6, 7, 10, 11].map((i) => clip("clap", i * bar, 1)) },
  { id: "bass", name: "Plucky Saw Bass", gainDb: -7, clips: [2, 3, 4, 5, 6, 7, 10, 11].map((i) => clip("bassLine", i * bar, 1)) },
  { id: "keys", name: "Organ-ish Stab", gainDb: -11, pan: 0.16, clips: chordClips },
  { id: "lead", name: "Piano Riff", gainDb: -12, pan: -0.22, clips: [4, 5, 6, 7, 11].map((i) => clip("leadLine", i * bar, 1)) },
  { id: "fill", name: "Clap Roll Fill", gainDb: -10, pan: 0.05, clips: [clip("fillClap", 7 * bar, 1), clip("fillClap", 11 * bar, 1)] },
]

const chains = [
  { id: "house-kick-chain", owner: "kick", order: ["house-kick"] },
  { id: "house-hat-open-chain", owner: "hatOpen", order: ["house-hat-open"] },
  { id: "house-hat-closed-chain", owner: "hatClosed", order: ["house-hat-closed"] },
  { id: "house-shaker-chain", owner: "shaker", order: ["house-shaker", "house-shaker-eq"] },
  { id: "house-clap-chain", owner: "clap", order: ["house-clap"] },
  { id: "house-bass-chain", owner: "bass", order: ["house-bass-saw", "house-bass-eq", "house-dup"] },
  { id: "house-keys-chain", owner: "keys", order: ["hook-organ-stab", "house-stab-chorus", "house-stab-delay"] },
  { id: "house-lead-chain", owner: "lead", order: ["house-lead-piano", "house-lead-plate"] },
  { id: "house-fill-chain", owner: "fill", order: ["house-fill-snare"] },
  { id: "house-master-chain", owner: "master", order: ["house-glue", "house-limiter"] },
]

const automation = [
  { id: "stab-filter-sweep", device: "hook-organ-stab", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 520 }, { tick: 10 * bar, value: 2600 }] },
  { id: "lead-delay-throw", device: "house-stab-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 7 * bar + 2880, value: 0.26 }, { tick: 7 * bar + 3600, value: 0.7 }, { tick: 8 * bar, value: 0.4 }] },
]

return { version: 1, bpm: 124, patterns, tracks, devices, chains, automation }
