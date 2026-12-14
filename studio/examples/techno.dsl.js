// Techno — 12 bars, A minor, 132 BPM. Palette: studio/palettes/techno.js (DSL variant: techno-chord uses studio/dsp/patches/organ.js as metallic organ stab).
// Sections: 1-4 hypnotic kick + offbeat hat + acid bass + metallic ticks; 5-8 add clap, ride, dub stabs (fill bar 8);
// 9-12 breakdown (pad + kick + rising filter, no bass/clap/lead for bars 9-10), then full return (fill bar 12).
// From-scratch sound: "fromscratch-industrial-hat" = tight hat through bitcrusher, air EQ and soft saturation.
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
  { id: "tc-am", symbol: "Am7", octave: 4, inv: 1 },
  { id: "tc-f", symbol: "Fmaj7", octave: 4, inv: 2 },
  { id: "tc-dm", symbol: "Dm9", octave: 4, inv: 1 },
  { id: "tc-em", symbol: "Em7", octave: 4, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id, [{ at: 0, duration: 280, velocity: 92 }, { at: 1680, duration: 240, velocity: 82 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 201, { atTicks: 8, velocity: 8 }) })
  const padRaw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "spread" })
  const padNotes = chordHits(padRaw, "pad-" + c.id, [{ at: 0, duration: 3420, velocity: 72 }])
  patterns.push({ id: "pad" + c.id, length: bar, notes: music.humanize(padNotes, 202, { atTicks: 18, velocity: 8 }) })
}

const kickNotes = [0, 960, 1920, 2880].map((at, i) => note("k" + i, at, 36, 125, i % 2 === 0 ? 114 : 108))
const kick = music.humanize(kickNotes, 1001, { atTicks: 1, velocity: 3 })
const hatOpenNotes = [480, 1440, 2400, 3360].map((at, i) => note("ho" + i, at, 42, 150, i % 2 === 0 ? 92 : 86))
const hatOpen = music.humanize(hatOpenNotes, 1002, { atTicks: 4, velocity: 8 })
const closedNotes = []
for (let i = 0; i < 16; i++)
  closedNotes.push(note("hc" + i, i * 240, 44, 70, i % 4 === 0 ? 92 : i % 4 === 2 ? 78 : 58))
const hatClosed = music.humanize(closedNotes, 1003, { atTicks: 7, velocity: 10 })
const clapNotes = [note("c0", 960, 39, 120, 98), note("c1", 2880, 39, 120, 96)]
const clap = music.humanize(clapNotes, 1004, { atTicks: 3, velocity: 6 })
const rideNotes = []
for (let i = 0; i < 8; i++) rideNotes.push(note("rd" + i, i * 480, 46, 100, i % 2 === 0 ? 78 : 64))
const ride = music.humanize(rideNotes, 1005, { atTicks: 6, velocity: 10 })
const acidPattern = [
  note("a0", 0, 33, 170, 106), note("a1", 240, 33, 140, 86), note("a2", 480, 45, 150, 94),
  note("a3", 720, 33, 140, 82), note("a4", 960, 33, 170, 100), note("a5", 1200, 33, 140, 88),
  note("a6", 1440, 40, 150, 92), note("a7", 1680, 33, 140, 80), note("a8", 1920, 33, 170, 104),
  note("a9", 2160, 45, 140, 88), note("a10", 2400, 33, 150, 94), note("a11", 2640, 36, 140, 84),
  note("a12", 2880, 33, 170, 102), note("a13", 3120, 33, 140, 86), note("a14", 3360, 40, 150, 94),
  note("a15", 3600, 45, 140, 90),
]
const acidA = music.humanize(acidPattern, 1006, { atTicks: 3, velocity: 6 })
const acidB = music.humanize([
  note("b0", 0, 33, 170, 108), note("b1", 240, 36, 140, 88), note("b2", 480, 45, 150, 96),
  note("b3", 720, 40, 140, 84), note("b4", 960, 33, 170, 102), note("b5", 1200, 45, 140, 90),
  note("b6", 1440, 36, 150, 94), note("b7", 1680, 33, 140, 82), note("b8", 1920, 33, 170, 104),
  note("b9", 2160, 40, 140, 88), note("b10", 2400, 45, 150, 96), note("b11", 2640, 33, 140, 84),
  note("b12", 2880, 36, 170, 100), note("b13", 3120, 45, 140, 90), note("b14", 3360, 40, 150, 94),
  note("b15", 3600, 33, 140, 86),
], 1007, { atTicks: 3, velocity: 6 })
const leadAcid = music.humanize([
  note("l0", 0, 69, 240, 102), note("l1", 240, 72, 160, 88), note("l2", 480, 72, 200, 96),
  note("l3", 720, 74, 220, 100), note("l4", 960, 76, 360, 104), note("l5", 1440, 74, 220, 94),
  note("l6", 1920, 72, 240, 98), note("l7", 2400, 69, 200, 90), note("l8", 2640, 67, 220, 94),
  note("l9", 2880, 69, 380, 102), note("l10", 3360, 72, 300, 98),
], 1008, { atTicks: 4, velocity: 8 })
const fill = music.humanize([
  note("f0", 1920, 39, 100, 68), note("f1", 2160, 39, 100, 78), note("f2", 2400, 39, 100, 86),
  note("f3", 2640, 39, 100, 92), note("f4", 2880, 42, 90, 98), note("f5", 3120, 42, 90, 102),
  note("f6", 3360, 42, 90, 108), note("f7", 3480, 42, 80, 110), note("f8", 3600, 42, 80, 114),
  note("f9", 3720, 42, 90, 118),
], 1009, { atTicks: 3, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "hatOpen", length: bar, notes: hatOpen },
  { id: "hatClosed", length: bar, notes: hatClosed },
  { id: "clap", length: bar, notes: clap },
  { id: "ride", length: bar, notes: ride },
  { id: "acidA", length: bar, notes: acidA },
  { id: "acidB", length: bar, notes: acidB },
  { id: "leadAcid", length: bar, notes: leadAcid },
  { id: "fill", length: bar, notes: fill },
)

