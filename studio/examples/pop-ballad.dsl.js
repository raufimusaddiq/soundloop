// Pop ballad — 12 bars, C major, 76 BPM. Palette: studio/palettes/pop-ballad.js (DSL variant: fromscratch-felt-piano uses studio/dsp/patches/rhodes_tine.js as felt Rhodes keys).
// Sections: 1-4 intimate verse (felt piano + soft strings + light hat); 5-8 chorus lift with soft kick/snare, bass, strings, lead (fill bar 8);
// 9-12 bridge (piano + strings only bars 9-10), then final chorus (lead + fill bar 12).
// From-scratch sound: "fromscratch-felt-piano" = triangle/sine pluck synth with wooden filter decay through long plate.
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
  { id: "pb-c", symbol: "Cadd9", octave: 3, inv: 1, voicing: "open" },
  { id: "pb-g", symbol: "G", octave: 3, inv: 2, voicing: "drop2" },
  { id: "pb-am", symbol: "Am7", octave: 3, inv: 1, voicing: "open" },
  { id: "pb-f", symbol: "Fmaj7", octave: 3, inv: 2, voicing: "open" },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: c.voicing })
  const arpSeq = [0, 1, 2, 3, 2, 1]
  const arpNotes = []
  arpSeq.forEach((tone, i) => {
    const n = raw[tone % raw.length]
    arpNotes.push(note("arp-" + c.id + "-" + i, i * 480, n.pitch, 400, i === 0 || i === 3 ? 86 : 74))
  })
  patterns.push({ id: "arp" + c.id, length: bar, notes: music.humanize(arpNotes, 211, { atTicks: 10, velocity: 10 }) })
  const padNotes = chordHits(raw, "pad-" + c.id, [{ at: 0, duration: 3420, velocity: 76 }])
  patterns.push({ id: "pad" + c.id, length: bar, notes: music.humanize(padNotes, 212, { atTicks: 18, velocity: 8 }) })
}

const kickNotes = [note("k0", 0, 36, 140, 100), note("k1", 1920, 36, 135, 92)]
const kick = music.humanize(kickNotes, 1101, { atTicks: 2, velocity: 5 })
const snareNotes = [
  note("s0", 960, 38, 145, 96), note("s1", 2880, 38, 145, 92), note("s2", 3360, 38, 60, 48),
]
const snare = music.humanize(snareNotes, 1102, { atTicks: 4, velocity: 6 })
const hatNotes = []
for (let i = 0; i < 8; i++) hatNotes.push(note("h" + i, i * 480, 42, 80, i % 2 === 0 ? 76 : 60))
const hat = music.humanize(hatNotes, 1103, { atTicks: 9, velocity: 10 })
const bassBase = [
  note("b0", 0, 36, 1560, 96), note("b1", 1920, 36, 1320, 88),
]
const bassLine = music.humanize(bassBase, 1104, { atTicks: 4, velocity: 5 })
const leadA = music.humanize([
  note("l0", 0, 76, 660, 98), note("l1", 720, 79, 340, 90), note("l2", 1200, 81, 840, 104),
  note("l3", 2160, 79, 340, 92), note("l4", 2400, 76, 720, 96),
], 1105, { atTicks: 12, velocity: 10 })
const leadB = music.humanize([
  note("l0", 0, 79, 660, 100), note("l1", 720, 76, 340, 90), note("l2", 1200, 74, 840, 98),
  note("l3", 2160, 76, 340, 90), note("l4", 2400, 72, 840, 96),
], 1106, { atTicks: 12, velocity: 10 })
const fill = music.humanize([
  note("f0", 2880, 45, 110, 66), note("f1", 3120, 43, 110, 76), note("f2", 3360, 43, 100, 84),
  note("f3", 3480, 40, 90, 90), note("f4", 3600, 40, 90, 96), note("f5", 3720, 38, 100, 104),
], 1107, { atTicks: 4, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "snare", length: bar, notes: snare },
  { id: "hat", length: bar, notes: hat },
  { id: "bassBase", length: bar, notes: bassLine },
  { id: "leadA", length: bar, notes: leadA },
  { id: "leadB", length: bar, notes: leadB },
  { id: "fill", length: bar, notes: fill },
)

const arpClips = []
const padClips = []
for (let i = 0; i < 12; i++) {
  arpClips.push(clip("arp" + chords[i % 4].id, i * bar, 1))
  padClips.push(clip("pad" + chords[i % 4].id, i * bar, 1))
}
const bassTranspose = [0, 7, -3, 5]
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7 || i >= 10)
    bassClips.push({ pattern: "bassBase", at: i * bar, repeats: 1, transpose: bassTranspose[i % 4] })
const leadClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7) leadClips.push(clip(i % 2 === 0 ? "leadA" : "leadB", i * bar, 1))
  if (i >= 10) leadClips.push(clip(i % 2 === 0 ? "leadB" : "leadA", i * bar, 1))
}

const devices = [
  { id: "ballad-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 58, pitchDecayMs: 92, bodyDecayMs: 175, noise: 0.1, noiseDecayMs: 30, toneHz: 1250, velPitch: 2, velDecay: 0.2 } },
  { id: "ballad-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 196, pitchDecayMs: 92, bodyDecayMs: 130, noise: 0.6, noiseDecayMs: 135, toneHz: 1500, velPitch: 2, velDecay: 0.3 } },
  { id: "ballad-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 6800, pitchDecayMs: 30, bodyDecayMs: 36, noise: 0.72, noiseDecayMs: 52, toneHz: 7600, velPitch: 1.5, velDecay: 0.2 } },
  { id: "ballad-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 26, decayS: 1.4, dampingDb: 8, lowCutHz: 240, width: 1.2, mix: 0.2 } },
  { id: "ballad-bass", type: "stock.synth", params: { waveform: "triangle", cutoffHz: 380, resonance: 0.1, attackS: 0.03, decayS: 0.45, sustain: 0.65, releaseS: 0.45, subLevel: 0.45, osc2Wave: "sine", osc2DetuneCents: 4, osc2Level: 0.22, velCutoff: 250 } },
  { id: "ballad-bass-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 1.5, toneHz: 1600, outputDb: -0.5, mix: 0.4 } },
  { id: "ballad-bass-lp", type: "stock.eq", params: { hpHz: 34, lpHz: 2000, bellHz: 100, bellGainDb: 1, bellQ: 1.1 } },
  { id: "fromscratch-felt-piano", type: "dsl", source: "// Rhodes-like tine keys: sine FM body plus inharmonic bell partial and stereo-ish tremolo.\n// Character: round, glassy, bell-bright tine attack over a warm decaying body with gentle stereo panning wobble.\n// Suits: lo-fi hip-hop, neo-soul, jazz fusion, city pop, house keys, pop ballads.\nconst params = {\n  index:    { default: 2.4,  min: 0,    max: 9, unit: \"x\" },\n  decay:    { default: 1.9,  min: 0.2,  max: 6, unit: \"s\" },\n  bell:     { default: 0.5,  min: 0,    max: 1 },\n  bark:     { default: 0.45, min: 0,    max: 1 },\n  tremRate: { default: 4.8,  min: 0.5,  max: 9, unit: \"Hz\" },\n  tremDepth:{ default: 0.3,  min: 0,    max: 0.8 },\n  bright:   { default: 1.0,  min: 0.2,  max: 2.5, unit: \"x\" },\n}\nconst state = { car: 0, mod: 0, bell: 0 }\nfunction voice(v, p, s, d) {\n  const dt = v.freq / v.sr\n  s.car = fract(s.car + dt)\n  s.mod = fract(s.mod + dt)\n  s.bell = fract(s.bell + dt * 7.02)\n  const bodyEnv = Math.exp(-v.age * 2.2 / p.decay)\n  const barkEnv = Math.exp(-v.age * 26)\n  const idx = p.index * p.bright * (0.2 + 0.8 * v.vel) * (0.35 + 0.65 * bodyEnv)\n  const car = Math.sin(2 * Math.PI * s.car + idx * Math.sin(2 * Math.PI * s.mod))\n  const bellTone = Math.sin(2 * Math.PI * s.bell) * p.bell * barkEnv * 0.8\n  const bark = Math.sin(2 * Math.PI * s.car * 2 + idx * 2 * Math.sin(2 * Math.PI * s.mod)) * p.bark * barkEnv * 0.3\n  const trem = 1 - p.tremDepth * (0.5 + 0.5 * Math.sin(2 * Math.PI * p.tremRate * v.age))\n  const env = adsr(v, 0.003, 0.12, 0.88, 0.3)\n  return Math.tanh((car * 0.65 + bellTone + bark) * 1.25) * env * bodyEnv * trem * v.vel * 0.92\n}\n", params: {"index":1.9,"decay":2.6,"bell":0.4,"bark":0.24,"tremRate":3.8,"tremDepth":0.24,"bright":0.8} },
  { id: "ballad-piano-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 50, decayS: 3.4, dampingDb: 8, lowCutHz: 220, width: 1.4, mix: 0.34 } },
  { id: "ballad-strings", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1150, resonance: 0.14, attackS: 0.55, decayS: 0.8, sustain: 0.82, releaseS: 1.8, osc2Wave: "saw", osc2DetuneCents: -7, osc2Level: 0.35, unisonVoices: 4, unisonDetuneCents: 8, unisonSpread: 0.55, filterEnvAmount: 500, filterAttackS: 0.4, filterDecayS: 0.8, filterSustain: 0.5 } },
  { id: "ballad-strings-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 64, decayS: 3.8, dampingDb: 9, lowCutHz: 220, width: 1.45, mix: 0.4 } },
  { id: "ballad-lead-sax", type: "stock.synth", params: { waveform: "square", cutoffHz: 1650, resonance: 0.22, attackS: 0.06, decayS: 0.3, sustain: 0.75, releaseS: 0.4, osc2Wave: "sine", osc2DetuneCents: 6, osc2Level: 0.28, noiseLevel: 0.05, glideMs: 46, filterEnvAmount: 900, filterAttackS: 0.05, filterDecayS: 0.3, filterSustain: 0.45, lfoRate: 5.1, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 26 } },
  { id: "ballad-lead-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 55, decayS: 3.2, dampingDb: 8, lowCutHz: 280, width: 1.35, mix: 0.38 } },
  { id: "ballad-fill-drum", type: "stock.drum", params: { mode: "tom", pitchHz: 150, pitchDecayMs: 105, bodyDecayMs: 170, noise: 0.12, noiseDecayMs: 50, toneHz: 1150, velPitch: 6, velDecay: 0.35 } },
  { id: "ballad-soft-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 42, decayS: 2.4, dampingDb: 9, lowCutHz: 240, width: 1.35, mix: 0.26 } },
  { id: "ballad-glue", type: "stock.compressor", params: { thresholdDbfs: -20, ratio: 1.8, kneeDb: 8, attackMs: 30, releaseMs: 220, makeupDb: 1, mix: 0.55 } },
  { id: "ballad-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1.5, lookaheadMs: 5, releaseMs: 150 } },
]

const kickClips = []
const snareClips = []
const hatClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7 || i >= 10) {
    kickClips.push(clip("kick", i * bar, 1))
    snareClips.push(clip("snare", i * bar, 1))
  }
  if (i >= 2 && i <= 7 || i >= 10) hatClips.push(clip("hat", i * bar, 1))
}

const tracks = [
  { id: "kick", name: "Soft Kick", gainDb: -7, clips: kickClips },
  { id: "snare", name: "Brushed Snare", gainDb: -9, pan: -0.06, clips: snareClips },
  { id: "hat", name: "Soft Hat", gainDb: -18, pan: 0.18, clips: hatClips },
  { id: "bass", name: "Warm Ballad Bass", gainDb: -8, clips: bassClips },
  { id: "piano", name: "Felt Piano Arps", gainDb: -8, pan: -0.1, clips: arpClips },
  { id: "strings", name: "Warm String Pad", gainDb: -13, pan: 0.14, clips: padClips },
  { id: "lead", name: "Sax-like Lead", gainDb: -10, pan: 0.05, clips: leadClips },
  { id: "fill", name: "Soft Tom Fill", gainDb: -11, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "ballad-kick-chain", owner: "kick", order: ["ballad-kick"] },
  { id: "ballad-snare-chain", owner: "snare", order: ["ballad-snare", "ballad-room"] },
  { id: "ballad-hat-chain", owner: "hat", order: ["ballad-hat"] },
  { id: "ballad-bass-chain", owner: "bass", order: ["ballad-bass", "ballad-bass-sat", "ballad-bass-lp"] },
  { id: "fromscratch-piano-chain", owner: "piano", order: ["fromscratch-felt-piano", "ballad-piano-plate"] },
  { id: "ballad-strings-chain", owner: "strings", order: ["ballad-strings", "ballad-strings-plate"] },
  { id: "ballad-lead-chain", owner: "lead", order: ["ballad-lead-sax", "ballad-lead-plate"] },
  { id: "ballad-fill-chain", owner: "fill", order: ["ballad-fill-drum", "ballad-soft-plate"] },
  { id: "ballad-master-chain", owner: "master", order: ["ballad-glue", "ballad-limiter"] },
]

const automation = [
  { id: "strings-open", device: "ballad-strings", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 4 * bar, value: 760 }, { tick: 6 * bar, value: 2100 }, { tick: 8 * bar, value: 1150 }, { tick: 10 * bar, value: 780 }, { tick: 12 * bar, value: 2400 }] },
  { id: "piano-plate-swell", device: "ballad-piano-plate", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 0, value: 0.28 }, { tick: 4 * bar, value: 0.42 }, { tick: 12 * bar, value: 0.36 }] },
  { id: "lead-delay-throw", device: "ballad-lead-plate", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 7 * bar, value: 0.38 }, { tick: 7 * bar + 2880, value: 0.58 }, { tick: 8 * bar, value: 0.42 }] },
]

return { version: 1, bpm: 76, patterns, tracks, devices, chains, automation }
