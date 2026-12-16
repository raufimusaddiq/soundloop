// Karplus-Strong plucked string / guitar.
// Character: bright pick attack settling into a woody, damped string; organic and slightly noisy.
// Suits: folk, indie, lo-fi boom-bap, house plucks, tropical house.
const params = {
  outputGain: { default: 2.378, min: 0, max: 4, unit: "x" },
  damping: { default: 0.62, min: 0.1, max: 0.98 },
  decay:   { default: 1.1,  min: 0.1, max: 4,   unit: "s" },
  pick:    { default: 0.6,  min: 0,   max: 1 },
}
const state = { prev: 0 }
const delays = { string: 8192 }
function voice(v, p, s, d) {
  const period = v.sr / v.freq
  const old = readDelay(d.string, period)
  const filtered = 0.5 * (old + s.prev)
  s.prev = old
  const exc = noise() * Math.exp(-v.age * 160) * (0.25 + 0.75 * p.pick)
  writeDelay(d.string, filtered * p.damping + exc)
  const tone = old * 0.65 + exc * 0.7
  return tone * Math.exp(-v.age / p.decay) * adsr(v, 0.001, 0.04, 0.95, 0.35) * v.vel * 0.9 * p.outputGain
}
