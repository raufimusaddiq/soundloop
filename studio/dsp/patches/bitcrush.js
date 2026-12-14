// Bitcrush / sample-rate reducer effect.
// Character: crunchy, aliased, retro 8-bit grit with quantized stair-step levels; aggressive digital lo-fi.
// Suits: hyperpop, glitch, lofi, electro, breakcore, industrial.
const params = {
  outputGain: { default: 1, min: 0, max: 4, unit: "x" },
  bits:       { default: 6, min: 1, max: 16, unit: "bits" },
  downsample: { default: 5, min: 1, max: 40, unit: "x" },
  mix:        { default: 1, min: 0, max: 1 },
}
const state = { count: 0, holdL: 0, holdR: 0, gain: 1 }
function process(inL, inR, p, s, d, ctx) {
  s.count = s.count + 1
  if (s.count >= p.downsample) {
    s.count = 0
    s.gain = Math.pow(2, Math.max(1, p.bits) - 1)
    s.holdL = Math.round(inL * s.gain) / s.gain
    s.holdR = Math.round(inR * s.gain) / s.gain
  }
  return [(inL * (1 - p.mix) + s.holdL * p.mix) * p.outputGain, (inR * (1 - p.mix) + s.holdR * p.mix) * p.outputGain]
}
