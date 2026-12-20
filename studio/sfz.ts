// studio/sfz.ts — native SFZ v1/v2 core: deterministic parser, WAV/FLAC loading with
// automatic sample-rate conversion, trigger selection (velocity layers, crossfades,
// round-robin, keyswitches, release triggers) and procedural built-in presets.
// No RNG anywhere: round-robin is a per-(set, key) counter, built-in samples come from
// closed-form generators, and every function here is a pure function of its inputs.
// Voice DSP (interpolation, envelopes, filters) lives in devices.ts (stock.multisampler).
import { decodeWav, type Wav } from "./wav.ts"
import {
  ORCHESTRA, ORCHESTRA_LOOP_END, ORCHESTRA_LOOP_START, orchestraSample, orchestraSampleName,
  type OrchestraFamily,
} from "./orchestra.ts"

// ---- parsing ---------------------------------------------------------------

export type LoopMode = "no_loop" | "one_shot" | "loop_continuous" | "loop_sustain"
export type FilType = "lpf_1p" | "lpf_2p" | "hpf_1p" | "hpf_2p" | "bpf_2p" | "brf_2p"
export interface SfzRegion {
  sample: string
  lokey: number; hikey: number; lovel: number; hivel: number
  keycenter: number; keytrack: number // cents per key
  tune: number; transpose: number     // cents, semitones
  volumeDb: number; pan: number       // pan -100..100
  ampVeltrack: number                 // 0..1
  xfinLokey?: number; xfinHikey?: number; xfoutLokey?: number; xfoutHikey?: number
  xfinLovel?: number; xfinHivel?: number; xfoutLovel?: number; xfoutHivel?: number
  xfCurve: "power" | "gain"
  seqLength: number; seqPosition: number
  trigger: "attack" | "release"
  group: number; offBy: number; offTime: number // seconds
  swLokey?: number; swHikey?: number; swLast?: number; swDefault?: number
  swLabel?: string                    // articulation name for this region's sw_last keyswitch (Note.articulation)
  offset: number; end?: number        // sample frames at the file's own rate
  loopMode: LoopMode; loopStart?: number; loopEnd?: number
  ampeg: { delay: number; attack: number; hold: number; decay: number; sustain: number; release: number }
  cutoff?: number; resonanceDb: number; filType: FilType
  rtDecay: number                     // dB per second of held time (release triggers)
}
export interface SfzParse { regions: SfzRegion[]; warnings: string[] }

/** Opcodes the engine acts on (aliases listed with their canonical name). */
export const SFZ_OPCODES: readonly string[] = [
  "sample", "default_path", "key", "lokey", "hikey", "pitch_keycenter", "pitch_keytrack", "tune", "transpose",
  "lovel", "hivel", "xfin_lokey", "xfin_hikey", "xfout_lokey", "xfout_hikey", "xfin_lovel", "xfin_hivel",
  "xfout_lovel", "xfout_hivel", "xf_keycurve", "xf_velcurve", "amp_veltrack", "volume", "pan",
  "seq_length", "seq_position", "trigger", "rt_decay", "group", "off_by", "off_time",
  "sw_lokey", "sw_hikey", "sw_last", "sw_default", "sw_label", "offset", "end", "loop_mode", "loop_start", "loop_end",
  "ampeg_delay", "ampeg_attack", "ampeg_hold", "ampeg_decay", "ampeg_sustain", "ampeg_release",
  "cutoff", "resonance", "fil_type",
]
const ALIAS: Record<string, string> = {
  loopmode: "loop_mode", loopstart: "loop_start", loopend: "loop_end", filtype: "fil_type", pitch: "tune",
  lorand: "", hirand: "", // RNG selection is intentionally unsupported (deterministic engine)
}
const NOTE = /^([a-gA-G])([#b]?)(-?\d+)$/
const SEMI: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }

/** "c4" → 60 (SFZ convention: c4 is middle C), "c#4"/"db4" → 61, or a plain 0..127 integer. */
export function noteNumber(v: string): number {
  const m = NOTE.exec(v.trim())
  if (m) {
    const n = (Number(m[3]) + 1) * 12 + SEMI[m[1]!.toLowerCase()]! + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0)
    if (n < 0 || n > 127) throw Error(`SFZ: note out of range: ${v}`)
    return n
  }
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0 || n > 127) throw Error(`SFZ: bad key value: ${v}`)
  return n
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, "")
}

const HEADER = /<(control|global|master|group|region|curve|effect|midi|sample)>/g
const OPCODE = /([A-Za-z_][A-Za-z0-9_]*)=/g

function parseOpcodes(body: string): [string, string][] {
  const hits: { name: string; at: number; end: number }[] = []
  OPCODE.lastIndex = 0
  for (let m = OPCODE.exec(body); m; m = OPCODE.exec(body)) hits.push({ name: m[1]!, at: m.index, end: m.index + m[0].length })
  return hits.map((h, i) => [h.name, body.slice(h.end, i + 1 < hits.length ? hits[i + 1]!.at : body.length).trim()])
}

const num = (name: string, v: string): number => {
  const n = Number(v)
  if (!Number.isFinite(n)) throw Error(`SFZ: ${name} must be a number, got ${JSON.stringify(v)}`)
  return n
}
const int = (name: string, v: string, lo: number, hi: number): number => {
  const n = num(name, v)
  if (!Number.isInteger(n) || n < lo || n > hi) throw Error(`SFZ: ${name} must be an integer ${lo}..${hi}, got ${v}`)
  return n
}

