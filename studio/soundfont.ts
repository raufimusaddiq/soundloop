// studio/soundfont.ts — bounded SoundFont 2 / SoundFont 3 (RIFF sfbk) reader.
// Standalone: turns bank/preset hydra zones into native SFZ text plus WAV sample assets.
// No network, no filesystem sample paths, no shell. SF3 Ogg Vorbis samples are decoded
// through a restricted ffmpeg stdin->stdout pipe with hard input/output/time limits.
import { existsSync } from "node:fs"

export interface SoundFontPreset { bank: number; program: number; name: string }
export interface SoundFontInstrumentResult {
  sfz: string
  files: Map<string, Uint8Array>
  warnings: string[]
}

const LIMITS = {
  bankBytes: 256 * 1024 * 1024,
  presets: 16384,
  instruments: 16384,
  bags: 131072,
  gens: 524288,
  samples: 65536,
  presetZones: 8192,
  regions: 4096,
  sampleFileBytes: 64 * 1024 * 1024,
  outputBytes: 256 * 1024 * 1024,
  oggInputBytes: 32 * 1024 * 1024,
  decodedFrames: 8_000_000,
  decodedBytes: 256 * 1024 * 1024,
  ffmpegMs: 10_000,
  stderrBytes: 4096,
} as const

function fail(msg: string): never { throw new Error(`soundfont: ${msg}`) }
const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x))
const isByteArray = (b: unknown): b is Uint8Array => b instanceof Uint8Array

const GEN = {
  startAddrsOffset: 0, endAddrsOffset: 1, startloopAddrsOffset: 2, endloopAddrsOffset: 3,
  startAddrsCoarseOffset: 4, initialFilterFc: 8, initialFilterQ: 9, endAddrsCoarseOffset: 12,
  pan: 17, delayVolEnv: 33, attackVolEnv: 34, holdVolEnv: 35, decayVolEnv: 36,
  sustainVolEnv: 37, releaseVolEnv: 38, keynumToVolEnvHold: 39, keynumToVolEnvDecay: 40,
  instrument: 41, keyRange: 43, velRange: 44, startloopAddrsCoarseOffset: 45,
  keynum: 46, velocity: 47, initialAttenuation: 48, endloopAddrsCoarseOffset: 50,
  coarseTune: 51, fineTune: 52, sampleID: 53, sampleModes: 54, scaleTuning: 56,
  exclusiveClass: 57, overridingRootKey: 58,
  modLfoToPitch: 5, vibLfoToPitch: 6, modEnvToPitch: 7, modLfoToFilterFc: 10,
  modEnvToFilterFc: 11, modLfoToVolume: 13, chorusEffectsSend: 15, reverbEffectsSend: 16,
  delayModLFO: 21, freqModLFO: 22, delayVibLFO: 23, freqVibLFO: 24,
  delayModEnv: 25, attackModEnv: 26, holdModEnv: 27, decayModEnv: 28,
  sustainModEnv: 29, releaseModEnv: 30, keynumToModEnvHold: 31, keynumToModEnvDecay: 32,
} as const

const GEN_NAMES: Record<number, string> = {
  0: "startAddrsOffset", 1: "endAddrsOffset", 2: "startloopAddrsOffset", 3: "endloopAddrsOffset",
  4: "startAddrsCoarseOffset", 5: "modLfoToPitch", 6: "vibLfoToPitch", 7: "modEnvToPitch",
  8: "initialFilterFc", 9: "initialFilterQ", 10: "modLfoToFilterFc", 11: "modEnvToFilterFc",
  12: "endAddrsCoarseOffset", 13: "modLfoToVolume", 14: "unused1", 15: "chorusEffectsSend",
  16: "reverbEffectsSend", 17: "pan", 18: "unused2", 19: "unused3", 20: "unused4",
  21: "delayModLFO", 22: "freqModLFO", 23: "delayVibLFO", 24: "freqVibLFO",
  25: "delayModEnv", 26: "attackModEnv", 27: "holdModEnv", 28: "decayModEnv",
  29: "sustainModEnv", 30: "releaseModEnv", 31: "keynumToModEnvHold",
  32: "keynumToModEnvDecay", 33: "delayVolEnv", 34: "attackVolEnv", 35: "holdVolEnv",
  36: "decayVolEnv", 37: "sustainVolEnv", 38: "releaseVolEnv", 39: "keynumToVolEnvHold",
  40: "keynumToVolEnvDecay", 41: "instrument", 42: "reserved1", 43: "keyRange",
  44: "velRange", 45: "startloopAddrsCoarseOffset", 46: "keynum", 47: "velocity",
  48: "initialAttenuation", 49: "reserved2", 50: "endloopAddrsCoarseOffset",
  51: "coarseTune", 52: "fineTune", 53: "sampleID", 54: "sampleModes",
  55: "reserved3", 56: "scaleTuning", 57: "exclusiveClass", 58: "overridingRootKey",
}

function warnUnsupported(g: GenRec, warn: (w: string) => void): void {
  if (g.sval === 0 && g.oper !== GEN.keynum && g.oper !== GEN.velocity) return
  warn(`unsupported generator ${GEN_NAMES[g.oper] ?? `generator ${g.oper}`} ignored`)
}

interface Slice { off: number; size: number }
interface ChunkSlices {
  smpl: Slice; sm24: Slice | null
  phdr: Slice; pbag: Slice; pmod: Slice | null; pgen: Slice
  inst: Slice; ibag: Slice; imod: Slice | null; igen: Slice; shdr: Slice
}
interface GenRec { oper: number; raw: number; sval: number }
interface Bag { genNdx: number; modNdx: number }
interface Shdr {
  name: string; start: number; end: number; startLoop: number; endLoop: number
  sampleRate: number; originalPitch: number; pitchCorrection: number
  sampleLink: number; sampleType: number; index: number
}
interface Hydra {
  presets: (SoundFontPreset & { bagStart: number; bagEnd: number })[]
  insts: { name: string; bagStart: number; bagEnd: number }[]
  pbag: Bag[]; ibag: Bag[]
  pgenOff: number; igenOff: number
  samples: Shdr[]
  smpl: Slice; sm24: Slice | null
  hasMods: boolean
}

function ascii(bytes: Uint8Array, off: number, n: number): string {
  let s = ""
  for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[off + i]!)
  return s
}

function readName(bytes: Uint8Array, off: number, n: number): string {
  let s = ""
  for (let i = 0; i < n; i++) {
    const b = bytes[off + i]!
    if (b === 0) break
    if (b >= 0x20 && b <= 0x7e) s += String.fromCharCode(b)
    else if (b >= 0xa0) s += String.fromCharCode(b)
  }
  return s.trim()
}

