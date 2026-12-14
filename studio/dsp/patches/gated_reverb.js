// Gated reverb-ish effect: cross-fed feedback delays through an envelope gate.
// Character: big 80s snare/room wash cut off by a hard rhythmic gate; punchy, explosive, retro-pop.
// Suits: synthwave, 80s pop, new wave, stadium rock, retro electro.
const params = {
  outputGain: { default: 1, min: 0, max: 4, unit: "x" },
  gate:     { default: 0.18, min: 0.02, max: 1.5, unit: "s" },
  feedback: { default: 0.68, min: 0.2,  max: 0.92 },
  tone:     { default: 0.35, min: 0.02, max: 1 },
  mix:      { default: 0.55, min: 0,    max: 1 },
  threshold:{ default: 0.025, min: 0.001, max: 0.3 },
}
const state = { lpL: 0, lpR: 0, gate: 0, open: 0 }
const delays = { vL: 13000, vR: 14000 }
function process(inL, inR, p, s, d, ctx) {
  const x = 0.5 * (inL + inR)
  const a = readDelay(d.vL, 1481)
  const b = readDelay(d.vR, 1789)
  s.lpL = s.lpL + p.tone * (a - s.lpL)
  s.lpR = s.lpR + p.tone * (b - s.lpR)
  writeDelay(d.vL, x * 0.5 + s.lpR * p.feedback)
  writeDelay(d.vR, x * 0.5 + s.lpL * p.feedback)
  const level = Math.abs(inL) + Math.abs(inR) + Math.abs(ctx.sidechainL) * 0.5
  if (level > p.threshold) {
    s.gate = p.gate * ctx.sr
  } else if (s.gate > 0) {
    s.gate = s.gate - 1
  }
  const target = s.gate > 0 ? 1 : 0
  s.open = s.open + 0.02 * (target - s.open)
  const wetL = s.lpL * s.open
  const wetR = s.lpR * s.open
  return [(inL * (1 - p.mix) + wetL * p.mix) * p.outputGain, (inR * (1 - p.mix) + wetR * p.mix) * p.outputGain]
}