/** Parse SFZ text. Unknown opcodes are reported in `warnings` (deterministic order), never silently applied. */
export function parseSfz(input: string): SfzParse {
  const maxText = 4 * 1024 * 1024
  if (input.length > maxText) throw Error("SFZ: mapping exceeds 4 Mi characters")
  const warnings: string[] = []
  const seen = new Set<string>()
  const warn = (w: string) => {
    if (!seen.has(w)) { seen.add(w); warnings.push(w) }
  }
  let text = stripComments(input.replace(/\r\n?/g, "\n"))
  const defs: [string, string][] = []
  text = text.replace(/^[ \t]*#define[ \t]+(\$[A-Za-z0-9_]+)[ \t]+(.*)$/gm, (_m, k: string, v: string) => { defs.push([k, v.trim()]); return "" })
  if (/^[ \t]*#include/m.test(text)) throw Error("SFZ: #include is not supported (inline the file)")
  // Bound substitution before allocating expanded text, including nested aliases.
  let scanBudget = 64 * 1024 * 1024
  for (const [k, v] of defs.sort((a, b) => b[0].length - a[0].length)) {
    scanBudget -= text.length
    if (scanBudget < 0) throw Error("SFZ: too much macro expansion work")
    let length = text.length
    text = text.replaceAll(k, () => {
      length += v.length - k.length
      if (length > maxText) throw Error("SFZ: expanded mapping exceeds 4 Mi characters")
      return v
    })
  }

  type Scope = Map<string, string>
  let global: Scope = new Map(), master: Scope = new Map(), group: Scope = new Map()
  let defaultPath = ""
  const regions: SfzRegion[] = []
  const parts: { header: string; body: string }[] = []
  HEADER.lastIndex = 0
  let last: { header: string; at: number } | null = null
  for (let m = HEADER.exec(text); m; m = HEADER.exec(text)) {
    if (last) parts.push({ header: last.header, body: text.slice(last.at, m.index) })
    else if (text.slice(0, m.index).trim()) warn("opcodes before the first header ignored")
    last = { header: m[1]!, at: m.index + m[0].length }
  }
  if (last) parts.push({ header: last.header, body: text.slice(last.at) })
  else if (text.trim()) throw Error("SFZ: no <region> headers found")

  for (const { header, body } of parts) {
    const scope: Scope = new Map()
    for (const [raw, value] of parseOpcodes(body)) {
      const name = ALIAS[raw] ?? raw
      if (name === "") { warn(`unsupported opcode ${raw}`); continue }
      scope.set(name, value)
    }
    if (header === "control") { defaultPath = (scope.get("default_path") ?? "").replace(/\\/g, "/"); continue }
    if (header === "global") { global = scope; master = new Map(); group = new Map(); continue }
    if (header === "master") { master = scope; group = new Map(); continue }
    if (header === "group") { group = scope; continue }
    if (header !== "region") { warn(`unsupported header <${header}>`); continue }
    const op = new Map<string, string>([...global, ...master, ...group, ...scope])
    const r = regionFrom(op, defaultPath, warn)
    if (r) regions.push(r)
  }
  if (!regions.length) throw Error("SFZ: no playable <region> found")
  return { regions, warnings }
}

function regionFrom(op: Map<string, string>, defaultPath: string, warn: (w: string) => void): SfzRegion | null {
  const known = new Set(SFZ_OPCODES)
  for (const k of op.keys()) if (!known.has(k)) warn(`unsupported opcode ${k}`)
  const get = (k: string): string | undefined => op.get(k)
  const key = (k: string): number | undefined => { const v = get(k); return v === undefined ? undefined : noteNumber(v) }
  const sample = get("sample")
  if (sample === undefined || sample === "") { warn("region without sample skipped"); return null }
  const single = key("key")
  const lokey = key("lokey") ?? single ?? 0
  const hikey = key("hikey") ?? single ?? 127
  if (lokey > hikey) throw Error(`SFZ: lokey ${lokey} > hikey ${hikey}`)
  const lovel = get("lovel") === undefined ? 0 : int("lovel", get("lovel")!, 0, 127)
  const hivel = get("hivel") === undefined ? 127 : int("hivel", get("hivel")!, 0, 127)
  if (lovel > hivel) throw Error(`SFZ: lovel ${lovel} > hivel ${hivel}`)
  const n = (k: string, d: number): number => (get(k) === undefined ? d : num(k, get(k)!))
  const trig = get("trigger") ?? "attack"
  if (trig !== "attack" && trig !== "release" && trig !== "release_key") warn(`trigger=${trig} treated as attack`)
  const lm = get("loop_mode") ?? "no_loop"
  if (lm !== "no_loop" && lm !== "one_shot" && lm !== "loop_continuous" && lm !== "loop_sustain")
    throw Error(`SFZ: unsupported loop_mode ${lm}`)
  const ft = get("fil_type") ?? "lpf_2p"
  if (!["lpf_1p", "lpf_2p", "hpf_1p", "hpf_2p", "bpf_2p", "brf_2p"].includes(ft)) throw Error(`SFZ: unsupported fil_type ${ft}`)
  const curve = (k: string) => get(k) === "gain" ? "gain" : "power"
  const seqLength = get("seq_length") === undefined ? 1 : int("seq_length", get("seq_length")!, 1, 128)
  const seqPosition = get("seq_position") === undefined ? 1 : int("seq_position", get("seq_position")!, 1, 128)
  if (seqPosition > seqLength) throw Error(`SFZ: seq_position ${seqPosition} > seq_length ${seqLength}`)
  const sustain = n("ampeg_sustain", 100)
  const posn = (k: string): number | undefined => (get(k) === undefined ? undefined : Math.max(0, int(k, get(k)!, 0, 2 ** 31)))
  const r: SfzRegion = {
    sample: (defaultPath + sample).replace(/\\/g, "/").replace(/^\.\//, ""),
    lokey, hikey, lovel, hivel,
    keycenter: key("pitch_keycenter") ?? single ?? 60,
    keytrack: n("pitch_keytrack", 100),
    tune: n("tune", 0), transpose: n("transpose", 0),
    volumeDb: n("volume", 0), pan: Math.max(-100, Math.min(100, n("pan", 0))),
    ampVeltrack: Math.max(0, Math.min(1, n("amp_veltrack", 100) / 100)),
    xfinLokey: key("xfin_lokey"), xfinHikey: key("xfin_hikey"), xfoutLokey: key("xfout_lokey"), xfoutHikey: key("xfout_hikey"),
    xfinLovel: get("xfin_lovel") === undefined ? undefined : int("xfin_lovel", get("xfin_lovel")!, 0, 127),
    xfinHivel: get("xfin_hivel") === undefined ? undefined : int("xfin_hivel", get("xfin_hivel")!, 0, 127),
    xfoutLovel: get("xfout_lovel") === undefined ? undefined : int("xfout_lovel", get("xfout_lovel")!, 0, 127),
    xfoutHivel: get("xfout_hivel") === undefined ? undefined : int("xfout_hivel", get("xfout_hivel")!, 0, 127),
    xfCurve: curve("xf_velcurve") === "gain" || curve("xf_keycurve") === "gain" ? "gain" : "power",
    seqLength, seqPosition,
    trigger: trig === "release" || trig === "release_key" ? "release" : "attack",
    group: get("group") === undefined ? 0 : int("group", get("group")!, 0, 2 ** 31),
    offBy: get("off_by") === undefined ? 0 : int("off_by", get("off_by")!, 0, 2 ** 31),
    offTime: Math.max(0.001, n("off_time", 0.006)),
    swLokey: key("sw_lokey"), swHikey: key("sw_hikey"), swLast: key("sw_last"), swDefault: key("sw_default"), swLabel: get("sw_label")?.trim().toLowerCase() || undefined,
    offset: posn("offset") ?? 0, end: posn("end"),
    loopMode: lm, loopStart: posn("loop_start"), loopEnd: posn("loop_end"),
    ampeg: {
      delay: Math.max(0, n("ampeg_delay", 0)), attack: Math.max(0, n("ampeg_attack", 0)), hold: Math.max(0, n("ampeg_hold", 0)),
      decay: Math.max(0, n("ampeg_decay", 0)), sustain: Math.max(0, Math.min(1, sustain / 100)),
      release: Math.max(0, n("ampeg_release", 0)),
    },
    cutoff: get("cutoff") === undefined ? undefined : Math.max(10, num("cutoff", get("cutoff")!)),
    resonanceDb: n("resonance", 0), filType: ft as FilType,
    rtDecay: Math.max(0, n("rt_decay", 0)),
  }
  return r
}

// ---- trigger selection -------------------------------------------------------

export interface Hit<R extends SfzRegion> { region: R; index: number; gain: number }

const xfade = (x: number, a: number | undefined, b: number | undefined, dir: "in" | "out", curve: "power" | "gain"): number => {
  if (a === undefined || b === undefined || a === b) return 1
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  const u = dir === "in" ? t : 1 - t
  return curve === "power" ? Math.sqrt(u) : u
}

/**
 * Deterministic region selector. Feed it note-on / release events in time order; it keeps
 * only the keyswitch state and the round-robin counters (per set and per key).
 */
export class SfzTrigger<R extends SfzRegion> {
  swLast: number | undefined
  readonly #counters = new Map<string, number>()
  readonly #sw: [number, number][]
  constructor(readonly regions: readonly R[]) {
    this.swLast = regions.find((r) => r.swDefault !== undefined)?.swDefault
    this.#sw = regions.filter((r) => r.swLokey !== undefined && r.swHikey !== undefined).map((r) => [r.swLokey!, r.swHikey!])
  }
  #select(trigger: "attack" | "release", pitch: number, vel: number): Hit<R>[] {
    const hits: Hit<R>[] = []
    const sets = new Map<string, number>()
    this.regions.forEach((r, index) => {
      if (r.trigger !== trigger || pitch < r.lokey || pitch > r.hikey || vel < r.lovel || vel > r.hivel) return
      if (r.swLast !== undefined && r.swLast !== this.swLast) return
      if (r.seqLength > 1) {
        const k = `${trigger}|${pitch}|${r.lokey}|${r.hikey}|${r.lovel}|${r.hivel}|${r.seqLength}|${r.swLast ?? ""}`
        if (!sets.has(k)) sets.set(k, this.#counters.get(k) ?? 0)
        if ((sets.get(k)! % r.seqLength) + 1 !== r.seqPosition) return
      }
      const gain = xfade(vel, r.xfinLovel, r.xfinHivel, "in", r.xfCurve) * xfade(vel, r.xfoutLovel, r.xfoutHivel, "out", r.xfCurve)
        * xfade(pitch, r.xfinLokey, r.xfinHikey, "in", r.xfCurve) * xfade(pitch, r.xfoutLokey, r.xfoutHikey, "out", r.xfCurve)
      if (gain > 0) hits.push({ region: r, index, gain })
    })
    for (const [k, c] of sets) this.#counters.set(k, c + 1)
    return hits
  }
  /** Note.articulation → keyswitch: an `sw_label` name, else a note name / number inside a keyswitch range. Unknown names are ignored. */
  articulate(name: string): void {
    const n = name.trim().toLowerCase()
    let key = this.regions.find((r) => r.swLabel === n && r.swLast !== undefined)?.swLast
    if (key === undefined) { try { key = noteNumber(n) } catch { return } }
    if (this.#sw.some(([lo, hi]) => key! >= lo && key! <= hi)) this.swLast = key
  }
  /** Clear keyswitch and round-robin position back to the initial state. */
  reset(): void {
    this.swLast = this.regions.find((r) => r.swDefault !== undefined)?.swDefault
    this.#counters.clear()
  }
  /** Note-on: updates the keyswitch, then returns attack regions to start. */
  noteOn(pitch: number, vel: number): Hit<R>[] {
    if (this.#sw.some(([lo, hi]) => pitch >= lo && pitch <= hi)) this.swLast = pitch
    return this.#select("attack", pitch, vel)
  }
  /** Note-off: release-trigger regions, attenuated by rt_decay × held seconds. */
  noteOff(pitch: number, vel: number, heldSeconds: number): Hit<R>[] {
    const hits = this.#select("release", pitch, vel)
    for (const h of hits) h.gain *= 10 ** (-h.region.rtDecay * Math.max(0, heldSeconds) / 20)
    return hits
  }
}

export interface PlanNote { start: number; dur: number; pitch: number; velocity: number; articulation?: string }
export interface TriggerEvent<R extends SfzRegion> { frame: number; on: boolean; note: number; pitch: number; velocity: number; swLast: number | undefined; hits: Hit<R>[] }
/** Replay a note list through a fresh selector: exactly the calls (and order) the device makes. */
export function replayTriggers<R extends SfzRegion>(regions: readonly R[], notes: readonly PlanNote[], sampleRate: number): TriggerEvent<R>[] {
  const trig = new SfzTrigger(regions)
  const ev: { frame: number; on: boolean; i: number }[] = []
  notes.forEach((n, i) => { ev.push({ frame: n.start, on: true, i }); ev.push({ frame: n.start + n.dur, on: false, i }) })
  ev.sort((a, b) => a.frame - b.frame || Number(a.on) - Number(b.on) || a.i - b.i)
  return ev.map((e) => {
    const n = notes[e.i]!
    if (e.on && n.articulation) trig.articulate(n.articulation)
    const hits = e.on ? trig.noteOn(n.pitch, n.velocity) : trig.noteOff(n.pitch, n.velocity, n.dur / sampleRate)
    return { frame: e.frame, on: e.on, note: e.i, pitch: n.pitch, velocity: n.velocity, swLast: trig.swLast, hits }
  })
}
/** Group trigger frames of every note, for cross-track choke planning. */
export function planTriggers<R extends SfzRegion>(regions: readonly R[], notes: readonly PlanNote[], sampleRate: number): { frame: number; group: number }[] {
  return replayTriggers(regions, notes, sampleRate).flatMap((e) => e.hits.filter((h) => h.region.group > 0).map((h) => ({ frame: e.frame, group: h.region.group })))
}

// ---- audio decode: WAV + FLAC --------------------------------------------------

class Bits {
  p = 0 // bit position
  constructor(readonly b: Uint8Array) {}
  bits(n: number): number {
    let v = 0
    for (let left = n; left > 0;) {
      const byte = this.b[this.p >> 3]
      if (byte === undefined) throw Error("FLAC: truncated stream")
      const avail = 8 - (this.p & 7), take = Math.min(avail, left)
      v = v * 2 ** take + ((byte >> (avail - take)) & ((1 << take) - 1))
      this.p += take; left -= take
    }
    return v
  }
  signed(n: number): number { const v = this.bits(n); return n > 0 && v >= 2 ** (n - 1) ? v - 2 ** n : v }
  unary(): number { let q = 0; while (this.bits(1) === 0) q++; return q }
  align(): void { this.p = (this.p + 7) & ~7 }
  utf8(): number {
    const first = this.bits(8)
    if (first < 0x80) return first
    let extra = 0
    while ((first << extra) & 0x80 && extra < 8) extra++
    let v = first & ((1 << (7 - extra)) - 1)
    for (let i = 1; i < extra; i++) v = v * 64 + (this.bits(8) & 0x3f)
    return v
  }
}

const FLAC_RATES = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000]

/** Pure-TS FLAC decoder (8..24-bit, up to 8 channels, CONSTANT/VERBATIM/FIXED/LPC, all stereo modes). CRCs are not verified. */
export function decodeFlac(bytes: Uint8Array): Wav {
  const b = new Bits(bytes)
  if (bytes.length < 42 || String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) !== "fLaC") throw Error("Not a FLAC file")
  b.p = 32
  let sampleRate = 0, channels = 0, bps = 0, total = 0
  for (let last = false; !last;) {
    last = b.bits(1) === 1
    const type = b.bits(7), len = b.bits(24)
    if (type === 0) {
      b.bits(16); b.bits(16); b.bits(24); b.bits(24)
      sampleRate = b.bits(20); channels = b.bits(3) + 1; bps = b.bits(5) + 1; total = b.bits(36)
      b.p += 128
    } else b.p += len * 8
  }
  if (!sampleRate) throw Error("FLAC: missing STREAMINFO")
  if (total * channels > 64 * 1024 ** 2) throw Error("FLAC: decoded audio exceeds 256 MiB")
  if (bps < 8 || bps > 24) throw Error(`FLAC: unsupported bit depth ${bps}`)
  const out: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(total))
  let at = 0
  while (at < total && (b.p >> 3) + 4 < bytes.length) {
    if (b.bits(14) !== 0x3ffe) throw Error("FLAC: lost frame sync")
    b.bits(1); b.bits(1)
    const bsCode = b.bits(4), srCode = b.bits(4), chCode = b.bits(4), szCode = b.bits(3)
    b.bits(1); b.utf8()
    const blockSize = bsCode === 1 ? 192 : bsCode >= 2 && bsCode <= 5 ? 576 << (bsCode - 2)
      : bsCode === 6 ? b.bits(8) + 1 : bsCode === 7 ? b.bits(16) + 1 : bsCode >= 8 ? 256 << (bsCode - 8) : 0
    if (!blockSize) throw Error("FLAC: reserved block size")
    if (srCode === 12) b.bits(8); else if (srCode === 13 || srCode === 14) b.bits(16)
    else if (srCode === 15 || (srCode !== 0 && FLAC_RATES[srCode] === undefined)) throw Error("FLAC: invalid sample rate code")
    b.bits(8)
    const fbps = szCode === 0 ? bps : ({ 1: 8, 2: 12, 4: 16, 5: 20, 6: 24 } as Record<number, number>)[szCode]
    if (fbps === undefined) throw Error("FLAC: unsupported sample size")
    const nch = chCode < 8 ? chCode + 1 : 2
    if (chCode > 10 || nch !== channels) throw Error("FLAC: channel layout mismatch")
    const chans: Float64Array[] = []
    for (let c = 0; c < nch; c++) {
      const side = (chCode === 8 && c === 1) || (chCode === 9 && c === 0) || (chCode === 10 && c === 1)
      chans.push(subframe(b, blockSize, fbps + (side ? 1 : 0)))
    }
    b.align(); b.bits(16)
    const n = Math.min(blockSize, total - at)
    const scale = 1 / 2 ** (fbps - 1)
    for (let i = 0; i < n; i++) {
      if (chCode === 8) { out[0]![at + i] = chans[0]![i]! * scale; out[1]![at + i] = (chans[0]![i]! - chans[1]![i]!) * scale }
      else if (chCode === 9) { out[0]![at + i] = (chans[1]![i]! + chans[0]![i]!) * scale; out[1]![at + i] = chans[1]![i]! * scale }
      else if (chCode === 10) {
        const s = chans[1]![i]!, m = chans[0]![i]! * 2 + (s & 1)
        out[0]![at + i] = ((m + s) / 2) * scale; out[1]![at + i] = ((m - s) / 2) * scale
      } else for (let c = 0; c < nch; c++) out[c]![at + i] = chans[c]![i]! * scale
    }
    at += blockSize
  }
  if (at < total) throw Error("FLAC: stream ended early")
  return { channels: out, sampleRate }
}

function subframe(b: Bits, n: number, bps: number): Float64Array {
  if (b.bits(1) !== 0) throw Error("FLAC: bad subframe padding")
  const type = b.bits(6)
  let wasted = 0
  if (b.bits(1)) wasted = b.unary() + 1
  const bits = bps - wasted
  const x = new Float64Array(n)
  if (type === 0) x.fill(b.signed(bits))
  else if (type === 1) for (let i = 0; i < n; i++) x[i] = b.signed(bits)
  else if (type >= 8 && type <= 12) {
    const order = type - 8
    for (let i = 0; i < order; i++) x[i] = b.signed(bits)
    residual(b, x, n, order)
    for (let i = order; i < n; i++) {
      const a = x[i - 1] ?? 0, c = x[i - 2] ?? 0, d = x[i - 3] ?? 0, e = x[i - 4] ?? 0
      const pred = order === 0 ? 0 : order === 1 ? a : order === 2 ? 2 * a - c : order === 3 ? 3 * a - 3 * c + d : 4 * a - 6 * c + 4 * d - e
      x[i] += pred
    }
  } else if (type >= 32) {
    const order = (type & 31) + 1
    for (let i = 0; i < order; i++) x[i] = b.signed(bits)
    const prec = b.bits(4) + 1
    if (prec === 16) throw Error("FLAC: invalid LPC precision")
    const shift = b.signed(5)
    if (shift < 0) throw Error("FLAC: negative LPC shift")
    const coef: number[] = []
    for (let i = 0; i < order; i++) coef.push(b.signed(prec))
    residual(b, x, n, order)
    const div = 2 ** shift
    for (let i = order; i < n; i++) {
      let s = 0
      for (let j = 0; j < order; j++) s += coef[j]! * x[i - 1 - j]!
      x[i] += Math.floor(s / div)
    }
  } else throw Error("FLAC: reserved subframe type")
  if (wasted) for (let i = 0; i < n; i++) x[i] = x[i]! * 2 ** wasted
  return x
}

function residual(b: Bits, x: Float64Array, n: number, order: number): void {
  const method = b.bits(2)
  if (method > 1) throw Error("FLAC: reserved residual coding")
  const po = b.bits(4), parts = 1 << po
  const esc = method === 0 ? 15 : 31, pbits = method === 0 ? 4 : 5
  let i = order
  for (let p = 0; p < parts; p++) {
    const count = (n >> po) - (p === 0 ? order : 0)
    const k = b.bits(pbits)
    if (k === esc) {
      const nb = b.bits(5)
      for (let j = 0; j < count; j++) x[i++] = nb ? b.signed(nb) : 0
    } else for (let j = 0; j < count; j++) {
      const v = b.unary() * 2 ** k + (k ? b.bits(k) : 0)
      x[i++] = v % 2 === 0 ? v / 2 : -(v + 1) / 2
    }
  }
}

/** WAV (PCM 8/16/24/32, float32/64) or FLAC by magic bytes. */
export function decodeAudio(bytes: Uint8Array): Wav {
  const tag = String.fromCharCode(...bytes.subarray(0, 4))
  if (tag === "fLaC") return decodeFlac(bytes)
  if (tag === "RIFF") return decodeWav(bytes)
  throw Error("unsupported audio container (expected WAV or FLAC)")
}

// ---- sample-rate conversion ------------------------------------------------------

const blackmanHarris = (x: number): number => { // x in -1..1
  const t = Math.PI * (x + 1)
  return 0.35875 - 0.48829 * Math.cos(t) + 0.14128 * Math.cos(2 * t) - 0.01168 * Math.cos(3 * t)
}
/** Windowed-sinc weights for taps at distances (k - frac), k = 1-half..half; low-passed at fc (≤1, fraction of Nyquist). Sum-normalised. */
export function sincWeights(frac: number, fc: number, half: number, out: Float64Array | Float32Array): void {
  let sum = 0
  for (let k = 0; k < 2 * half; k++) {
    const d = k + 1 - half - frac
    const a = Math.PI * fc * d
    const w = (Math.abs(d) < 1e-12 ? 1 : Math.sin(a) / a) * fc * blackmanHarris(d / half)
    out[k] = w; sum += w
  }
  for (let k = 0; k < 2 * half; k++) out[k] = out[k]! / sum
}

const SRC_HALF = 16
const SRC_PHASES = 2048
/** Band-limited windowed-sinc resample from → to Hz (32 taps, 2048 sub-sample phases). Deterministic. */
export function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x
  const n = Math.floor((x.length * to) / from)
  const fc = Math.min(1, to / from) * 0.95
  const table = new Float32Array((SRC_PHASES + 1) * 2 * SRC_HALF)
  const row = new Float64Array(2 * SRC_HALF)
  for (let p = 0; p <= SRC_PHASES; p++) { sincWeights(p / SRC_PHASES, fc, SRC_HALF, row); table.set(row, p * 2 * SRC_HALF) }
  const out = new Float32Array(n)
  for (let j = 0; j < n; j++) {
    const t = (j * from) / to
    const i0 = Math.floor(t)
    const base = Math.round((t - i0) * SRC_PHASES) * 2 * SRC_HALF
    let s = 0
    for (let k = 0; k < 2 * SRC_HALF; k++) {
      const idx = i0 + k + 1 - SRC_HALF
      if (idx >= 0 && idx < x.length) s += x[idx]! * table[base + k]!
    }
    out[j] = s
  }
  return out
}

// ---- instruments -------------------------------------------------------------------

export interface LoadedRegion extends SfzRegion {
  data: [Float32Array, Float32Array] // at the session rate
  offsetF: number; endF: number; loopStartF: number; loopEndF: number // session-rate frames
}
export interface Instrument {
  name: string
  sampleRate: number
  regions: LoadedRegion[]
  warnings: string[]
}
export interface InstrumentSource {
  name: string
  sfz: string
  /** Sample bytes by SFZ sample name (pack files, project assets). Built-in gen/ names need no entry. */
  files?: ReadonlyMap<string, Uint8Array>
}

const decodedCache = new Map<string, Wav>() // built-in generators only: pure functions of their name

function sampleWav(name: string, files: InstrumentSource["files"]): Wav {
  const hit = files?.get(name)
  if (hit) return decodeAudio(hit)
  const builtin = builtinSample(name)
  if (builtin) {
    let w = decodedCache.get(name)
    if (!w) { w = builtin; decodedCache.set(name, w) }
    return w
  }
  throw Error(`multisampler: missing sample ${name}`)
}

/** Parse, decode (WAV/FLAC), and convert every sample to `sampleRate`. Loop/offset/end opcodes are rescaled. */
export function loadInstrument(src: InstrumentSource, sampleRate: number): Instrument {
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 384_000) throw Error(`rate must be an integer 1..384000, got ${sampleRate}`)
  const parsed = parseSfz(src.sfz)
  const converted = new Map<string, { data: [Float32Array, Float32Array]; scale: number }>()
  let remaining = 64 * 1024 ** 2 // 256 MiB of Float32 sample storage per instrument
  const regions = parsed.regions.map((r): LoadedRegion => {
    let c = converted.get(r.sample)
    if (!c) {
      const w = sampleWav(r.sample, src.files)
      const frames = Math.floor(w.channels[0].length * sampleRate / w.sampleRate)
      if (!frames || !Number.isSafeInteger(frames)) throw Error("SFZ: invalid sample duration")
      remaining -= frames * Math.min(2, w.channels.length)
      if (remaining < 0) throw Error("SFZ: converted samples exceed 256 MiB")
      const left = resample(w.channels[0]!, w.sampleRate, sampleRate)
      const right = w.channels[1] ? resample(w.channels[1], w.sampleRate, sampleRate) : left
      c = { data: [left, right], scale: sampleRate / w.sampleRate }
      converted.set(r.sample, c)
    }
    const len = c.data[0].length
    const f = (v: number) => Math.round(v * c!.scale)
    const offsetF = Math.min(f(r.offset), Math.max(0, len - 1))
    const endF = r.end === undefined ? len : Math.max(offsetF + 1, Math.min(len, f(r.end) + 1))
    const loopStartF = r.loopStart === undefined ? offsetF : Math.max(offsetF, Math.min(endF - 1, f(r.loopStart)))
    const loopEndF = r.loopEnd === undefined ? endF : Math.max(loopStartF + 1, Math.min(endF, f(r.loopEnd) + 1))
    return { ...r, data: c.data, offsetF, endF, loopStartF, loopEndF }
  })
  return { name: src.name, sampleRate, regions, warnings: parsed.warnings }
}

