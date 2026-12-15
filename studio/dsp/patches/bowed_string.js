// Bowed string: stick-slip bow friction on a two-segment waveguide string (bow-to-nut, bow-to-bridge) with a coupled body and delayed vibrato.
// Character: rosin-edged, singing sustained strings; CC11 (v.expr) opens the bow, CC1 deepens vibrato, bend and detune retune the string.
// Suits: cinematic strings, chamber music, folk fiddle, ambient drones, trailer swells.
const params = {
  outputGain: { default: 0.15, min: 0, max: 4, unit: "x" },
  pressure: { default: 0.5, min: 0.05, max: 1 },
  grip: { default: 3, min: 0.5, max: 12, unit: "x" },
  brightness: { default: 0.5, min: 0, max: 1 },
  bowPosition: { default: 0.14, min: 0.05, max: 0.5 },
  attackS: { default: 0.09, min: 0.005, max: 0.6, unit: "s" },
  releaseS: { default: 0.3, min: 0.02, max: 2, unit: "s" },
  vibratoCents: { default: 18, min: 0, max: 100, unit: "cents" },
  vibratoHz: { default: 5.4, min: 2, max: 9, unit: "Hz" },
  vibratoDelayS: { default: 0.35, min: 0, max: 2, unit: "s" },
  bodyMix: { default: 0.5, min: 0, max: 1 },
  width: { default: 0.5, min: 0, max: 1 },
}
const state = { lp: 0, hpIn: 0, hpOut: 0, hpInR: 0, hpOutR: 0 }
const delays = { neck: 2400, bridge: 2400, bodyA: 5, bodyB: 5, haas: 64 }
function voice(v, p, s, d) {
  // Delayed, gradually deepening vibrato; the mod wheel (CC1) adds depth on top.
  const rise = clamp((v.age - p.vibratoDelayS) / 0.6, 0, 1)
  const vib = Math.sin(2 * Math.PI * p.vibratoHz * Math.max(0, v.age - p.vibratoDelayS))
  const hz = tune(v.freq, v.bend * 100 + vib * (p.vibratoCents * rise + v.mod * 45))
  // Loop length: bridge + nut segments, less the reflection filter delay (fitted: it shrinks with pitch).
  const period = v.sr / hz - (0.3 + 0.9 * Math.sqrt(261.6 / hz))
  const nb = Math.max(2, period * p.bowPosition)
  const nn = Math.max(2, period - nb)
  const bridgeOut = readDelay(d.bridge, nb)
  const neckOut = readDelay(d.neck, nn)
  // Bridge reflection: inverting low-pass (brightness opens it); nut reflection: inverting, slightly lossy.
  s.lp += (bridgeOut - s.lp) * (0.3 + 0.6 * p.brightness)
  const bridgeRef = -s.lp * 0.998
  const nutRef = -neckOut * 0.998
  // Bow: gesture envelope x velocity x expression; friction cannot inject more than the velocity difference.
  const gesture = expAdsr(v, p.attackS, 0.1, 0.9, p.releaseS)
  const bowSpeed = 0.25 * gesture * (0.3 + 0.7 * v.vel) * (0.35 + 0.65 * v.expr)
  const dv = bowSpeed - (bridgeRef + nutRef)
  const pressure = clamp(p.pressure * (0.8 + 0.4 * v.expr) + v.pressure * 0.3, 0.05, 1)
  const fr = bowForce(dv, pressure, p.grip * 8)
  const lim = Math.abs(dv)
  const inject = clamp(fr, -lim, lim)
  writeDelay(d.neck, bridgeRef + inject)
  writeDelay(d.bridge, nutRef + inject)
  const string = bridgeOut * 2
  // Body: two weakly coupled wood modes, slightly different per side.
  const bodyA = coupledBody(d.bodyA, string * 0.015, hz * 2, 0.25, 280, 0.4, 7, 0.03)
  const bodyB = coupledBody(d.bodyB, string * 0.015, hz * 2.02, 0.25, 300, 0.35, 8, 0.03)
  writeDelay(d.haas, string)
  const stringR = readDelay(d.haas, 1 + 8 * p.width)
  const gl = panL(clamp(v.pan - 0.1 * p.width, -1, 1))
  const gr = panR(clamp(v.pan + 0.1 * p.width, -1, 1))
  const gain = p.outputGain * (0.4 + 0.6 * v.expr)
  const l = Math.tanh((string * gl + bodyA * p.bodyMix) * gain * 1.2) / 1.2
  const r = Math.tanh((stringR * gr + bodyB * p.bodyMix) * gain * 1.2) / 1.2
  const ol = dcBlock(l, s.hpIn, s.hpOut, 20, v.sr)
  const or = dcBlock(r, s.hpInR, s.hpOutR, 20, v.sr)
  s.hpIn = l; s.hpOut = ol; s.hpInR = r; s.hpOutR = or
  return [ol, or]
}
