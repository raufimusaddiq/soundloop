// Rhodes-like tine keys: sine FM body plus inharmonic bell partial and mono amplitude tremolo.
// Character: round, glassy, bell-bright tine attack over a warm decaying body with gentle mono amplitude tremolo.
// Suits: lo-fi hip-hop, neo-soul, jazz fusion, city pop, house keys, pop ballads.
const params = {
  outputGain: { default: 0.911, min: 0, max: 4, unit: "x" },
  index:    { default: 2.4,  min: 0,    max: 9, unit: "x" },
  decay:    { default: 1.9,  min: 0.2,  max: 6, unit: "s" },
  bell:     { default: 0.5,  min: 0,    max: 1 },
  bark:     { default: 0.45, min: 0,    max: 1 },
  tremRate: { default: 4.8,  min: 0.5,  max: 9, unit: "Hz" },
  tremDepth:{ default: 0.3,  min: 0,    max: 0.8 },
  bright:   { default: 1.0,  min: 0.2,  max: 2.5, unit: "x" },
}
const state = { car: 0, mod: 0, bell: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.car = fract(s.car + dt)
  s.mod = fract(s.mod + dt)
  s.bell = fract(s.bell + dt * 7.02)
  const bodyEnv = Math.exp(-v.age * 2.2 / p.decay)
  const barkEnv = Math.exp(-v.age * 26)
  const idx = p.index * p.bright * (0.2 + 0.8 * v.vel) * (0.35 + 0.65 * bodyEnv)
  const car = Math.sin(2 * Math.PI * s.car + idx * Math.sin(2 * Math.PI * s.mod))
  const bellTone = Math.sin(2 * Math.PI * s.bell) * p.bell * barkEnv * 0.8
  const bark = Math.sin(2 * Math.PI * s.car * 2 + idx * 2 * Math.sin(2 * Math.PI * s.mod)) * p.bark * barkEnv * 0.3
  const trem = 1 - p.tremDepth * (0.5 + 0.5 * Math.sin(2 * Math.PI * p.tremRate * v.age))
  const env = adsr(v, 0.003, 0.12, 0.88, 0.3)
  return Math.tanh((car * 0.65 + bellTone + bark) * 1.25) * env * bodyEnv * trem * v.vel * 0.92 * p.outputGain
}
