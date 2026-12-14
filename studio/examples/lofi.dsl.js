// Lo-fi — 12 bars, F major, 82 BPM. Palette: studio/palettes/lofi.js (DSL variant: fromscratch-dusty-keys uses studio/dsp/patches/rhodes_tine.js as Rhodes keys).
// Sections: 1-4 keys + dusty hat ticks; 5-8 full swung boom-bap + bass + flute (fill bar 8);
// 9-12 breakdown (keys + bass + brushed hat) then full return (lead + fill bar 12).
// From-scratch sound: "fromscratch-dusty-keys" = detuned triangle/sine keys through tape wow + bitcrusher.
const bar = 3840
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
const note = (id, at, pitch, duration, velocity) => ({ id, at, duration, pitch, velocity })
const chordHits = (chordNotes, prefix, hits) => {
  const out = []
  hits.forEach((h, hi) => chordNotes.forEach((n, i) =>
    out.push(note(prefix + "-" + hi + "-" + i, h.at, n.pitch, h.duration, h.velocity))))
  return out
}

const chords = [
  { id: "lf-fmaj", symbol: "Fmaj9", octave: 3, inv: 1 },
  { id: "lf-dm", symbol: "Dm9", octave: 3, inv: 2 },
  { id: "lf-bb", symbol: "Bbmaj7", octave: 3, inv: 1 },
  { id: "lf-c", symbol: "C9", octave: 3, inv: 2 },
]
const patterns = []
for (const c of chords) {
  const raw = await music.chord(c.symbol, { octave: c.octave, inversion: c.inv, voicing: "drop2" })
  const notes = chordHits(raw, c.id,
    [{ at: 0, duration: 1120, velocity: 82 }, { at: 1920, duration: 880, velocity: 74 }])
  patterns.push({ id: c.id, length: bar, notes: music.humanize(notes, 131, { atTicks: 14, velocity: 10 }) })
}

const kickNotes = [note("k0", 0, 36, 150, 112), note("k1", 1200, 36, 120, 94), note("k2", 2400, 36, 140, 102)]
const snareNotes = [
  note("s0", 960, 38, 150, 110), note("s1", 2880, 38, 150, 106),
  note("s2", 3360, 38, 70, 52),
]
const kick = music.humanize(kickNotes, 401, { atTicks: 4, velocity: 6 })
const snare = music.humanize(snareNotes, 402, { atTicks: 8, velocity: 8 })
const hatNotes = []
for (let i = 0; i < 8; i++)
  hatNotes.push(note("h" + i, i * 480, 42, 80, i % 2 === 0 ? 90 : 70))
const hatSwing = music.swing(hatNotes, 0.34)
const hat = music.humanize(hatSwing, 403, { atTicks: 10, velocity: 12 })
const tickNotes = [note("t0", 0, 42, 60, 54), note("t1", 960, 42, 60, 44), note("t2", 1920, 42, 60, 50), note("t3", 2880, 42, 60, 42)]
const tick = music.humanize(tickNotes, 404, { atTicks: 12, velocity: 8 })
const bassLine = music.humanize([
  note("b0", 0, 29, 480, 104), note("b1", 1200, 29, 300, 92), note("b2", 1920, 36, 360, 96), note("b3", 2880, 29, 420, 90),
], 405, { atTicks: 4, velocity: 6 })
const fluteA = music.humanize([
  note("fa0", 0, 69, 440, 94), note("fa1", 720, 72, 300, 100), note("fa2", 1440, 77, 620, 104), note("fa3", 2400, 74, 300, 88), note("fa4", 2880, 72, 440, 92),
], 406, { atTicks: 12, velocity: 12 })
const fluteB = music.humanize([
  note("fb0", 0, 72, 420, 98), note("fb1", 480, 70, 280, 86), note("fb2", 1200, 69, 520, 102), note("fb3", 2160, 65, 320, 88), note("fb4", 2880, 67, 480, 96),
], 407, { atTicks: 12, velocity: 12 })
const fillGhost = music.humanize([
  note("g0", 2880, 38, 100, 58), note("g1", 3120, 38, 90, 68),
  note("g2", 3360, 38, 90, 80), note("g3", 3520, 38, 80, 88), note("g4", 3680, 38, 90, 98),
], 408, { atTicks: 6, velocity: 8 })

