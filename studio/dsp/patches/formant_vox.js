// Vocal-ish formant synth: glottal saw/square source through three morphing bandpass formants with breath.
// Character: breathy, talking "ah/oh/ee" choir-ish voice that morphs vowel colour slowly; human and eerie.
// Suits: house vocal chops, ambient choirs, DnB rave stabs, pop topline pads, afro-fusion hooks.
const params = {
  outputGain: { default: 0.267, min: 0, max: 4, unit: "x" },
  morph:    { default: 0.35, min: 0,    max: 1 },
  morphRate:{ default: 0.7,  min: 0,    max: 4, unit: "Hz" },
  morphDepth:{ default: 0.2, min: 0,    max: 0.5 },
  breath:   { default: 0.22, min: 0,    max: 0.8 },
  formantQ: { default: 5.5,  min: 2,    max: 12, unit: "x" },
  vibrato:  { default: 0.008, min: 0,   max: 0.03 },
  attack:   { default: 0.04, min: 0.004, max: 4, unit: "s" },
  release:  { default: 0.25, min: 0.03, max: 8, unit: "s" },
}
const state = { ph: 0, l1: 0, b1: 0, l2: 0, b2: 0, l3: 0, b3: 0 }
function voice(v, p, s, d) {
  const sr = v.sr
  const vibPitch = 1 + p.vibrato * Math.sin(v.age * 2 * Math.PI * 5.2) * clamp(v.age * 4, 0, 1)
  const dt = v.freq * vibPitch / sr
  s.ph = fract(s.ph + dt)
  const w = 2 * Math.PI
  const source = saw(s.ph, dt) * 0.55 + square(s.ph, dt) * 0.2 + noise() * p.breath * 0.35
  const lfo = Math.sin(v.age * 2 * Math.PI * p.morphRate) * p.morphDepth
  const m = clamp(p.morph + lfo, 0, 1)
  const f1 = 320 + 480 * m
  const f2 = 780 + 620 * m
  const f3 = 2350 + 600 * (1 - m)
  const q = p.formantQ
  const fc1 = 2 * Math.sin(Math.PI * Math.min(f1, sr * 0.45) / sr)
  const hp1 = source - s.l1 - s.b1 / q
  s.b1 = s.b1 + fc1 * hp1
  s.l1 = s.l1 + fc1 * s.b1
  const fc2 = 2 * Math.sin(Math.PI * Math.min(f2, sr * 0.45) / sr)
  const hp2 = source - s.l2 - s.b2 / q
  s.b2 = s.b2 + fc2 * hp2
  s.l2 = s.l2 + fc2 * s.b2
  const fc3 = 2 * Math.sin(Math.PI * Math.min(f3, sr * 0.45) / sr)
  const hp3 = source - s.l3 - s.b3 / (q * 0.7)
  s.b3 = s.b3 + fc3 * hp3
  s.l3 = s.l3 + fc3 * s.b3
  const voiced = s.b1 * 1.0 + s.b2 * 0.75 + s.b3 * 0.35 + source * 0.08
  return Math.tanh(voiced * 2.2) * adsr(v, p.attack, 0.15, 0.85, p.release) * v.vel * 0.65 * p.outputGain
}
