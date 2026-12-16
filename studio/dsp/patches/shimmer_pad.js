// Granular-ish shimmer pad: octave-up sine/triangle partials through an LFO-modulated delay cloud.
// Character: airy, glassy, slowly sparkling bed of accumulating octaves with a soft grainy halo.
// Suits: ambient, cinematic, dream pop, downtempo, new age, post-rock.
const params = {
  outputGain: { default: 0.335, min: 0, max: 4, unit: "x" },
  shimmer:  { default: 0.55, min: 0,   max: 1 },
  cloud:    { default: 0.45, min: 0,   max: 1 },
  sizeMs:   { default: 210,  min: 20,  max: 620, unit: "ms" },
  feedback: { default: 0.52, min: 0.1, max: 0.82 },
  cutoff:   { default: 2400, min: 300, max: 9000, unit: "Hz" },
  attack:   { default: 0.9,  min: 0.05,max: 4, unit: "s" },
  release:  { default: 2.6,  min: 0.2, max: 8, unit: "s" },
}
const state = { p1: 0, p2: 0, p3: 0, lp1: 0, lp2: 0 }
const delays = { cloud: 32000 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  const drift = 1 + 0.003 * Math.sin(v.age * 0.7)
  s.p1 = fract(s.p1 + dt * drift)
  s.p2 = fract(s.p2 + dt * 2 * drift)
  s.p3 = fract(s.p3 + dt * 4 * drift)
  const base = Math.sin(2 * Math.PI * s.p1) * 0.6 + tri(s.p2, dt * 2) * 0.22 * p.shimmer
  const sparkle = Math.sin(2 * Math.PI * s.p3 + Math.sin(v.age * 1.3)) * 0.22 * p.shimmer
  // Slow, incommensurate LFOs (~0.4-1.1 Hz) wobble the delay time: lush chorus motion. Per-sample noise here
  // scrambled the delay time into broadband hiss that the feedback path then recirculated.
  const gran = (0.5 * Math.sin(v.age * 4.3) + 0.3 * Math.sin(v.age * 6.9 + 1.7) + 0.2 * Math.sin(v.age * 2.7 + 3.1)) * p.cloud * 0.005
  const delaySamples = p.sizeMs * 0.001 * v.sr * (0.55 + 0.45 * (0.5 + 0.5 * Math.sin(v.age * 0.43) + gran * 6))
  const old = readDelay(d.cloud, delaySamples)
  writeDelay(d.cloud, base + sparkle + old * p.feedback)
  const wet = old * 0.55 + base * 0.55 + sparkle
  const a = 1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)
  s.lp1 = s.lp1 + a * (wet - s.lp1)
  s.lp2 = s.lp2 + a * (s.lp1 - s.lp2)
  return s.lp2 * adsr(v, p.attack, 0.8, 0.85, p.release) * v.vel * 0.96 * p.outputGain
}
