// Afrobeats — 12 bars, G major, 104 BPM. Palette: studio/palettes/afrobeats.js (DSL variant: afro-mallet-synth uses studio/dsp/patches/steel_marimba.js as marimba/steel pan keys).
// Sections: 1-4 syncopated kick/toms/shaker + mallet keys; 5-8 full with gliding bass, rim, flute call/answer (fill bar 8);
// 9-12 bridge (keys/answer/shaker, no kick), then full return (lead + fill bar 12).
// From-scratch sound: "fromscratch-log-drum" = low tom tuned for log-drum bounce through saturation + EQ.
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
  { id: "af-g", symbol: "Gmaj7", octave: 4, inv: 1 },
  { id: "af-em", symbol: "Em7", octave: 4, inv: 2 },
  { id: "af-c", symbol: "Cmaj7", octave: 4, inv: 1 },
  { id: "af-d", symbol: "D9", octave: 4, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 380, velocity: 92 }, { at: 1440, duration: 300, velocity: 84 }, { at: 2880, duration: 300, velocity: 80 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 181, { atTicks: 9, velocity: 10 }) })
}

const kickNotes = [
  note("k0", 0, 36, 140, 114), note("k1", 720, 36, 110, 100),
  note("k2", 1680, 36, 120, 104), note("k3", 2880, 36, 130, 110),
]
const kick = music.humanize(kickNotes, 801, { atTicks: 3, velocity: 5 })
const tomHiNotes = [
  note("th0", 480, 45, 130, 92), note("th1", 1200, 45, 110, 84),
  note("th2", 2400, 45, 130, 94), note("th3", 3360, 45, 110, 88),
]
const tomHi = music.humanize(music.swing(tomHiNotes, 0.12), 802, { atTicks: 8, velocity: 10 })
const tomLoNotes = [
  note("tl0", 960, 40, 150, 96), note("tl1", 1680, 40, 120, 88), note("tl2", 2880, 43, 140, 94),
]
const tomLo = music.humanize(music.swing(tomLoNotes, 0.12), 803, { atTicks: 8, velocity: 10 })
const rimNotes = [note("r0", 1920, 38, 90, 100), note("r1", 3360, 38, 80, 86)]
const rim = music.humanize(rimNotes, 804, { atTicks: 5, velocity: 8 })
const shakerNotes = []
for (let i = 0; i < 16; i++)
  shakerNotes.push(note("sh" + i, i * 240, 46, 90, i % 4 === 2 ? 90 : i % 4 === 0 ? 78 : 64))
const shaker = music.humanize(music.swing(shakerNotes, 0.14), 805, { atTicks: 10, velocity: 12 })
const bassNotes = [
  note("b0", 0, 31, 440, 108), note("b1", 720, 31, 260, 98), note("b2", 1200, 31, 260, 102),
  note("b3", 1920, 31, 260, 94), note("b4", 2640, 31, 320, 102), note("b5", 3360, 31, 220, 96),
]
const bassLine = music.humanize(bassNotes, 806, { atTicks: 4, velocity: 6 })
const leadCall = music.humanize([
  note("lc0", 0, 79, 300, 100), note("lc1", 480, 83, 300, 94), note("lc2", 960, 86, 560, 104),
  note("lc3", 1920, 83, 300, 92), note("lc4", 2400, 81, 440, 98),
], 807, { atTicks: 14, velocity: 12 })
const leadAnswer = music.humanize([
  note("la0", 0, 79, 360, 96), note("la1", 480, 76, 300, 90), note("la2", 960, 74, 600, 102),
  note("la3", 1920, 76, 300, 92), note("la4", 2400, 79, 520, 98),
], 808, { atTicks: 14, velocity: 12 })
const fill = music.humanize([
  note("f0", 1920, 45, 100, 70), note("f1", 2160, 45, 100, 80), note("f2", 2400, 43, 100, 88),
  note("f3", 2640, 43, 100, 94), note("f4", 2880, 43, 100, 98), note("f5", 3120, 40, 90, 102),
  note("f6", 3360, 40, 90, 106), note("f7", 3600, 38, 90, 112), note("f8", 3720, 38, 90, 116),
], 809, { atTicks: 5, velocity: 8 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "tomHi", length: bar, notes: tomHi },
  { id: "tomLo", length: bar, notes: tomLo },
  { id: "rim", length: bar, notes: rim },
  { id: "shaker", length: bar, notes: shaker },
  { id: "bassBase", length: bar, notes: bassLine },
  { id: "leadCall", length: bar, notes: leadCall },
  { id: "leadAnswer", length: bar, notes: leadAnswer },
  { id: "fill", length: bar, notes: fill },
)

