// Focused checklist for studio/soundfont.ts synthetic SF2/SF3 fixtures.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { soundFontInstrument, soundFontPresets } from "./soundfont.ts"
import { decodeAudio, loadInstrument, parseSfz } from "./sfz.ts"
import { wavInfo } from "./wav.ts"

const enc = new TextEncoder()
const ascii = (s: string): Uint8Array => enc.encode(s)
const concat = (parts: Uint8Array[]): Uint8Array => {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const u16 = (n: number): Uint8Array => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n & 0xffff, true); return b }
const u32 = (n: number): Uint8Array => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b }
const name20 = (s: string): Uint8Array => { const b = new Uint8Array(20); b.set(enc.encode(s).slice(0, 20)); return b }
const chunk = (id: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(8 + data.length + (data.length & 1))
  out.set(ascii(id), 0)
  new DataView(out.buffer).setUint32(4, data.length, true)
  out.set(data, 8)
  return out
}
const list = (type: string, chunks: Uint8Array[]): Uint8Array => chunk("LIST", concat([ascii(type), ...chunks]))

const G = {
  start: 0, end: 1, loopStart: 2, loopEnd: 3, startCoarse: 4,
  filterFc: 8, filterQ: 9, endCoarse: 12, pan: 17,
  delayVol: 33, attackVol: 34, holdVol: 35, decayVol: 36, sustainVol: 37,
  releaseVol: 38, keynumHold: 39, keynumDecay: 40, instrument: 41,
  keyRange: 43, velRange: 44, loopStartCoarse: 45, keynum: 46, velocity: 47,
  attenuation: 48, loopEndCoarse: 50, coarseTune: 51, fineTune: 52,
  sampleID: 53, sampleModes: 54, scaleTuning: 56, exclusive: 57, root: 58,
} as const
const range = (lo: number, hi: number): number => (lo & 0xff) | ((hi & 0xff) << 8)
type Gen = [number, number]
interface ZoneSpec { gens: Gen[] }
interface SampleSpec {
  name?: string
  pcm?: ArrayLike<number>
  ogg?: Uint8Array
  sampleRate?: number
  originalPitch?: number
  pitchCorrection?: number
  sampleType?: number
  loops?: { start: number; end: number }
  link?: number
  sm24?: Uint8Array
  hdr?: Partial<{ start: number; end: number; startLoop: number; endLoop: number }>
}
interface BankSpec {
  presets: { name: string; bank: number; program: number; zones: ZoneSpec[] }[]
  instruments: { name?: string; zones: ZoneSpec[] }[]
  samples: SampleSpec[]
}