// ---- packs ------------------------------------------------------------------------

export const PACK_FORMAT = "soundloop-sfz-pack/1"
export interface PackArtifact { format: typeof PACK_FORMAT; sfz: string; files: Record<string, string> } // files: name -> base64

export function encodePack(sfz: string, files: Record<string, Uint8Array>): Uint8Array {
  const out: PackArtifact = { format: PACK_FORMAT, sfz, files: {} }
  for (const k of Object.keys(files).sort()) out.files[k] = Buffer.from(files[k]!).toString("base64")
  return new TextEncoder().encode(JSON.stringify(out))
}

/** Read a pack artifact (the SHA-256-pinned bytes the package cache stores). */
export function decodePack(bytes: Uint8Array): InstrumentSource {
  let raw: PackArtifact
  try { raw = JSON.parse(new TextDecoder().decode(bytes)) as PackArtifact } catch { throw Error("pack artifact is not JSON") }
  if (raw?.format !== PACK_FORMAT || typeof raw.sfz !== "string" || typeof raw.files !== "object" || raw.files === null)
    throw Error(`pack artifact must be ${PACK_FORMAT}`)
  const files = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(raw.files)) {
    if (typeof v !== "string") throw Error(`pack file ${k} must be base64`)
    files.set(k, new Uint8Array(Buffer.from(v, "base64")))
  }
  return { name: "pack", sfz: raw.sfz, files }
}