function checkChunkAdvance(off: number, size: number, end: number, what: string): number {
  const dataEnd = off + 8 + size
  if (dataEnd > end) fail(`${what} chunk exceeds parent bounds`)
  if (dataEnd === end) return end
  const next = dataEnd + (size & 1)
  if (next > end) fail(`${what} chunk padding exceeds parent bounds`)
  return next
}

function scanSubchunks(
  bytes: Uint8Array, dv: DataView, start: number, end: number,
  want: readonly string[], out: Map<string, Slice>, label: string,
): void {
  let off = start
  while (off < end) {
    if (end - off < 8) fail(`truncated ${label} subchunk header`)
    const id = ascii(bytes, off, 4)
    const size = dv.getUint32(off + 4, true)
    if (size > end - (off + 8)) fail(`${label} subchunk ${JSON.stringify(id)} length out of bounds`)
    if (want.includes(id)) {
      if (out.has(id)) fail(`duplicate ${id} chunk`)
      out.set(id, { off: off + 8, size })
    }
    off = checkChunkAdvance(off, size, end, id)
  }
}

function parseRiff(bytes: Uint8Array, warn?: (w: string) => void): ChunkSlices {
  if (!isByteArray(bytes)) fail("bytes must be a Uint8Array")
  if (bytes.byteLength > LIMITS.bankBytes) fail("bank exceeds size limit")
  if (bytes.byteLength < 12) fail("truncated RIFF header")
  if (ascii(bytes, 0, 4) !== "RIFF") fail("not a RIFF file")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const riffSize = dv.getUint32(4, true)
  if (riffSize < 4) fail("invalid RIFF size")
  if (riffSize > bytes.byteLength - 8) fail("truncated RIFF body")
  if (ascii(bytes, 8, 4) !== "sfbk") fail("RIFF form is not SoundFont sfbk")
  const end = 8 + riffSize
  const chunks = new Map<string, Slice>()
  let sawSdta = false, sawPdta = false, off = 12
  while (off < end) {
    if (end - off < 8) fail("truncated top-level chunk header")
    const id = ascii(bytes, off, 4)
    const size = dv.getUint32(off + 4, true)
    if (size > end - (off + 8)) fail(`top-level chunk ${JSON.stringify(id)} length out of bounds`)
    const data = off + 8
    if (id === "LIST") {
      if (size < 4) fail("truncated LIST chunk")
      const listType = ascii(bytes, data, 4)
      const subStart = data + 4, subEnd = data + size
      if (listType === "sdta") {
        sawSdta = true
        scanSubchunks(bytes, dv, subStart, subEnd, ["smpl", "sm24"], chunks, "sdta")
      } else if (listType === "pdta") {
        sawPdta = true
        scanSubchunks(bytes, dv, subStart, subEnd, ["phdr", "pbag", "pmod", "pgen", "inst", "ibag", "imod", "igen", "shdr"], chunks, "pdta")
      }
    }
    // Some MuseScore SF3 writers omit padding after the compressed sdta LIST.
    const next = off + size + 8
    off = size % 2 && next + 12 <= end && ascii(bytes, next, 4) === "LIST"
      ? next : checkChunkAdvance(off, size, end, id)
  }
  if (!sawSdta) fail("missing sdta LIST")
  if (!sawPdta) fail("missing pdta LIST")
  const req = (id: string): Slice => { const s = chunks.get(id); if (!s) fail(`missing ${id} chunk`); return s }
  const smpl = req("smpl")
  const phdr = req("phdr"), pbag = req("pbag"), pgen = req("pgen")
  const inst = req("inst"), ibag = req("ibag"), igen = req("igen"), shdr = req("shdr")
  let sm24 = chunks.get("sm24") ?? null
  if (sm24) {
    const frames = smpl.size / 2
    const ok = smpl.size % 2 === 0 && (sm24.size === frames || (frames % 2 === 1 && sm24.size === frames + 1))
    if (!ok) {
      warn?.("sm24 length does not match smpl chunk; ignoring sm24 and using 16-bit")
      sm24 = null
    }
  }
  return {
    smpl, sm24, phdr, pbag, pmod: chunks.get("pmod") ?? null, pgen,
    inst, ibag, imod: chunks.get("imod") ?? null, igen, shdr,
  }
}

function recordCount(s: Slice, recSize: number, name: string, min: number, max: number): number {
  if (s.size % recSize !== 0) fail(`${name} chunk size ${s.size} is not a multiple of ${recSize}`)
  const n = s.size / recSize
  if (n < min) fail(`${name} chunk has too few records`)
  if (n > max) fail(`${name} record count exceeds limit`)
  return n
}

function genAt(dv: DataView, off: number, i: number): GenRec {
  const p = off + i * 4
  return { oper: dv.getUint16(p, true), raw: dv.getUint16(p + 2, true), sval: dv.getInt16(p + 2, true) }
}

function readBag(bytes: Uint8Array, dv: DataView, genOff: number, gens: number, bags: Bag[], bi: number): GenRec[] {
  if (bi < 0 || bi + 1 >= bags.length) fail("bag index out of bounds")
  const start = bags[bi]!.genNdx, end = bags[bi + 1]!.genNdx
  if (start > end || end > gens) fail("generator index out of bounds")
  if (end - start > 256) fail("excessive generators in one SoundFont zone")
  const out: GenRec[] = []
  for (let i = start; i < end; i++) out.push(genAt(dv, genOff, i))
  return out
}

