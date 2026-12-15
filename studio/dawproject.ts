// studio/dawproject.ts — deterministic open-standard .dawproject (Bitwig/PreSonus v1.0) exporter.
// A .dawproject is a ZIP holding metadata.xml, project.xml and audio/*.wav. The ZIP writer below is
// self-contained (zlib raw deflate + CRC32, fixed timestamps) so output is byte-identical across
// Windows/macOS/Linux and needs no zip CLI. Time is in beats (PPQ ticks / 960).
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { CONTROL_SPEC, barStartTick, controlValue, isTrackControl, meterSegments, PPQ, scoreFrameToTick, tempoSegments } from "./score.ts"
import { CONTROL_STEP, laneAt } from "./midi.ts"
import { encodeWav } from "./wav.ts"
import type { AutomationLane, Score } from "./types.ts"

// ---- ZIP (store/deflate) ----------------------------------------------------
export interface ZipEntry { name: string; data: Uint8Array; store?: boolean }
const CRC = ((): Uint32Array => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]!) & 255]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1 // 1980-01-01 00:00:00: fixed so the archive is reproducible

export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name)
    const comp = e.store ? e.data : deflateRawSync(e.data, { level: 9 })
    const method = e.store ? 0 : 8
    const crc = crc32(e.data)
    if (e.data.length > 0xfffffffe || offset > 0xfffffffe) throw Error("dawproject: archive exceeds 4 GiB (zip64 unsupported)")
    const h = new DataView(new ArrayBuffer(30))
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, method, true)
    h.setUint16(10, 0, true); h.setUint16(12, DOS_DATE, true); h.setUint32(14, crc, true)
    h.setUint32(18, comp.length, true); h.setUint32(22, e.data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true)
    const c = new DataView(new ArrayBuffer(46))
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, method, true)
    c.setUint16(12, 0, true); c.setUint16(14, DOS_DATE, true); c.setUint32(16, crc, true)
    c.setUint32(20, comp.length, true); c.setUint32(24, e.data.length, true); c.setUint16(28, name.length, true)
    c.setUint32(42, offset, true)
    parts.push(new Uint8Array(h.buffer), name, comp)
    central.push(new Uint8Array(c.buffer), name)
    offset += 30 + name.length + comp.length
  }
  const cdSize = central.reduce((s, b) => s + b.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true)
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true)
  const all = [...parts, ...central, new Uint8Array(end.buffer)]
  const out = new Uint8Array(all.reduce((s, b) => s + b.length, 0))
  let o = 0
  for (const b of all) { out.set(b, o); o += b.length }
  return out
}

/** Read and CRC-check every entry of a zip written by `writeZip` (or any non-zip64, non-encrypted archive). */
export function readZip(zip: Uint8Array): ZipEntry[] {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  let eocd = zip.length - 22
  while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--
  if (eocd < 0) throw Error("zip: end of central directory not found")
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true)
  const out: ZipEntry[] = []
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw Error("zip: bad central directory entry")
    const method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true), csize = dv.getUint32(p + 20, true)
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true)
    const local = dv.getUint32(p + 42, true)
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen))
    if (dv.getUint32(local, true) !== 0x04034b50) throw Error(`zip: bad local header for ${name}`)
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true)
    const raw = zip.subarray(start, start + csize)
    const data = method === 0 ? raw.slice() : method === 8 ? new Uint8Array(inflateRawSync(raw)) : (() => { throw Error(`zip: unsupported method ${method} for ${name}`) })()
    if (crc32(data) !== crc) throw Error(`zip: CRC mismatch for ${name}`)
    out.push({ name, data, store: method === 0 })
    p += 46 + nlen + xlen + clen
  }
  return out
}

