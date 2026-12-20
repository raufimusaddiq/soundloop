// Planar WAV codec: Float32Array[] channels <-> canonical RIFF/WAVE bytes.
// pcm24 for delivery, float32 for pre-master/stems (PLAN.md). Bytes in,
// bytes out: no rendering, no generation. StreamingWavWriter below is the
// disk-facing exception: long renders append blocks instead of holding a
// full-window buffer.
// ponytail: canonical 44-byte fmt header on encode; decode accepts
// WAVE_FORMAT_EXTENSIBLE (0xFFFE) via the SubFormat GUID. No LIST/unknown
// chunk preservation; upgrade path is a chunk-preserving rewrite if metadata
// must survive.

import { closeSync, ftruncateSync, writeSync } from "node:fs"

export type WavFormat = "pcm24" | "float32"

export interface Wav {
  channels: Float32Array[]
  sampleRate: number
  /** Exact header facts. Present on every decode. */
  info?: WavInfo
}

/** Header facts read from the file, not inferred from decoded floats. */
export interface WavInfo {
  container: "RIFF/WAVE"
  /** "pcm" (integer, tag 1) or "float" (IEEE, tag 3). */
  encoding: "pcm" | "float"
  /** Common delivery name: pcm8, pcm16, pcm24, pcm32, float32 or float64. */
  format: string
  formatTag: number
  extensible: boolean
  bitDepth: number
  channels: number
  sampleRate: number
  blockAlign: number
  /** Exact sample frames = data bytes / blockAlign. */
  frames: number
  dataBytes: number
  /** frames * 1000 / sampleRate, unrounded. */
  durationMs: number
  fileBytes: number
}

const fourcc = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)

function sample(dv: DataView, o: number, code: number, bits: number): number {
  if (code === 3) return bits === 64 ? dv.getFloat64(o, true) : dv.getFloat32(o, true)
  switch (bits) {
    case 8: return (dv.getUint8(o) - 128) / 128
    case 16: return dv.getInt16(o, true) / 32768
    case 24: {
      const v = dv.getUint8(o)! | (dv.getUint8(o + 1)! << 8) | (dv.getUint8(o + 2)! << 16)
      return ((v & 0x800000) !== 0 ? v - 0x1000000 : v) / 0x800000
    }
    default: return dv.getInt32(o, true)! / 0x80000000 // 32-bit, validated above
  }
}

/** Read and validate the header only. Same checks as decodeWav, no sample decoding. */
export function wavInfo(bytes: Uint8Array): WavInfo {
  return parse(bytes).info
}

export function decodeWav(bytes: Uint8Array): Wav {
  const { info, dataOff } = parse(bytes)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { channels, frames, formatTag: code, bitDepth: bits } = info
  const out: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(frames))
  let p = dataOff
  for (let f = 0; f < frames; f++)
    for (let c = 0; c < channels; c++) {
      out[c]![f] = sample(dv, p, code, bits)
      p += bits / 8
    }
  return { channels: out, sampleRate: info.sampleRate, info }
}