function buildBank(spec: BankSpec): Uint8Array {
  const prepared: {
    s: SampleSpec; pcm: Int16Array | null; start: number; end: number; loopStart: number; loopEnd: number
  }[] = []
  const smplParts: Uint8Array[] = []
  let smplBytes = 0
  for (const s of spec.samples) {
    if (s.ogg) {
      const start = smplBytes, end = start + s.ogg.length
      prepared.push({ s, pcm: null, start, end, loopStart: s.loops?.start ?? 0, loopEnd: s.loops?.end ?? 0 })
      smplParts.push(s.ogg); smplBytes += s.ogg.length
    } else {
      const pcm = Int16Array.from(s.pcm ?? [])
      const raw = new Uint8Array(pcm.length * 2)
      const dv = new DataView(raw.buffer)
      for (let i = 0; i < pcm.length; i++) dv.setInt16(i * 2, pcm[i]!, true)
      const start = smplBytes / 2, end = start + pcm.length
      prepared.push({ s, pcm, start, end, loopStart: s.loops?.start ?? 0, loopEnd: s.loops?.end ?? 0 })
      smplParts.push(raw); smplBytes += raw.length
    }
  }
  const useSm24 = spec.samples.some((s) => s.sm24 !== undefined)
  const sm24Parts: Uint8Array[] = []
  if (useSm24) {
    for (const p of prepared) {
      if (p.pcm === null) throw Error("test fixture cannot mix Ogg and sm24")
      sm24Parts.push(p.s.sm24 ?? new Uint8Array(p.pcm.length))
    }
  }
  const shdrParts: Uint8Array[] = []
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i]!, s = p.s
    const rec = new Uint8Array(46)
    const dv = new DataView(rec.buffer)
    rec.set(name20(s.name ?? `sample${i}`), 0)
    dv.setUint32(20, s.hdr?.start ?? p.start, true)
    dv.setUint32(24, s.hdr?.end ?? p.end, true)
    dv.setUint32(28, s.hdr?.startLoop ?? p.loopStart, true)
    dv.setUint32(32, s.hdr?.endLoop ?? p.loopEnd, true)
    dv.setUint32(36, s.sampleRate ?? 8000, true)
    dv.setUint8(40, s.originalPitch ?? 60)
    dv.setInt8(41, s.pitchCorrection ?? 0)
    dv.setUint16(42, s.link ?? 0, true)
    dv.setUint16(44, s.sampleType ?? (s.ogg ? 0x0010 : 1), true)
    shdrParts.push(rec)
  }
  shdrParts.push(new Uint8Array(46))

  const genRec = (oper: number, amount: number): Uint8Array => concat([u16(oper), u16(amount)])
  let pgenCount = 0
  const pgenParts: Uint8Array[] = []
  const pbagParts: Uint8Array[] = []
  const phdrParts: Uint8Array[] = []
  for (const p of spec.presets) {
    const bagNdx = pbagParts.length
    for (const z of p.zones) {
      pbagParts.push(concat([u16(pgenCount), u16(0)]))
      for (const [oper, amount] of z.gens) { pgenParts.push(genRec(oper, amount)); pgenCount++ }
    }
    const rec = new Uint8Array(38)
    rec.set(name20(p.name), 0)
    const dv = new DataView(rec.buffer)
    dv.setUint16(20, p.program, true); dv.setUint16(22, p.bank, true); dv.setUint16(24, bagNdx, true)
    phdrParts.push(rec)
  }
  pbagParts.push(concat([u16(pgenCount), u16(0)]))
  const phdrTerm = new Uint8Array(38)
  new DataView(phdrTerm.buffer).setUint16(24, pbagParts.length - 1, true)
  phdrParts.push(phdrTerm)

  let igenCount = 0
  const igenParts: Uint8Array[] = []
  const ibagParts: Uint8Array[] = []
  const instParts: Uint8Array[] = []
  for (let i = 0; i < spec.instruments.length; i++) {
    const inst = spec.instruments[i]!
    const bagNdx = ibagParts.length
    for (const z of inst.zones) {
      ibagParts.push(concat([u16(igenCount), u16(0)]))
      for (const [oper, amount] of z.gens) { igenParts.push(genRec(oper, amount)); igenCount++ }
    }
    const rec = new Uint8Array(22)
    rec.set(name20(inst.name ?? `inst${i}`), 0)
    new DataView(rec.buffer).setUint16(20, bagNdx, true)
    instParts.push(rec)
  }
  ibagParts.push(concat([u16(igenCount), u16(0)]))
  const instTerm = new Uint8Array(22)
  new DataView(instTerm.buffer).setUint16(20, ibagParts.length - 1, true)
  instParts.push(instTerm)

  const sdtaChunks = [chunk("smpl", concat(smplParts))]
  if (useSm24) sdtaChunks.push(chunk("sm24", concat(sm24Parts)))
  const pdtaChunks = [
    chunk("phdr", concat(phdrParts)), chunk("pbag", concat(pbagParts)), chunk("pmod", new Uint8Array(10)),
    chunk("pgen", concat(pgenParts)), chunk("inst", concat(instParts)), chunk("ibag", concat(ibagParts)),
    chunk("imod", new Uint8Array(10)), chunk("igen", concat(igenParts)), chunk("shdr", concat(shdrParts)),
  ]
  const inner = concat([ascii("sfbk"), list("sdta", sdtaChunks), list("pdta", pdtaChunks)])
  return concat([ascii("RIFF"), u32(inner.length), inner])
}

