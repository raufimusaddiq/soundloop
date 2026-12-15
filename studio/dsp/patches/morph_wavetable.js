// Hybrid wavetable synth: two detuned readTable2D oscillators (one per channel) sweep the built-in analog_morph bank, sine to triangle to saw to square, through a ladder low-pass.
// Character: evolving, glassy-to-buzzy analog wavetable lead/pad; CC11 (v.expr) and CC1 (v.mod) push the morph, CC74 (v.bright) opens the filter, a slow LFO and the envelope keep it moving.
// Suits: synthwave leads, ambient pads, modern pop keys, future bass stabs, cinematic arps.
const params = {
  outputGain: { default: 0.262, min: 0, max: 4, unit: "x" },
  morph: { default: 0.3, min: 0, max: 1 },
  envDepth: { default: 0.35, min: 0, max: 1 },
  lfoRate: { default: 0.35, min: 0, max: 8, unit: "Hz" },
  lfoDepth: { default: 0.15, min: 0, max: 0.5 },
  detune: { default: 0.003, min: 0, max: 0.02, unit: "ratio" },
  cutoff: { default: 2600, min: 80, max: 12000, unit: "Hz" },
  res: { default: 0.2, min: 0, max: 0.9 },
  drive: { default: 1.2, min: 0.2, max: 4, unit: "x" },
  attack: { default: 0.03, min: 0.003, max: 4, unit: "s" },
  release: { default: 0.5, min: 0.02, max: 8, unit: "s" },
}
const tables = { wt: "builtin:analog_morph" }
const state = { phL: 0, phR: 0.37 }
const delays = { fl: 8, fr: 8 }
function voice(v, p, s, d, t) {
  const dt = v.freq * Math.pow(2, v.bend / 12) / v.sr
  s.phL = fract(s.phL + dt * (1 - p.detune))
  s.phR = fract(s.phR + dt * (1 + p.detune))
  const env = expAdsr(v, p.attack, 0.5, 0.7, p.release)
  const lfo = Math.sin(2 * Math.PI * p.lfoRate * v.age)
  const m = clamp(p.morph + p.lfoDepth * lfo + p.envDepth * env * v.vel + 0.4 * v.mod - 0.2 * (1 - v.expr), 0, 1)
  const hz = clamp(p.cutoff * (0.4 + 1.2 * v.bright) * (0.5 + 0.5 * env), 40, 12000)
  const l = ladder(d.fl, readTable2D(t.wt, m, s.phL), hz, p.res, p.drive)
  const r = ladder(d.fr, readTable2D(t.wt, clamp(m + 0.05, 0, 1), s.phR), hz, p.res, p.drive)
  const g = env * (0.3 + 0.7 * v.vel) * (0.3 + 0.7 * v.expr) * p.outputGain
  return [l * g, r * g]
}
