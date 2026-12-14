// Granular-ish ambient texture: sine/triangle bed smeared through a noise-modulated delay.
// Character: floating, cloudy, tape-like shimmer with shifting micro-pitches and long breathing swells.
// Suits: ambient, downtempo, film score, IDM, dub techno.
const params = {
  outputGain: { default: 2.291, min: 0, max: 4, unit: "x" },
  size:  { default: 0.55, min: 0,   max: 1,    unit: "" },
  drift: { default: 0.4,  min: 0,   max: 1,    unit: "" },
  tone:  { default: 1400, min: 200, max: 6000, unit: "Hz" },
  mix:   { default: 0.62, min: 0,   max: 1,    unit: "" },
}
const state = { p1: 0, p2: 0, p3: 0, lp: 0 }
const delays = { grain: 12000 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.p1 = fract(s.p1 + dt)
  s.p2 = fract(s.p2 + dt * 1.5)
  s.p3 = fract(s.p3 + dt * 0.5)
  const src = Math.sin(2 * Math.PI * s.p1) * 0.5 + tri(s.p2, dt * 1.5) * 0.3 + Math.sin(2 * Math.PI * s.p3) * 0.25
  const wobble = Math.sin(v.age * 0.8) * 0.5 + 0.5
  const grainNoise = noise() * p.drift * 0.12
  const delaySamples = 400 + p.size * 7800 * (0.35 + 0.5 * wobble + grainNoise)
  const previous = readDelay(d.grain, delaySamples)
  const feedback = 0.35 + 0.25 * Math.sin(v.age * 0.31)
  writeDelay(d.grain, src * 0.55 + previous * feedback)
  const wet = previous * p.mix + src * (1 - p.mix)
  const a = 1 - Math.exp(-2 * Math.PI * p.tone / v.sr)
  s.lp = s.lp + a * (wet - s.lp)
  return s.lp * adsr(v, 0.28, 0.5, 0.8, 1.3) * v.vel * 0.6 * p.outputGain
}