patterns.push(
  { id: "kick", length: bar, notes: kick },
  { id: "snare", length: bar, notes: snare },
  { id: "hat", length: bar, notes: hat },
  { id: "tick", length: bar, notes: tick },
  { id: "bassLine", length: bar, notes: bassLine },
  { id: "fluteA", length: bar, notes: fluteA },
  { id: "fluteB", length: bar, notes: fluteB },
  { id: "fillGhost", length: bar, notes: fillGhost },
)

const keysClips = []
for (let i = 0; i < 12; i++) keysClips.push(clip(chords[i % 4].id, i * bar, 1))
const bassTranspose = [0, -3, -7, -5]
const bassClips = []
for (let i = 0; i < 12; i++)
  if (i >= 2)
    bassClips.push({ pattern: "bassLine", at: i * bar, repeats: 1, transpose: bassTranspose[i % 4] })

const devices = [
  { id: "lofi-kick", type: "stock.drum", params: { mode: "kick", pitchHz: 62, pitchDecayMs: 135, bodyDecayMs: 190, noise: 0.28, noiseDecayMs: 75, toneHz: 820, velPitch: 3, velDecay: 0.3 } },
  { id: "lofi-snare", type: "stock.drum", params: { mode: "snare", pitchHz: 205, pitchDecayMs: 105, bodyDecayMs: 140, noise: 0.64, noiseDecayMs: 135, toneHz: 1350, velPitch: 2, velDecay: 0.35 } },
  { id: "lofi-hat", type: "stock.drum", params: { mode: "hat", pitchHz: 5600, pitchDecayMs: 35, bodyDecayMs: 40, noise: 0.78, noiseDecayMs: 48, toneHz: 6200, velPitch: 2, velDecay: 0.25 } },
  { id: "lofi-tick-drum", type: "stock.drum", params: { mode: "hat", pitchHz: 3800, pitchDecayMs: 18, bodyDecayMs: 24, noise: 0.55, noiseDecayMs: 30, toneHz: 4400, velPitch: 3, velDecay: 0.4 } },
  { id: "lofi-drum-lp", type: "stock.eq", params: { hpHz: 42, lpHz: 6800, bellHz: 320, bellGainDb: 1.5, bellQ: 1.1 } },
  { id: "lofi-drum-tape", type: "stock.tape", params: { driveDb: 4.5, wowDepthMs: 0.35, wowRateHz: 0.42, flutterDepthMs: 0.05, flutterRateHz: 7.5, hissLevel: 0.08, toneHz: 7200 } },
  { id: "lofi-bass-voice", type: "stock.synth", params: { waveform: "triangle", cutoffHz: 430, resonance: 0.12, attackS: 0.012, decayS: 0.35, sustain: 0.5, releaseS: 0.22, subLevel: 0.5, osc2Wave: "sine", osc2DetuneCents: -5, osc2Level: 0.25, velCutoff: 350 } },
  { id: "lofi-bass-sat", type: "stock.saturation", params: { mode: "soft", driveDb: 2.5, toneHz: 1800, outputDb: -0.5, mix: 0.55 } },
  { id: "lofi-bass-lp", type: "stock.eq", params: { hpHz: 36, lpHz: 2400, bellHz: 110, bellGainDb: 1.2, bellQ: 1.2 } },
  { id: "fromscratch-dusty-keys", type: "dsl", source: "// Rhodes-like tine keys: sine FM body plus inharmonic bell partial and stereo-ish tremolo.\n// Character: round, glassy, bell-bright tine attack over a warm decaying body with gentle stereo panning wobble.\n// Suits: lo-fi hip-hop, neo-soul, jazz fusion, city pop, house keys, pop ballads.\nconst params = {\n  index:    { default: 2.4,  min: 0,    max: 9, unit: \"x\" },\n  decay:    { default: 1.9,  min: 0.2,  max: 6, unit: \"s\" },\n  bell:     { default: 0.5,  min: 0,    max: 1 },\n  bark:     { default: 0.45, min: 0,    max: 1 },\n  tremRate: { default: 4.8,  min: 0.5,  max: 9, unit: \"Hz\" },\n  tremDepth:{ default: 0.3,  min: 0,    max: 0.8 },\n  bright:   { default: 1.0,  min: 0.2,  max: 2.5, unit: \"x\" },\n}\nconst state = { car: 0, mod: 0, bell: 0 }\nfunction voice(v, p, s, d) {\n  const dt = v.freq / v.sr\n  s.car = fract(s.car + dt)\n  s.mod = fract(s.mod + dt)\n  s.bell = fract(s.bell + dt * 7.02)\n  const bodyEnv = Math.exp(-v.age * 2.2 / p.decay)\n  const barkEnv = Math.exp(-v.age * 26)\n  const idx = p.index * p.bright * (0.2 + 0.8 * v.vel) * (0.35 + 0.65 * bodyEnv)\n  const car = Math.sin(2 * Math.PI * s.car + idx * Math.sin(2 * Math.PI * s.mod))\n  const bellTone = Math.sin(2 * Math.PI * s.bell) * p.bell * barkEnv * 0.8\n  const bark = Math.sin(2 * Math.PI * s.car * 2 + idx * 2 * Math.sin(2 * Math.PI * s.mod)) * p.bark * barkEnv * 0.3\n  const trem = 1 - p.tremDepth * (0.5 + 0.5 * Math.sin(2 * Math.PI * p.tremRate * v.age))\n  const env = adsr(v, 0.003, 0.12, 0.88, 0.3)\n  return Math.tanh((car * 0.65 + bellTone + bark) * 1.25) * env * bodyEnv * trem * v.vel * 0.92\n}\n", params: {"index":2.8,"decay":1.7,"bell":0.55,"bark":0.4,"tremRate":4.4,"tremDepth":0.32,"bright":0.85} },
  { id: "lofi-keys-tape", type: "stock.tape", params: { driveDb: 4, wowDepthMs: 2.1, wowRateHz: 0.5, flutterDepthMs: 0.18, flutterRateHz: 8.2, hissLevel: 0.07, toneHz: 7200 } },
  { id: "lofi-keys-bits", type: "stock.bitcrusher", params: { bits: 10, downsample: 2, mix: 0.3 } },
  { id: "lofi-keys-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 16, decayS: 1.1, dampingDb: 11, lowCutHz: 260, width: 0.95, mix: 0.22 } },
  { id: "lofi-lead-flute", type: "stock.synth", params: { waveform: "sine", cutoffHz: 2600, resonance: 0.1, attackS: 0.06, decayS: 0.3, sustain: 0.72, releaseS: 0.35, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.25, glideMs: 35, lfoRate: 4.8, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 22, noiseLevel: 0.06 } },
  { id: "lofi-lead-tape", type: "stock.tape", params: { driveDb: 3.5, wowDepthMs: 1.5, wowRateHz: 0.45, flutterDepthMs: 0.1, flutterRateHz: 6, hissLevel: 0.05, toneHz: 4800 } },
  { id: "lofi-fill-voice", type: "stock.drum", params: { mode: "snare", pitchHz: 190, pitchDecayMs: 62, bodyDecayMs: 80, noise: 0.5, noiseDecayMs: 85, toneHz: 1500, velPitch: 4, velDecay: 0.45 } },
  { id: "lofi-room", type: "stock.reverb", params: { algorithm: "room", preDelayMs: 16, decayS: 1.5, dampingDb: 12, lowCutHz: 240, width: 1.05, mix: 0.2 } },
  { id: "lofi-glue", type: "stock.compressor", params: { thresholdDbfs: -20, ratio: 2, kneeDb: 8, attackMs: 28, releaseMs: 190, makeupDb: 2, mix: 0.65 } },
  { id: "lofi-bus-tape", type: "stock.tape", params: { driveDb: 3.5, wowDepthMs: 0.3, wowRateHz: 0.5, flutterDepthMs: 0.04, flutterRateHz: 6, hissLevel: 0.04, toneHz: 6500 } },
  { id: "lofi-limiter", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 140 } },
]