function parseBank(bytes: Uint8Array, warn?: (w: string) => void): { h: Hydra; dv: DataView } {
  const c = parseRiff(bytes, warn)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const phdrN = recordCount(c.phdr, 38, "phdr", 1, LIMITS.presets + 1)
  const pbagN = recordCount(c.pbag, 4, "pbag", 1, LIMITS.bags)
  const pgenN = recordCount(c.pgen, 4, "pgen", 0, LIMITS.gens)
  const instN = recordCount(c.inst, 22, "inst", 1, LIMITS.instruments + 1)
  const ibagN = recordCount(c.ibag, 4, "ibag", 1, LIMITS.bags)
  const igenN = recordCount(c.igen, 4, "igen", 0, LIMITS.gens)
  const shdrN = recordCount(c.shdr, 46, "shdr", 1, LIMITS.samples + 1)
  const pmodRaw = c.pmod ? recordCount(c.pmod, 10, "pmod", 0, LIMITS.gens) : 0
  const imodRaw = c.imod ? recordCount(c.imod, 10, "imod", 0, LIMITS.gens) : 0

  const pbag: Bag[] = []
  for (let i = 0; i < pbagN; i++) {
    const p = c.pbag.off + i * 4
    pbag.push({ genNdx: dv.getUint16(p, true), modNdx: dv.getUint16(p + 2, true) })
  }
  const ibag: Bag[] = []
  for (let i = 0; i < ibagN; i++) {
    const p = c.ibag.off + i * 4
    ibag.push({ genNdx: dv.getUint16(p, true), modNdx: dv.getUint16(p + 2, true) })
  }
  // pmod/imod normally include a terminal record (raw count = modulators + 1), though some
  // writers omit it. The terminal bag's modNdx tells which convention was used.
  const modCount = (raw: number, bags: Bag[], label: string): number => {
    const term = bags[bags.length - 1]!.modNdx
    if (raw === 0) {
      if (term !== 0) fail(`${label} terminal modulator index is invalid`)
      return 0
    }
    if (term !== raw && term !== raw - 1) fail(`${label} terminal modulator index is invalid`)
    return term
  }
  const pmodN = modCount(pmodRaw, pbag, "pbag")
  const imodN = modCount(imodRaw, ibag, "ibag")
  const checkBags = (bags: Bag[], genN: number, modN: number, label: string): void => {
    if (bags[0]!.genNdx !== 0) fail(`${label} first bag generator index is not 0`)
    if (bags[0]!.modNdx !== 0) fail(`${label} first bag modulator index is not 0`)
    for (let i = 0; i < bags.length; i++) {
      const b = bags[i]!
      if (b.genNdx > genN) fail(`${label} bag generator index out of bounds`)
      if (b.modNdx > modN) fail(`${label} bag modulator index out of bounds`)
      if (i > 0) {
        if (b.genNdx < bags[i - 1]!.genNdx) fail(`${label} bag generator indices are not monotonic`)
        if (b.modNdx < bags[i - 1]!.modNdx) fail(`${label} bag modulator indices are not monotonic`)
      }
    }
    if (genN - bags[bags.length - 1]!.genNdx > 1) fail(`${label} terminal bag does not end generators`)
    if (bags[bags.length - 1]!.modNdx !== modN) fail(`${label} terminal bag does not end modulators`)
  }
  checkBags(pbag, pgenN, pmodN, "pbag")
  checkBags(ibag, igenN, imodN, "ibag")

  const phdrBag: { bank: number; program: number; name: string; bag: number }[] = []
  for (let i = 0; i < phdrN; i++) {
    const p = c.phdr.off + i * 38
    phdrBag.push({
      name: readName(bytes, p, 20),
      program: dv.getUint16(p + 20, true),
      bank: dv.getUint16(p + 22, true),
      bag: dv.getUint16(p + 24, true),
    })
  }
  if (phdrBag[0]!.bag !== 0) fail("first preset bag index is not 0")
  if (phdrBag[phdrBag.length - 1]!.bag !== pbagN - 1) fail("terminal preset bag index is invalid")
  for (let i = 0; i < phdrBag.length; i++) {
    if (phdrBag[i]!.bag > pbagN - 1) fail("preset bag index out of bounds")
    if (i > 0 && phdrBag[i]!.bag < phdrBag[i - 1]!.bag) fail("preset bag indices are not monotonic")
  }
  const presets: Hydra["presets"] = []
  for (let i = 0; i < phdrN - 1; i++) {
    const r = phdrBag[i]!, next = phdrBag[i + 1]!
    if (r.bag > next.bag) fail("preset bag range is reversed")
    if (presets.length > LIMITS.presets) fail("preset count exceeds limit")
    presets.push({ bank: r.bank, program: r.program, name: r.name, bagStart: r.bag, bagEnd: next.bag })
  }

  const instBag: { name: string; bag: number }[] = []
  for (let i = 0; i < instN; i++) {
    const p = c.inst.off + i * 22
    instBag.push({ name: readName(bytes, p, 20), bag: dv.getUint16(p + 20, true) })
  }
  if (instBag[0]!.bag !== 0) fail("first instrument bag index is not 0")
  if (instBag[instBag.length - 1]!.bag !== ibagN - 1) fail("terminal instrument bag index is invalid")
  for (let i = 0; i < instBag.length; i++) {
    if (instBag[i]!.bag > ibagN - 1) fail("instrument bag index out of bounds")
    if (i > 0 && instBag[i]!.bag < instBag[i - 1]!.bag) fail("instrument bag indices are not monotonic")
  }
  const insts: Hydra["insts"] = []
  for (let i = 0; i < instN - 1; i++) {
    const r = instBag[i]!, next = instBag[i + 1]!
    insts.push({ name: r.name, bagStart: r.bag, bagEnd: next.bag })
  }

  const samples: Shdr[] = []
  for (let i = 0; i < shdrN - 1; i++) {
    const p = c.shdr.off + i * 46
    samples.push({
      index: i,
      name: readName(bytes, p, 20),
      start: dv.getUint32(p + 20, true),
      end: dv.getUint32(p + 24, true),
      startLoop: dv.getUint32(p + 28, true),
      endLoop: dv.getUint32(p + 32, true),
      sampleRate: dv.getUint32(p + 36, true),
      originalPitch: dv.getUint8(p + 40),
      pitchCorrection: dv.getInt8(p + 41),
      sampleLink: dv.getUint16(p + 42, true),
      sampleType: dv.getUint16(p + 44, true),
    })
  }

  // Structural reference/range checks across all generator records (cheap, no expansion).
  for (let i = 0; i < pbag[pbag.length - 1]!.genNdx; i++) {
    const g = genAt(dv, c.pgen.off, i)
    if (g.oper === GEN.instrument && g.raw >= insts.length) fail("preset generator references invalid instrument")
    if (g.oper === GEN.keyRange || g.oper === GEN.velRange) {
      if ((g.raw & 0xff) > ((g.raw >> 8) & 0xff)) fail("invalid preset key/velocity range")
    }
  }
  for (let i = 0; i < ibag[ibag.length - 1]!.genNdx; i++) {
    const g = genAt(dv, c.igen.off, i)
    if (g.oper === GEN.sampleID && g.raw >= samples.length) fail("instrument generator references invalid sample")
    if (g.oper === GEN.keyRange || g.oper === GEN.velRange) {
      if ((g.raw & 0xff) > ((g.raw >> 8) & 0xff)) fail("invalid instrument key/velocity range")
    }
  }

  return {
    dv,
    h: {
      presets, insts, pbag, ibag, pgenOff: c.pgen.off, igenOff: c.igen.off,
      samples, smpl: c.smpl, sm24: c.sm24,
      hasMods: pmodN > 0 || imodN > 0,
    },
  }
}