const padClips = []
for (let i = 0; i < 12; i++) padClips.push(clip("pad" + chords[i % 4].id, i * bar, 1))
const keysClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7 || i >= 10) keysClips.push(clip(chords[i % 4].id, i * bar, 1))
const bassClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 8 && i <= 9) continue
  bassClips.push(clip(i % 2 === 0 ? "acidA" : "acidB", i * bar, 1))
}
const leadClips = []
for (let i = 0; i < 12; i++) if (i >= 10) leadClips.push(clip("leadAcid", i * bar, 1))

const devices = [
  { id: "techno-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 56, pitchDecayMs: 52, bodyDecayMs: 128, noise: 0.2, noiseDecayMs: 20, toneHz: 1700, velPitch: 1.5, velDecay: 0.1 } },
  { id: "techno-hat-open", type: "stock.drum", params: { mode: "hat", pitchHz: 6800, pitchDecayMs: 42, bodyDecayMs: 34, noise: 0.78, noiseDecayMs: 88, toneHz: 8200, velPitch: 1.5, velDecay: 0.2 } },
  { id: "techno-hat-closed", type: "stock.drum", params: { mode: "hat", pitchHz: 8800, pitchDecayMs: 16, bodyDecayMs: 20, noise: 0.88, noiseDecayMs: 28, toneHz: 11000, velPitch: 1, velDecay: 0.15 } },
  { id: "fromscratch-industrial-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 7200, pitchDecayMs: 26, bodyDecayMs: 24, noise: 0.7, noiseDecayMs: 44, toneHz: 9200, velPitch: 2, velDecay: 0.2 } },
  { id: "techno-hat-bits", type: "stock.bitcrusher", params: { bits: 11, downsample: 1.8, mix: 0.22 } },
  { id: "techno-hat-eq", type: "stock.eq", params: { hpHz: 4800, bellHz: 9000, bellGainDb: 2.5, bellQ: 1.6 } },
  { id: "techno-hat-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3.5, toneHz: 10500, outputDb: -1, mix: 0.5 } },
  { id: "techno-clap", type: "stock.drum", params: { mode: "clap", pitchHz: 215, pitchDecayMs: 58, bodyDecayMs: 80, noise: 0.82, noiseDecayMs: 105, toneHz: 1600, velDecay: 0.2 } },
  { id: "techno-ride", type: "stock.drum", params: { mode: "hat", pitchHz: 6800, pitchDecayMs: 45, bodyDecayMs: 38, noise: 0.7, noiseDecayMs: 92, toneHz: 7600, velPitch: 2, velDecay: 0.25 } },
  { id: "techno-bass", type: "stock.synth", params: { waveform: "saw", cutoffHz: 350, resonance: 0.68, attackS: 0.003, decayS: 0.14, sustain: 0.22, releaseS: 0.09, glideMs: 18, subLevel: 0.28, filterEnvAmount: 1650, filterDecayS: 0.13, filterSustain: 0.14, velCutoff: 700 } },
  { id: "techno-bass-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 4.5, toneHz: 3200, oversample: true, outputDb: -1.5, mix: 0.72 } },
  { id: "techno-bass-eq", type: "stock.eq", params: { hpHz: 34, lpHz: 3400, bellHz: 120, bellGainDb: 1.8, bellQ: 1.3 } },
  { id: "techno-chord", type: "dsl", source: "// Tonewheel organ: additive drawbars (sub, quint, octave, tierce, upper) + key click + percussion decay.\n// Character: warm, woody, slightly overdriven B3-style chords with a percussive ping and clicky key attack.\n// Suits: house organ stabs, gospel/soul, reggae skank, afrobeat keys, pop ballads, lo-fi keys.\nconst params = {\n  sub:      { default: 0.45, min: 0, max: 1 },\n  quint:    { default: 0.3,  min: 0, max: 1 },\n  octave:   { default: 0.5,  min: 0, max: 1 },\n  tierce:   { default: 0.32, min: 0, max: 1 },\n  upper:    { default: 0.22, min: 0, max: 1 },\n  percussion:{ default: 0.55, min: 0, max: 1 },\n  click:    { default: 0.35, min: 0, max: 1 },\n  bright:   { default: 1.0,  min: 0.2, max: 3, unit: \"x\" },\n  drive:    { default: 0.35, min: 0, max: 2, unit: \"x\" },\n  decay:    { default: 0.4,  min: 0.05, max: 3, unit: \"s\" },\n}\nconst state = { ph: 0, half: 0 }\nfunction voice(v, p, s, d) {\n  const vib = 1 + 0.0035 * Math.sin(v.age * 2 * Math.PI * 6.1) * clamp(v.age * 3, 0, 1)\n  const dt = v.freq * vib / v.sr\n  s.ph = fract(s.ph + dt)\n  s.half = fract(s.half + dt * 0.5)\n  const w = 2 * Math.PI\n  const sub = Math.sin(w * s.half) * p.sub\n  const fund = Math.sin(w * s.ph) * 0.72\n  const quint = Math.sin(w * 3 * s.half) * p.quint\n  const octv = Math.sin(w * 2 * s.ph) * p.octave\n  const tierce = Math.sin(w * 3 * s.ph) * p.tierce\n  const upper = Math.sin(w * 4 * s.ph) * p.upper * 0.8 + Math.sin(w * 6 * s.ph) * p.upper * 0.35\n  const perc = Math.sin(w * 3 * s.ph) * Math.exp(-v.age * 14) * p.percussion\n  const body = sub + fund + quint + octv + tierce + upper + perc\n  const click = noise() * Math.exp(-v.age * 420) * p.click * 0.8\n  const x = Math.tanh((body * 0.55 + click) * p.bright * (1 + p.drive * 1.5))\n  return x * adsr(v, 0.004, 0.06, 0.94, 0.08) * Math.exp(-v.age * 0.08 / p.decay) * v.vel * 0.68\n}\n", params: {"sub":0.35,"quint":0.4,"octave":0.52,"tierce":0.3,"upper":0.25,"percussion":0.65,"click":0.48,"bright":1.35,"drive":0.65,"decay":0.16} },
  { id: "techno-chord-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.52, pingPong: true, hpHz: 320, lpHz: 3400, mix: 0.36 } },
  { id: "techno-chord-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 42, decayS: 3, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.32 } },
  { id: "rung-pad-synth", type: "stock.synth", params: { waveform: "saw", cutoffHz: 900, resonance: 0.2, attackS: 0.6, decayS: 1.2, sustain: 0.8, releaseS: 2.4, osc2Wave: "saw", osc2DetuneCents: -13, osc2Level: 0.42, unisonVoices: 4, unisonDetuneCents: 12, unisonSpread: 0.65, filterEnvAmount: 600, filterAttackS: 0.5, filterDecayS: 1, filterSustain: 0.5, lfoRate: 0.16, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 180 } },
  { id: "techno-pad-chorus", type: "stock.chorus", params: { rateHz: 0.2, depthMs: 5, voices: 3, mix: 0.35, stereo: true } },
  { id: "techno-pad-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 50, decayS: 3.6, dampingDb: 10, lowCutHz: 220, width: 1.45, mix: 0.4 } },
  { id: "techno-lead-acid", type: "stock.synth", params: { waveform: "saw", cutoffHz: 780, resonance: 0.84, attackS: 0.002, decayS: 0.18, sustain: 0.32, releaseS: 0.14, glideMs: 32, subLevel: 0.12, filterEnvAmount: 3100, filterDecayS: 0.22, filterSustain: 0.1, velCutoff: 1100, lfoRate: 0.5, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 240 } },
  { id: "techno-lead-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 5, toneHz: 5200, oversample: true, outputDb: -1.5, mix: 0.65 } },
  { id: "techno-lead-delay", type: "stock.delay", params: { time: "1/8t", feedback: 0.42, pingPong: true, hpHz: 450, lpHz: 5000, mix: 0.3 } },
  { id: "techno-fill-snare", type: "stock.drum", params: { mode: "clap", pitchHz: 240, pitchDecayMs: 46, bodyDecayMs: 64, noise: 0.9, noiseDecayMs: 82, toneHz: 2600, velPitch: 3, velDecay: 0.35 } },
  { id: "techno-glue", type: "stock.compressor", params: { thresholdDbfs: -16, ratio: 3, kneeDb: 4, attackMs: 12, releaseMs: 100, makeupDb: 1.5, mix: 0.7 } },
  { id: "techno-bus-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3, toneHz: 8000, oversample: true, outputDb: -1, mix: 0.62 } },
  { id: "techno-limiter", type: "stock.limiter", params: { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 85 } },
]

const kickClips = []
const hatOpenClips = []
const hatClosedClips = []
const clapClips = []
const rideClips = []
for (let i = 0; i < 12; i++) {
  kickClips.push(clip("kick", i * bar, 1))
  hatOpenClips.push(clip("hatOpen", i * bar, 1))
  hatClosedClips.push(clip("hatClosed", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) {
    clapClips.push(clip("clap", i * bar, 1))
    rideClips.push(clip("ride", i * bar, 1))
  }
}

const tracks = [
  { id: "kick", name: "Techno Kick", gainDb: -4, clips: kickClips },
  { id: "hatOpen", name: "Offbeat Hat", gainDb: -14, pan: 0.14, clips: hatOpenClips },
  { id: "hatClosed", name: "Industrial Ticks", gainDb: -15, pan: -0.22, clips: hatClosedClips },
  { id: "clap", name: "Dub Clap", gainDb: -11, pan: 0.06, clips: clapClips },
  { id: "ride", name: "Ride Shimmer", gainDb: -17, pan: 0.26, clips: rideClips },
  { id: "bass", name: "Rolling Acid Bass", gainDb: -5, clips: bassClips },
  { id: "keys", name: "Dub Chord Stab", gainDb: -12, pan: -0.16, clips: keysClips },
  { id: "pad", name: "Dark Detuned Pad", gainDb: -14, clips: padClips },
  { id: "lead", name: "Acid Lead", gainDb: -10, pan: 0.18, clips: leadClips },
  { id: "fill", name: "Roll Fill", gainDb: -10, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "techno-kick-chain", owner: "kick", order: ["techno-kick"] },
  { id: "techno-hat-open-chain", owner: "hatOpen", order: ["techno-hat-open"] },
  { id: "fromscratch-industrial-hat-chain", owner: "hatClosed", order: ["fromscratch-industrial-hat", "techno-hat-bits", "techno-hat-eq", "techno-hat-sat"] },
  { id: "techno-clap-chain", owner: "clap", order: ["techno-clap"] },
  { id: "techno-ride-chain", owner: "ride", order: ["techno-ride"] },
  { id: "techno-bass-chain", owner: "bass", order: ["techno-bass", "techno-bass-sat", "techno-bass-eq"] },
  { id: "techno-keys-chain", owner: "keys", order: ["techno-chord", "techno-chord-delay", "techno-chord-plate"] },
  { id: "fromscratch-pad-chain", owner: "pad", order: ["rung-pad-synth", "techno-pad-chorus", "techno-pad-plate"] },
  { id: "techno-lead-chain", owner: "lead", order: ["techno-lead-acid", "techno-lead-sat", "techno-lead-delay"] },
  { id: "techno-fill-chain", owner: "fill", order: ["techno-fill-snare"] },
  { id: "techno-master-chain", owner: "master", order: ["techno-glue", "techno-bus-sat", "techno-limiter"] },
]

const automation = [
  { id: "acid-cutoff-rise", device: "techno-bass", parameter: "cutoffHz", unit: "Hz", curve: "exp",
    points: [{ tick: 0, value: 280 }, { tick: 8 * bar, value: 720 }, { tick: 9 * bar, value: 420 }, { tick: 12 * bar, value: 860 }] },
  { id: "pad-open", device: "rung-pad-synth", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 420 }, { tick: 10 * bar, value: 2600 }] },
  { id: "chord-delay-feedback", device: "techno-chord-delay", parameter: "feedback", unit: "x", curve: "linear",
    points: [{ tick: 8 * bar, value: 0.44 }, { tick: 10 * bar, value: 0.62 }] },
]

return { version: 1, bpm: 132, patterns, tracks, devices, chains, automation }
