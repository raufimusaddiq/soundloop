// Small-speaker sub bass: pure sine fundamental plus saturated 2nd/3rd/4th harmonics for phone/laptop translation.
// Character: round, solid sub with a warm growl in the upper bass that reads even without a subwoofer.
// Suits: trap, drill, afrobeats, pop, house, R&B, hip-hop.
const params = {
  outputGain: { default: 0.623, min: 0, max: 4, unit: "x" },
  harmonics: { default: 0.55, min: 0,   max: 1.5 },
  drive:     { default: 1.3,  min: 0,   max: 5, unit: "x" },
  tone:      { default: 900,  min: 150, max: 3500, unit: "Hz" },
  decay:     { default: 0.7,  min: 0.08,max: 8, unit: "s" },
  punch:     { default: 0.4,  min: 0,   max: 1 },
}
const state = { ph: 0, sub: 0, lp: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt)
  s.sub = fract(s.sub + dt * 0.5)
  const w = 2 * Math.PI
  const fund = Math.sin(w * s.ph)
  const h2 = Math.sin(w * 2 * s.ph)
  const h3 = Math.sin(w * 3 * s.ph) * 0.6 + Math.sin(w * 4 * s.ph) * 0.3
  const octave = Math.sin(w * s.sub) * 0.18
  const blend = fund + (h2 + h3) * p.harmonics * (0.25 + 0.35 * Math.exp(-v.age * 5 / p.decay))
  const driven = Math.tanh(blend * (0.7 + p.drive)) * 0.85 + octave
  const a = 1 - Math.exp(-2 * Math.PI * p.tone / v.sr)
  s.lp = s.lp + a * (driven - s.lp)
  const env = adsr(v, 0.004, 0.12, 0.78, 0.16) * Math.exp(-v.age * 0.35 / p.decay)
  const punch = 1 + p.punch * Math.exp(-v.age * 45) * Math.sin(w * s.ph * 1.5)
  return s.lp * env * punch * v.vel * 0.55 * p.outputGain
}