export function soundFontPresets(bytes: Uint8Array): SoundFontPreset[] {
  const { h } = parseBank(bytes)
  return h.presets
    .map((p, index) => ({ p, index }))
    .sort((a, b) => a.p.bank - b.p.bank || a.p.program - b.p.program || a.index - b.index)
    .map(({ p }) => ({ bank: p.bank, program: p.program, name: p.name }))
}

// ---- SFZ state -----------------------------------------------------------------------

interface ZoneState {
  keyLo: number; keyHi: number; velLo: number; velHi: number
  startFine: number; startCoarse: number; endFine: number; endCoarse: number
  loopStartFine: number; loopStartCoarse: number; loopEndFine: number; loopEndCoarse: number
  coarseTune: number; fineTune: number; scaleTuning: number
  attenuation: number; pan: number
  filterFc: number; filterQ: number
  delayTc: number; attackTc: number; holdTc: number; decayTc: number; sustainCb: number; releaseTc: number
  keynumToHold: number; keynumToDecay: number
  sampleMode: number; exclusive: number; sampleID: number; instrument: number
  overridingRoot: number; fixedKey: number; fixedVel: number
}

function instDefaults(): ZoneState {
  return {
    keyLo: 0, keyHi: 127, velLo: 0, velHi: 127,
    startFine: 0, startCoarse: 0, endFine: 0, endCoarse: 0,
    loopStartFine: 0, loopStartCoarse: 0, loopEndFine: 0, loopEndCoarse: 0,
    coarseTune: 0, fineTune: 0, scaleTuning: 100,
    attenuation: 0, pan: 0, filterFc: 13500, filterQ: 0,
    delayTc: -12000, attackTc: -12000, holdTc: -12000, decayTc: -12000,
    sustainCb: 0, releaseTc: -12000, keynumToHold: 0, keynumToDecay: 0,
    sampleMode: 0, exclusive: 0, sampleID: -1, instrument: -1,
    overridingRoot: -1, fixedKey: -1, fixedVel: -1,
  }
}

function presetDefaults(): ZoneState {
  return {
    keyLo: 0, keyHi: 127, velLo: 0, velHi: 127,
    startFine: 0, startCoarse: 0, endFine: 0, endCoarse: 0,
    loopStartFine: 0, loopStartCoarse: 0, loopEndFine: 0, loopEndCoarse: 0,
    coarseTune: 0, fineTune: 0, scaleTuning: 0,
    attenuation: 0, pan: 0, filterFc: 0, filterQ: 0,
    delayTc: 0, attackTc: 0, holdTc: 0, decayTc: 0,
    sustainCb: 0, releaseTc: 0, keynumToHold: 0, keynumToDecay: 0,
    sampleMode: 0, exclusive: 0, sampleID: -1, instrument: -1,
    overridingRoot: -1, fixedKey: -1, fixedVel: -1,
  }
}

function setRange(st: ZoneState, g: GenRec): void {
  const lo = g.raw & 0xff, hi = (g.raw >> 8) & 0xff
  if (g.oper === GEN.keyRange) { st.keyLo = lo; st.keyHi = hi }
  else { st.velLo = lo; st.velHi = hi }
}

function applyInstrumentGens(st: ZoneState, gens: GenRec[], warn: (w: string) => void): void {
  for (const g of gens) {
    switch (g.oper) {
      case GEN.startAddrsOffset: st.startFine = g.sval; break
      case GEN.endAddrsOffset: st.endFine = g.sval; break
      case GEN.startloopAddrsOffset: st.loopStartFine = g.sval; break
      case GEN.endloopAddrsOffset: st.loopEndFine = g.sval; break
      case GEN.startAddrsCoarseOffset: st.startCoarse = g.sval; break
      case GEN.endAddrsCoarseOffset: st.endCoarse = g.sval; break
      case GEN.startloopAddrsCoarseOffset: st.loopStartCoarse = g.sval; break
      case GEN.endloopAddrsCoarseOffset: st.loopEndCoarse = g.sval; break
      case GEN.keyRange: case GEN.velRange: setRange(st, g); break
      case GEN.coarseTune: st.coarseTune = g.sval; break
      case GEN.fineTune: st.fineTune = g.sval; break
      case GEN.scaleTuning: st.scaleTuning = g.sval; break
      case GEN.initialAttenuation: st.attenuation = g.sval; break
      case GEN.pan: st.pan = g.sval; break
      case GEN.initialFilterFc: st.filterFc = g.sval; break
      case GEN.initialFilterQ: st.filterQ = g.sval; break
      case GEN.delayVolEnv: st.delayTc = g.sval; break
      case GEN.attackVolEnv: st.attackTc = g.sval; break
      case GEN.holdVolEnv: st.holdTc = g.sval; break
      case GEN.decayVolEnv: st.decayTc = g.sval; break
      case GEN.sustainVolEnv: st.sustainCb = g.sval; break
      case GEN.releaseVolEnv: st.releaseTc = g.sval; break
      case GEN.keynumToVolEnvHold: st.keynumToHold = g.sval; warnUnsupported(g, warn); break
      case GEN.keynumToVolEnvDecay: st.keynumToDecay = g.sval; warnUnsupported(g, warn); break
      case GEN.sampleID: st.sampleID = g.raw; break
      case GEN.sampleModes: st.sampleMode = g.raw; break
      case GEN.exclusiveClass: st.exclusive = g.raw; break
      case GEN.overridingRootKey: st.overridingRoot = g.sval >= 0 && g.sval <= 127 ? g.sval : -1; break
      case GEN.keynum: st.fixedKey = g.raw <= 127 ? g.raw : -1; warnUnsupported(g, warn); break
      case GEN.velocity: st.fixedVel = g.raw <= 127 ? g.raw : -1; warnUnsupported(g, warn); break
      case GEN.instrument: st.instrument = g.raw; break
      default: warnUnsupported(g, warn); break
    }
  }
}

