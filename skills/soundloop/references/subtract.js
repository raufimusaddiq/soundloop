const ids = ["lead", "reply"]
const keep = ["kick"]
if (!ids.length || !keep.length) throw new Error("Choose targets and protected tracks first")
const byId = new Map(score.tracks.map(t => [t.id, t]))
for (const id of keep) {
  if (!byId.has(id)) throw new Error("Unknown protected track: " + id)
}
for (const id of ids) {
  if (keep.includes(id)) throw new Error("Cannot mute a protected track: " + id)
  const track = byId.get(id)
  if (!track) throw new Error("Unknown target: " + id)
  if (track.mute) throw new Error("Already muted: " + id)
  if (track.frozen) throw new Error("Thaw before changing a frozen track: " + id)
  if (ids.indexOf(id) !== ids.lastIndexOf(id)) throw new Error("Duplicate target: " + id)
}
return {replace: ids.map(id => ({kind:"track", ...byId.get(id), mute:true}))}
