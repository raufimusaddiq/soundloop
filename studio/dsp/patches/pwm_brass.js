// PWM analog brass: two detuned pulse waves with LFO pulse-width modulation and a filter envelope.
// Character: brassy, silky, singing analog ensemble with a bright bloom on each attack and warm body.
// Suits: synthwave, 80s pop, city pop, new jack swing, ambient leads.
const params = {
  outputGain: { default: 0.309, min: 0, max: 4, unit: "x" },
  width:    { default: 0.35, min: 0.08, max: 0.92 },
  pwmRate: { default: 0.6,  min: 0.05, max: 8, unit: "Hz" },
  pwmDepth: { default: 0.22, min: 0,    max: 0.45 },
  detune:   { default: 7,    min: 0,    max: 30, unit: "cents" },
  cutoff:   { default: 700,  min: 80,   max: 5000, unit: "Hz" },
  envAmount:{ default: 1800, min: 0,    max: 6000, unit: "Hz" },
  envDecay: { default: 0.35, min: 0.03, max: 2, unit: "s" },
  attack:   { default: 0.035, min: 0.002, max: 0.6, unit: "s" },
  release:  { default: 0.35, min: 0.03, max: 2, unit: "s" },
  drive:    { default: 0.5,  min: 0,    max: 2, unit: "x" },
}
const state = { p1: 0, p2: 0, lp1: 0, lp2: 0 }
function pulse(phase, width, dt) {
  const shifted = fract(phase + width)
  return saw(phase, dt) - saw(shifted, dt)
}
function voice(v, p, s, d) {
  const vib = 1 + 0.004 * Math.sin(v.age * 2 * Math.PI * 5.4) * clamp((v.age - 0.12) * 3, 0, 1)
  const ratio = Math.pow(2, p.detune / 1200)
  const dt1 = v.freq * vib / v.sr
  const dt2 = v.freq * vib * ratio / v.sr
  s.p1 = fract(s.p1 + dt1)
  s.p2 = fract(s.p2 + dt2)
  const lfo = Math.sin(v.age * 2 * Math.PI * p.pwmRate)
  const w1 = clamp(p.width + lfo * p.pwmDepth, 0.05, 0.95)
  const w2 = clamp(p.width + 0.12 - lfo * p.pwmDepth * 0.7, 0.05, 0.95)
  const raw = pulse(s.p1, w1, dt1) * 0.55 + pulse(s.p2, w2, dt2) * 0.45
  const sweep = p.cutoff + p.envAmount * Math.exp(-v.age / p.envDecay) * (0.5 + 0.5 * v.vel)
  const a = 1 - Math.exp(-2 * Math.PI * Math.min(sweep, v.sr * 0.45) / v.sr)
  s.lp1 = s.lp1 + a * (raw - s.lp1)
  s.lp2 = s.lp2 + a * (s.lp1 - s.lp2)
  const out = Math.tanh(s.lp2 * (0.8 + p.drive)) * 0.75
  return out * adsr(v, p.attack, 0.25, 0.82, p.release) * v.vel * 0.93 * p.outputGain
}
