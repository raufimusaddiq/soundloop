// Supersaw / unison pad with chorus-like detune drift.
// Character: lush, dense mono wall of slowly shimmering saws with soft attack and long release; airy and emotional.
// Suits: trance, synthwave, cinematic pads, progressive house, ambient.
const params = {
  outputGain: { default: 0.722, min: 0, max: 4, unit: "x" },
  detune:  { default: 0.016, min: 0,   max: 0.05, unit: "ratio" },
  cutoff:  { default: 2200,  min: 100, max: 9000, unit: "Hz" },
  attack:  { default: 0.25,  min: 0,   max: 2,    unit: "s" },
  release: { default: 1.0,   min: 0.05,max: 4,    unit: "s" },
  drift:   { default: 0.004, min: 0,   max: 0.02, unit: "ratio" },
}
const state = { a: 0, b: 0, c: 0, d: 0, e: 0, lp1: 0 }
function voice(v, p, s, d) {
  const base = v.freq / v.sr
  const lfo = Math.sin(v.age * 1.7) * p.drift
  const d0 = base * (1 - 2.0 * p.detune + lfo)
  const d1 = base * (1 - p.detune - lfo)
  const d2 = base
  const d3 = base * (1 + p.detune + lfo * 0.5)
  const d4 = base * (1 + 2.0 * p.detune - lfo * 0.5)
  s.a = fract(s.a + d0)
  s.b = fract(s.b + d1)
  s.c = fract(s.c + d2)
  s.d = fract(s.d + d3)
  s.e = fract(s.e + d4)
  const x = saw(s.a, d0) + saw(s.b, d1) + saw(s.c, d2) + saw(s.d, d3) + saw(s.e, d4)
  const a = 1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)
  s.lp1 = s.lp1 + a * (x * 0.24 - s.lp1)
  return s.lp1 * adsr(v, p.attack, 0.6, 0.8, p.release) * v.vel * 0.55 * p.outputGain
}
