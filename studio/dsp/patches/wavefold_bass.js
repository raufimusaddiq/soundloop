// Wavefolded bass: saw + sub sine driven into a triangle wavefolder and lowpassed.
// Character: rubbery, acid-like, growling mid-bass with rich odd harmonics that bloom with drive.
// Suits: dubstep, bass house, neurofunk, acid techno.
const params = {
  outputGain: { default: 0.832, min: 0, max: 4, unit: "x" },
  drive:  { default: 1.4,  min: 0,   max: 5,    unit: "x" },
  cutoff: { default: 850,  min: 80,  max: 6000, unit: "Hz" },
  fold:   { default: 1.1,  min: 0.2, max: 4,    unit: "x" },
  decay:  { default: 1.2,  min: 0.2, max: 4,    unit: "s" },
}
const state = { phase: 0, sub: 0, lp: 0 }
function fold(x) {
  return 1 - Math.abs(fract((x + 1) * 0.25) * 4 - 2)
}
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  s.sub = fract(s.sub + dt * 0.5)
  const raw = saw(s.phase, dt) * 0.75 + 0.55 * Math.sin(2 * Math.PI * s.sub) + 0.3
  const folded = fold(raw * (0.6 + p.drive * p.fold))
  const a = 1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)
  s.lp = s.lp + a * (folded - s.lp)
  return Math.tanh(s.lp * 1.5) * adsr(v, 0.003, 0.15, 0.8, 0.2) * Math.exp(-v.age * 0.25 / p.decay) * v.vel * 0.85 * p.outputGain
}
