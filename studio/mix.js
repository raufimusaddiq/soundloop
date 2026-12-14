const track = (asset, bus, db, pan, hp, eq) => ({ asset, bus, db, pan, hp, eq })
const mix = {
  tracks: [
    track("pulse", "drums", -3, 0, 28, [65, 1]),
    track("air", "drums", -2, .45, 4500, [8500, -1]),
    track("sub", "music", -5, 0, 30, [150, -2]),
    track("bells", "music", -4, -.22, 180, [2400, 1])
  ],
  buses: { drums: -1, music: 0 },
  master: { lufs: -16, ceiling: -1 }
}

const original = await snapshot(mix)
const first = await bounce(mix)
// Adjust both buses to leave 3 dB of headroom before mastering.
const trim = -3 - first.before.dBTP
mix.buses.drums += trim
mix.buses.music += trim
const revised = await bounce(mix)
if (Math.abs(revised.before.dBTP + 3) >= Math.abs(first.before.dBTP + 3)) {
  throw Error("Headroom did not improve")
}
await bounce(await restore(original))
if (!(await sameMix(1, 3))) throw Error("Rollback changed the mix")
return { selectedTake: 2, trim, rollbackVerified: true }
