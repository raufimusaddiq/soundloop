// Ambient — 12 bars, A major, 68 BPM, beatless until bars 9-12 (soft felt pulse). Palette: studio/palettes/ambient.js (DSL variant: fromscratch-glass-bell uses studio/dsp/patches/plucked_bell.js as glass bell).
// Sections: 1-4 slow open pad only; 5-8 add sub drone + glass bell + distant flute;
// 9-12 soft felt pulse + wider bell melody + filter opening (fill run bar 12).
// From-scratch sound: "fromscratch-glass-bell" = sine/triangle pluck through chorus, dotted delay and long plate.
const bar = 3840
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
const note = (id, at, pitch, duration, velocity) => ({ id, at, duration, pitch, velocity })
const chordHits = (chordNotes, prefix, at, duration, velocity) => {
  const out = []
  chordNotes.forEach((n, i) => out.push(note(prefix + "-" + i, at, n.pitch, duration, velocity)))
  return out
}

const chords = [
  { id: "am-maj9", symbol: "Amaj9", octave: 3, inv: 1, voicing: "open" },
  { id: "am-fsm9", symbol: "F#m9", octave: 3, inv: 2, voicing: "open" },
  { id: "am-dmaj9", symbol: "Dmaj9", octave: 3, inv: 1, voicing: "spread" },
  { id: "am-eadd9", symbol: "Eadd9", octave: 3, inv: 2, voicing: "open" },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: c.voicing })
  const notes = chordHits(raw, c.id, 0, 3400, 84)
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 151, { atTicks: 20, velocity: 10 }) })
}

const leadA = music.humanize([
  note("la0", 0, 76, 1440, 88), note("la1", 1920, 78, 720, 94), note("la2", 2880, 81, 680, 84),
], 501, { atTicks: 16, velocity: 10 })
const leadB = music.humanize([
  note("lb0", 240, 73, 1200, 86), note("lb1", 1920, 76, 960, 96), note("lb2", 3120, 71, 480, 78),
], 502, { atTicks: 16, velocity: 10 })
const bellA = music.humanize([
  note("ba0", 480, 88, 1440, 80), note("ba1", 2160, 91, 1080, 72),
], 503, { atTicks: 18, velocity: 10 })
const bellB = music.humanize([
  note("bb0", 240, 85, 1440, 76), note("bb1", 1680, 88, 720, 82), note("bb2", 2880, 93, 600, 70),
], 504, { atTicks: 18, velocity: 10 })
const bellRun = music.humanize([
  note("br0", 2160, 81, 240, 72), note("br1", 2400, 85, 240, 78),
  note("br2", 2640, 88, 240, 84), note("br3", 2880, 91, 240, 90),
  note("br4", 3120, 93, 240, 96), note("br5", 3360, 96, 240, 102),
  note("br6", 3600, 100, 180, 108),
], 505, { atTicks: 10, velocity: 8 })
const bassA = music.humanize([note("b0", 0, 33, 3300, 88)], 506, { atTicks: 24, velocity: 6 })
const pulse = music.humanize([note("p0", 0, 64, 780, 76)], 507, { atTicks: 10, velocity: 8 })

patterns.push(
  { id: "leadA", length: bar, notes: leadA },
  { id: "leadB", length: bar, notes: leadB },
  { id: "bellA", length: bar, notes: bellA },
  { id: "bellB", length: bar, notes: bellB },
  { id: "bellRun", length: bar, notes: bellRun },
  { id: "bassA", length: bar, notes: bassA },
  { id: "pulse", length: bar, notes: pulse },
)

const padClips = []
for (let i = 0; i < 12; i++) padClips.push(clip(chords[i % 4].id, i * bar, 1))
const bassTranspose = [0, -3, -7, -5]
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4) bassClips.push({ pattern: "bassA", at: i * bar, repeats: 1, transpose: bassTranspose[i % 4] })
const leadClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 4 && i <= 8) leadClips.push(clip(i % 2 === 0 ? "leadA" : "leadB", i * bar, 1))
  if (i >= 10) leadClips.push(clip(i % 2 === 0 ? "leadB" : "leadA", i * bar, 1))
}
const bellClips = []
for (let i = 0; i < 12; i++) {
  if (i >= 3 && i <= 9) bellClips.push(clip(i % 2 === 0 ? "bellA" : "bellB", i * bar, 1))
  if (i === 10) bellClips.push(clip("bellB", i * bar, 1))
  if (i === 11) bellClips.push(clip("bellRun", i * bar, 1))
}
const pulseClips = []
for (let i = 8; i < 12; i++) pulseClips.push(clip("pulse", i * bar, 1))

