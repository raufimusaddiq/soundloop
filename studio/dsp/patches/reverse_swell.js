// Reverse-swell FX: harmonic choir-ish swell that grows exponentially, opens its filter, then cuts on release.
// Character: sucked-in, reversed-tape-like bloom of warm overtones and air that lands right before a downbeat.
// Suits: ambient, synthwave, pop ballads, DnB breakdowns, house builds, cinematic transitions.
const params = {
  outputGain: { default: 0.231, min: 0, max: 4, unit: "x" },
  swell:  { default: 1.2,  min: 0.1, max: 6, unit: "s" },
  tone:   { default: 1200, min: 200, max: 7000, unit: "Hz" },
  air:    { default: 0.4,  min: 0,   max: 1 },
  octave: { default: 0.45, min: 0,   max: 1 },
  cut:    { default: 0.05, min: 0.005, max: 0.3, unit: "s" },
}
const state = { p1: 0, p2: 0, p3: 0, lp1: 0, lp2: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  const lift = Math.pow(clamp(v.age / p.swell, 0, 1), 1.8)
  const bend = 1 + 0.02 * (1 - lift)
  s.p1 = fract(s.p1 + dt * bend)
  s.p2 = fract(s.p2 + dt * 2 * bend)
  s.p3 = fract(s.p3 + dt * 3 * bend)
  const w = 2 * Math.PI
  const core = Math.sin(w * s.p1) * 0.55 + tri(s.p1, dt) * 0.25 + saw(s.p2, dt * 2) * 0.22 * p.octave
  const shimmer = Math.sin(w * s.p3) * 0.16 * p.octave + noise() * p.air * 0.12 * lift
  const raw = core + shimmer
  const cutoff = p.tone * (0.12 + 0.88 * lift)
  const a = 1 - Math.exp(-2 * Math.PI * Math.min(cutoff, v.sr * 0.45) / v.sr)
  s.lp1 = s.lp1 + a * (raw - s.lp1)
  s.lp2 = s.lp2 + a * (s.lp1 - s.lp2)
  const env = adsr(v, p.swell, 0.01, 1, p.cut) * (0.15 + 0.85 * lift)
  return Math.tanh(s.lp2 * 1.3) * env * v.vel * 0.86 * p.outputGain
}
