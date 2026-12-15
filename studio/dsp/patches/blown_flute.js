// Blown flute: breath noise exciting a jet nonlinearity coupled to a waveguide bore, with delayed vibrato and breath expression.
// Character: airy, breathy wooden flute; CC11 (v.expr) is breath pressure, pressure and brightness shape noise and tone, CC1 deepens vibrato.
// Suits: world and folk leads, ambient pads, film melody, lo-fi wind layers.
const params = {
  outputGain: { default: 1, min: 0, max: 4, unit: "x" },
  breath: { default: 0.55, min: 0.1, max: 1 },
  noise: { default: 0.18, min: 0, max: 1 },
  pinkMix: { default: 0.6, min: 0, max: 1 },
  opening: { default: 0.9, min: 0.1, max: 1 },
  stiffness: { default: 1.4, min: 0.2, max: 4 },
  brightness: { default: 0.5, min: 0, max: 1 },
  attackS: { default: 0.06, min: 0.005, max: 0.5, unit: "s" },
  releaseS: { default: 0.18, min: 0.02, max: 2, unit: "s" },
  vibratoCents: { default: 22, min: 0, max: 100, unit: "cents" },
  vibratoHz: { default: 5.2, min: 2, max: 9, unit: "Hz" },
  vibratoDelayS: { default: 0.45, min: 0, max: 2, unit: "s" },
  jetGain: { default: 0.8, min: 0, max: 4 },
  toneGain: { default: 0.26, min: 0, max: 8, unit: "x" },
  width: { default: 0.4, min: 0, max: 1 },
}
const state = { ph: 0, back: 0, lp: 0, hpIn: 0, hpOut: 0, hpInR: 0, hpOutR: 0, air: 0 }
const delays = { bore: 2400, haas: 64 }
function voice(v, p, s, d) {
  const rise = clamp((v.age - p.vibratoDelayS) / 0.5, 0, 1)
  // Slow, never-repeating-looking contour (two incommensurate sines, phase set by voice slot): the breath
  // wanders in level and pitch, and vibrato depth swells and relaxes, so long tones are not static.
  const slot = (v.voiceId * 0.3819) % 1
  const wa = Math.sin(2 * Math.PI * (0.17 * v.age + slot))
  const wb = Math.sin(2 * Math.PI * (0.43 * v.age + 2.7 * slot))
  const wander = 0.6 * wa + 0.4 * wb
  const vib = Math.sin(2 * Math.PI * p.vibratoHz * Math.max(0, v.age - p.vibratoDelayS)) * (1 + 0.3 * wb)
  const hz = tune(v.freq, v.bend * 100 + vib * (p.vibratoCents * rise + v.mod * 40) + 5 * wander * clamp(v.age / 0.4, 0, 1))
  // Breath: slewed pressure from the gesture, scaled by velocity and CC11, plus shaped air noise.
  const gesture = expAdsr(v, p.attackS, 0.08, 0.92, p.releaseS)
  const pressure = gesture * p.breath * (0.45 + 0.55 * v.vel) * (0.35 + 0.65 * v.expr) * (1 + 0.25 * v.pressure) * (1 + 0.18 * wander)
  const air = whiteNoise() * (1 - p.pinkMix) + pinkNoise() * 2 * p.pinkMix
  s.air += (air - s.air) * (0.15 + 0.7 * p.brightness)
  const breath = pressure * (1 + p.noise * s.air * 4)
  // Jet: the edge tone locks to the bore, so it is a phase-coherent oscillation at the written pitch;
  // reedFlow gates it like the lip opening under breath pressure, backed off by the bore's return wave.
  s.ph = fract(s.ph + hz / v.sr)
  const jet = Math.sin(2 * Math.PI * s.ph)
  const flow = reedFlow(breath - 0.5 * s.back, p.opening, p.stiffness)
  const excite = flow * (jet * (1 + p.jetGain * jet * jet) / (1 + p.jetGain) + p.noise * s.air * 2)
  const period = v.sr / hz - (0.3 + 0.9 * Math.sqrt(261.6 / hz))
  const bore = waveguide(d.bore, excite * 0.12, v.sr / period, 0.96, 0.3 + 0.4 * (1 - p.brightness))
  s.back = bore
  const tone = bore * p.toneGain * Math.pow(Math.max(1, hz / 261.6), 0.25) * (1 + 0.12 * wander * clamp(v.age / 0.4, 0, 1)) + s.air * p.noise * pressure * 0.8
  writeDelay(d.haas, tone)
  const toneR = readDelay(d.haas, 1 + 8 * p.width)
  const gl = panL(clamp(v.pan - 0.08 * p.width, -1, 1))
  const gr = panR(clamp(v.pan + 0.08 * p.width, -1, 1))
  const l = Math.tanh(tone * gl * p.outputGain * 1.2) / 1.2
  const r = Math.tanh(toneR * gr * p.outputGain * 1.2) / 1.2
  const ol = dcBlock(l, s.hpIn, s.hpOut, 20, v.sr)
  const or = dcBlock(r, s.hpInR, s.hpOutR, 20, v.sr)
  s.hpIn = l; s.hpOut = ol; s.hpInR = r; s.hpOutR = or
  return [ol, or]
}