function parse(bytes: Uint8Array): { info: WavInfo; dataOff: number } {
  const b = bytes
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length < 44 || fourcc(b, 0) !== "RIFF" || fourcc(b, 8) !== "WAVE")
    throw Error("Not a RIFF/WAVE file")
  let o = 12
  let fmt: { code: number; channels: number; rate: number; align: number; bits: number; extensible: boolean } | undefined
  let data = -1, dataOff = -1
  while (o + 8 <= b.length) {
    const id = fourcc(b, o)
    const size = dv.getUint32(o + 4, true)!
    if (o + 8 + size > b.length) throw Error(`Truncated ${id.trim()} chunk`)
    if (id === "fmt ") {
      if (size < 16) throw Error("Truncated fmt chunk")
      if (fmt) throw Error("Duplicate fmt chunk")
      let code = dv.getUint16(o + 8, true)!
      const extensible = code === 0xfffe
      if (extensible) {
        // WAVE_FORMAT_EXTENSIBLE: the real tag lives in the SubFormat GUID.
        if (size < 40) throw Error("Truncated extensible fmt chunk")
        if (dv.getUint16(o + 24, true) < 22 ||
            Buffer.from(b.subarray(o + 34, o + 48)).toString("hex") !== "000000001000800000aa00389b71")
          throw Error("Unsupported extensible WAV subtype")
        code = dv.getUint16(o + 32, true)!
      }
      fmt = {
        code, channels: dv.getUint16(o + 10, true)!,
        rate: dv.getUint32(o + 12, true)!, align: dv.getUint16(o + 20, true)!,
        bits: dv.getUint16(o + 22, true)!, extensible,
      }
    } else if (id === "data") {
      if (data >= 0) throw Error("Duplicate data chunk")
      data = size
      dataOff = o + 8
    }
    o += 8 + size + (size & 1)
  }
  if (!fmt) throw Error("Missing fmt chunk")
  if (data < 0) throw Error("Missing data chunk")
  const { code, channels, rate, align, bits, extensible } = fmt
  if (channels < 1) throw Error("WAV channel count must be >= 1")
  if (rate < 1) throw Error("WAV sample rate must be positive")
  if (code !== 1 && code !== 3) throw Error(`Unsupported WAV format code ${code}`)
  if (code === 1) {
    if (bits !== 8 && bits !== 16 && bits !== 24 && bits !== 32)
      throw Error(`Unsupported PCM bit depth ${bits}`)
  } else if (bits !== 32 && bits !== 64) throw Error(`Unsupported float bit depth ${bits}`)
  if (align !== (channels * bits) / 8) throw Error("WAV blockAlign mismatch")
  if (data % align !== 0) throw Error("WAV data chunk is not frame-aligned")
  const frames = data / align
  const encoding = code === 1 ? "pcm" : "float"
  return {
    dataOff,
    info: {
      container: "RIFF/WAVE", encoding, format: `${encoding}${bits}`, formatTag: code, extensible,
      bitDepth: bits, channels, sampleRate: rate, blockAlign: align, frames, dataBytes: data,
      durationMs: frames * 1000 / rate, fileBytes: b.length,
    },
  }
}

export function encodeWav(channels: Float32Array[], sampleRate: number, format: WavFormat = "float32"): Uint8Array {
  if (format !== "pcm24" && format !== "float32") throw Error(`Unknown WAV format ${String(format)}`)
  if (channels.length < 1) throw Error("encodeWav needs at least one channel")
  const frames = channels[0]!.length
  if (channels.some((c) => c.length !== frames)) throw Error("WAV channel length mismatch")
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffff_ffff)
    throw Error("WAV sampleRate must be a positive integer")
  const pcm = format === "pcm24"
  const bits = pcm ? 24 : 32
  const align = channels.length * (bits / 8)
  const dataSize = frames * align
  const pad = dataSize & 1 // RIFF chunks are word-aligned
  if (align > 0xffff) throw Error("WAV blockAlign must fit in 16 bits")
  if (sampleRate * align > 0xffff_ffff) throw Error("WAV byteRate must fit in 32 bits")
  if (36 + dataSize + pad > 0xffff_ffff) throw Error("WAV RIFF size must fit in 32 bits")
  const b = new Uint8Array(44 + dataSize + pad)
  const dv = new DataView(b.buffer)
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)!
  }
  put(0, "RIFF")
  dv.setUint32(4, 36 + dataSize + pad, true)
  put(8, "WAVE")
  put(12, "fmt ")
  dv.setUint32(16, 16, true)
  dv.setUint16(20, pcm ? 1 : 3, true)
  dv.setUint16(22, channels.length, true)
  dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * align, true)
  dv.setUint16(32, align, true)
  dv.setUint16(34, bits, true)
  put(36, "data")
  dv.setUint32(40, dataSize, true)
  // ponytail: pcm24 scales by 2^23 and clips; exact at -1/0/+-0.5/0.25, no dither.
  let o = 44
  for (let f = 0; f < frames; f++)
    for (const c of channels) {
      if (pcm) {
        const q = Math.max(-0x800000, Math.min(0x7fffff, Math.round(c[f]! * 0x800000)))
        b[o] = q & 0xff
        b[o + 1] = (q >> 8) & 0xff
        b[o + 2] = (q >> 16) & 0xff
      } else dv.setFloat32(o, c[f]!, true)
      o += bits / 8
    }
  return b
}

/** Incremental WAV writer: a 44-byte placeholder header, blockwise sample
 *  bytes appended to an open fd, RIFF/data sizes patched on close(). Produces
 *  bytes identical to encodeWav for the same planar input, so a 20-minute
 *  render never holds a full-window buffer. ponytail: the writer owns the fd
 *  (close() closes it); upgrade path is a path-owning variant if callers want
 *  to reopen or keep the handle. */