function applyPresetGens(st: ZoneState, gens: GenRec[], warn: (w: string) => void): void {
  for (const g of gens) {
    switch (g.oper) {
      case GEN.startAddrsOffset: st.startFine = g.sval; break
      case GEN.endAddrsOffset: st.endFine = g.sval; break
      case GEN.startloopAddrsOffset: st.loopStartFine = g.sval; break
      case GEN.endloopAddrsOffset: st.loopEndFine = g.sval; break
      case GEN.startAddrsCoarseOffset: st.startCoarse = g.sval; break
      case GEN.endAddrsCoarseOffset: st.endCoarse = g.sval; break
      case GEN.startloopAddrsCoarseOffset: st.loopStartCoarse = g.sval; break
      case GEN.endloopAddrsCoarseOffset: st.loopEndCoarse = g.sval; break
      case GEN.keyRange: case GEN.velRange: setRange(st, g); break
      case GEN.coarseTune: st.coarseTune = g.sval; break
      case GEN.fineTune: st.fineTune = g.sval; break
      case GEN.scaleTuning: st.scaleTuning = g.sval; break
      case GEN.initialAttenuation: st.attenuation = g.sval; break
      case GEN.pan: st.pan = g.sval; break
      case GEN.initialFilterFc: st.filterFc = g.sval; break
      case GEN.initialFilterQ: st.filterQ = g.sval; break
      case GEN.delayVolEnv: st.delayTc = g.sval; break
      case GEN.attackVolEnv: st.attackTc = g.sval; break
      case GEN.holdVolEnv: st.holdTc = g.sval; break
      case GEN.decayVolEnv: st.decayTc = g.sval; break
      case GEN.sustainVolEnv: st.sustainCb = g.sval; break
      case GEN.releaseVolEnv: st.releaseTc = g.sval; break
      case GEN.keynumToVolEnvHold: st.keynumToHold = g.sval; warnUnsupported(g, warn); break
      case GEN.keynumToVolEnvDecay: st.keynumToDecay = g.sval; warnUnsupported(g, warn); break
      case GEN.instrument: st.instrument = g.raw; break
      default: warnUnsupported(g, warn); break
    }
  }
}

function mergeZones(inst: ZoneState, pre: ZoneState) {
  return {
    ...inst,
    keyLo: Math.max(inst.keyLo, pre.keyLo), keyHi: Math.min(inst.keyHi, pre.keyHi),
    velLo: Math.max(inst.velLo, pre.velLo), velHi: Math.min(inst.velHi, pre.velHi),
    startOff: inst.startFine + pre.startFine + (inst.startCoarse + pre.startCoarse) * 32768,
    endOff: inst.endFine + pre.endFine + (inst.endCoarse + pre.endCoarse) * 32768,
    loopStartOff: inst.loopStartFine + pre.loopStartFine + (inst.loopStartCoarse + pre.loopStartCoarse) * 32768,
    loopEndOff: inst.loopEndFine + pre.loopEndFine + (inst.loopEndCoarse + pre.loopEndCoarse) * 32768,
    coarseTune: inst.coarseTune + pre.coarseTune,
    fineTune: inst.fineTune + pre.fineTune,
    scaleTuning: inst.scaleTuning + pre.scaleTuning,
    attenuation: inst.attenuation + pre.attenuation,
    pan: inst.pan + pre.pan,
    filterFc: inst.filterFc + pre.filterFc, filterQ: inst.filterQ + pre.filterQ,
    delayTc: inst.delayTc + pre.delayTc, attackTc: inst.attackTc + pre.attackTc,
    holdTc: inst.holdTc + pre.holdTc, decayTc: inst.decayTc + pre.decayTc,
    sustainCb: inst.sustainCb + pre.sustainCb, releaseTc: inst.releaseTc + pre.releaseTc,
    keynumToHold: inst.keynumToHold + pre.keynumToHold, keynumToDecay: inst.keynumToDecay + pre.keynumToDecay,
  }
}

// ---- SF3 Ogg decode (restricted ffmpeg stdin pipe) -------------------------------------

function findFfmpeg(): string {
  const configured = process.env.SOUNDLOOP_FFMPEG?.trim()
  if (configured) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(configured)) fail("SOUNDLOOP_FFMPEG must be a local executable, not a URL")
    if (!configured.includes("/") && !configured.includes("\\") && !configured.includes(":")) {
      const w = Bun.which(configured)
      if (!w) fail("SOUNDLOOP_FFMPEG not found on PATH")
      return w
    }
    if (!existsSync(configured)) fail("SOUNDLOOP_FFMPEG path does not exist")
    return configured
  }
  const w = Bun.which("ffmpeg")
  if (!w) fail("SF3 Ogg sample requires ffmpeg on PATH or SOUNDLOOP_FFMPEG")
  return w
}

async function collectBounded(stream: ReadableStream<Uint8Array>, cap: number, onExceed: () => void): Promise<Uint8Array> {
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      total += value.length
      if (total > cap) {
        onExceed()
        throw new Error("ffmpeg output exceeds limit")
      }
      parts.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* closed */ }
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

async function collectText(stream: ReadableStream<Uint8Array>, cap: number): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      text += decoder.decode(value, { stream: true })
      if (text.length > cap) text = text.slice(-cap)
    }
    text += decoder.decode()
  } catch {
    /* stderr reader closed */
  } finally {
    try { reader.releaseLock() } catch { /* closed */ }
  }
  return text
}

