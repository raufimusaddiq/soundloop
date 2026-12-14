// Synthwave — 12 bars, A minor, 104 BPM. Palette: studio/palettes/synthwave.js (DSL variant: synthwave-lead-saw uses studio/dsp/patches/pwm_brass.js as PWM brass lead).
// Sections: 1-4 pad+arp intro (soft kick from bar 3); 5-8 full chorus with gated snare, bass, brass chords, lead (fill bar 8);
// 9-12 breakdown (pad/arp/lead, no drums/bass), then full return (fill bar 12).
// From-scratch sound: "fromscratch-arp" = pulse/sine pluck synth through dotted ping-pong delay and plate.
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
  { id: "sw-am", symbol: "Am9", octave: 4, inv: 1 },
  { id: "sw-f", symbol: "Fmaj7", octave: 4, inv: 2 },
  { id: "sw-c", symbol: "Cadd9", octave: 4, inv: 1 },
  { id: "sw-g", symbol: "G6/9", octave: 4, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "open" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 1320, velocity: 92 }, { at: 1920, duration: 880, velocity: 82 }])
  const padRaw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "spread" })
  const padNotes = chordHits(padRaw, "pad-" + c.id, [{ at: 0, duration: 3420, velocity: 76 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 171, { atTicks: 9, velocity: 8 }) })
  patterns.push({ id: "pad" + c.id, length: bar, notes: music.humanize(padNotes, 172, { atTicks: 16, velocity: 8 }) })
}

const kickNotes = [0, 960, 1920, 2880].map((at, i) => note("k" + i, at, 36, 130, i % 2 === 0 ? 112 : 108))
const kick = music.humanize(kickNotes, 701, { atTicks: 2, velocity: 3 })
const kickHalf = music.humanize([note("kh0", 0, 36, 140, 100), note("kh1", 1920, 36, 140, 94)], 702, { atTicks: 2, velocity: 4 })
const snareNotes = [note("s0", 960, 38, 155, 112), note("s1", 2880, 38, 155, 110)]
const snare = music.humanize(snareNotes, 703, { atTicks: 2, velocity: 5 })
const hatNotes = []
for (let i = 0; i < 16; i++)
  hatNotes.push(note("h" + i, i * 240, 42, 60, i % 4 === 0 ? 88 : i % 4 === 2 ? 74 : 58))
const hat = music.humanize(hatNotes, 704, { atTicks: 7, velocity: 9 })
const bassBase = [0, 480, 960, 1440, 1920, 2400, 2880, 3360].map((at, i) =>
  note("b" + i, at, 33, i % 4 === 0 ? 210 : 180, i % 4 === 0 ? 106 : 94))
const bassLine = music.humanize(bassBase, 705, { atTicks: 3, velocity: 5 })
const arpBase = [
  note("a0", 0, 69, 170, 92), note("a1", 240, 76, 170, 80), note("a2", 480, 81, 170, 90),
  note("a3", 720, 84, 170, 78), note("a4", 960, 83, 170, 88), note("a5", 1200, 76, 170, 74),
  note("a6", 1440, 72, 170, 86), note("a7", 1680, 69, 170, 76), note("a8", 1920, 69, 170, 90),
  note("a9", 2160, 76, 170, 78), note("a10", 2400, 84, 170, 88), note("a11", 2640, 81, 170, 76),
  note("a12", 2880, 79, 170, 86), note("a13", 3120, 76, 170, 74), note("a14", 3360, 72, 170, 84),
  note("a15", 3600, 69, 170, 76),
]
const arp = music.humanize(arpBase, 706, { atTicks: 5, velocity: 9 })
const leadA = music.humanize([
  note("l0", 0, 76, 360, 102), note("l1", 480, 79, 360, 94), note("l2", 960, 84, 720, 108),
  note("l3", 1920, 83, 360, 96), note("l4", 2400, 79, 700, 100),
], 707, { atTicks: 8, velocity: 10 })
const leadB = music.humanize([
  note("l0", 0, 84, 360, 104), note("l1", 480, 81, 360, 94), note("l2", 960, 79, 720, 100),
  note("l3", 1920, 76, 360, 94), note("l4", 2400, 74, 700, 98),
], 708, { atTicks: 8, velocity: 10 })
const fill = music.humanize([
  note("f0", 1920, 38, 100, 66), note("f1", 2160, 38, 100, 76), note("f2", 2400, 38, 100, 84),
  note("f3", 2640, 38, 100, 92), note("f4", 2880, 38, 100, 96), note("f5", 3120, 38, 90, 102),
  note("f6", 3360, 38, 90, 106), note("f7", 3480, 38, 80, 108), note("f8", 3600, 38, 80, 112),
  note("f9", 3720, 38, 90, 116),
], 709, { atTicks: 4, velocity: 6 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "kickHalf", length: bar, notes: kickHalf },
  { id: "snare", length: bar, notes: snare },
  { id: "hat", length: bar, notes: hat },
  { id: "bassBase", length: bar, notes: bassLine },
  { id: "arp", length: bar, notes: arp },
  { id: "leadA", length: bar, notes: leadA },
  { id: "leadB", length: bar, notes: leadB },
  { id: "fill", length: bar, notes: fill },
)

