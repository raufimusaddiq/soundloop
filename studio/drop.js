// Editable 16-bar PsychoScript fixture: bars 1–8 build, bars 9–16 drop.
const bar = 3840
const drop = await music.bar(9)
const notes = (positions, pitch, velocity) => positions.map((at, i) =>
  ({ id: `n${i}`, at, pitch, duration: 180, velocity }))
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
const chords = []
for (const symbol of ["Fm7", "Dbmaj7", "Ab", "Eb"]) {
  chords.push({ id: symbol, length: bar, notes: await music.chord(symbol) })
}
return {
  version: 1, bpm: 128,
  patterns: [
    { id: "pulse", length: bar, notes: notes([0, 960, 1920, 2880], 36, 110) },
    { id: "offbeat", length: bar, notes: notes([480, 1440, 2400, 3360], 42, 88) },
    { id: "drop-bass", length: bar, notes: [
      { id: "root", at: 480, pitch: 41, velocity: 104, duration: 390 },
      { id: "answer", at: 1440, pitch: 48, velocity: 94, duration: 210 },
      { id: "last", at: 2400, pitch: 41, velocity: 104, duration: 700 },
    ] },
    ...chords,
  ],
  tracks: [
    { id: "kick", name: "Kick", gainDb: -6, clips: [clip("pulse", 0, 16)] },
    { id: "hat", name: "Hat", gainDb: -14, clips: [clip("offbeat", bar * 4, 12)] },
    { id: "bass", name: "Bass", gainDb: -9, clips: [clip("drop-bass", drop, 8)] },
    { id: "keys", name: "Keys", gainDb: -18, clips: Array.from({length: 16}, (_, i) =>
      clip(chords[i % 4].id, i * bar, 1)) },
  ],
  devices: [
    { id: "hatVoice", type: "stock.drum", params: { noise: 1, noiseDecayMs: 45 } },
    { id: "hatEQ", type: "stock.eq", params: { hpHz: 5000 } },
    { id: "sub", type: "stock.synth", params: { waveform: "saw", cutoffHz: 400 } },
    { id: "duck", type: "stock.compressor", params: { thresholdDbfs: -21, attackMs: 2 },
      key: { track: "kick", tap: "postFader" } },
    { id: "pad", type: "stock.synth", params: { waveform: "triangle", releaseS: 0.6 } },
    { id: "echo", type: "stock.delay", params: { time: "1/8.", mix: 1, feedback: 0.28 } },
  ],
  chains: [
    { id: "hatFX", owner: "hat", order: ["hatVoice", "hatEQ"] },
    { id: "bassFX", owner: "bass", order: ["sub", "duck"] },
    { id: "keyFX", owner: "keys", order: ["pad"] },
    { id: "returnFX", owner: "space", order: ["echo"] },
  ],
  sends: [{ id: "ambience", from: "keys", to: "space", gainDb: -14, tap: "postFader" }],
  returns: [{ id: "space", output: "premaster" }],
  automation: [{ id: "build", device: "pad", parameter: "cutoffHz", unit: "Hz",
    curve: "linear", points: [{ tick: 0, value: 420 }, { tick: drop, value: 6200 }] }],
}