// ---- built-in procedural presets ------------------------------------------------------
// No binaries in git: every sample is a closed-form function of its name, generated at 44.1 kHz
// on purpose so the default path exercises sample-rate conversion.

const GEN_RATE = 44100
const TARGET_RMS_DB = -16 // × velocity 100 (-2.1 dB) ≈ -18 dBFS

const lcg = (seed: number) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2147483648 - 1 } }

function finish(x: Float32Array, rmsWindow: number, peakCeiling = Infinity): Wav {
  let mean = 0
  for (const v of x) mean += v
  mean /= x.length
  let p = 0
  const w = Math.min(x.length, rmsWindow)
  for (let i = 0; i < x.length; i++) x[i] -= mean
  for (let i = 0; i < w; i++) p += x[i]! * x[i]!
  const g = 10 ** (TARGET_RMS_DB / 20) / Math.sqrt(p / w)
  const fade = 64
  let peak = 0
  for (let i = 0; i < x.length; i++) {
    const edge = Math.min(1, i / fade, (x.length - 1 - i) / fade)
    x[i] = x[i]! * g * edge
    peak = Math.max(peak, Math.abs(x[i]!))
  }
  if (peak > peakCeiling) {
    const scale = peakCeiling / peak
    for (let i = 0; i < x.length; i++) x[i] = x[i]! * scale
  }
  return { channels: [x], sampleRate: GEN_RATE }
}