async function runFfmpegOgg(ogg: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
  const bin = findFfmpeg()
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([
      bin, "-nostdin", "-hide_banner", "-loglevel", "error",
      "-protocol_whitelist", "pipe", "-f", "ogg", "-i", "pipe:0",
      "-vn", "-sn", "-dn", "-map", "0:a:0", "-map_metadata", "-1",
      "-c:a", "pcm_s16le", "-f", "wav", "pipe:1",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  } catch (e) {
    fail(`SF3: could not launch ffmpeg: ${e instanceof Error ? e.message : String(e)}`)
  }
  let killReason = ""
  const kill = (): void => { try { proc.kill("SIGKILL") } catch { /* already exited */ } }
  const outCap = LIMITS.decodedFrames * 4 + 65536
  const outP = collectBounded(proc.stdout as ReadableStream<Uint8Array>, outCap, () => {
    if (!killReason) { killReason = "output-size"; kill() }
  })
  const errP = collectText(proc.stderr as ReadableStream<Uint8Array>, LIMITS.stderrBytes)
  const inP = (async (): Promise<void> => {
    try {
      const sink = proc.stdin as unknown as { write(data: Uint8Array): number | Promise<number>; end(): Promise<void> }
      await sink.write(ogg)
      await sink.end()
    } catch { /* ffmpeg may close stdin early */ }
  })()
  const timer = setTimeout(() => {
    if (!killReason) { killReason = "timeout"; kill() }
  }, timeoutMs)
  const [outS, errS, exitS, inS] = await Promise.allSettled([outP, errP, proc.exited, inP])
  clearTimeout(timer)
  void inS
  const errText = errS.status === "fulfilled" ? errS.value.trim() : ""
  if (killReason === "timeout") fail(`SF3: ffmpeg Ogg decode timed out after ${timeoutMs} ms`)
  if (killReason === "output-size") fail("SF3: ffmpeg Ogg decoded output exceeds size limit")
  if (outS.status === "rejected") fail(`SF3: ffmpeg Ogg decode failed${errText ? `: ${errText}` : ""}`)
  if (exitS.status === "rejected") fail("SF3: ffmpeg process failed")
  if (exitS.value !== 0) {
    fail(`SF3: ffmpeg Ogg decode failed (exit ${String(exitS.value)})${errText ? `: ${errText}` : ""}`)
  }
  return outS.value
}

interface DecodedSample { sampleRate: number; channels: number; frames: number; pcm: Uint8Array }

function parseFfmpegWav(data: Uint8Array): DecodedSample {
  if (data.byteLength < 44) fail("SF3: ffmpeg produced truncated WAV")
  if (ascii(data, 0, 4) !== "RIFF" || ascii(data, 8, 4) !== "WAVE") fail("SF3: ffmpeg produced invalid WAV")
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const riffSize = dv.getUint32(4, true)
  // ffmpeg's WAV muxer writes placeholder 0xFFFFFFFF sizes on non-seekable pipes; the
  // pipe is already bounded by collectBounded, so the actual buffer length is authoritative.
  const unknownRiff = riffSize === 0xffffffff || riffSize === 0
  if (!unknownRiff && (riffSize < 4 || riffSize > data.byteLength - 8)) fail("SF3: ffmpeg WAV RIFF size invalid")
  const end = unknownRiff ? data.byteLength : Math.min(data.byteLength, 8 + riffSize)
  let fmt: { tag: number; channels: number; rate: number; bits: number; align: number } | null = null
  let pcm: Uint8Array | null = null
  let off = 12
  while (off + 8 <= end) {
    const id = ascii(data, off, 4)
    const rawSize = dv.getUint32(off + 4, true)
    const streamingData = id === "data" && rawSize === 0xffffffff
    const size = streamingData ? end - (off + 8) : rawSize
    if (size > end - (off + 8)) fail("SF3: ffmpeg WAV chunk out of bounds")
    if (id === "fmt ") {
      if (size < 16) fail("SF3: ffmpeg WAV fmt chunk too short")
      if (fmt) fail("SF3: ffmpeg WAV duplicate fmt chunk")
      fmt = {
        tag: dv.getUint16(off + 8, true),
        channels: dv.getUint16(off + 10, true),
        rate: dv.getUint32(off + 12, true),
        align: dv.getUint16(off + 20, true),
        bits: dv.getUint16(off + 22, true),
      }
    } else if (id === "data") {
      if (pcm) fail("SF3: ffmpeg WAV duplicate data chunk")
      pcm = data.subarray(off + 8, off + 8 + size)
    }
    off += 8 + size + (size & 1)
    if (streamingData) break
  }
  if (!fmt || !pcm) fail("SF3: ffmpeg WAV missing fmt or data chunk")
  if (fmt.tag !== 1 || fmt.bits !== 16) fail("SF3: ffmpeg WAV is not PCM16")
  if (fmt.channels < 1 || fmt.channels > 2) fail("SF3: ffmpeg WAV channel count unsupported")
  if (fmt.rate < 1 || fmt.rate > 384000) fail("SF3: ffmpeg WAV sample rate invalid")
  const align = fmt.channels * 2
  if (fmt.align !== align || pcm.byteLength % align !== 0) fail("SF3: ffmpeg WAV frame alignment invalid")
  const frames = pcm.byteLength / align
  if (frames < 1) fail("SF3: ffmpeg WAV has no frames")
  if (frames > LIMITS.decodedFrames) fail("SF3: ffmpeg decoded frame count exceeds limit")
  return { sampleRate: fmt.rate, channels: fmt.channels, frames, pcm }
}

// ---- WAV output ----------------------------------------------------------------------

function makeWav(pcm: Uint8Array, channels: number, sampleRate: number, bits: 16 | 24): Uint8Array {
  if (channels < 1 || channels > 2) fail("invalid WAV channel count")
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 384000) fail("invalid WAV sample rate")
  const align = channels * (bits / 8)
  if (align < 1 || pcm.byteLength % align !== 0) fail("invalid WAV frame alignment")
  const dataSize = pcm.byteLength
  const pad = dataSize & 1
  const total = 44 + dataSize + pad
  if (total > LIMITS.sampleFileBytes) fail("sample asset exceeds size limit")
  if (total > 0xffff_ffff) fail("WAV exceeds 32-bit RIFF size")
  const b = new Uint8Array(total)
  const dv = new DataView(b.buffer)
  const put = (o: number, s: string): void => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)! }
  put(0, "RIFF"); dv.setUint32(4, 36 + dataSize + pad, true); put(8, "WAVE")
  put(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true)
  dv.setUint16(22, channels, true); dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * align, true); dv.setUint16(32, align, true); dv.setUint16(34, bits, true)
  put(36, "data"); dv.setUint32(40, dataSize, true)
  b.set(pcm, 44)
  return b
}

function pcmSlice(bytes: Uint8Array, smplOff: number, sm24Off: number | null, start: number, end: number): { data: Uint8Array; bits: 16 | 24 } {
  const frames = end - start
  const bytesPerPoint = sm24Off === null ? 2 : 3
  const dataSize = frames * bytesPerPoint
  if (dataSize > LIMITS.sampleFileBytes - 44) fail("PCM sample slice exceeds size limit")
  const data = new Uint8Array(dataSize)
  if (sm24Off === null) {
    data.set(bytes.subarray(smplOff + start * 2, smplOff + end * 2))
    return { data, bits: 16 }
  }
  for (let i = 0; i < frames; i++) {
    const idx = start + i
    const s = smplOff + idx * 2
    data[i * 3] = bytes[sm24Off + idx]!
    data[i * 3 + 1] = bytes[s]!
    data[i * 3 + 2] = bytes[s + 1]!
  }
  return { data, bits: 24 }
}

// ---- SFZ export ----------------------------------------------------------------------

function fmt(n: number, decimals = 6): string {
  if (!Number.isFinite(n)) fail("non-finite SFZ number")
  const s = n.toFixed(decimals).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")
  return s === "-0" ? "0" : s
}

function tcToSec(tc: number, lo: number, hi: number): number {
  const t = clamp(tc, lo, hi)
  if (t < -11950) return 0
  return Math.min(120, 2 ** (t / 1200))
}