function basicSpec(zones: ZoneSpec[]): BankSpec {
  return {
    samples: [{ name: "tone", pcm: [0, 1000, -1000, 2000, -2000, 3000, -3000, 0], sampleRate: 8000 }],
    instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
    presets: [{ name: "Tone", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
  }
}


describe("SoundFont generators and sample decoding", () => {
  exampleTest("warns once per unsupported nonzero generator in the selected preset only", async () => {
    const modLfoToPitch = 5, vibLfoToPitch = 6, modEnvToPitch = 7, modLfoToVolume = 13
    const modEnvToFilterFc = 11, chorusEffectsSend = 15
    const spec: BankSpec = {
      samples: [{ pcm: [1, 2, 3, 4], sampleRate: 8000 }],
      instruments: [
        {
          zones: [
            { gens: [[modEnvToFilterFc, 5000], [G.sampleID, 0]] },
            { gens: [[modEnvToFilterFc, 2500], [vibLfoToPitch, 50], [modEnvToPitch, 1200], [modLfoToVolume, 0], [G.sampleID, 0]] },
          ],
        },
        { zones: [{ gens: [[chorusEffectsSend, 200], [G.sampleID, 0]] }] },
      ],
      presets: [
        {
          name: "Selected", bank: 0, program: 0,
          zones: [
            { gens: [[modLfoToVolume, 60]] },
            { gens: [[modEnvToFilterFc, 4000], [G.instrument, 0]] },
          ],
        },
        { name: "Other", bank: 0, program: 1, zones: [{ gens: [[G.instrument, 1]] }] },
      ],
    }
    const r = await soundFontInstrument(buildBank(spec), 0, 0)
    const unsupported = r.warnings.filter((w) => w.startsWith("unsupported generator"))
    expect(unsupported.filter((w) => w.includes("modEnvToFilterFc"))).toHaveLength(1)
    expect(unsupported.filter((w) => w.includes("vibLfoToPitch"))).toHaveLength(1)
    expect(unsupported.filter((w) => w.includes("modEnvToPitch"))).toHaveLength(1)
    expect(unsupported.filter((w) => w.includes("modLfoToVolume"))).toHaveLength(1)
    expect(unsupported.some((w) => w.includes("chorusEffectsSend") || w.includes("modLfoToPitch"))).toBe(false)
  })

  exampleTest("local offset generators override global fine/coarse independently and preset adds", async () => {
    const frames = 33000
    const pcm = new Array<number>(frames).fill(0)
    pcm[6] = 123; pcm[32774] = 234
    const bytes = buildBank({
      samples: [{ pcm, sampleRate: 8000, loops: { start: 32780, end: 32900 } }],
      instruments: [{
        zones: [
          {
            gens: [
              [G.start, 10], [G.startCoarse, 1], [G.end, -3], [G.endCoarse, 0],
              [G.loopStart, 5], [G.loopStartCoarse, 1], [G.loopEnd, 0], [G.loopEndCoarse, 0],
              [G.sampleModes, 1],
            ],
          },
          {
            gens: [
              [G.sampleID, 0], [G.start, 3], [G.end, -1],
              [G.loopStart, 2], [G.loopStartCoarse, 0], [G.loopEnd, -2],
            ],
          },
          {
            gens: [
              [G.sampleID, 0], [G.start, 3], [G.startCoarse, 0], [G.end, -1],
              [G.loopStart, 2], [G.loopStartCoarse, 0], [G.loopEnd, -2],
            ],
          },
        ],
      }],
      presets: [{
        name: "Offsets", bank: 0, program: 0,
        zones: [
          { gens: [[G.start, 5], [G.end, -5], [G.loopStart, 9]] },
          {
            gens: [
              [G.instrument, 0], [G.start, 2], [G.end, -2], [G.loopStart, 1],
            ],
          },
        ],
      }],
    })
    const r = await soundFontInstrument(bytes, 0, 0)
    expect(r.files.has("s0_32773_32997.wav")).toBe(true)
    expect(r.files.has("s0_5_32997.wav")).toBe(true)
    const regions = parseSfz(r.sfz).regions
    expect(regions).toHaveLength(2)
    expect(regions[0]!.sample).toBe("s0_32773_32997.wav")
    expect(regions[0]!.loopStart).toBe(10)
    expect(regions[0]!.loopEnd).toBe(124)
    expect(regions[1]!.sample).toBe("s0_5_32997.wav")
    expect(regions[1]!.loopStart).toBe(32778)
    expect(regions[1]!.loopEnd).toBe(32892)
    const wav = decodeAudio(r.files.get("s0_5_32997.wav")!)
    expect(Math.round(wav.channels[0]![1]! * 32768)).toBe(123)
    const wav1 = decodeAudio(r.files.get("s0_32773_32997.wav")!)
    expect(Math.round(wav1.channels[0]![1]! * 32768)).toBe(234)
  })

  exampleTest("accepts padded sm24 for odd sample count and ignores true mismatch with warning", async () => {
    const padded = buildBank({
      samples: [{ name: "odd", pcm: [1, -2, 3], sm24: new Uint8Array([0x34, 0x99, 0x77, 0x00]), sampleRate: 8000 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "Padded", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    const rp = await soundFontInstrument(padded, 0, 0)
    expect(rp.warnings).toEqual([])
    const wv = rp.files.get("s0_0_3.wav")!
    expect(wavInfo(wv).format).toBe("pcm24")
    expect(Array.from(wv.subarray(44, 47))).toEqual([0x34, 0x01, 0x00])

    const mismatch = buildBank({
      samples: [{ name: "bad", pcm: [1, -2], sm24: new Uint8Array([0x34, 0x99, 0x77, 0x00]), sampleRate: 8000 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "Mismatch", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    const rm = await soundFontInstrument(mismatch, 0, 0)
    expect(rm.warnings).toHaveLength(1)
    expect(rm.warnings[0]).toMatch(/sm24.*16-bit/)
    const wm = rm.files.get("s0_0_2.wav")!
    expect(wavInfo(wm).format).toBe("pcm16")
    expect(Array.from(wm.subarray(44, 48))).toEqual([1, 0, 254, 255])
  })
})

const findAscii = (bytes: Uint8Array, id: string): number => {
  for (let i = 0; i + 4 <= bytes.length; i++) {
    let ok = true
    for (let j = 0; j < 4; j++) if (bytes[i + j] !== id.charCodeAt(j)) { ok = false; break }
    if (ok) return i
  }
  return -1
}

describe("soundfont SF2 extraction", () => {
  exampleTest("lists presets sorted and selects bank/program", async () => {
    const spec = basicSpec([{ gens: [[G.sampleID, 0]] }])
    spec.presets = [
      { name: "Violin", bank: 0, program: 40, zones: [{ gens: [[G.instrument, 0]] }] },
      { name: "Standard Kit", bank: 128, program: 0, zones: [{ gens: [[G.instrument, 0]] }] },
      { name: "Grand Piano", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] },
    ]
    const bytes = buildBank(spec)
    const presets = soundFontPresets(bytes)
    expect(presets).toEqual([
      { bank: 0, program: 0, name: "Grand Piano" },
      { bank: 0, program: 40, name: "Violin" },
      { bank: 128, program: 0, name: "Standard Kit" },
    ])
    const piano = await soundFontInstrument(bytes, 0, 0)
    expect(piano.sfz).toContain("Grand Piano")
    expect([...piano.files.keys()]).toEqual(["s0_0_8.wav"])
    const kit = await soundFontInstrument(bytes, 128, 0)
    expect(kit.sfz).toContain("Standard Kit")
    await expect(soundFontInstrument(bytes, 2, 3)).rejects.toThrow(/not found/)
    await expect(soundFontInstrument(bytes, -1, 0)).rejects.toThrow(/bank/)
    await expect(soundFontInstrument(bytes, 0, 128)).rejects.toThrow(/program/)
    await expect(soundFontInstrument(bytes, 0.5, 0)).rejects.toThrow(/bank/)
    await expect(soundFontInstrument(bytes, 0, 1.5)).rejects.toThrow(/program/)
  })

  exampleTest("honours regions, pitch, filters, loops, envelopes, velocity and merging", async () => {
    const bytes = buildBank({
      samples: [{
        name: "rich", pcm: [0, 1000, -1000, 2000, -2000, 3000, -3000, 0], sampleRate: 8000,
        originalPitch: 60, pitchCorrection: -12, loops: { start: 1, end: 5 },
      }],
      instruments: [{
        zones: [{
          gens: [
            [G.keyRange, range(36, 84)], [G.velRange, range(20, 127)],
            [G.sampleID, 0], [G.sampleModes, 1],
            [G.coarseTune, 1], [G.fineTune, 7], [G.scaleTuning, 100],
            [G.attenuation, 250], [G.pan, -333],
            [G.filterFc, 6900], [G.filterQ, 60],
            [G.delayVol, -1200], [G.attackVol, 0], [G.holdVol, -12000],
            [G.decayVol, 1200], [G.sustainVol, 100], [G.releaseVol, -1200],
            [G.exclusive, 5],
          ],
        }],
      }],
      presets: [{
        name: "Layered", bank: 0, program: 0,
        zones: [{
          gens: [
            [G.keyRange, range(48, 72)], [G.velRange, range(40, 100)],
            [G.instrument, 0], [G.pan, 100], [G.attenuation, 100],
            [G.attackVol, 1200], [G.coarseTune, -1], [G.fineTune, 3],
            [G.sampleModes, 0],
          ],
        }],
      }],
    })
    const r = await soundFontInstrument(bytes, 0, 0)
    expect(r.warnings).toEqual([])
    const parsed = parseSfz(r.sfz)
    expect(parsed.regions).toHaveLength(1)
    const reg = parsed.regions[0]!
    expect(reg.lokey).toBe(48); expect(reg.hikey).toBe(72)
    expect(reg.lovel).toBe(40); expect(reg.hivel).toBe(100)
    expect(reg.keycenter).toBe(60)
    expect(reg.keytrack).toBe(100)
    expect(reg.tune).toBe(-2)
    expect(reg.transpose).toBe(0)
    expect(reg.ampVeltrack).toBe(1)
    expect(reg.volumeDb).toBeCloseTo(-35, 6)
    expect(reg.pan).toBeCloseTo(-46.6, 6)
    expect(reg.loopMode).toBe("loop_continuous")
    expect(reg.loopStart).toBe(1); expect(reg.loopEnd).toBe(4)
    expect(reg.offset).toBe(0); expect(reg.end).toBe(7)
    expect(reg.ampeg.delay).toBeCloseTo(0.5, 6)
    expect(reg.ampeg.attack).toBeCloseTo(2, 6)
    expect(reg.ampeg.hold).toBe(0)
    expect(reg.ampeg.decay).toBeCloseTo(2, 6)
    expect(reg.ampeg.sustain).toBeCloseTo(10 ** (-0.5), 5)
    expect(reg.ampeg.release).toBeCloseTo(0.5, 6)
    expect(reg.cutoff).toBeCloseTo(8.176 * 2 ** (6900 / 1200), 2)
    expect(reg.resonanceDb).toBeCloseTo(6, 5)
    expect(reg.filType).toBe("lpf_2p")
    expect(reg.group).toBe(5); expect(reg.offBy).toBe(5)
    expect(r.files.has(reg.sample)).toBe(true)
    const wav = decodeAudio(r.files.get(reg.sample)!)
    expect(wav.sampleRate).toBe(8000)
    expect(Array.from(wav.channels[0]!).map((x) => Math.round(x * 32768))).toEqual([0, 1000, -1000, 2000, -2000, 3000, -3000, 0])
    const loaded = loadInstrument({ name: "sf2", sfz: r.sfz, files: r.files }, 8000)
    expect(loaded.regions).toHaveLength(1)
    expect(loaded.regions[0]!.loopStartF).toBe(1)
    expect(loaded.regions[0]!.loopEndF).toBe(5)
    expect(loaded.regions[0]!.data[0][7]).toBeCloseTo(0, 6)
  })

  exampleTest("applies global zones, sample offsets, sustain loops and 24-bit sm24", async () => {
    const pcm = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    const bytes = buildBank({
      samples: [{ name: "off", pcm, sampleRate: 8000, originalPitch: 64, loops: { start: 3, end: 7 } }],
      instruments: [{
        zones: [
          { gens: [[G.attenuation, 100], [G.pan, 100], [G.sampleModes, 3], [G.exclusive, 5]] },
          {
            gens: [
              [G.keyRange, range(10, 100)], [G.velRange, range(0, 127)],
              [G.sampleID, 0], [G.start, 2], [G.end, -1],
              [G.loopStart, 1], [G.loopEnd, -1],
            ],
          },
        ],
      }],
      presets: [{
        name: "Global Test", bank: 0, program: 0,
        zones: [
          { gens: [[G.pan, -100], [G.keyRange, range(0, 127)]] },
          { gens: [[G.keyRange, range(20, 80)], [G.velRange, range(30, 110)], [G.instrument, 0]] },
        ],
      }],
    })
    const r = await soundFontInstrument(bytes, 0, 0)
    const reg = parseSfz(r.sfz).regions[0]!
    expect(reg.lokey).toBe(20); expect(reg.hikey).toBe(80)
    expect(reg.lovel).toBe(30); expect(reg.hivel).toBe(110)
    expect(reg.volumeDb).toBeCloseTo(-10, 5)
    expect(reg.pan).toBeCloseTo(0, 5)
    expect(reg.loopMode).toBe("loop_sustain")
    expect(reg.loopStart).toBe(2); expect(reg.loopEnd).toBe(3)
    expect(reg.group).toBe(5); expect(reg.offBy).toBe(5)
    expect(reg.keycenter).toBe(64)
    expect(reg.end).toBe(6)
    const wav = decodeAudio(r.files.get(reg.sample)!)
    expect(Array.from(wav.channels[0]!).map((x) => Math.round(x * 32768))).toEqual(pcm.slice(2, 9))

    const b24 = buildBank({
      samples: [{ name: "hi", pcm: [1, -2], sm24: new Uint8Array([0x34, 0x99]), sampleRate: 8000 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "TwentyFour", bank: 0, program: 1, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    const r24 = await soundFontInstrument(b24, 0, 1)
    const waveBytes = r24.files.get("s0_0_2.wav")!
    const info = wavInfo(waveBytes)
    expect(info.format).toBe("pcm24")
    expect(info.channels).toBe(1)
    expect(info.frames).toBe(2)
    expect(Array.from(waveBytes.subarray(44, 50))).toEqual([0x34, 0x01, 0x00, 0x99, 0xfe, 0xff])
  })

  exampleTest("warns and skips invalid offset regions; duplicate preset picks first with warning", async () => {
    const spec = basicSpec([])
    spec.instruments = [{
      zones: [
        { gens: [[G.sampleID, 0]] },
        { gens: [[G.sampleID, 0], [G.start, 99]] },
        { gens: [[G.sampleID, 0], [G.sampleModes, 1], [G.loopStart, 50], [G.loopEnd, 60]] },
      ],
    }]
    spec.presets = [
      { name: "First", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] },
      { name: "Second", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] },
    ]
    const bytes = buildBank(spec)
    expect(soundFontPresets(bytes).map((p) => p.name)).toEqual(["First", "Second"])
    const r = await soundFontInstrument(bytes, 0, 0)
    expect(parseSfz(r.sfz).regions).toHaveLength(2)
    expect(r.sfz).toContain("First")
    expect(r.warnings.some((w) => w.includes("out-of-range slice"))).toBe(true)
    expect(r.warnings.some((w) => w.includes("invalid loop points"))).toBe(true)
    expect(r.warnings.some((w) => w.includes("duplicate preset"))).toBe(true)
  })
})

describe("soundfont validation and bounds", () => {
  exampleTest("rejects malformed RIFF, lengths, hydra and references", async () => {
    const good = buildBank(basicSpec([{ gens: [[G.sampleID, 0]] }]))
    const badArray = new Uint8Array(10)
    expect(() => soundFontPresets(badArray)).toThrow(/truncated RIFF/)
    const wrong = good.slice(); wrong[8] = "x".charCodeAt(0)
    expect(() => soundFontPresets(wrong)).toThrow(/not SoundFont/)
    for (const cut of [0, 4, 8, 11, 12, 20, good.length - 1]) {
      expect(() => soundFontPresets(good.subarray(0, cut))).toThrow()
    }
    const bigRiff = good.slice()
    new DataView(bigRiff.buffer).setUint32(4, 0xffffffff, true)
    expect(() => soundFontPresets(bigRiff)).toThrow(/RIFF/)
    const bigChunk = good.slice()
    const smplAt = findAscii(bigChunk, "smpl")
    new DataView(bigChunk.buffer).setUint32(smplAt + 4, 0xffffffff, true)
    expect(() => soundFontPresets(bigChunk)).toThrow(/bounds/)
    const oddPhdr = good.slice()
    const phdrAt = findAscii(oddPhdr, "phdr")
    new DataView(oddPhdr.buffer).setUint32(phdrAt + 4, 37, true)
    expect(() => soundFontPresets(oddPhdr)).toThrow()
    const noSmpl = good.slice()
    noSmpl.set(ascii("xxxx"), findAscii(noSmpl, "smpl"))
    expect(() => soundFontPresets(noSmpl)).toThrow(/missing smpl/)
    const nonMono = good.slice()
    const pbagAt = findAscii(nonMono, "pbag")
    new DataView(nonMono.buffer).setUint16(pbagAt + 8 + 4, 1, true) // second bag points past monotonic start? pgen count 2 -> index 1 < first 0? equal okay; set first bag to 1
    new DataView(nonMono.buffer).setUint16(pbagAt + 8 + 2, 1, true)
    expect(() => soundFontPresets(nonMono)).toThrow(/monotonic|first bag/)
  })

  exampleTest("rejects invalid generator references/ranges and sample bounds", async () => {
    const badRef = buildBank({
      samples: [{ pcm: [1, 2, 3, 4] }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 5]] }] }],
      presets: [{ name: "Bad", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    expect(() => soundFontPresets(badRef)).toThrow(/invalid sample/)
    const badInst = buildBank({
      samples: [{ pcm: [1, 2, 3, 4] }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "Bad", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 7]] }] }],
    })
    expect(() => soundFontPresets(badInst)).toThrow(/invalid instrument/)
    const badRange = buildBank({
      samples: [{ pcm: [1, 2, 3, 4] }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0], [G.keyRange, range(90, 10)]] }] }],
      presets: [{ name: "Bad", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    expect(() => soundFontPresets(badRange)).toThrow(/range/)
    const badHdr = buildBank({
      samples: [{ pcm: [1, 2, 3, 4], hdr: { start: 0, end: 1000 } }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "Bad", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    await expect(soundFontInstrument(badHdr, 0, 0)).rejects.toThrow(/out of smpl bounds/)
    const zeroRate = buildBank({
      samples: [{ pcm: [1, 2, 3, 4], sampleRate: 0 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "Bad", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    await expect(soundFontInstrument(zeroRate, 0, 0)).rejects.toThrow(/sample rate/)
  })

  exampleTest("rejects region expansion bombs before extracting samples", async () => {
    const sampleZones: ZoneSpec[] = Array.from({ length: 65 }, () => ({ gens: [[G.sampleID, 0]] as Gen[] }))
    const presetZones: ZoneSpec[] = Array.from({ length: 65 }, () => ({ gens: [[G.instrument, 0]] as Gen[] }))
    const bytes = buildBank({
      samples: [{ pcm: [1, 2, 3, 4] }],
      instruments: [{ zones: sampleZones }],
      presets: [{ name: "Bomb", bank: 0, program: 0, zones: presetZones }],
    })
    await expect(soundFontInstrument(bytes, 0, 0)).rejects.toThrow(/region expansion exceeds limit/)
  })

  exampleTest("rejects compressed samples with missing/broken Ogg and remote ffmpeg paths", async () => {
    const noMagic = buildBank({
      samples: [{ ogg: ascii("NOPE...."), sampleType: 0x0010, sampleRate: 8000 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "BadOgg", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    await expect(soundFontInstrument(noMagic, 0, 0)).rejects.toThrow(/no OggS header/)
    const broken = buildBank({
      samples: [{ ogg: concat([ascii("OggS"), new Uint8Array(64)]), sampleType: 0x0010, sampleRate: 8000 }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0]] }] }],
      presets: [{ name: "BrokenOgg", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    if (Bun.which("ffmpeg")) {
      const old = process.env.SOUNDLOOP_FFMPEG
      try {
        process.env.SOUNDLOOP_FFMPEG = "https://example.invalid/ffmpeg"
        await expect(soundFontInstrument(broken, 0, 0)).rejects.toThrow(/not a URL/)
      } finally {
        if (old === undefined) delete process.env.SOUNDLOOP_FFMPEG
        else process.env.SOUNDLOOP_FFMPEG = old
      }
    }
  })
})

describe("soundfont SF3 Ogg decode", () => {
  exampleTest("decodes embedded Ogg Vorbis through bounded ffmpeg stdin/stdout", async () => {
    if (!Bun.which("ffmpeg")) return
    const frames = 800, rate = 8000
    const signal = new Float32Array(frames)
    for (let i = 0; i < frames; i++) signal[i] = Math.sin(2 * Math.PI * 440 * i / rate) * 0.5
    const encProc = Bun.spawnSync([
      "ffmpeg", "-v", "error", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0",
      "-c:a", "libvorbis", "-q:a", "4", "-f", "ogg", "pipe:1",
    ], { stdin: Buffer.from(signal.buffer), stdout: "pipe", stderr: "pipe" })
    expect(encProc.exitCode).toBe(0)
    const ogg = new Uint8Array(encProc.stdout as Uint8Array)
    expect(String.fromCharCode(...ogg.subarray(0, 4))).toBe("OggS")
    const bytes = buildBank({
      samples: [{
        name: "vorb", ogg, sampleRate: rate, originalPitch: 60, sampleType: 0x0010,
        loops: { start: 100, end: 300 },
      }],
      instruments: [{ zones: [{ gens: [[G.sampleID, 0], [G.sampleModes, 1]] }] }],
      presets: [{ name: "Vorbis", bank: 0, program: 0, zones: [{ gens: [[G.instrument, 0]] }] }],
    })
    const r = await soundFontInstrument(bytes, 0, 0)
    expect(r.files.size).toBe(1)
    const fileName = [...r.files.keys()][0]!
    const wav = decodeAudio(r.files.get(fileName)!)
    expect(wav.sampleRate).toBe(rate)
    expect(wav.channels).toHaveLength(1)
    const outFrames = wav.channels[0]!.length
    expect(outFrames).toBeGreaterThan(700)
    expect(outFrames).toBeLessThanOrEqual(1200)
    let peak = 0
    for (const x of wav.channels[0]!) peak = Math.max(peak, Math.abs(x))
    expect(peak).toBeGreaterThan(0.1)
    const reg = parseSfz(r.sfz).regions[0]!
    expect(reg.loopMode).toBe("loop_continuous")
    expect(reg.loopStart).toBe(100)
    expect(reg.loopEnd).toBe(299)
    const loaded = loadInstrument({ name: "sf3", sfz: r.sfz, files: r.files }, rate)
    expect(loaded.regions[0]!.loopStartF).toBe(100)
    expect(loaded.regions[0]!.loopEndF).toBe(300)
  })
})