const keysClips = []
for (let i = 0; i < 12; i++) keysClips.push(clip(chords[i % 4].id, i * bar, 1))
const chordTranspose = [0, -3, -7, -5]
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 2 && !(i >= 8 && i <= 9))
    bassClips.push({ pattern: "bassBase", at: i * bar, repeats: 1, transpose: chordTranspose[i % 4] })
const leadClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7) leadClips.push(clip(i % 2 === 0 ? "leadCall" : "leadAnswer", i * bar, 1))
  if (i >= 8 && i <= 9) leadClips.push(clip(i % 2 === 0 ? "leadAnswer" : "leadCall", i * bar, 1))
  if (i >= 10) leadClips.push(clip(i % 2 === 0 ? "leadCall" : "leadAnswer", i * bar, 1))
}

const devices = [
  { id: "afro-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 64, pitchDecayMs: 72, bodyDecayMs: 155, noise: 0.16, noiseDecayMs: 24, toneHz: 1450, velPitch: 2, velDecay: 0.15 } },
  { id: "afro-tom-hi", type: "stock.drum", params: { mode: "tom", pitchHz: 185, pitchDecayMs: 95, bodyDecayMs: 145, noise: 0.18, noiseDecayMs: 50, toneHz: 1200, velPitch: 7, velDecay: 0.35 } },
  { id: "fromscratch-log-drum", type: "stock.drum", params: { mode: "tom", pitchHz: 140, pitchDecayMs: 150, bodyDecayMs: 230, noise: 0.08, noiseDecayMs: 40, toneHz: 950, velPitch: 9, velDecay: 0.5 } },
  { id: "fromscratch-log-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 4, toneHz: 2200, outputDb: -1, mix: 0.55 } },
  { id: "fromscratch-log-eq", type: "stock.eq", params: { hpHz: 70, lpHz: 6000, bellHz: 240, bellGainDb: 2.5, bellQ: 1.5 } },
  { id: "afro-rim", type: "stock.drum", params: { mode: "snare", pitchHz: 245, pitchDecayMs: 48, bodyDecayMs: 70, noise: 0.38, noiseDecayMs: 75, toneHz: 1900, velPitch: 4, velDecay: 0.25 } },
  { id: "afro-shaker", type: "stock.drum", params: { mode: "hat", pitchHz: 5600, pitchDecayMs: 32, bodyDecayMs: 52, noise: 0.76, noiseDecayMs: 62, toneHz: 6900, velPitch: 3, velDecay: 0.32 } },
  { id: "afro-shaker-eq", type: "stock.eq", params: { hpHz: 2600, bellHz: 5400, bellGainDb: 2, bellQ: 1 } },
  { id: "afro-bass-synth", type: "stock.synth", params: { waveform: "sine", cutoffHz: 340, resonance: 0.12, attackS: 0.008, decayS: 0.3, sustain: 0.55, releaseS: 0.2, glideMs: 42, subLevel: 0.55, osc2Wave: "triangle", osc2DetuneCents: 5, osc2Level: 0.22 } },
  { id: "afro-bass-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 2.8, toneHz: 2200, outputDb: -0.5, mix: 0.6 } },
  { id: "afro-mallet-synth", type: "dsl", source: "// Modal mallet: blends wooden marimba bars into ringing steel pan / handpan partials with a soft mallet strike.\n// Character: woody, rounded mallet tone; turning material toward 1 adds shimmering inharmonic steel overtones.\n// Suits: afrobeats, tropical house, ambient bells, pop hooks, jazz-funk comping, lo-fi melodies.\nconst params = {\n  material: { default: 0.35, min: 0,    max: 1 },\n  decay:    { default: 0.9,  min: 0.1,  max: 4, unit: \"s\" },\n  bright:   { default: 1.0,  min: 0.2,  max: 2.5, unit: \"x\" },\n  strike:   { default: 0.4,  min: 0,    max: 1 },\n  detune:   { default: 0.5,  min: 0,    max: 3, unit: \"ratio\" },\n}\nconst state = { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 }\nfunction voice(v, p, s, d) {\n  const dt = v.freq / v.sr\n  const m = p.material\n  const r1 = 3.2 + 0.75 * m + p.detune * 0.02\n  const r2 = 8.0 + 1.5 * m\n  const r3 = 2.0 + 1.01 * m\n  const r4 = 4.2 + m * 1.1\n  s.p0 = fract(s.p0 + dt)\n  s.p1 = fract(s.p1 + dt * r1)\n  s.p2 = fract(s.p2 + dt * r2)\n  s.p3 = fract(s.p3 + dt * r3)\n  s.p4 = fract(s.p4 + dt * r4)\n  const d0 = Math.exp(-v.age * (2.8 - 0.7 * m) / p.decay)\n  const d1 = Math.exp(-v.age * (9.0 - 2.5 * m) / p.decay)\n  const d2 = Math.exp(-v.age * 16 / p.decay)\n  const d3 = Math.exp(-v.age * (5.0 + 1.5 * m) / p.decay)\n  const d4 = Math.exp(-v.age * 11 / p.decay)\n  const x = Math.sin(2 * Math.PI * s.p0) * d0\n    + Math.sin(2 * Math.PI * s.p1) * d1 * (0.18 + 0.42 * m) * p.bright\n    + Math.sin(2 * Math.PI * s.p2) * d2 * 0.14 * p.bright\n    + Math.sin(2 * Math.PI * s.p3) * d3 * (0.1 + 0.35 * m) * p.bright\n    + Math.sin(2 * Math.PI * s.p4) * d4 * 0.12 * m * p.bright\n  const knock = noise() * Math.exp(-v.age * 140) * p.strike * 0.5\n  return Math.tanh((x + knock) * 1.1) * adsr(v, 0.0015, 0.04, 0.86, 0.45) * v.vel * 0.67\n}\n", params: {"material":0.42,"decay":0.75,"bright":1.3,"strike":0.42,"detune":0.6} },
  { id: "afro-mallet-chorus", type: "stock.chorus", params: { rateHz: 0.55, depthMs: 3, voices: 2, mix: 0.26, stereo: true } },
  { id: "afro-mallet-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 18, decayS: 1, dampingDb: 7, lowCutHz: 280, width: 1.15, mix: 0.2 } },
  { id: "afro-mallet-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.24, pingPong: true, hpHz: 400, lpHz: 4200, mix: 0.18 } },
  { id: "afro-lead-flute", type: "stock.synth", params: { waveform: "sine", cutoffHz: 3200, resonance: 0.1, attackS: 0.035, decayS: 0.25, sustain: 0.75, releaseS: 0.25, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.22, noiseLevel: 0.1, glideMs: 38, lfoRate: 5.6, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 24 } },
  { id: "afro-lead-delay", type: "stock.delay", params: { time: "1/8", feedback: 0.26, pingPong: true, hpHz: 420, lpHz: 4600, mix: 0.22 } },
  { id: "afro-fill-drum", type: "stock.drum", params: { mode: "tom", pitchHz: 230, pitchDecayMs: 62, bodyDecayMs: 85, noise: 0.28, noiseDecayMs: 42, toneHz: 1600, velPitch: 8, velDecay: 0.4 } },
  { id: "afro-fill-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 20, decayS: 1.2, dampingDb: 6, lowCutHz: 280, width: 1.2, mix: 0.2 } },
  { id: "afro-glue", type: "stock.compressor", params: { thresholdDbfs: -16, ratio: 2.2, kneeDb: 6, attackMs: 18, releaseMs: 150, makeupDb: 1.5, mix: 0.65 } },
  { id: "afro-bus-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 2, toneHz: 8000, outputDb: -0.5, mix: 0.55 } },
  { id: "afro-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 } },
]

const kickClips = []
const tomHiClips = []
const tomLoClips = []
const rimClips = []
const shakerClips = []
for (let i = 0; i < 12; i++) {
  shakerClips.push(clip("shaker", i * bar, 1))
  if (i >= 8 && i <= 9) continue
  kickClips.push(clip("kick", i * bar, 1))
  tomHiClips.push(clip("tomHi", i * bar, 1))
  tomLoClips.push(clip("tomLo", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) rimClips.push(clip("rim", i * bar, 1))
}

const tracks = [
  { id: "kick", name: "Syncopated Kick", gainDb: -5, clips: kickClips },
  { id: "tomHi", name: "High Tom", gainDb: -11, pan: -0.16, clips: tomHiClips },
  { id: "tomLo", name: "Log Drum Bounce", gainDb: -7, pan: 0.14, clips: tomLoClips },
  { id: "rim", name: "Rim/Clap", gainDb: -10, pan: -0.08, clips: rimClips },
  { id: "shaker", name: "Shaker", gainDb: -15, pan: 0.26, clips: shakerClips },
  { id: "bass", name: "Warm Glide Sub", gainDb: -7, clips: bassClips },
  { id: "keys", name: "Mallet Synth", gainDb: -9, pan: -0.12, clips: keysClips },
  { id: "lead", name: "Flute Call/Answer", gainDb: -11, pan: 0.22, clips: leadClips },
  { id: "fill", name: "Perc Fill", gainDb: -11, pan: 0.1, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "afro-kick-chain", owner: "kick", order: ["afro-kick"] },
  { id: "afro-tom-hi-chain", owner: "tomHi", order: ["afro-tom-hi"] },
  { id: "fromscratch-log-chain", owner: "tomLo", order: ["fromscratch-log-drum", "fromscratch-log-sat", "fromscratch-log-eq"] },
  { id: "afro-rim-chain", owner: "rim", order: ["afro-rim"] },
  { id: "afro-shaker-chain", owner: "shaker", order: ["afro-shaker", "afro-shaker-eq"] },
  { id: "afro-bass-chain", owner: "bass", order: ["afro-bass-synth", "afro-bass-sat"] },
  { id: "afro-keys-chain", owner: "keys", order: ["afro-mallet-synth", "afro-mallet-chorus", "afro-mallet-room", "afro-mallet-delay"] },
  { id: "afro-lead-chain", owner: "lead", order: ["afro-lead-flute", "afro-lead-delay"] },
  { id: "afro-fill-chain", owner: "fill", order: ["afro-fill-drum", "afro-fill-room"] },
  { id: "afro-master-chain", owner: "master", order: ["afro-glue", "afro-bus-sat", "afro-limiter"] },
]

const automation = [
  { id: "log-drive-fill", device: "fromscratch-log-sat", parameter: "driveDb", unit: "dB", curve: "exp",
    points: [{ tick: 7 * bar, value: 2 }, { tick: 7 * bar + 1920, value: 9 }, { tick: 8 * bar, value: 4 }] },
  { id: "mallet-delay-throw", device: "afro-mallet-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 9 * bar, value: 0.18 }, { tick: 9 * bar + 1920, value: 0.45 }, { tick: 10 * bar, value: 0.2 }] },
  { id: "lead-delay-throw", device: "afro-lead-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 3 * bar + 2400, value: 0.22 }, { tick: 3 * bar + 3600, value: 0.55 }, { tick: 4 * bar, value: 0.24 }] },
]

return { version: 1, bpm: 104, patterns, tracks, devices, chains, automation }
