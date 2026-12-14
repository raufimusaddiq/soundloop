// Tape wobble effect: wow + flutter modulated delay, saturation and hiss.
// Character: woozy, worn cassette warble with softened highs and a dusty noise floor; lo-fi and nostalgic.
// Suits: lo-fi hip-hop, chillwave, vaporwave, vintage soul, tape-saturated ambient.
const params = {
  outputGain: { default: 1, min: 0, max: 4, unit: "x" },
  wow:     { default: 1.0,  min: 0, max: 4,   unit: "x" },
  flutter: { default: 0.6,  min: 0, max: 4,   unit: "x" },
  drive:   { default: 1.3,  min: 0.2, max: 4, unit: "x" },
  mix:     { default: 0.75, min: 0, max: 1 },
  hiss:    { default: 0.25, min: 0, max: 2 },
}
const state = { wow: 0, flutter: 0, lpL: 0, lpR: 0 }
const delays = { dl: 4096, dr: 4096 }
function process(inL, inR, p, s, d, ctx) {
  s.wow = fract(s.wow + 0.35 / ctx.sr)
  s.flutter = fract(s.flutter + 7.2 / ctx.sr)
  const wob = Math.sin(2 * Math.PI * s.wow) * p.wow * 38 + Math.sin(2 * Math.PI * s.flutter) * p.flutter * 7
  const oldL = readDelay(d.dl, 1200 + wob)
  const oldR = readDelay(d.dr, 1240 + wob * 0.85)
  const hissL = noise() * p.hiss * 0.015
  const hissR = noise() * p.hiss * 0.015
  writeDelay(d.dl, inL + oldL * 0.12)
  writeDelay(d.dr, inR + oldR * 0.12)
  s.lpL = s.lpL + 0.35 * (oldL - s.lpL)
  s.lpR = s.lpR + 0.35 * (oldR - s.lpR)
  const wetL = Math.tanh((oldL * 0.75 + s.lpL * 0.5) * p.drive) + hissL
  const wetR = Math.tanh((oldR * 0.75 + s.lpR * 0.5) * p.drive) + hissR
  return [(inL * (1 - p.mix) + wetL * p.mix) * p.outputGain, (inR * (1 - p.mix) + wetR * p.mix) * p.outputGain]
}
