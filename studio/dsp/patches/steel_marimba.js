// Modal mallet: blends wooden marimba bars into ringing steel pan / handpan partials with a soft mallet strike.
// Character: woody, rounded mallet tone; turning material toward 1 adds shimmering inharmonic steel overtones.
// Suits: afrobeats, tropical house, ambient bells, pop hooks, jazz-funk comping, lo-fi melodies.
const params = {
  outputGain: { default: 0.75, min: 0, max: 4, unit: "x" },
  material: { default: 0.35, min: 0,    max: 1 },
  decay:    { default: 0.9,  min: 0.1,  max: 4, unit: "s" },
  bright:   { default: 1.0,  min: 0.2,  max: 2.5, unit: "x" },
  strike:   { default: 0.4,  min: 0,    max: 1 },
  detune:   { default: 0.5,  min: 0,    max: 3, unit: "ratio" },
}
const state = { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  const m = p.material
  const r1 = 3.2 + 0.75 * m + p.detune * 0.02
  const r2 = 8.0 + 1.5 * m
  const r3 = 2.0 + 1.01 * m
  const r4 = 4.2 + m * 1.1
  s.p0 = fract(s.p0 + dt)
  s.p1 = fract(s.p1 + dt * r1)
  s.p2 = fract(s.p2 + dt * r2)
  s.p3 = fract(s.p3 + dt * r3)
  s.p4 = fract(s.p4 + dt * r4)
  const d0 = Math.exp(-v.age * (2.8 - 0.7 * m) / p.decay)
  const d1 = Math.exp(-v.age * (9.0 - 2.5 * m) / p.decay)
  const d2 = Math.exp(-v.age * 16 / p.decay)
  const d3 = Math.exp(-v.age * (5.0 + 1.5 * m) / p.decay)
  const d4 = Math.exp(-v.age * 11 / p.decay)
  const x = Math.sin(2 * Math.PI * s.p0) * d0
    + Math.sin(2 * Math.PI * s.p1) * d1 * (0.18 + 0.42 * m) * p.bright
    + Math.sin(2 * Math.PI * s.p2) * d2 * 0.14 * p.bright
    + Math.sin(2 * Math.PI * s.p3) * d3 * (0.1 + 0.35 * m) * p.bright
    + Math.sin(2 * Math.PI * s.p4) * d4 * 0.12 * m * p.bright
  const knock = noise() * Math.exp(-v.age * 140) * p.strike * 0.5
  return Math.tanh((x + knock) * 1.1) * adsr(v, 0.0015, 0.04, 0.86, 0.45) * v.vel * 0.67 * p.outputGain
}