const KEY_CENTERS = [36, 48, 60, 72, 84, 96, 108]
const KEY_LAYERS = ["soft", "mid", "hard"] as const

function pianoNote(center: number, layer: number): Wav {
  const hz = 440 * 2 ** ((center - 69) / 12)
  const n = Math.round(2.2 * GEN_RATE)
  const x = new Float32Array(n)
  const partials = 5 + layer * 3
  for (let h = 1; h <= partials; h++) {
    const f = hz * h * Math.sqrt(1 + 0.0004 * h * h)
    if (f > 16000) break
    const amp = 1 / h ** (1.3 - 0.15 * layer), tau = (1.6 / (1 + 0.35 * h)) * GEN_RATE
    for (let i = 0; i < n; i++) x[i] += amp * Math.exp(-i / tau) * Math.sin((2 * Math.PI * f * i) / GEN_RATE + h)
  }
  return finish(x, Math.round(0.5 * GEN_RATE))
}

function noiseBurst(seed: number, ms: number, tauMs: number, lowpass: number): Wav {
  const n = Math.round((ms / 1000) * GEN_RATE), r = lcg(seed), x = new Float32Array(n)
  let y = 0
  for (let i = 0; i < n; i++) { y += (r() - y) * lowpass; x[i] = y * Math.exp(-i / ((tauMs / 1000) * GEN_RATE)) }
  return finish(x, n)
}