const keysClips = []
const padClips = []
for (let i = 0; i < 12; i++) padClips.push(clip("pad" + chords[i % 4].id, i * bar, 1))
for (let i = 4; i <= 7; i++) keysClips.push(clip(chords[i % 4].id, i * bar, 1))
for (let i = 10; i <= 11; i++) keysClips.push(clip(chords[i % 4].id, i * bar, 1))
const chordTranspose = [0, -4, -9, -2]
const arpClips = []
for (let i = 0; i < 12; i++) arpClips.push({ pattern: "arp", at: i * bar, repeats: 1, transpose: chordTranspose[i % 4] })
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7 || i >= 10)
    bassClips.push({ pattern: "bassBase", at: i * bar, repeats: 1, transpose: chordTranspose[i % 4] })
const leadClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 7) leadClips.push(clip(i % 2 === 0 ? "leadA" : "leadB", i * bar, 1))
  if (i >= 8 && i <= 9) leadClips.push(clip(i % 2 === 0 ? "leadB" : "leadA", i * bar, 1))
  if (i >= 10) leadClips.push(clip(i % 2 === 0 ? "leadB" : "leadA", i * bar, 1))
}

const devices = [
  { id: "synthwave-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 52, pitchDecayMs: 96, bodyDecayMs: 165, noise: 0.11, noiseDecayMs: 26, toneHz: 1350, velPitch: 2, velDecay: 0.15 } },
  { id: "synthwave-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 180, pitchDecayMs: 108, bodyDecayMs: 130, noise: 0.8, noiseDecayMs: 175, toneHz: 1950, velPitch: 2, velDecay: 0.2 } },
  { id: "synthwave-snare-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 24, decayS: 2.6, dampingDb: 6, lowCutHz: 240, width: 1.25, mix: 0.42 } },
  { id: "synthwave-snare-gate", type: "stock.gate", params: { thresholdDbfs: -34, attackMs: 1, holdMs: 180, releaseMs: 85, rangeDb: -46 } },
  { id: "synthwave-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 7600, pitchDecayMs: 24, bodyDecayMs: 28, noise: 0.9, noiseDecayMs: 40, toneHz: 10000, velPitch: 1, velDecay: 0.15 } },
  { id: "synthwave-bass", type: "stock.synth", params: { waveform: "saw", cutoffHz: 540, resonance: 0.3, attackS: 0.005, decayS: 0.2, sustain: 0.5, releaseS: 0.18, subLevel: 0.5, osc2Wave: "square", osc2DetuneCents: 5, osc2Level: 0.3, filterEnvAmount: 1500, filterDecayS: 0.16, filterSustain: 0.18, velCutoff: 500 } },
  { id: "synthwave-bass-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 3, toneHz: 3200, outputDb: -1, mix: 0.6 } },
  { id: "synthwave-bass-eq", type: "stock.eq", params: { hpHz: 34, lpHz: 4200, bellHz: 105, bellGainDb: 2, bellQ: 1.2 } },
  { id: "synthwave-brass-synth", type: "stock.synth", params: { waveform: "pulse", cutoffHz: 680, resonance: 0.22, attackS: 0.045, decayS: 0.3, sustain: 0.78, releaseS: 0.38, pulseWidth: 0.36, osc2Wave: "saw", osc2DetuneCents: 8, osc2Level: 0.32, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.5, filterEnvAmount: 2100, filterAttackS: 0.03, filterDecayS: 0.36, filterSustain: 0.35, lfoRate: 0.55, lfoShape: "sine", lfoDest: "pulseWidth", lfoAmount: 140 } },
  { id: "synthwave-brass-synth-chorus", type: "stock.chorus", params: { rateHz: 0.45, depthMs: 4.8, voices: 3, mix: 0.36, stereo: true } },
  { id: "synthwave-brass-synth-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 36, decayS: 2.2, dampingDb: 7, lowCutHz: 260, width: 1.3, mix: 0.26 } },
  { id: "synthwave-brass-synth-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.32, pingPong: true, hpHz: 350, lpHz: 4800, mix: 0.22 } },
  { id: "fromscratch-pad-synth", type: "stock.synth", params: { waveform: "saw", cutoffHz: 2400, resonance: 0.14, attackS: 0.5, decayS: 0.9, sustain: 0.8, releaseS: 1.9, osc2Wave: "saw", osc2DetuneCents: -12, osc2Level: 0.45, unisonVoices: 5, unisonDetuneCents: 15, unisonSpread: 0.7, filterEnvAmount: 800, filterAttackS: 0.4, filterDecayS: 0.8, filterSustain: 0.5, lfoRate: 0.18, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 200 } },
  { id: "synthwave-pad-chorus", type: "stock.chorus", params: { rateHz: 0.3, depthMs: 6.5, voices: 4, mix: 0.42, stereo: true } },
  { id: "synthwave-pad-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 48, decayS: 3.2, dampingDb: 8, lowCutHz: 240, width: 1.45, mix: 0.4 } },
  { id: "fromscratch-arp", type: "stock.synth", params: { waveform: "pulse", cutoffHz: 2600, resonance: 0.2, attackS: 0.004, decayS: 0.2, sustain: 0.18, releaseS: 0.22, pulseWidth: 0.32, osc2Wave: "sine", osc2DetuneCents: 12, osc2Level: 0.3, filterEnvAmount: 1800, filterDecayS: 0.16, filterSustain: 0.1, velCutoff: 500 } },
  { id: "synthwave-arp-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.44, pingPong: true, hpHz: 500, lpHz: 6200, mix: 0.36 } },
  { id: "synthwave-arp-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 40, decayS: 2.4, dampingDb: 7, lowCutHz: 320, width: 1.35, mix: 0.26 } },
  { id: "synthwave-lead-saw", type: "dsl", source: "// PWM analog brass: two detuned pulse waves with LFO pulse-width modulation and a filter envelope.\n// Character: brassy, silky, singing analog ensemble with a bright bloom on each attack and warm body.\n// Suits: synthwave, 80s pop, city pop, new jack swing, ambient leads.\nconst params = {\n  width:    { default: 0.35, min: 0.08, max: 0.92 },\n  pwmRate: { default: 0.6,  min: 0.05, max: 8, unit: \"Hz\" },\n  pwmDepth: { default: 0.22, min: 0,    max: 0.45 },\n  detune:   { default: 7,    min: 0,    max: 30, unit: \"cents\" },\n  cutoff:   { default: 700,  min: 80,   max: 5000, unit: \"Hz\" },\n  envAmount:{ default: 1800, min: 0,    max: 6000, unit: \"Hz\" },\n  envDecay: { default: 0.35, min: 0.03, max: 2, unit: \"s\" },\n  attack:   { default: 0.035, min: 0.002, max: 0.6, unit: \"s\" },\n  release:  { default: 0.35, min: 0.03, max: 2, unit: \"s\" },\n  drive:    { default: 0.5,  min: 0,    max: 2, unit: \"x\" },\n}\nconst state = { p1: 0, p2: 0, lp1: 0, lp2: 0 }\nfunction pulse(phase, width, dt) {\n  const shifted = fract(phase + width)\n  return saw(phase, dt) - saw(shifted, dt)\n}\nfunction voice(v, p, s, d) {\n  const vib = 1 + 0.004 * Math.sin(v.age * 2 * Math.PI * 5.4) * clamp((v.age - 0.12) * 3, 0, 1)\n  const ratio = Math.pow(2, p.detune / 1200)\n  const dt1 = v.freq * vib / v.sr\n  const dt2 = v.freq * vib * ratio / v.sr\n  s.p1 = fract(s.p1 + dt1)\n  s.p2 = fract(s.p2 + dt2)\n  const lfo = Math.sin(v.age * 2 * Math.PI * p.pwmRate)\n  const w1 = clamp(p.width + lfo * p.pwmDepth, 0.05, 0.95)\n  const w2 = clamp(p.width + 0.12 - lfo * p.pwmDepth * 0.7, 0.05, 0.95)\n  const raw = pulse(s.p1, w1, dt1) * 0.55 + pulse(s.p2, w2, dt2) * 0.45\n  const sweep = p.cutoff + p.envAmount * Math.exp(-v.age / p.envDecay) * (0.5 + 0.5 * v.vel)\n  const a = 1 - Math.exp(-2 * Math.PI * Math.min(sweep, v.sr * 0.45) / v.sr)\n  s.lp1 = s.lp1 + a * (raw - s.lp1)\n  s.lp2 = s.lp2 + a * (s.lp1 - s.lp2)\n  const out = Math.tanh(s.lp2 * (0.8 + p.drive)) * 0.75\n  return out * adsr(v, p.attack, 0.25, 0.82, p.release) * v.vel * 0.93\n}\n", params: {"width":0.42,"pwmRate":0.85,"pwmDepth":0.3,"detune":12,"cutoff":1900,"envAmount":2400,"envDecay":0.5,"attack":0.02,"release":0.42,"drive":0.7} },
  { id: "synthwave-lead-chorus", type: "stock.chorus", params: { rateHz: 0.58, depthMs: 5, voices: 3, mix: 0.36, stereo: true } },
  { id: "synthwave-lead-delay", type: "stock.delay", params: { time: "1/8.", feedback: 0.4, pingPong: true, hpHz: 400, lpHz: 5600, mix: 0.32 } },
  { id: "synthwave-fill-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 220, pitchDecayMs: 64, bodyDecayMs: 84, noise: 0.9, noiseDecayMs: 95, toneHz: 2500, velPitch: 4, velDecay: 0.35 } },
  { id: "synthwave-glue", type: "stock.compressor", params: { thresholdDbfs: -16, ratio: 2, kneeDb: 6, attackMs: 20, releaseMs: 180, makeupDb: 1.5, mix: 0.65 } },
  { id: "synthwave-bus-tape", type: "stock.tape", params: { driveDb: 3, wowDepthMs: 0.2, wowRateHz: 0.5, flutterDepthMs: 0.03, flutterRateHz: 6, hissLevel: 0.02, toneHz: 9000 } },
  { id: "synthwave-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 120 } },
]

const kickClips = []
const snareClips = []
const hatClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 2 && i <= 3) kickClips.push(clip("kickHalf", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) kickClips.push(clip("kick", i * bar, 1))
  if (i >= 4 && i <= 7 || i >= 10) snareClips.push(clip("snare", i * bar, 1))
  if (!(i >= 9 && i <= 9)) hatClips.push(clip("hat", i * bar, 1))
}

const tracks = [
  { id: "kick", name: "Analog Kick", gainDb: -5, clips: kickClips },
  { id: "snare", name: "Gated Snare", gainDb: -7, clips: snareClips },
  { id: "hat", name: "Tight Hats", gainDb: -15, pan: 0.16, clips: hatClips },
  { id: "bass", name: "Analog Saw Bass", gainDb: -8, clips: bassClips },
  { id: "keys", name: "Stock PWM Brass", gainDb: -10, pan: -0.12, clips: keysClips },
  { id: "pad", name: "Wide Pad", gainDb: -13, clips: padClips },
  { id: "arp", name: "Neon Arp", gainDb: -13, pan: 0.24, clips: arpClips },
  { id: "lead", name: "Unison Saw Lead", gainDb: -10, pan: -0.08, clips: leadClips },
  { id: "fill", name: "Snare Fill", gainDb: -10, clips: [clip("fill", 7 * bar, 1), clip("fill", 11 * bar, 1)] },
]

const chains = [
  { id: "synthwave-kick-chain", owner: "kick", order: ["synthwave-kick"] },
  { id: "synthwave-snare-chain", owner: "snare", order: ["synthwave-snare", "synthwave-snare-plate", "synthwave-snare-gate"] },
  { id: "synthwave-hat-chain", owner: "hat", order: ["synthwave-hat"] },
  { id: "synthwave-bass-chain", owner: "bass", order: ["synthwave-bass", "synthwave-bass-sat", "synthwave-bass-eq"] },
  { id: "synthwave-keys-chain", owner: "keys", order: ["synthwave-brass-synth", "synthwave-brass-synth-chorus", "synthwave-brass-synth-plate", "synthwave-brass-synth-delay"] },
  { id: "fromscratch-pad-chain", owner: "pad", order: ["fromscratch-pad-synth", "synthwave-pad-chorus", "synthwave-pad-plate"] },
  { id: "fromscratch-arp-chain", owner: "arp", order: ["fromscratch-arp", "synthwave-arp-delay", "synthwave-arp-plate"] },
  { id: "synthwave-lead-chain", owner: "lead", order: ["synthwave-lead-saw", "synthwave-lead-chorus", "synthwave-lead-delay"] },
  { id: "synthwave-fill-chain", owner: "fill", order: ["synthwave-fill-snare"] },
  { id: "synthwave-master-chain", owner: "master", order: ["synthwave-glue", "synthwave-bus-tape", "synthwave-limiter"] },
]

const automation = [
  { id: "pad-open", device: "fromscratch-pad-synth", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 1100 }, { tick: 10 * bar, value: 4200 }] },
  { id: "brass-cutoff", device: "synthwave-brass-synth", parameter: "cutoffHz", unit: "Hz", curve: "exp",
    points: [{ tick: 4 * bar, value: 520 }, { tick: 8 * bar, value: 1150 }, { tick: 10 * bar, value: 700 }, { tick: 12 * bar, value: 1350 }] },
  { id: "lead-delay-throw", device: "synthwave-lead-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 7 * bar, value: 0.26 }, { tick: 7 * bar + 2880, value: 0.62 }, { tick: 8 * bar, value: 0.32 }] },
]

return { version: 1, bpm: 104, patterns, tracks, devices, chains, automation }
