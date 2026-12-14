// FM electric piano (2-op, velocity-dependent modulation index).
// Character: warm, slightly glassy Rhodes-style keys with a short bright "tine" bark on hard hits.
// Suits: lo-fi hip-hop, neo-soul, jazz chords, ambient keys, bedroom pop.
const params = {
  outputGain: { default: 1.109, min: 0, max: 4, unit: "x" },
  index:  { default: 3.2,  min: 0,    max: 12, unit: "x" },
  decay:  { default: 1.8,  min: 0.1,  max: 8,  unit: "s" },
  tine:   { default: 0.35, min: 0,    max: 1 },
  bright: { default: 0.8,  min: 0,    max: 2,  unit: "x" },
}
const state = { phase: 0, carrier: 0, tine: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  s.carrier = fract(s.carrier + dt * 0.5)
  s.tine = fract(s.tine + dt * 14.0)
  const decayEnv = Math.exp(-v.age * (2.5 / p.decay))
  const env = decayEnv * adsr(v, 0.002, 0.08, 0.85, 0.25)
  const idx = p.index * p.bright * (0.25 + 0.75 * v.vel) * decayEnv
  const mod = Math.sin(2 * Math.PI * s.phase + idx * Math.sin(2 * Math.PI * s.carrier * 2.0))
  const tine = saw(s.tine, dt * 14.0) * decayEnv * decayEnv * decayEnv * p.tine
  const wet = (mod + tine) * 1.3
  const soft = (wet / (1 + Math.abs(wet))) * 1.25
  return soft * env * v.vel * 0.75 * p.outputGain
}