const hatClips = []
for (let i = 0; i < 12; i++)
  if (!(i >= 8 && i <= 9)) hatClips.push(clip("hat", i * bar, 1))
const tickClips = []
for (let i = 0; i < 12; i++) tickClips.push(clip("tick", i * bar, 1))
const fluteClips = []
for (let i = 0; i < 12; i++)
  if (i >= 4 && i <= 7) fluteClips.push(clip(i % 2 === 0 ? "fluteA" : "fluteB", i * bar, 1))
  else if (i >= 10) fluteClips.push(clip(i % 2 === 0 ? "fluteB" : "fluteA", i * bar, 1))

const tracks = [
  { id: "kick", name: "Dusty Kick", gainDb: -5, clips: [4, 5, 6, 7, 8, 9, 10, 11].map((i) => clip("kick", i * bar, 1)) },
  { id: "snare", name: "Soft Snare", gainDb: -8, clips: [4, 5, 6, 7, 8, 9, 10, 11].map((i) => clip("snare", i * bar, 1)) },
  { id: "hat", name: "Dusty Hat", gainDb: -16, pan: 0.2, clips: hatClips },
  { id: "tick", name: "Vinyl Tick", gainDb: -24, pan: -0.28, clips: tickClips },
  { id: "bass", name: "Warm Sub Bass", gainDb: -8, clips: bassClips },
  { id: "keys", name: "Dusty Keys", gainDb: -9, pan: -0.12, clips: keysClips },
  { id: "lead", name: "Sleepy Flute", gainDb: -12, pan: 0.2, clips: fluteClips },
  { id: "fill", name: "Ghost Snare Fill", gainDb: -12, pan: 0.08, clips: [clip("fillGhost", 7 * bar, 1), clip("fillGhost", 11 * bar, 1)] },
]

