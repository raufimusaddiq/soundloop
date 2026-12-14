// Metallic hi-hat: six inharmonic square partials through a resonant bandpass.
// Character: tight, bright, ringing metal cluster with a short decay; "tss"/"chk" with a robotic shimmer.
// Suits: techno, electro, trap hi-hat rolls, DnB, industrial.
const params = {
  outputGain: { default: 1.445, min: 0, max: 4, unit: "x" },
  decay:    { default: 0.055, min: 0.01, max: 0.4, unit: "s" },
  cutoff:   { default: 7200,  min: 1500, max: 14000, unit: "Hz" },
  metal:    { default: 0.65,  min: 0,    max: 1 },
  q:        { default: 1.6,   min: 0.3,  max: 6 },
}
const state = { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0, p5: 0, lp: 0, bp: 0 }
function voice(v, p, s, d) {
  const base = v.freq * 7.0 / v.sr
  s.p0 = fract(s.p0 + base * 1.0)
  s.p1 = fract(s.p1 + base * 1.342)
  s.p2 = fract(s.p2 + base * 1.771)
  s.p3 = fract(s.p3 + base * 2.173)
  s.p4 = fract(s.p4 + base * 2.619)
  s.p5 = fract(s.p5 + base * 3.091)
  const x = square(s.p0, base) + square(s.p1, base * 1.342) + square(s.p2, base * 1.771)
    + square(s.p3, base * 2.173) + square(s.p4, base * 2.619) + square(s.p5, base * 3.091)
  const noiseMix = noise() * (1 - p.metal) * 0.8
  const input = (x * 0.16 + noiseMix)
  const f = 2 * Math.sin(Math.PI * Math.min(p.cutoff, v.sr * 0.45) / v.sr)
  const q = 1 / p.q
  s.lp = s.lp + f * s.bp
  const hp = input - s.lp - q * s.bp
  s.bp = s.bp + f * hp
  return (s.bp + s.lp * 0.35) * Math.exp(-v.age / p.decay) * adsr(v, 0.0005, 0.02, 0.7, 0.08) * v.vel * 0.55 * p.outputGain
}
