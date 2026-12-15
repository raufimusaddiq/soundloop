// Tonewheel organ: additive drawbars (sub, quint, octave, tierce, upper) + key click + percussion decay.
// Character: warm, woody, slightly overdriven B3-style chords with a percussive ping and clicky key attack.
// Suits: house organ stabs, gospel/soul, reggae skank, afrobeat keys, pop ballads, lo-fi keys.
const params = {
  outputGain: { default: 0.411, min: 0, max: 4, unit: "x" },
  sub:      { default: 0.45, min: 0, max: 1 },
  quint:    { default: 0.3,  min: 0, max: 1 },
  octave:   { default: 0.5,  min: 0, max: 1 },
  tierce:   { default: 0.32, min: 0, max: 1 },
  upper:    { default: 0.22, min: 0, max: 1 },
  percussion:{ default: 0.55, min: 0, max: 1 },
  click:    { default: 0.35, min: 0, max: 1 },
  bright:   { default: 1.0,  min: 0.2, max: 3, unit: "x" },
  drive:    { default: 0.35, min: 0, max: 2, unit: "x" },
  decay:    { default: 0.4,  min: 0.05, max: 3, unit: "s" },
}
const state = { ph: 0, half: 0 }
function voice(v, p, s, d) {
  const vib = 1 + 0.0035 * Math.sin(v.age * 2 * Math.PI * 6.1) * clamp(v.age * 3, 0, 1)
  const dt = v.freq * vib / v.sr
  s.ph = fract(s.ph + dt)
  s.half = fract(s.half + dt * 0.5)
  const w = 2 * Math.PI
  const sub = Math.sin(w * s.half) * p.sub
  const fund = Math.sin(w * s.ph) * 0.72
  const quint = Math.sin(w * 3 * s.half) * p.quint
  const octv = Math.sin(w * 2 * s.ph) * p.octave
  const tierce = Math.sin(w * 3 * s.ph) * p.tierce
  const upper = Math.sin(w * 4 * s.ph) * p.upper * 0.8 + Math.sin(w * 6 * s.ph) * p.upper * 0.35
  const perc = Math.sin(w * 3 * s.ph) * Math.exp(-v.age * 14) * p.percussion
  const body = sub + fund + quint + octv + tierce + upper + perc
  const click = noise() * Math.exp(-v.age * 420) * p.click * 0.8
  const x = Math.tanh((body * 0.55 + click) * p.bright * (1 + p.drive * 1.5))
  return x * adsr(v, 0.004, 0.06, 0.94, 0.08) * Math.exp(-v.age * 0.08 / p.decay) * v.vel * 0.68 * p.outputGain
}