const devices = [
  { id: "ambient-keys-synth", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1500, resonance: 0.12, attackS: 1.3, decayS: 1.8, sustain: 0.85, releaseS: 4.5, osc2Wave: "saw", osc2DetuneCents: -11, osc2Level: 0.4, unisonVoices: 5, unisonDetuneCents: 14, unisonSpread: 0.7, filterEnvAmount: 700, filterAttackS: 1.1, filterDecayS: 1.5, filterSustain: 0.6, lfoRate: 0.13, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 250 } },
  { id: "ambient-keys-synth-chorus", type: "stock.chorus", params: { rateHz: 0.18, depthMs: 9, voices: 4, mix: 0.45, stereo: true } },
  { id: "ambient-keys-synth-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 110, decayS: 10, dampingDb: 10, lowCutHz: 160, width: 1.6, mix: 0.58 } },
  { id: "ambient-keys-synth-delay", type: "stock.delay", params: { time: "1/2", feedback: 0.58, pingPong: true, hpHz: 320, lpHz: 3200, mix: 0.34 } },
  { id: "ambient-bass", type: "stock.synth", params: { waveform: "sine", cutoffHz: 320, resonance: 0.06, attackS: 1.2, decayS: 2.5, sustain: 0.82, releaseS: 5.5, subLevel: 0.3, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.22, glideMs: 180, lfoRate: 0.12, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 140 } },
  { id: "ambient-bass-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 80, decayS: 7, dampingDb: 12, lowCutHz: 120, width: 1.2, mix: 0.22 } },
  { id: "ambient-lead-flute", type: "stock.synth", params: { waveform: "sine", cutoffHz: 1800, resonance: 0.08, attackS: 0.45, decayS: 1.2, sustain: 0.75, releaseS: 2.8, osc2Wave: "triangle", osc2DetuneCents: 3, osc2Level: 0.2, noiseLevel: 0.12, glideMs: 120, lfoRate: 4.2, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 14 } },
  { id: "ambient-lead-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 120, decayS: 10, dampingDb: 10, lowCutHz: 260, width: 1.55, mix: 0.56 } },
  { id: "fromscratch-glass-bell", type: "dsl", source: "// Plucked / struck bell built from five inharmonic sine partials.\n// Character: glassy, crystalline, clangorous metallic chime with a bright strike and long ringing overtones.\n// Suits: ambient, trance leads, fantasy/cinematic cues, trap bells, house organ stabs.\nconst params = {\n  decay:  { default: 1.4,  min: 0.15, max: 6,  unit: \"s\" },\n  bright: { default: 1.0,  min: 0.1,  max: 2.5, unit: \"x\" },\n  inharm: { default: 0.12, min: 0,    max: 0.5, unit: \"ratio\" },\n  strike: { default: 0.5,  min: 0,    max: 1 },\n}\nconst state = { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 }\nfunction voice(v, p, s, d) {\n  const dt = v.freq / v.sr\n  s.p0 = fract(s.p0 + dt)\n  s.p1 = fract(s.p1 + dt * (2.756 + p.inharm))\n  s.p2 = fract(s.p2 + dt * (5.404 + p.inharm * 2))\n  s.p3 = fract(s.p3 + dt * (8.933 + p.inharm * 3))\n  s.p4 = fract(s.p4 + dt * (13.34 + p.inharm * 4))\n  const d0 = Math.exp(-v.age * 2.4 / p.decay)\n  const d1 = Math.exp(-v.age * 4.5 / p.decay)\n  const d2 = Math.exp(-v.age * 7.5 / p.decay)\n  const d3 = Math.exp(-v.age * 11.0 / p.decay)\n  const d4 = Math.exp(-v.age * 16.0 / p.decay)\n  const x = Math.sin(2 * Math.PI * s.p0) * d0\n    + Math.sin(2 * Math.PI * s.p1) * d1 * 0.6 * p.bright\n    + Math.sin(2 * Math.PI * s.p2) * d2 * 0.35 * p.bright\n    + Math.sin(2 * Math.PI * s.p3) * d3 * 0.22 * p.bright\n    + Math.sin(2 * Math.PI * s.p4) * d4 * 0.14 * p.bright\n  const strike = noise() * Math.exp(-v.age * 180) * p.strike * 0.4\n  return (x + strike) * adsr(v, 0.0015, 0.05, 0.9, 0.5) * v.vel * 0.45\n}\n", params: {"decay":3.4,"bright":0.7,"inharm":0.14,"strike":0.25} },
  { id: "ambient-bell-chorus", type: "stock.chorus", params: { rateHz: 0.24, depthMs: 6, voices: 3, mix: 0.38, stereo: true } },
  { id: "ambient-bell-delay", type: "stock.delay", params: { time: "1/4.", feedback: 0.52, pingPong: true, hpHz: 400, lpHz: 3600, mix: 0.34 } },
  { id: "ambient-bell-plate", type: "stock.reverb", params: { algorithm: "plate", preDelayMs: 120, decayS: 9, dampingDb: 9, lowCutHz: 220, width: 1.5, mix: 0.55 } },
  { id: "ambient-pulse", type: "stock.drum", params: { mode: "tom", pitchHz: 68, pitchDecayMs: 180, bodyDecayMs: 280, noise: 0.08, noiseDecayMs: 90, toneHz: 420, velPitch: 2, velDecay: 0.5 } },
  { id: "ambient-pulse-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 70, decayS: 6, dampingDb: 14, lowCutHz: 150, width: 1.4, mix: 0.4 } },
  { id: "ambient-glue", type: "stock.compressor", params: { thresholdDbfs: -22, ratio: 1.6, kneeDb: 10, attackMs: 45, releaseMs: 350, makeupDb: 1, mix: 0.45 } },
  { id: "ambient-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1.5, lookaheadMs: 6, releaseMs: 220 } },
]

const tracks = [
  { id: "pad", name: "Slow Supersaw Pad", gainDb: -7, clips: padClips },
  { id: "bass", name: "Slow Sine Drone", gainDb: -10, clips: bassClips },
  { id: "lead", name: "Distant Flute", gainDb: -11, pan: 0.18, clips: leadClips },
  { id: "bells", name: "Glass Bells", gainDb: -12, pan: -0.2, clips: bellClips },
  { id: "pulse", name: "Felt Pulse", gainDb: -13, clips: pulseClips },
]

const chains = [
  { id: "ambient-keys-chain", owner: "pad", order: ["ambient-keys-synth", "ambient-keys-synth-chorus", "ambient-keys-synth-plate", "ambient-keys-synth-delay"] },
  { id: "ambient-bass-chain", owner: "bass", order: ["ambient-bass", "ambient-bass-plate"] },
  { id: "ambient-lead-chain", owner: "lead", order: ["ambient-lead-flute", "ambient-lead-plate"] },
  { id: "fromscratch-bell-chain", owner: "bells", order: ["fromscratch-glass-bell", "ambient-bell-chorus", "ambient-bell-delay", "ambient-bell-plate"] },
  { id: "ambient-pulse-chain", owner: "pulse", order: ["ambient-pulse", "ambient-pulse-room"] },
  { id: "ambient-master-chain", owner: "master", order: ["ambient-glue", "ambient-limiter"] },
]

const automation = [
  { id: "pad-open", device: "ambient-keys-synth", parameter: "cutoffHz", unit: "Hz", curve: "scurve",
    points: [{ tick: 8 * bar, value: 900 }, { tick: 11 * bar + 2880, value: 3400 }] },
  { id: "pad-swell", device: "ambient-keys-synth-plate", parameter: "mix", unit: "normalized", curve: "exp",
    points: [{ tick: 0, value: 0.42 }, { tick: 8 * bar, value: 0.62 }] },
  { id: "bell-delay-rise", device: "ambient-bell-delay", parameter: "mix", unit: "normalized", curve: "linear",
    points: [{ tick: 10 * bar, value: 0.26 }, { tick: 12 * bar, value: 0.48 }] },
]

return { version: 1, bpm: 68, patterns, tracks, devices, chains, automation }
