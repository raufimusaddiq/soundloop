// Plucked / struck bell built from five inharmonic sine partials.
// Character: glassy, crystalline, clangorous metallic chime with a bright strike and long ringing overtones.
// Suits: ambient, trance leads, fantasy/cinematic cues, trap bells, house organ stabs.
const params = {
  outputGain: { default: 0.692, min: 0, max: 4, unit: "x" },
  decay:  { default: 1.4,  min: 0.15, max: 6,  unit: "s" },
  bright: { default: 1.0,  min: 0.1,  max: 2.5, unit: "x" },
  inharm: { default: 0.12, min: 0,    max: 0.5, unit: "ratio" },
  strike: { default: 0.5,  min: 0,    max: 1 },
}
const state = { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.p0 = fract(s.p0 + dt)
  s.p1 = fract(s.p1 + dt * (2.756 + p.inharm))
  s.p2 = fract(s.p2 + dt * (5.404 + p.inharm * 2))
  s.p3 = fract(s.p3 + dt * (8.933 + p.inharm * 3))
  s.p4 = fract(s.p4 + dt * (13.34 + p.inharm * 4))
  const d0 = Math.exp(-v.age * 2.4 / p.decay)
  const d1 = Math.exp(-v.age * 4.5 / p.decay)
  const d2 = Math.exp(-v.age * 7.5 / p.decay)
  const d3 = Math.exp(-v.age * 11.0 / p.decay)
  const d4 = Math.exp(-v.age * 16.0 / p.decay)
  const x = Math.sin(2 * Math.PI * s.p0) * d0
    + Math.sin(2 * Math.PI * s.p1) * d1 * 0.6 * p.bright
    + Math.sin(2 * Math.PI * s.p2) * d2 * 0.35 * p.bright
    + Math.sin(2 * Math.PI * s.p3) * d3 * 0.22 * p.bright
    + Math.sin(2 * Math.PI * s.p4) * d4 * 0.14 * p.bright
  const strike = noise() * Math.exp(-v.age * 180) * p.strike * 0.4
  return (x + strike) * adsr(v, 0.0015, 0.05, 0.9, 0.5) * v.vel * 0.45 * p.outputGain
}