function drum(kind: string, layer: number, rr: number): Wav {
  const n = Math.round((kind === "openhat" ? 0.9 : kind === "kick" ? 0.45 : 0.35) * GEN_RATE)
  const x = new Float32Array(n), r = lcg(1000 + layer * 17 + rr * 101 + kind.length)
  const bright = 0.6 + 0.2 * layer
  let ph = 0
  for (let i = 0; i < n; i++) {
    const t = i / GEN_RATE
    if (kind === "kick") {
      ph += (2 * Math.PI * (48 + (95 + 25 * layer + 6 * rr) * Math.exp(-t * 38))) / GEN_RATE
      x[i] = Math.sin(ph) * Math.exp(-t * 7) + 0.25 * bright * r() * Math.exp(-t * 120)
    } else if (kind === "snare") {
      x[i] = 0.55 * Math.sin(2 * Math.PI * (185 + 6 * rr) * t) * Math.exp(-t * 18) + bright * r() * Math.exp(-t * (14 + 2 * rr))
    } else {
      const decay = kind === "openhat" ? 4.5 : 38
      let m = 0
      for (const f of [2400, 3510, 4620, 5890, 7340, 9120]) m += Math.sign(Math.sin(2 * Math.PI * f * t))
      x[i] = (m / 6) * 0.5 * Math.exp(-t * decay) + 0.5 * r() * Math.exp(-t * decay)
    }
  }
  return finish(x, Math.round(0.25 * GEN_RATE), 0.85)
}