export class StreamingWavWriter {
  private readonly pcm: boolean
  private readonly bits: number
  private readonly align: number
  private scratch = new Uint8Array(0)
  private written = 0
  private closed = false

  constructor(private readonly fd: number, readonly channelCount: number, readonly sampleRate: number, format: WavFormat = "float32") {
    if (format !== "pcm24" && format !== "float32") throw Error(`Unknown WAV format ${String(format)}`)
    if (channelCount < 1) throw Error("StreamingWavWriter needs at least one channel")
    if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffff_ffff)
      throw Error("WAV sampleRate must be a positive integer")
    this.pcm = format === "pcm24"
    this.bits = this.pcm ? 24 : 32
    this.align = channelCount * (this.bits / 8)
    if (this.align > 0xffff) throw Error("WAV blockAlign must fit in 16 bits")
    if (sampleRate * this.align > 0xffff_ffff) throw Error("WAV byteRate must fit in 32 bits")
    // Canonical 44-byte header, sizes patched on close() — exactly encodeWav's layout.
    const b = new Uint8Array(44)
    const dv = new DataView(b.buffer)
    const put = (o: number, s: string) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)! }
    put(0, "RIFF")
    dv.setUint32(4, 0, true)
    put(8, "WAVE")
    put(12, "fmt ")
    dv.setUint32(16, 16, true)
    dv.setUint16(20, this.pcm ? 1 : 3, true)
    dv.setUint16(22, channelCount, true)
    dv.setUint32(24, sampleRate, true)
    dv.setUint32(28, sampleRate * this.align, true)
    dv.setUint16(32, this.align, true)
    dv.setUint16(34, this.bits, true)
    put(36, "data")
    dv.setUint32(40, 0, true)
    writeSync(fd, b, 0, 44)
  }

  /** Frames written so far. */
  get frames(): number { return this.written }

  /** Final file size once every frame is written: header + data + word-align pad. */
  get bytes(): number {
    const data = this.written * this.align
    return 44 + data + (data & 1)
  }

  /** Append one block (any frame count; the channel count must match the constructor). */
  write(channels: Float32Array[]): void {
    if (this.closed) throw Error("StreamingWavWriter is closed")
    if (channels.length !== this.channelCount) throw Error("WAV channel length mismatch")
    const frames = channels[0]!.length
    if (channels.some((c) => c.length !== frames)) throw Error("WAV channel length mismatch")
    const bytes = frames * this.align
    if (bytes === 0) return
    if (this.scratch.length < bytes) this.scratch = new Uint8Array(bytes)
    const dv = new DataView(this.scratch.buffer, 0, bytes)
    // Same quantisation as encodeWav: pcm24 scales by 2^23 and clips; no dither.
    let o = 0
    for (let f = 0; f < frames; f++)
      for (const c of channels) {
        if (this.pcm) {
          const q = Math.max(-0x800000, Math.min(0x7fffff, Math.round(c[f]! * 0x800000)))
          this.scratch[o] = q & 0xff
          this.scratch[o + 1] = (q >> 8) & 0xff
          this.scratch[o + 2] = (q >> 16) & 0xff
        } else dv.setFloat32(o, c[f]!, true)
        o += this.bits / 8
      }
    writeSync(this.fd, this.scratch, 0, bytes)
    this.written += frames
  }

  /** Patch RIFF/data sizes, zero-fill the pad byte and close the fd. Idempotent.
   *  The fd is closed even when the RIFF-size check or a patch write fails. */
  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      const data = this.written * this.align
      const pad = data & 1 // RIFF chunks are word-aligned
      if (36 + data + pad > 0xffff_ffff) throw Error("WAV RIFF size must fit in 32 bits")
      if (pad) ftruncateSync(this.fd, this.bytes) // extends the file with the zero pad byte
      const patch = new Uint8Array(4)
      const dv = new DataView(patch.buffer)
      dv.setUint32(0, 36 + data + pad, true)
      writeSync(this.fd, patch, 0, 4, 4)
      dv.setUint32(0, data, true)
      writeSync(this.fd, patch, 0, 4, 40)
    } finally {
      closeSync(this.fd)
    }
  }
}
