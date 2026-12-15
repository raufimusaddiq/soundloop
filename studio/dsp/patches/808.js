// 808 bass / kick voice with pitch envelope and soft clipping.
// Character: deep long sine sub with a fast pitch drop and warm tape-ish saturation; boomy, round, monophonic-ish.
// Suits: trap, hip-hop, modern R&B, drill, electro.
const params = {
  outputGain: { default: 0.186, min: 0, max: 4, unit: "x" },
  pitchDecay: { default: 0.045, min: 0.005, max: 0.4, unit: "s" },
  pitchDrop:  { default: 1.8,   min: 0,     max: 6,   unit: "oct" },
  decay:      { default: 0.5,   min: 0.05,  max: 3,   unit: "s" },
  drive:      { default: 2.2,   min: 0,     max: 8,   unit: "x" },
}
const state = { phase: 0 }
function voice(v, p, s, d) {
  const bend = 1 + p.pitchDrop * Math.exp(-v.age / p.pitchDecay)
  s.phase = fract(s.phase + v.freq * bend / v.sr)
  const env = Math.exp(-v.age / p.decay) * adsr(v, 0.0008, 0.03, 1, 0.12)
  const body = Math.sin(2 * Math.PI * s.phase) + 0.22 * Math.sin(4 * Math.PI * s.phase)
  return Math.tanh(body * env * (1 + p.drive * 2)) * 0.9 * v.vel * p.outputGain
}