// ---- tiny XML writer / parser -----------------------------------------------
type Attr = string | number | boolean | undefined
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const n = (x: number): string => { const s = String(+x.toFixed(9)); return s === "-0" ? "0" : s }
const val = (v: Attr): string => typeof v === "number" ? n(v) : String(v)
function el(name: string, attrs: Record<string, Attr> = {}, kids: string[] = []): string {
  const a = Object.entries(attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${esc(val(v))}"`).join("")
  if (!kids.length) return `<${name}${a}/>`
  return `<${name}${a}>\n${kids.map((k) => k.replace(/^/gm, "  ")).join("\n")}\n</${name}>`
}
const text = (name: string, s: string): string => `<${name}>${esc(s)}</${name}>`

export interface XNode { name: string; attrs: Record<string, string>; kids: XNode[]; text: string }
/** Well-formedness-checking XML parser (elements, attributes, text; no DTD). Throws on any imbalance. */
export function parseXml(src: string): XNode {
  const unesc = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
  const stack: XNode[] = []
  let root: XNode | undefined
  const re = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/([A-Za-z_][\w.-]*)\s*>|<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.:-]*="[^"<]*")*)\s*(\/?)>|([^<]+)|(<)/g
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) {
    if (m[6]) throw Error(`xml: stray '<' at ${m.index}`)
    if (m[1] !== undefined) {
      const top = stack.pop()
      if (!top || top.name !== m[1]) throw Error(`xml: mismatched </${m[1]}>`)
    } else if (m[2] !== undefined) {
      const attrs: Record<string, string> = {}
      for (const a of m[3]!.matchAll(/([A-Za-z_][\w.:-]*)="([^"<]*)"/g)) {
        if (a[1]! in attrs) throw Error(`xml: duplicate attribute ${a[1]} on <${m[2]}>`)
        attrs[a[1]!] = unesc(a[2]!)
      }
      const node: XNode = { name: m[2], attrs, kids: [], text: "" }
      const parent = stack[stack.length - 1]
      if (parent) parent.kids.push(node)
      else if (root) throw Error("xml: multiple roots")
      else root = node
      if (!m[4]) stack.push(node)
    } else if (m[5] !== undefined && m[5].trim()) {
      const top = stack[stack.length - 1]
      if (!top) throw Error("xml: text outside root")
      top.text += unesc(m[5].trim())
    }
  }
  if (stack.length) throw Error(`xml: unclosed <${stack[stack.length - 1]!.name}>`)
  if (!root) throw Error("xml: empty document")
  return root
}
export const xmlAll = (node: XNode, name: string): XNode[] =>
  [...(node.name === name ? [node] : []), ...node.kids.flatMap((k) => xmlAll(k, name))]

// ---- project model ----------------------------------------------------------
export interface Stem { trackId: string; wav: Uint8Array; frames: number; sampleRate: number }
export interface DawprojectOptions {
  title?: string
  artist?: string
  comment?: string
  revision?: string
  /** Rendered per-track float32 stems (postFader tap, all from frame 0 and equal length). */
  stems?: readonly Stem[]
}
export interface DawprojectSummary {
  bytes: number
  entries: string[]
  tracks: number
  clips: number
  notes: number
  markers: number
  automationLanes: number
  tempoPoints: number
  meterPoints: number
  stems: number
  skippedLanes: string[]
  /** Tracks with audioClips: regions (warp, fades, comping) have no portable form here and are not exported as clips; their audio is in the stems when includeStems is set. */
  audioClipTracks: string[]
}
export interface DawprojectResult { archive: Uint8Array; summary: DawprojectSummary }

const db = (x: number): number => 10 ** (x / 20)
const beats = (tick: number): number => tick / PPQ
const palette = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#46f0f0", "#f032e6", "#bcf60c", "#008080", "#9a6324"]
const STAMP = "Soundloop"
const INSTRUMENTS = new Set(["stock.synth", "stock.drum", "stock.sampler", "stock.multisampler", "dsl", "clap", "plugin"])

type Node = { id: string; name: string; kind: "track" | "bus" | "return"; output?: string; gainDb: number; pan: number; mute: boolean; solo: boolean }

