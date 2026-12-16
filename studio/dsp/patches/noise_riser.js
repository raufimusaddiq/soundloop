// Noise riser / sweep FX: resonant noise bandpass climbing exponentially into a pitched air swell.
// Character: tense white-noise cyclone sweeping upward with whistling resonance and a sharp cut at the peak.
// Suits: techno, house, trance, DnB, pop builds, trap drops, transitions before every drop.
const params = {
  outputGain: { default: 0.295, min: 0, max: 4, unit: "x" },
  rise:    { default: 1.6,  min: 0.15, max: 6, unit: "s" },
  startHz: { default: 240,  min: 60,   max: 2000, unit: "Hz" },
  endHz:   { default: 4200, min: 500,  max: 12000, unit: "Hz" },
  q:       { default: 4.5,  min: 0.7,  max: 14, unit: "x" },
  air:     { default: 0.35, min: 0,    max: 1 },
  tail:    { default: 0.04, min: 0.005,max: 0.2, unit: "s" },
}
const state = { lp: 0, bp: 0, ph: 0 }
function voice(v, p, s, d) {
  const pos = clamp(v.age / p.rise, 0, 1.25)
  const cutoff = p.startHz * Math.pow(p.endHz / p.startHz, Math.min(pos, 1))
  const f = 2 * Math.sin(Math.PI * Math.min(cutoff, v.sr * 0.45) / v.sr)
  const noiseIn = noise() * (0.55 + 0.45 * pos) + Math.sin(2 * Math.PI * s.ph) * p.air * 0.15
  const dt = v.freq / v.sr
  s.ph = fract(s.ph + dt * (1 + pos * 1.5))
  const hp = noiseIn - s.lp - s.bp / p.q
  s.bp = s.bp + f * hp
  s.lp = s.lp + f * s.bp
  const swell = Math.pow(clamp(v.age / p.rise, 0, 1), 2.4)
  const after = Math.exp(-Math.max(v.age - p.rise, 0) * 9)
  const env = swell * after * adsr(v, 0.01, p.rise, 1, p.tail)
  return Math.tanh((s.bp * 1.4 + noiseIn * 0.1) * 2.4) * env * v.vel * 0.64 * p.outputGain
}