function safeComment(s: string): string {
  let out = ""
  for (let i = 0; i < s.length && out.length < 80; i++) {
    const c = s.charCodeAt(i)
    out += c >= 0x20 && c <= 0x7e && c !== 0x2f ? s[i]! : "?"
  }
  return out.trim()
}

export async function soundFontInstrument(
  bytes: Uint8Array, bank: number, program: number,
): Promise<SoundFontInstrumentResult> {
  if (!Number.isInteger(bank) || bank < 0 || bank > 128) fail("bank must be an integer 0..128")
  if (!Number.isInteger(program) || program < 0 || program > 127) fail("program must be an integer 0..127")
  const warnings: string[] = []
  const warn = (w: string): void => { if (!warnings.includes(w)) warnings.push(w) }
  const { h, dv } = parseBank(bytes, warn)
  if (h.hasMods) warn("modulators are ignored")
  const matches = h.presets.filter((p) => p.bank === bank && p.program === program)
  if (matches.length === 0) fail(`preset bank ${bank} program ${program} not found`)
  if (matches.length > 1) warn(`duplicate preset bank ${bank} program ${program}; using first`)
  const preset = matches[0]!
  if (preset.bagEnd - preset.bagStart > LIMITS.presetZones) fail("preset zone count exceeds limit")

  const files = new Map<string, Uint8Array>()
  let totalOutput = 0
  let totalDecoded = 0
  const deadline = performance.now() + 60000
  let regionAttempts = 0
  const decodedCache = new Map<number, DecodedSample>()
  const sampleMeta = new Map<number, { compressed: boolean; pcmFrames: number }>()
  const lines: string[] = []

  // Bag generator ranges need the generator counts; derive them from terminal bag indices.
  const pgenTotal = h.pbag[h.pbag.length - 1]!.genNdx
  const igenTotal = h.ibag[h.ibag.length - 1]!.genNdx
  const readP = (bi: number): GenRec[] => readBag(bytes, dv, h.pgenOff, pgenTotal, h.pbag, bi)
  const readI = (bi: number): GenRec[] => readBag(bytes, dv, h.igenOff, igenTotal, h.ibag, bi)

  const decodeOggFor = async (si: number, sh: Shdr, ogg: Uint8Array): Promise<DecodedSample> => {
    const cached = decodedCache.get(si)
    if (cached) return cached
    if (ogg.byteLength > LIMITS.oggInputBytes) fail(`sample ${si} Ogg data exceeds input limit`)
    if (decodedCache.size >= 256 || performance.now() >= deadline) fail("SF3 decode budget exceeded")
    const wav = await runFfmpegOgg(ogg, Math.min(LIMITS.ffmpegMs, Math.ceil(deadline - performance.now())))
    const dec = parseFfmpegWav(wav)
    if (dec.sampleRate !== sh.sampleRate) warn(`sample ${si} header rate ${sh.sampleRate} differs from decoded ${dec.sampleRate}; using decoded rate`)
    if (dec.pcm.byteLength > LIMITS.decodedBytes - totalDecoded) fail("total decoded SF3 audio exceeds size limit")
    totalDecoded += dec.pcm.byteLength
    decodedCache.set(si, dec)
    return dec
  }

  const classifySample = (si: number, sh: Shdr): { compressed: boolean; pcmFrames: number } => {
    const cached = sampleMeta.get(si)
    if (cached) return cached
    if (!Number.isInteger(sh.sampleRate) || sh.sampleRate < 400 || sh.sampleRate > 384000) {
      fail(`sample ${si} has invalid sample rate ${sh.sampleRate}`)
    }
    if (sh.sampleType & 0x8000) fail(`sample ${si} is a ROM sample (unsupported)`)
    const compFlag = (sh.sampleType & 0x30) !== 0
    let magic = false
    if (sh.start < sh.end && sh.start <= h.smpl.size - 4 && sh.end <= h.smpl.size) {
      magic = ascii(bytes, h.smpl.off + sh.start, 4) === "OggS"
    }
    const compressed = compFlag || magic
    let pcmFrames = 0
    if (!compressed) {
      if (h.smpl.size % 2 !== 0) fail("smpl chunk size is not even")
      pcmFrames = h.smpl.size / 2
      if (sh.start >= sh.end || sh.end > pcmFrames) fail(`sample ${si} range [${sh.start},${sh.end}) is out of smpl bounds`)
    } else {
      if (!magic) fail(`sample ${si} has compression flag but no OggS header`)
      if (sh.start >= sh.end || sh.end > h.smpl.size) fail(`sample ${si} Ogg byte range is out of smpl bounds`)
    }
    const meta = { compressed, pcmFrames }
    sampleMeta.set(si, meta)
    return meta
  }

  // Local generators replace the corresponding global generator, even if
  // the local value is zero. Report ignored operations only for emitted zones.
  const effective = (global: GenRec[], local: GenRec[]) => {
    const merged = new Map<number, GenRec>()
    for (const g of global) merged.set(g.oper, g)
    for (const g of local) merged.set(g.oper, g)
    return [...merged.values()]
  }
  let preGlobal: GenRec[] = []
  let pzStart = preset.bagStart
  if (preset.bagStart < preset.bagEnd) {
    const firstGens = readP(preset.bagStart)
    if (!firstGens.some((g) => g.oper === GEN.instrument)) {
      preGlobal = firstGens
      pzStart = preset.bagStart + 1
    }
  }

  for (let pbi = pzStart; pbi < preset.bagEnd; pbi++) {
    const pre = presetDefaults()
    const presetWarnings = new Set<string>()
    applyPresetGens(pre, effective(preGlobal, readP(pbi)), w => presetWarnings.add(w))
    if (pre.instrument < 0) { warn("preset zone without instrument generator skipped"); continue }
    if (pre.instrument >= h.insts.length) fail("preset zone references invalid instrument")
    const inst = h.insts[pre.instrument]!
    if (inst.bagStart >= inst.bagEnd) continue
    let global: GenRec[] = []
    let izStart = inst.bagStart
    const firstIGens = readI(inst.bagStart)
    if (!firstIGens.some((g) => g.oper === GEN.sampleID)) {
      global = firstIGens
      izStart = inst.bagStart + 1
    }
    for (let iz = izStart; iz < inst.bagEnd; iz++) {
      regionAttempts++
      if (regionAttempts > LIMITS.regions) fail("preset region expansion exceeds limit")
      const izs = instDefaults()
      const zoneWarnings = new Set<string>()
      applyInstrumentGens(izs, effective(global, readI(iz)), w => zoneWarnings.add(w))
      if (izs.sampleID < 0) { warn("instrument zone without sampleID skipped"); continue }
      if (izs.sampleID >= h.samples.length) fail("instrument zone references invalid sample")
      const m = mergeZones(izs, pre)
      if (m.keyLo > m.keyHi || m.velLo > m.velHi) continue
      const { keyLo, keyHi, velLo, velHi } = m

      const si = m.sampleID, sh = h.samples[si]!
      if (sh.sampleType & 14) warn("linked samples are exported as separate regions, not paired automatically")
      const meta = classifySample(si, sh)
      const baseLoopStart = sh.startLoop, baseLoopEnd = sh.endLoop
      let baseStart = 0, baseEnd = 0, totalFrames = 0
      let decoded: DecodedSample | null = null
      if (meta.compressed) {
        const ogg = bytes.subarray(h.smpl.off + sh.start, h.smpl.off + sh.end)
        decoded = await decodeOggFor(si, sh, ogg)
        baseStart = 0; baseEnd = decoded.frames; totalFrames = decoded.frames
      } else {
        baseStart = sh.start; baseEnd = sh.end; totalFrames = meta.pcmFrames
      }
      const effStart = baseStart + m.startOff
      const effEnd = baseEnd + m.endOff
      if (!Number.isInteger(effStart) || !Number.isInteger(effEnd) || effStart < 0 || effEnd > totalFrames || effStart >= effEnd) {
        warn(`sample ${si} generator offsets yield an out-of-range slice; region skipped`)
        continue
      }

      let loopMode: "none" | "continuous" | "sustain" = "none"
      const sm = m.sampleMode & 3
      if (sm === 1) loopMode = "continuous"
      else if (sm === 3) loopMode = "sustain"
      else if (sm !== 0) warn(`unsupported sampleModes ${m.sampleMode} on sample ${si}; loop disabled`)
      let loopStartRel = 0, loopEndRel = 0
      if (loopMode !== "none") {
        const ls = baseLoopStart + m.loopStartOff
        const le = baseLoopEnd + m.loopEndOff // exclusive in SF2
        if (!Number.isInteger(ls) || !Number.isInteger(le) || ls < effStart || le > effEnd || le <= ls + 1) {
          warn(`invalid loop points on sample ${si}; loop disabled`)
          loopMode = "none"
        } else {
          loopStartRel = ls - effStart
          loopEndRel = le - 1 - effStart
        }
      }

      const fileName = `s${si}_${effStart}_${effEnd}.wav`
      if (!files.has(fileName)) {
        let wav: Uint8Array
        if (decoded) {
          const frameBytes = decoded.channels * 2
          const byteStart = effStart * frameBytes
          const byteLen = (effEnd - effStart) * frameBytes
          if (byteLen > LIMITS.sampleFileBytes - 44) fail(`sample ${si} asset exceeds size limit`)
          wav = makeWav(decoded.pcm.subarray(byteStart, byteStart + byteLen), decoded.channels, decoded.sampleRate, 16)
        } else {
          const slice = pcmSlice(bytes, h.smpl.off, h.sm24 ? h.sm24.off : null, effStart, effEnd)
          wav = makeWav(slice.data, 1, sh.sampleRate, slice.bits)
        }
        if (wav.byteLength > LIMITS.outputBytes - totalOutput) fail("total sample asset output exceeds size limit")
        totalOutput += wav.byteLength
        files.set(fileName, wav)
      }

      const root = m.overridingRoot >= 0 && m.overridingRoot <= 127
        ? m.overridingRoot
        : sh.originalPitch <= 127 ? sh.originalPitch : 60
      const tune = sh.pitchCorrection + m.fineTune
      const volumeDb = -clamp(m.attenuation, 0, 1440) / 10
      const pan = clamp(m.pan, -500, 500) / 5
      const keytrack = clamp(m.scaleTuning, 0, 1200)
      const delay = tcToSec(m.delayTc, -12000, 5000)
      const attack = tcToSec(m.attackTc, -12000, 8000)
      const hold = tcToSec(m.holdTc, -12000, 5000)
      const decay = tcToSec(m.decayTc, -12000, 8000)
      const release = tcToSec(m.releaseTc, -12000, 8000)
      const sustainCb = clamp(m.sustainCb, 0, 1440)
      const sustain = clamp(100 * 10 ** (-sustainCb / 200), 0, 100)
      const ops = [
        `sample=${fileName}`,
        `lokey=${keyLo}`, `hikey=${keyHi}`,
        `lovel=${velLo}`, `hivel=${velHi}`,
        `pitch_keycenter=${root}`,
        `pitch_keytrack=${fmt(keytrack, 4)}`,
        `tune=${fmt(tune, 4)}`,
        `transpose=${fmt(m.coarseTune, 4)}`,
        "amp_veltrack=100",
        `volume=${fmt(volumeDb, 4)}`,
        `pan=${fmt(pan, 4)}`,
        "offset=0",
        `end=${effEnd - effStart - 1}`,
        `ampeg_delay=${fmt(delay, 6)}`,
        `ampeg_attack=${fmt(attack, 6)}`,
        `ampeg_hold=${fmt(hold, 6)}`,
        `ampeg_decay=${fmt(decay, 6)}`,
        `ampeg_sustain=${fmt(sustain, 4)}`,
        `ampeg_release=${fmt(release, 6)}`,
      ]
      if (loopMode !== "none") {
        ops.push(`loop_mode=${loopMode === "continuous" ? "loop_continuous" : "loop_sustain"}`)
        ops.push(`loop_start=${loopStartRel}`, `loop_end=${loopEndRel}`)
      }
      const fc = clamp(m.filterFc, 1500, 13500)
      const q = clamp(m.filterQ, 0, 960)
      if (fc < 13500 || q > 0) {
        ops.push(`cutoff=${fmt(8.176 * 2 ** (fc / 1200), 3)}`)
        if (q > 0) ops.push(`resonance=${fmt(q / 10, 3)}`)
        ops.push("fil_type=lpf_2p")
      }
      if (m.exclusive > 0 && m.exclusive <= 65535) {
        ops.push(`group=${m.exclusive}`, `off_by=${m.exclusive}`)
      }
      for (const w of presetWarnings) warn(w)
      for (const w of zoneWarnings) warn(w)
      lines.push(`<region> ${ops.join(" ")}`)
    }
  }
  if (lines.length === 0) fail(`preset bank ${bank} program ${program} has no playable regions`)

  const comment = `// soundfont bank ${bank} program ${program} ${safeComment(preset.name)}`.trim()
  return { sfz: [comment, ...lines].join("\n") + "\n", files, warnings }
}
