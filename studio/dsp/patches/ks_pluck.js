// Karplus-Strong plucked string / guitar.
// Character: bright pick attack settling into a woody, damped string; organic and slightly noisy.
// Suits: folk, indie, lo-fi boom-bap, house plucks, tropical house.
const params = {
  outputGain: { default: 4, min: 0, max: 8, unit: "x" },
  damping: { default: 0.62, min: 0.1, max: 0.98 },
  decay:   { default: 1.1,  min: 0.1, max: 4,   unit: "s" },
  pick:    { default: 0.6,  min: 0,   max: 1 },
}
const state = { prev: 0, hpX: 0, hpY: 0 }
const delays = { string: 8192 }
function voice(v, p, s, d) {
  const period = v.sr / v.freq
  const old = readDelay(d.string, period)
  // Per-period loop gain from the decay time constant: feedback amplitude falls by e^-1 per p.decay seconds.
  const loop = Math.min(0.9999, Math.exp(-period / (v.sr * p.decay)))
  // damping keeps its tone role: lower values blend toward the two-point averaging filter (darker, faster HF loss).
  const avg = 0.5 * (old + s.prev)
  const filtered = avg + (old - avg) * p.damping
  s.prev = old
  // One period of centered noise excites the delay; its envelope scales with the period so every pitch is bounded.
  const burst = Math.exp(-v.age * v.sr / period * 2) * (v.age * v.sr < period ? 1 : 0)
  const exc = whiteNoise() * burst * (0.25 + 0.75 * p.pick)
  // DC blocker inside the loop: without it the resonator accumulates DC across recirculating periods.
  const u = filtered * loop + exc
  // DC-blocker pole tracks the loop period so its phase-lead stays negligible for low notes and high sample rates.
  const y = u - s.hpX + (1 - Math.min(0.0005, 0.06 / period)) * s.hpY
  s.hpX = u
  s.hpY = y
  writeDelay(d.string, y)
  const tone = old * 0.65 + exc * 0.7
  const out = tone * adsr(v, 0.001, 0.04, 0.95, 0.35) * v.vel * 0.9 * p.outputGain
  return Math.tanh(out * 1.2) / 1.2
}
