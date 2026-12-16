// Multi-burst noise clap with bandpass and a short room tail.
// Character: three quick noisy slaps followed by a diffuse hand-clap tail; bright, snappy, slightly trashy.
// Suits: house, techno, breakbeat, garage, lo-fi.
const params = {
  outputGain: { default: 3.106, min: 0, max: 4, unit: "x" },
  cutoff: { default: 1300, min: 300, max: 5000, unit: "Hz" },
  decay:  { default: 0.16, min: 0.03, max: 0.8, unit: "s" },
  spread: { default: 0.011, min: 0.004, max: 0.03, unit: "s" },
  q:      { default: 2.2, min: 0.4, max: 8 },
}
const state = { lp: 0, bp: 0 }
function voice(v, p, s, d) {
  const age = v.age
  const b1 = Math.exp(-age * 220) * (age < 0.045 ? 1 : 0)
  const b2 = age >= p.spread ? Math.exp(-(age - p.spread) * 200) * (age < p.spread + 0.045 ? 0.85 : 0) : 0
  const b3 = age >= 2 * p.spread ? Math.exp(-(age - 2 * p.spread) * 170) * (age < 2 * p.spread + 0.05 ? 0.7 : 0) : 0
  const tail = age >= 2 * p.spread ? Math.exp(-(age - 2 * p.spread) / p.decay) * 0.75 : 0
  const env = Math.max(Math.max(b1, b2), Math.max(b3, tail))
  const input = noise() * env
  const f = 2 * Math.sin(Math.PI * Math.min(p.cutoff, v.sr * 0.45) / v.sr)
  const q = 1 / p.q
  s.lp = s.lp + f * s.bp
  const hp = input - s.lp - q * s.bp
  s.bp = s.bp + f * hp
  return (s.bp + input * 0.15) * adsr(v, 0.0005, 0.02, 0.9, 0.12) * v.vel * 0.8 * p.outputGain
}