export function buildDawproject(score: Score, opts: DawprojectOptions = {}): DawprojectResult {
  let next = 0
  const nid = (): string => `id${next++}`
  const nodes: Node[] = [
    ...(score.buses ?? []).map((b): Node => ({ id: b.id, name: b.name ?? b.id, kind: "bus", output: b.output, gainDb: b.gainDb ?? 0, pan: b.pan ?? 0, mute: false, solo: false })),
    ...(score.returns ?? []).map((r): Node => ({ id: r.id, name: r.id, kind: "return", output: r.output, gainDb: r.gainDb ?? 0, pan: r.pan ?? 0, mute: false, solo: false })),
    ...score.tracks.map((t): Node => ({ id: t.id, name: t.name, kind: "track", output: t.output, gainDb: t.gainDb ?? 0, pan: t.pan ?? 0, mute: !!t.mute, solo: !!t.solo })),
  ]
  const trackId = new Map<string, string>(), channelId = new Map<string, string>()
  const masterTrack = nid(), masterChannel = nid()
  trackId.set("master", masterTrack); channelId.set("master", masterChannel)
  channelId.set("premaster", masterChannel)
  for (const x of nodes) { trackId.set(x.id, nid()); channelId.set(x.id, nid()) }
  const volId = new Map<string, string>(), panId = new Map<string, string>(), sendId = new Map<string, string>()
  for (const x of ["master", ...nodes.map((x) => x.id)]) { volId.set(x, nid()); panId.set(x, nid()) }
  for (const s of score.sends ?? []) sendId.set(s.id, nid())

  const dest = (output: string | undefined): string => channelId.get(output ?? "premaster") ?? masterChannel
  const chainOf = (owner: string): string[] => {
    const owners = owner === "master" ? ["premaster", "master"] : [owner]
    return (score.chains ?? []).filter((c) => owners.includes(c.owner)).flatMap((c) => c.order)
  }
  const devicesEl = (owner: string): string[] => {
    const ds = chainOf(owner).map((id) => (score.devices ?? []).find((d) => d.id === id)).filter((d) => d !== undefined)
    return ds.length ? [el("Devices", {}, ds.map((d) => el("BuiltinDevice", {
      deviceRole: INSTRUMENTS.has(d.type) ? "instrument" : "audioFX", deviceName: d.type, name: d.id, loaded: true, id: nid(),
    })))] : []
  }
  const channelEl = (key: string, x: { role: string; gainDb: number; pan: number; mute: boolean; solo: boolean; output?: string }): string => {
    const sends = (score.sends ?? []).filter((s) => s.from === key).map((s) =>
      el("Send", { id: sendId.get(s.id), destination: dest(s.to), type: s.tap === "postFader" ? "post" : "pre", unit: "linear", min: 0, max: 4, value: db(s.gainDb), name: s.id }))
    return el("Channel", {
      id: channelId.get(key), role: x.role, audioChannels: 2,
      destination: x.role === "master" ? undefined : dest(x.output), solo: x.solo,
    }, [
      ...devicesEl(key),
      el("Mute", { value: x.mute }),
      el("Pan", { id: panId.get(key), unit: "normalized", min: 0, max: 1, value: (Math.max(-1, Math.min(1, x.pan)) + 1) / 2 }),
      ...(sends.length ? [el("Sends", {}, sends)] : []),
      el("Volume", { id: volId.get(key), unit: "linear", min: 0, max: Math.max(4, db(x.gainDb)), value: db(x.gainDb) }),
    ])
  }

  // Structure: master + returns top level; buses/tracks nested under the bus they feed.
  const kidsOf = (busId: string): Node[] => nodes.filter((x) => x.kind !== "return" && x.output === busId)
  const hasKids = new Set(nodes.filter((x) => x.kind === "bus").filter((b) => kidsOf(b.id).length).map((b) => b.id))
  let color = 0
  const trackEl = (x: Node): string => el("Track", {
    id: trackId.get(x.id), name: x.name, loaded: true, color: palette[color++ % palette.length],
    contentType: x.kind === "track" ? "notes" : hasKids.has(x.id) ? "tracks" : "audio",
  }, [
    channelEl(x.id, { role: x.kind === "track" ? "regular" : x.kind === "bus" ? "submix" : "effect", ...x }),
    ...(x.kind === "bus" ? kidsOf(x.id).map(trackEl) : []),
  ])
  const rootOf = (x: Node): boolean => x.kind === "return" || !x.output || x.output === "premaster" || x.output === "master" || !nodes.some((b) => b.id === x.output && b.kind === "bus")
  const structure = nodes.filter((x) => rootOf(x)).map(trackEl)
  const stems = (opts.stems ?? []).filter((s) => nodes.some((x) => x.id === s.trackId))
  const stemName = new Map<string, string>()
  for (const s of stems) {
    let base = `audio/${s.trackId.replace(/[^A-Za-z0-9_-]/g, "_")}`, name = `${base}.wav`
    for (let i = 2; [...stemName.values()].includes(name); i++) name = `${base}_${i}.wav`
    stemName.set(s.trackId, name)
  }
  const stemTrack = new Map(stems.map((s) => [s.trackId, { track: nid(), channel: nid() }]))
  const stemTracks = stems.map((s) => el("Track", {
    id: stemTrack.get(s.trackId)!.track, name: `${nodes.find((x) => x.id === s.trackId)!.name} (stem)`, loaded: true, contentType: "audio",
    comment: "Rendered post-fader Soundloop stem; mute it when driving the MIDI track with your own instrument.",
  }, [el("Channel", { id: stemTrack.get(s.trackId)!.channel, role: "regular", audioChannels: 2, destination: masterChannel, solo: false }, [
    el("Mute", { value: false }),
    el("Pan", { unit: "normalized", min: 0, max: 1, value: 0.5 }),
    el("Volume", { unit: "linear", min: 0, max: 4, value: 1 }),
  ])]))
  const masterEl = el("Track", { id: masterTrack, name: "Master", loaded: true, contentType: "audio", color: "#808080" }, [
    channelEl("master", { role: "master", gainDb: 0, pan: 0, mute: false, solo: false }),
  ])

  // Arrangement: note clips per track, controller/mixer automation, markers, tempo + meter automation.
  let clipCount = 0, noteCount = 0
  const laneEls: string[] = []
  const skipped: string[] = []
  let laneCount = 0
  const patterns = new Map(score.patterns.map((p) => [p.id, p]))
  const pointsEl = (lane: AutomationLane, unit: string, target: Record<string, Attr>, map: (v: number) => number): string => {
    const pts = lane.points
    const hold = lane.curve === "step" || lane.curve === "hold"
    const eased = !hold && lane.curve !== "linear"
    const ticks = new Set<number>()
    pts.forEach((p, i) => {
      ticks.add(p.tick)
      const nx = pts[i + 1]
      if (eased && nx) for (let k = p.tick + CONTROL_STEP; k < nx.tick; k += CONTROL_STEP) ticks.add(k)
    })
    laneCount++
    return el("Points", { id: nid(), unit }, [
      el("Target", target),
      ...[...ticks].sort((a, b) => a - b).map((tick) => el("RealPoint", { time: beats(tick), value: map(laneAt(lane, tick)), interpolation: hold ? "hold" : "linear" })),
    ])
  }
  const rangeOf = (lane: AutomationLane, lo: number, hi: number) => (v: number): number => lane.unit === "normalized" ? lo + v * (hi - lo) : v
  const trackIndex = new Map(score.tracks.map((t, i) => [t.id, i]))
  for (const x of nodes) {
    const kids: string[] = []
    if (x.kind === "track") {
      const ch = (trackIndex.get(x.id) ?? 0) % 16
      for (const c of score.tracks.find((t) => t.id === x.id)!.clips) {
        const p = patterns.get(c.pattern)!
        const noteEls: string[] = []
        for (let r = 0; r < c.repeats; r++)
          for (const nn of p.notes) noteEls.push(el("Note", {
            time: beats(r * p.length + nn.at), duration: beats(nn.duration), channel: ch, key: nn.pitch + c.transpose, vel: nn.velocity / 127, rel: 0.5,
          }))
        clipCount++; noteCount += noteEls.length
        kids.push(el("Clip", { time: beats(c.at), duration: beats(p.length * c.repeats), name: p.id }, [el("Notes", { id: nid() }, noteEls)]))
      }
    }
    const lanes = (score.automation ?? []).filter((l) => l.target && l.target.id === x.id && l.target.kind === x.kind && l.points.length)
    const autos: string[] = []
    for (const l of lanes) {
      const par = l.target!.parameter
      if (isTrackControl(par)) {
        const spec = CONTROL_SPEC[par]
        const clampv = (v: number): number => Math.min(spec.max, Math.max(spec.min, controlValue(par, l.unit, v)))
        autos.push(par === "pitchBend"
          ? pointsEl(l, "semitones", { expression: "pitchBend" }, clampv)
          : pointsEl(l, "normalized", { expression: "channelController", controller: par === "cc1" ? 1 : par === "cc11" ? 11 : 64 }, (v) => clampv(v) / 127))
      } else if (par === "gainDb") autos.push(pointsEl(l, "linear", { parameter: volId.get(x.id) }, (v) => db(rangeOf(l, -96, 24)(v))))
      else if (par === "pan") autos.push(pointsEl(l, "normalized", { parameter: panId.get(x.id) }, (v) => (rangeOf(l, -1, 1)(v) + 1) / 2))
    }
    for (const l of (score.automation ?? []).filter((l) => l.target?.kind === "send" && (score.sends ?? []).some((s) => s.id === l.target!.id && s.from === x.id) && l.points.length))
      autos.push(pointsEl(l, "linear", { parameter: sendId.get(l.target!.id) }, (v) => db(rangeOf(l, -96, 24)(v))))
    if (kids.length || autos.length)
      laneEls.push(el("Lanes", { track: trackId.get(x.id), id: nid() }, [...(kids.length ? [el("Clips", { id: nid() }, kids)] : []), ...autos]))
  }
  for (const l of score.automation ?? []) if (!l.target || !nodes.some((x) => x.id === l.target!.id && x.kind === l.target!.kind) && l.target.kind !== "send")
    skipped.push(l.id) // device-parameter lanes have no portable DAWproject target
  const stemLanes = stems.map((s) => {
    const secs = s.frames / s.sampleRate
    const durBeats = beats(scoreFrameToTick(s.frames, score, s.sampleRate))
    clipCount++
    return el("Lanes", { track: stemTrack.get(s.trackId)!.track, id: nid() }, [el("Clips", { id: nid() }, [
      el("Clip", { time: 0, duration: durBeats, contentTimeUnit: "seconds", playStart: 0, name: `${s.trackId} stem` }, [
        el("Audio", { sampleRate: s.sampleRate, channels: 2, duration: secs }, [el("File", { path: stemName.get(s.trackId) })]),
      ]),
    ])])
  })

  const sections = score.sections ?? []
  const markers = sections.map((s, i) => el("Marker", { time: beats(barStartTick(s.startBar, score)), name: s.name ?? s.id ?? `${s.role} ${i + 1}`, comment: s.role }))
  const tempos = tempoSegments(score), meters = meterSegments(score)
  const first = tempos[0]!, firstMeter = meters[0]!

  const project = el("Project", { version: "1.0" }, [
    el("Application", { name: STAMP, version: "1.0" }),
    el("Transport", {}, [
      el("Tempo", { id: nid(), unit: "bpm", min: 30, max: 300, value: first.bpm }),
      el("TimeSignature", { id: nid(), numerator: firstMeter.numerator, denominator: firstMeter.denominator }),
    ]),
    el("Structure", {}, [...structure, ...stemTracks, masterEl]),
    el("Arrangement", { id: nid() }, [
      el("TempoAutomation", { unit: "bpm", id: nid() }, tempos.map((t) => el("RealPoint", { time: beats(t.atTick), value: t.bpm, interpolation: t.curve === "linear" ? "linear" : "hold" }))),
      el("TimeSignatureAutomation", { id: nid() }, meters.map((m) => el("TimeSignaturePoint", { time: beats(m.atTick), numerator: m.numerator, denominator: m.denominator }))),
      ...(markers.length ? [el("Markers", { id: nid() }, markers)] : []),
      el("Lanes", { timeUnit: "beats", id: nid() }, [...laneEls, ...stemLanes]),
    ]),
  ])
  const attribution = [`Exported by ${STAMP}`, opts.revision ? `revision ${opts.revision}` : "", opts.comment ?? ""].filter(Boolean).join("; ")
  const metadata = el("MetaData", {}, [
    text("Title", opts.title ?? "Soundloop project"),
    text("Artist", opts.artist ?? STAMP),
    text("Comment", attribution),
  ])
  const xmlDoc = (body: string): Uint8Array => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`)
  const files: ZipEntry[] = [
    { name: "metadata.xml", data: xmlDoc(metadata) },
    { name: "project.xml", data: xmlDoc(project) },
    ...stems.map((s) => ({ name: stemName.get(s.trackId)!, data: s.wav, store: true })).sort((a, b) => a.name < b.name ? -1 : 1),
  ]
  const archive = writeZip(files)
  return { archive, summary: {
    bytes: archive.length, entries: files.map((f) => f.name), tracks: nodes.length + 1 + stems.length, clips: clipCount, notes: noteCount,
    markers: markers.length, automationLanes: laneCount, tempoPoints: tempos.length, meterPoints: meters.length, stems: stems.length, skippedLanes: skipped,
    audioClipTracks: score.tracks.filter((t) => t.audioClips?.length).map((t) => t.id),
  } }
}

/** Encode float32 stems for `buildDawproject` from per-track [L,R] channel pairs. */
export const stemOf = (trackId: string, channels: [Float32Array, Float32Array], sampleRate: number): Stem =>
  ({ trackId, wav: encodeWav(channels, sampleRate, "float32"), frames: channels[0].length, sampleRate })

export interface DawprojectVerification { valid: boolean; errors: string[]; entries: { name: string; bytes: number }[]; tracks: number; clips: number; notes: number; markers: number; points: number; stems: number }

/** Decompress + parse every entry and check structure and id/path references. */
export function verifyDawproject(archive: Uint8Array): DawprojectVerification {
  const errors: string[] = []
  let entries: ZipEntry[] = []
  try { entries = readZip(archive) } catch (e) { errors.push((e as Error).message) }
  const byName = new Map(entries.map((e) => [e.name, e]))
  let project: XNode | undefined
  for (const [name, root] of [["metadata.xml", "MetaData"], ["project.xml", "Project"]] as const) {
    const e = byName.get(name)
    if (!e) { errors.push(`missing ${name}`); continue }
    try {
      const doc = parseXml(new TextDecoder().decode(e.data))
      if (doc.name !== root) errors.push(`${name}: root is <${doc.name}>, expected <${root}>`)
      if (name === "project.xml") project = doc
    } catch (err) { errors.push(`${name}: ${(err as Error).message}`) }
  }
  let tracks = 0, clips = 0, notes = 0, markers = 0, points = 0, stems = 0
  if (project) {
    const one = (path: string[]): XNode | undefined => path.reduce<XNode | undefined>((n, k) => n?.kids.find((c) => c.name === k), project)
    if (!one(["Transport", "Tempo"])) errors.push("project.xml: missing Transport/Tempo")
    if (!one(["Transport", "TimeSignature"])) errors.push("project.xml: missing Transport/TimeSignature")
    if (!one(["Structure"])) errors.push("project.xml: missing Structure")
    if (!one(["Arrangement", "Lanes"])) errors.push("project.xml: missing Arrangement/Lanes")
    const ids = new Set<string>()
    const walk = (x: XNode): void => { const id = x.attrs.id; if (id) { if (ids.has(id)) errors.push(`duplicate id ${id}`); ids.add(id) } x.kids.forEach(walk) }
    walk(project)
    const channels = new Set(xmlAll(project, "Channel").map((c) => c.attrs.id))
    for (const c of xmlAll(project, "Channel")) if (c.attrs.destination && !channels.has(c.attrs.destination)) errors.push(`Channel ${c.attrs.id}: unknown destination ${c.attrs.destination}`)
    for (const s of xmlAll(project, "Send")) if (!channels.has(s.attrs.destination ?? "")) errors.push(`Send ${s.attrs.id}: unknown destination`)
    const trackIds = new Set(xmlAll(project, "Track").map((t) => t.attrs.id))
    for (const l of xmlAll(project, "Lanes")) if (l.attrs.track && !trackIds.has(l.attrs.track)) errors.push(`Lanes: unknown track ${l.attrs.track}`)
    for (const t of xmlAll(project, "Target")) if (t.attrs.parameter && !ids.has(t.attrs.parameter)) errors.push(`Target: unknown parameter ${t.attrs.parameter}`)
    for (const f of xmlAll(project, "File")) {
      stems++
      const e = byName.get(f.attrs.path ?? "")
      if (!e) errors.push(`File ${f.attrs.path}: missing from archive`)
      else if (!(e.data.length >= 44 && String.fromCharCode(...e.data.subarray(0, 4)) === "RIFF")) errors.push(`File ${f.attrs.path}: not a WAV`)
    }
    tracks = trackIds.size; clips = xmlAll(project, "Clip").length; notes = xmlAll(project, "Note").length
    markers = xmlAll(project, "Marker").length; points = xmlAll(project, "Points").length
  }
  return { valid: errors.length === 0, errors, entries: entries.map((e) => ({ name: e.name, bytes: e.data.length })), tracks, clips, notes, markers, points, stems }
}
