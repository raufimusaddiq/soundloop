// PsychoScript: eight bars of build, then eight bars with bass.
const bar = 3840
const note = (id, at, pitch) => ({ id, at, pitch, duration: 240, velocity: 100 })
const clip = (pattern, at, repeats) => ({ pattern, at, repeats, transpose: 0 })
return {
  version: 1,
  bpm: 128,
  patterns: [
    { id: "pulse", length: bar, notes: [0, 1, 2, 3].map(i => note(`k${i}`, i * 960, 36)) },
    { id: "drop-bass", length: bar, notes: [
      note("root", 480, 41), note("answer", 1440, 48),
      note("third", 2400, 44), note("end", 3360, 41),
    ] },
  ],
  tracks: [
    { id: "kick", name: "Kick", clips: [clip("pulse", 0, 16)] },
    { id: "bass", name: "Bass", clips: [clip("drop-bass", 8 * bar, 8)] },
  ],
}