const chains = [
  { id: "lofi-kick-chain", owner: "kick", order: ["lofi-kick", "lofi-drum-lp", "lofi-drum-tape"] },
  { id: "lofi-snare-chain", owner: "snare", order: ["lofi-snare"] },
  { id: "lofi-hat-chain", owner: "hat", order: ["lofi-hat"] },
  { id: "lofi-tick-chain", owner: "tick", order: ["lofi-tick-drum"] },
  { id: "lofi-bass-chain", owner: "bass", order: ["lofi-bass-voice", "lofi-bass-sat", "lofi-bass-lp"] },
  { id: "lofi-keys-chain", owner: "keys", order: ["fromscratch-dusty-keys", "lofi-keys-tape", "lofi-keys-bits", "lofi-keys-room"] },
  { id: "lofi-lead-chain", owner: "lead", order: ["lofi-lead-flute", "lofi-lead-tape"] },
  { id: "lofi-fill-chain", owner: "fill", order: ["lofi-fill-voice", "lofi-room"] },
  { id: "lofi-master-chain", owner: "master", order: ["lofi-glue", "lofi-bus-tape", "lofi-limiter"] },
]

const automation = [
  { id: "keys-tape-wow", device: "lofi-keys-tape", parameter: "wowDepthMs", unit: "ms", curve: "linear",
    points: [{ tick: 0, value: 1.6 }, { tick: 12 * bar, value: 2.6 }] },
  { id: "bass-filter-float", device: "lofi-bass-voice", parameter: "cutoffHz", unit: "Hz", curve: "log",
    points: [{ tick: 4 * bar, value: 430 }, { tick: 11 * bar, value: 620 }] },
]

return { version: 1, bpm: 82, patterns, tracks, devices, chains, automation }
