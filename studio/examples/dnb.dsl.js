// Drum & Bass — 12 bars, E minor, 174 BPM. Palette: studio/palettes/dnb.js (DSL variant: dnb-lead-arp uses studio/dsp/patches/formant_vox.js as rave vocal lead).
// Sections: 1-4 two-step break intro (no bass); 5-8 full drop with reese + clap + stabs (fill bar 8);
// 9-12 half-time breakdown (bars 9-10, pad + sparse kick) then double-time return (fill bar 12).
// From-scratch sound: "fromscratch-pad" = wide dark saw pad through chorus + plate for the breakdown.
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
  { id: "dn-em", symbol: "Em9", octave: 4, inv: 1 },
  { id: "dn-c", symbol: "Cmaj7", octave: 4, inv: 2 },
  { id: "dn-g", symbol: "G6/9", octave: 4, inv: 1 },
  { id: "dn-d", symbol: "D9", octave: 4, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 260, velocity: 94 }, { at: 1680, duration: 230, velocity: 82 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 161, { atTicks: 8, velocity: 8 }) })
}

const kickNotes = [note("k0", 0, 36, 120, 114), note("k1", 2160, 36, 100, 104), note("k2", 2880, 36, 100, 96)]
const snareNotes = [note("s0", 960, 38, 130, 114), note("s1", 2880, 38, 130, 112), note("s2", 3360, 38, 60, 54)]
const kick = music.humanize(kickNotes, 601, { atTicks: 2, velocity: 4 })
const snare = music.humanize(snareNotes, 602, { atTicks: 3, velocity: 5 })
const kickHalf = music.humanize([note("kh0", 0, 36, 140, 108)], 603, { atTicks: 2, velocity: 3 })
const snareHalf = music.humanize([note("sh0", 1920, 38, 180, 106)], 604, { atTicks: 3, velocity: 4 })
const hatNotes = []
for (let i = 0; i < 16; i++)
  hatNotes.push(note("h" + i, i * 240, 42, 70, i % 4 === 0 ? 98 : i % 4 === 2 ? 84 : 66))
const hat = music.humanize(hatNotes, 605, { atTicks: 4, velocity: 10 })
const clap = music.humanize([note("c0", 960, 39, 110, 96), note("c1", 2880, 39, 110, 94)], 606, { atTicks: 3, velocity: 5 })
const bassLine = music.humanize([
  note("b0", 0, 40, 520, 108), note("b1", 1920, 40, 280, 98),
  note("b2", 2400, 43, 260, 102), note("b3", 2880, 40, 360, 106), note("b4", 3360, 38, 300, 96),
], 607, { atTicks: 2, velocity: 4 })
const bassLineB = music.humanize([
  note("c0", 0, 40, 520, 110), note("c1", 1200, 45, 220, 96), note("c2", 1920, 40, 420, 104),
  note("c3", 2880, 43, 360, 100), note("c4", 3360, 47, 280, 98),
], 608, { atTicks: 2, velocity: 4 })
const leadA = music.humanize([
  note("la0", 0, 76, 220, 100), note("la1", 240, 79, 220, 92), note("la2", 480, 83, 440, 106),
  note("la3", 1440, 81, 220, 94), note("la4", 1920, 79, 220, 98), note("la5", 2400, 76, 360, 90),
], 609, { atTicks: 5, velocity: 9 })
const leadB = music.humanize([
  note("lb0", 0, 83, 240, 104), note("lb1", 480, 81, 220, 94), note("lb2", 960, 79, 440, 100),
  note("lb3", 1680, 76, 220, 92), note("lb4", 2400, 74, 360, 96), note("lb5", 2880, 71, 440, 102),
], 610, { atTicks: 5, velocity: 9 })
const fill = music.humanize([
  note("f0", 1920, 38, 100, 66), note("f1", 2160, 38, 100, 76), note("f2", 2400, 38, 100, 84),
  note("f3", 2640, 38, 100, 90), note("f4", 2880, 38, 100, 96), note("f5", 3120, 38, 90, 100),
  note("f6", 3360, 38, 90, 106), note("f7", 3480, 38, 80, 108), note("f8", 3600, 38, 80, 112),
  note("f9", 3720, 38, 90, 116),
], 611, { atTicks: 3, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "snare", length: bar, notes: snare },
  { id: "kickHalf", length: bar, notes: kickHalf },
  { id: "snareHalf", length: bar, notes: snareHalf },
  { id: "hat", length: bar, notes: hat },
  { id: "clap", length: bar, notes: clap },
  { id: "bassLine", length: bar, notes: bassLine },
  { id: "bassLineB", length: bar, notes: bassLineB },
  { id: "leadA", length: bar, notes: leadA },
  { id: "leadB", length: bar, notes: leadB },
  { id: "fill", length: bar, notes: fill },
)

