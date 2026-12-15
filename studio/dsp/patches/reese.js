// Reese bass: two detuned saws, a square sub and a moving short comb.
// Character: wide, growling, grainy low end with a slow beat/drift; dark and aggressive.
// Suits: drum & bass, jungle, dubstep, dark techno, sci-fi soundtracks.
const params = {
  outputGain: { default: 0.221, min: 0, max: 4, unit: "x" },
  detune: { default: 0.014, min: 0,    max: 0.06, unit: "ratio" },
  cutoff: { default: 360,   min: 40,   max: 4000, unit: "Hz" },
  drive:  { default: 1.4,   min: 0,    max: 4,    unit: "x" },
  comb:   { default: 26,    min: 4,    max: 220,  unit: "samples" },
}
const state = { p1: 0, p2: 0, sub: 0, lp1: 0, lp2: 0 }
const delays = { comb: 1024 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.p1 = fract(s.p1 + dt * (1 - p.detune))
  s.p2 = fract(s.p2 + dt * (1 + p.detune))
  s.sub = fract(s.sub + dt * 0.5)
  const raw = saw(s.p1, dt * (1 - p.detune)) + saw(s.p2, dt * (1 + p.detune)) + 0.65 * square(s.sub, dt * 0.5)
  const drift = 1 + 0.18 * Math.sin(v.age * 1.1)
  writeDelay(d.comb, raw)
  const comb = readDelay(d.comb, p.comb * drift)
  const mix = raw * 0.45 + comb * 0.4
  const a = 1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)
  s.lp1 = s.lp1 + a * (mix - s.lp1)
  s.lp2 = s.lp2 + a * (s.lp1 - s.lp2)
  return Math.tanh(s.lp2 * p.drive) * adsr(v, 0.004, 0.2, 0.85, 0.18) * v.vel * p.outputGain
}
