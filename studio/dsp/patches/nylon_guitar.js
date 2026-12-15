// Nylon-string guitar: plucked waveguide string with pick-position comb, fingertip damping and a coupled wooden body.
// Character: warm, round nylon pluck with a woody top-plate bloom; CC11 swells, pitch bend and detune retune the string, CC64 lets notes ring.
// Suits: bossa nova, flamenco-pop, singer-songwriter, lo-fi guitar loops, film underscore.
const params = {
  outputGain: { default: 0.345, min: 0, max: 4, unit: "x" },
  brightness: { default: 0.45, min: 0, max: 1 },
  pickPosition: { default: 0.18, min: 0.05, max: 0.5 },
  sustainS: { default: 2.2, min: 0.2, max: 8, unit: "s" },
  bodyMix: { default: 0.55, min: 0, max: 1 },
  bodyHz: { default: 190, min: 80, max: 400, unit: "Hz" },
  width: { default: 0.3, min: 0, max: 1 },
}
const state = { prevL: 0, prevR: 0, hpInL: 0, hpOutL: 0, hpInR: 0, hpOutR: 0, lp: 0, pickLp: 0 }
const delays = { string: 2400, comb: 2400, haas: 64, bodyA: 5, bodyB: 5 }
function voice(v, p, s, d) {
  const hz = tune(v.freq, v.bend * 100)
  const period = v.sr / hz
  // Per-voice pick variation (deterministic by slot, so repeated plucks rotate through slots and differ):
  // slightly different pluck position, nail brightness and attack snap, so exposed repeats sound hand-played.
  const vx = ((v.voiceId * 7 + 3) % 8) / 3.5 - 1
  const vy = ((v.voiceId * 5 + 1) % 7) / 3 - 1
  // Pluck: a few milliseconds of low-passed noise; legato (hammer-on) is a soft finger tap.
  const burst = Math.exp(-v.age * 450 * (1 + 0.18 * vy)) * (v.legato > 0.5 ? 0.35 : 1)
  s.pickLp += (whiteNoise() - s.pickLp) * clamp(0.25 + 0.7 * p.brightness + 0.07 * vx, 0.05, 0.98)
  const raw = s.pickLp * burst * (0.35 + 0.65 * v.vel)
  // Pick position: subtract the burst delayed by pos * period (comb notch).
  const delayed = readDelay(d.comb, period * clamp(p.pickPosition * (1 + 0.15 * vx), 0.05, 0.5))
  writeDelay(d.comb, raw)
  const exc = raw - delayed
  // Held notes (or the sustain pedal) ring; otherwise the finger damps the string on release.
  const held = (v.gate > 0.5 || v.sustain >= 0.5) ? 1 : 0
  const decayLoss = Math.pow(0.001, 1 / (hz * p.sustainS)) // per-round-trip T60
  const fb = held > 0.5 ? decayLoss : decayLoss * 0.55
  const damp = (0.15 + 0.6 * (1 - p.brightness)) * clamp(300 / hz, 0.2, 1)
  const string = waveguide(d.string, exc, hz, fb, damp)
  // Wooden body: a top-plate and an air mode, driven slightly differently per side.
  const bodyA = coupledBody(d.bodyA, string * 0.5, p.bodyHz * 1.5, 0.12, p.bodyHz, 0.35, 9, 0.02)
  const bodyB = coupledBody(d.bodyB, string * 0.5, p.bodyHz * 1.5 * 1.04, 0.12, p.bodyHz * 1.07, 0.3, 11, 0.02)
  const gl = panL(clamp(v.pan - p.width * 0.35, -1, 1))
  const gr = panR(clamp(v.pan + p.width * 0.35, -1, 1))
  const gain = v.expr * p.outputGain * adsr(v, 0.001, 0.05, 1, 0.3) * Math.pow(261.6 / hz, 0.3)
  // Width: the right side hears the string a fraction of a millisecond later (Haas), like a second pickup.
  writeDelay(d.haas, string)
  const stringR = readDelay(d.haas, 1 + 10 * p.width)
  const l = Math.tanh((string * gl * 6 + bodyA * p.bodyMix * 1.5) * gain * 1.4) / 1.4
  const r = Math.tanh((stringR * gr * 6 + bodyB * p.bodyMix * 1.5) * gain * 1.4) / 1.4
  // DC rejection per channel.
  const ol = dcBlock(l, s.hpInL, s.hpOutL, 20, v.sr)
  const or = dcBlock(r, s.hpInR, s.hpOutR, 20, v.sr)
  s.hpInL = l; s.hpOutL = ol; s.hpInR = r; s.hpOutR = or
  return [ol, or]
}