const padClips = []
for (let i = 0; i < 12; i++) padClips.push(clip(chords[i % 4].id, i * bar, 1))
const stabClips = []
for (let i = 4; i <= 7; i++) stabClips.push(clip(chords[i % 4].id, i * bar, 1))
for (let i = 10; i <= 11; i++) stabClips.push(clip(chords[i % 4].id, i * bar, 1))

const devices = [
  { id: "dnb-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 60, pitchDecayMs: 52, bodyDecayMs: 115, noise: 0.12, noiseDecayMs: 24, toneHz: 1600, velPitch: 2, velDecay: 0.15 } },
  { id: "dnb-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 196, pitchDecayMs: 92, bodyDecayMs: 110, noise: 0.84, noiseDecayMs: 145, toneHz: 2300, velPitch: 3, velDecay: 0.25 } },
  { id: "dnb-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 7600, pitchDecayMs: 20, bodyDecayMs: 22, noise: 0.95, noiseDecayMs: 34, toneHz: 9800, velPitch: 1.5, velDecay: 0.15 } },
  { id: "dnb-clap", type: "stock.drum", params: { mode: "clap", pitchHz: 212, pitchDecayMs: 58, bodyDecayMs: 78, noise: 0.88, noiseDecayMs: 100, toneHz: 1900, velPitch: 1, velDecay: 0.2 } },
  { id: "dnb-drum-eq", type: "stock.eq", params: { hpHz: 34, lpHz: 15500, bellHz: 300, bellGainDb: -1.2, bellQ: 1 } },
  { id: "dnb-bass-synth", type: "stock.synth", params: { waveform: "saw", cutoffHz: 380, resonance: 0.45, attackS: 0.005, decayS: 0.3, sustain: 0.8, releaseS: 0.18, glideMs: 30, osc2Wave: "saw", osc2DetuneCents: 14, osc2Level: 0.48, unisonVoices: 2, unisonDetuneCents: 12, unisonSpread: 0.4, subLevel: 0.48, filterEnvAmount: 650, filterDecayS: 0.3, filterSustain: 0.4 } },
  { id: "dnb-bass-synth-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 6, toneHz: 4000, oversample: true, outputDb: -1.5, mix: 0.75 } },
  { id: "dnb-bass-synth-eq", type: "stock.eq", params: { hpHz: 32, lpHz: 7500, bellHz: 240, bellGainDb: 2, bellQ: 1.3 } },
  { id: "dnb-stab", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1100, resonance: 0.3, attackS: 0.008, decayS: 0.22, sustain: 0.26, releaseS: 0.2, osc2Wave: "square", osc2DetuneCents: 8, osc2Level: 0.3, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.45, filterEnvAmount: 1800, filterDecayS: 0.18, filterSustain: 0.15 } },
  { id: "dnb-stab-chorus", type: "stock.chorus", params: { rateHz: 0.55, depthMs: 3.6, voices: 2, mix: 0.32, stereo: true } },
  { id: "dnb-stab-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 20, decayS: 1.2, dampingDb: 7, lowCutHz: 220, width: 1.25, mix: 0.24 } },
  { id: "fromscratch-pad", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1050, resonance: 0.18, attackS: 0.4, decayS: 0.7, sustain: 0.84, releaseS: 1.8, osc2Wave: "saw", osc2DetuneCents: -9, osc2Level: 0.38, unisonVoices: 4, unisonDetuneCents: 11, unisonSpread: 0.6, filterEnvAmount: 600, filterAttackS: 0.35, filterDecayS: 0.7, filterSustain: 0.5, lfoRate: 0.2, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 180 } },
  { id: "dnb-pad-chorus", type: "stock.chorus", params: { rateHz: 0.28, depthMs: 5.5, voices: 3, mix: 0.38, stereo: true } },
  { id: "dnb-pad-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 45, decayS: 2.8, dampingDb: 9, lowCutHz: 240, width: 1.4, mix: 0.38 } },
  { id: "dnb-lead-arp", type: "dsl", source: "// Vocal-ish formant synth: glottal saw/square source through three morphing bandpass formants with breath.\n// Character: breathy, talking \"ah/oh/ee\" choir-ish voice that morphs vowel colour slowly; human and eerie.\n// Suits: house vocal chops, ambient choirs, DnB rave stabs, pop topline pads, afro-fusion hooks.\nconst params = {\n  morph:    { default: 0.35, min: 0,    max: 1 },\n  morphRate:{ default: 0.7,  min: 0,    max: 4, unit: \"Hz\" },\n  morphDepth:{ default: 0.2, min: 0,    max: 0.5 },\n  breath:   { default: 0.22, min: 0,    max: 0.8 },\n  formantQ: { default: 5.5,  min: 2,    max: 12, unit: \"x\" },\n  vibrato:  { default: 0.008, min: 0,   max: 0.03 },\n  attack:   { default: 0.04, min: 0.004, max: 4, unit: \"s\" },\n  release:  { default: 0.25, min: 0.03, max: 8, unit: \"s\" },\n}\nconst state = { ph: 0, l1: 0, b1: 0, l2: 0, b2: 0, l3: 0, b3: 0 }\nfunction voice(v, p, s, d) {\n  const sr = v.sr\n  const vibPitch = 1 + p.vibrato * Math.sin(v.age * 2 * Math.PI * 5.2) * clamp(v.age * 4, 0, 1)\n  const dt = v.freq * vibPitch / sr\n  s.ph = fract(s.ph + dt)\n  const w = 2 * Math.PI\n  const source = saw(s.ph, dt) * 0.55 + square(s.ph, dt) * 0.2 + noise() * p.breath * 0.35\n  const lfo = Math.sin(v.age * 2 * Math.PI * p.morphRate) * p.morphDepth\n  const m = clamp(p.morph + lfo, 0, 1)\n  const f1 = 320 + 480 * m\n  const f2 = 780 + 620 * m\n  const f3 = 2350 + 600 * (1 - m)\n  const q = p.formantQ\n  const fc1 = 2 * Math.sin(Math.PI * Math.min(f1, sr * 0.45) / sr)\n  const hp1 = source - s.l1 - s.b1 / q\n  s.b1 = s.b1 + fc1 * hp1\n  s.l1 = s.l1 + fc1 * s.b1\n  const fc2 = 2 * Math.sin(Math.PI * Math.min(f2, sr * 0.45) / sr)\n  const hp2 = source - s.l2 - s.b2 / q\n  s.b2 = s.b2 + fc2 * hp2\n  s.l2 = s.l2 + fc2 * s.b2\n  const fc3 = 2 * Math.sin(Math.PI * Math.min(f3, sr * 0.45) / sr)\n  const hp3 = source - s.l3 - s.b3 / (q * 0.7)\n  s.b3 = s.b3 + fc3 * hp3\n  s.l3 = s.l3 + fc3 * s.b3\n  const voiced = s.b1 * 1.0 + s.b2 * 0.75 + s.b3 * 0.35 + source * 0.08\n  return Math.tanh(voiced * 2.2) * adsr(v, p.attack, 0.15, 0.85, p.release) * v.vel * 0.65\n}\n", params: {"morph":0.15,"morphRate":2.4,"morphDepth":0.2,"breath":0.12,"formantQ":7.5,"vibrato":0.004,"attack":0.01,"release":0.12} },
  { id: "dnb-lead-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 450, lpHz: 4800, mix: 0.25 } },
  { id: "dnb-glue", type: "stock.compressor", params: { thresholdDbfs: -17, ratio: 3.5, kneeDb: 4, attackMs: 12, releaseMs: 110, makeupDb: 2, mix: 0.7 } },
  { id: "dnb-bus-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3, toneHz: 9000, oversample: true, outputDb: -1, mix: 0.65 } },
  { id: "dnb-limiter", type: "stock.limiter", params: { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 80 } },
]

const kickClips = []
const snareClips = []
const hatClips = []
const clapClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 8 && i <= 9) continue
  kickClips.push(clip("kick", i * bar, 1))
  snareClips.push(clip("snare", i * bar, 1))
  hatClips.push(clip("hat", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) clapClips.push(clip("clap", i * bar, 1))
}
kickClips.push(clip("kickHalf", 8 * bar, 1), clip("kickHalf", 9 * bar, 1))
snareClips.push(clip("snareHalf", 8 * bar, 1), clip("snareHalf", 9 * bar, 1))

const bassClips = []
for (let i = 4; i < 12; i++) {
  if (i >= 8 && i <= 9) continue
  bassClips.push(clip(i % 2 === 0 ? "bassLine" : "bassLineB", i * bar, 1))
}
const leadClips = []
for (let i = 10; i < 12; i++) leadClips.push(clip(i % 2 === 0 ? "leadA" : "leadB", i * bar, 1))

const tracks = [
  { id: "kick", name: "Tight Break Kick", gainDb: -5, clips: kickClips },
  { id: "snare", name: "Snappy Break Snare", gainDb: -6, clips: snareClips },
  { id: "clap", name: "Clap Layer", gainDb: -10, pan: 0.08, clips: clapClips },
  { id: "hat", name: "Metallic Hats", gainDb: -14, pan: 0.2, clips: hatClips },
  { id: "bass", name: "Stock Reese Bass", gainDb: -5, clips: bassClips },
  { id: "keys", name: "Rave Stabs", gainDb: -12, pan: -0.18, clips: stabClips },
  { id: "pad", name: "Dark Breakdown Pad", gainDb: -12, pan: 0.12, clips: padClips },
  { id: "lead", name: "Dark Saw Arp", gainDb: -12, pan: -0.15, clips: leadClips },
  { id: "fill", name: "Roll Fill", gainDb: -9, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "dnb-kick-chain", owner: "kick", order: ["dnb-kick"] },
  { id: "dnb-snare-chain", owner: "snare", order: ["dnb-snare"] },
  { id: "dnb-clap-chain", owner: "clap", order: ["dnb-clap"] },
  { id: "dnb-hat-chain", owner: "hat", order: ["dnb-hat", "dnb-drum-eq"] },
  { id: "dnb-bass-chain", owner: "bass", order: ["dnb-bass-synth", "dnb-bass-synth-sat", "dnb-bass-synth-eq"] },
  { id: "dnb-keys-chain", owner: "keys", order: ["dnb-stab", "dnb-stab-chorus", "dnb-stab-room"] },
  { id: "fromscratch-pad-chain", owner: "pad", order: ["fromscratch-pad", "dnb-pad-chorus", "dnb-pad-plate"] },
  { id: "dnb-lead-chain", owner: "lead", order: ["dnb-lead-arp", "dnb-lead-delay"] },
  { id: "dnb-fill-chain", owner: "fill", order: ["dnb-snare"] },
  { id: "dnb-master-chain", owner: "master", order: ["dnb-glue", "dnb-bus-sat", "dnb-limiter"] },
]

// fill track needs its own drum device (device may only belong to one chain)
const fillDrum = { id: "dnb-fill-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 228, pitchDecayMs: 58, bodyDecayMs: 72, noise: 0.92, noiseDecayMs: 82, toneHz: 2700, velPitch: 5, velDecay: 0.4 } }
devices.push(fillDrum)
chains[8].order = ["dnb-fill-snare"]

const automation = [
  { id: "reese-open", device: "dnb-bass-synth", parameter: "cutoffHz", unit: "Hz", curve: "exp",
    points: [{ tick: 4 * bar, value: 300 }, { tick: 8 * bar, value: 760 }, { tick: 10 * bar, value: 520 }, { tick: 12 * bar, value: 900 }] },
  { id: "pad-filter-move", device: "fromscratch-pad", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 520 }, { tick: 10 * bar, value: 2300 }] },
]

return { version: 1, bpm: 174, patterns, tracks, devices, chains, automation }