/** Built-in sample by SFZ name (`gen/...`), or undefined for any other name. */
export function builtinSample(name: string): Wav | undefined {
  let m = /^gen\/key_(\d+)_(soft|mid|hard)\.wav$/.exec(name)
  if (m) return pianoNote(Number(m[1]), KEY_LAYERS.indexOf(m[2] as "soft"))
  if (name === "gen/key_release.wav") return noiseBurst(7, 180, 45, 0.25)
  m = /^gen\/(kick|snare|closedhat|openhat)_v(\d)_rr(\d)\.wav$/.exec(name)
  if (m) return drum(m[1]!, Number(m[2]), Number(m[3]))
  if (name.startsWith("gen/")) return orchestraSample(name)
  return undefined
}

function keysSfz(): string {
  const lines = ["// stock.keys: procedural 7-zone, 3-layer piano-like preset with velocity crossfades, release noise and keyswitches",
    "<global> amp_veltrack=100 ampeg_release=0.35 ampeg_attack=0.002"]
  const layerVel: [number, number][] = [[1, 60], [40, 100], [80, 127]]
  for (const [art, label] of [[24, "sustain"], [25, "staccato"]] as const) {
    lines.push(`<group> // ${label}`, `sw_lokey=24 sw_hikey=25 sw_default=24 sw_last=${art} sw_label=${label}`,
      art === 25 ? "ampeg_decay=0.12 ampeg_sustain=0 ampeg_release=0.05" : "ampeg_release=0.35")
    KEY_CENTERS.forEach((c, z) => {
      const lo = z === 0 ? 26 : c - 2, hi = z === KEY_CENTERS.length - 1 ? 127 : KEY_CENTERS[z + 1]! - 3
      KEY_LAYERS.forEach((layer, l) => {
        const [lv, hv] = layerVel[l]!
        const xin = l > 0 ? ` xfin_lovel=${lv} xfin_hivel=${layerVel[l - 1]![1]}` : ""
        const xout = l < 2 ? ` xfout_lovel=${layerVel[l + 1]![0]} xfout_hivel=${hv}` : ""
        lines.push(`<region> sample=gen/key_${c}_${layer}.wav lokey=${lo} hikey=${hi} pitch_keycenter=${c} lovel=${lv} hivel=${hv}${xin}${xout}`)
      })
    })
  }
  lines.push("<group> trigger=release rt_decay=6 volume=-14 ampeg_release=0.1",
    "<region> sample=gen/key_release.wav lokey=26 hikey=127 pitch_keycenter=60 pitch_keytrack=0 loop_mode=one_shot")
  return lines.join("\n")
}

function kitSfz(): string {
  const lines = ["// stock.kit: procedural drum kit: velocity layers, 2-way round-robin, hat choke (group/off_by)",
    "<global> loop_mode=one_shot amp_veltrack=100 pitch_keytrack=0 ampeg_release=0.03"]
  const voices: [string, number, number, string][] = [["kick", 36, 3, ""], ["snare", 38, 3, ""], ["closedhat", 42, 2, "group=2"], ["openhat", 46, 2, "group=1 off_by=2"]]
  for (const [kind, key, layers, extra] of voices) {
    lines.push(`<group> lokey=${key} hikey=${key} pitch_keycenter=${key} ${extra}`)
    for (let l = 0; l < layers; l++) {
      const lv = Math.floor((127 * l) / layers) + 1, hv = Math.floor((127 * (l + 1)) / layers)
      for (let rr = 1; rr <= 2; rr++)
        lines.push(`<region> sample=gen/${kind}_v${l}_rr${rr}.wav lovel=${lv} hivel=${hv} seq_length=2 seq_position=${rr}`)
    }
  }
  return lines.join("\n")
}

function orchestraSfz(family: OrchestraFamily): string {
  const spec = ORCHESTRA[family]
  const lines = [`// ${spec.preset}: ${spec.summary}`,
    `<global> loop_mode=loop_sustain loop_start=${ORCHESTRA_LOOP_START} loop_end=${ORCHESTRA_LOOP_END} ampeg_attack=0.004 amp_veltrack=${spec.velTrack} pitch_keytrack=100`]
  for (const zone of spec.zones) {
    for (const layer of spec.layers) {
      const xin = layer.xfIn ? ` xfin_lovel=${layer.xfIn[0]} xfin_hivel=${layer.xfIn[1]}` : ""
      const xout = layer.xfOut ? ` xfout_lovel=${layer.xfOut[0]} xfout_hivel=${layer.xfOut[1]}` : ""
      lines.push(`<region> sample=${orchestraSampleName(family, zone.center, layer.name)} ` +
        `lokey=${zone.low} hikey=${zone.high} pitch_keycenter=${zone.center} ` +
        `lovel=${layer.lovel} hivel=${layer.hivel}${xin}${xout} ampeg_release=${layer.release}`)
    }
  }
  return lines.join("\n")
}

export const BUILTIN_PRESETS: Record<string, { summary: string; sfz: () => string }> = {
  "stock.keys": { summary: "procedural piano-like keys: 7 zones x 3 velocity layers with crossfades, release noise, keyswitches C0 (sustain) / C#0 (staccato)", sfz: keysSfz },
  "stock.kit": { summary: "procedural drum kit: kick 36, snare 38, closed hat 42 chokes open hat 46, 2-way round-robin, 3 velocity layers on kick/snare and 2 on hats", sfz: kitSfz },
  "stock.strings": { summary: ORCHESTRA.strings.summary, sfz: () => orchestraSfz("strings") },
  "stock.winds": { summary: ORCHESTRA.winds.summary, sfz: () => orchestraSfz("winds") },
  "stock.brass": { summary: ORCHESTRA.brass.summary, sfz: () => orchestraSfz("brass") },
}

const presetCache = new Map<string, Instrument>() // instruments are immutable once loaded
export function builtinInstrument(preset: string, sampleRate: number): Instrument {
  const k = `${preset}@${sampleRate}`
  let i = presetCache.get(k)
  if (i) return i
  const p = Object.hasOwn(BUILTIN_PRESETS, preset) ? BUILTIN_PRESETS[preset] : undefined
  if (!p) throw Error(`unknown multisampler preset ${JSON.stringify(preset)}; built-ins: ${Object.keys(BUILTIN_PRESETS).join(", ")}`)
  i = loadInstrument({ name: preset, sfz: p.sfz() }, sampleRate)
  presetCache.set(k, i)
  return i
}

/** Instrument for a stock.multisampler device that needs nothing from the host: built-in preset (default stock.keys) or inline SFZ. */
export function multisamplerInstrument(d: { id: string; preset?: string; sfz?: string; pack?: string; asset?: string }, sampleRate: number): Instrument {
  try {
    if (d.sfz !== undefined) return loadInstrument({ name: d.id, sfz: d.sfz }, sampleRate)
    if (d.pack !== undefined || d.asset !== undefined)
      throw Error(`${d.pack !== undefined ? `pack ${JSON.stringify(d.pack)}` : `asset ${d.asset}`} was not resolved by the host (install and lock the pack, or bounce through the project)`)
    return builtinInstrument(d.preset ?? "stock.keys", sampleRate)
  } catch (e) { throw Error(`device ${d.id}: ${e instanceof Error ? e.message : String(e)}`) }
}
