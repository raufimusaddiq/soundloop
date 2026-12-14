import { expect, test } from "bun:test"
import { decodeWav, encodeWav } from "./wav.ts"

// Hand-written headers only: metadata and boundary checks. Sample bytes are
// filler, not signal assertions.
function wav(code: number, channels: number, rate: number, bits: number, body: number[], ext = false): Uint8Array {
  const align = (channels * bits) / 8
  const dataAt = ext ? 60 : 36 // a 40-byte extensible fmt shifts the data chunk
  const b = new Uint8Array(dataAt + 8 + body.length)
  const dv = new DataView(b.buffer)
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)!
  }
  put(0, "RIFF")
  dv.setUint32(4, 36 + body.length + (ext ? 24 : 0), true)
  put(8, "WAVE")
  put(12, "fmt ")
  dv.setUint32(16, ext ? 40 : 16, true)
  dv.setUint16(20, ext ? 0xfffe : code, true)
  dv.setUint16(22, channels, true)
  dv.setUint32(24, rate, true)
  dv.setUint32(28, rate * align, true)
  dv.setUint16(32, align, true)
  dv.setUint16(34, bits, true)
  if (ext) {
    dv.setUint16(36, 22, true) // cbSize
    dv.setUint16(38, bits, true) // wValidBitsPerSample
    dv.setUint32(40, 0, true) // dwChannelMask
    dv.setUint16(44, code, true) // SubFormat GUID: first uint16 is the real tag
    // GUID tail (KSDATAFORMAT_SUBTYPE PCM/float): 00 00 00 00 10 00 80 00 00 aa 00 38 9b 71
    b.set([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 46)
  }
  put(dataAt, "data")
  dv.setUint32(dataAt + 4, body.length, true)
  b.set(body, dataAt + 8)
  return b
}

// Literal IEEE-754 float32 and signed 24-bit LE bytes, hand-written.
const F = {
  one: [0x00, 0x00, 0x80, 0x3f],     // 1.0f
  neg: [0x00, 0x00, 0x80, 0xbf],     // -1.0f
  half: [0x00, 0x00, 0x00, 0x3f],    // 0.5f
  negHalf: [0x00, 0x00, 0x00, 0xbf], // -0.5f
}
const P = {
  neg: [0x00, 0x00, 0x80],  // -2^23 -> -1
  zero: [0x00, 0x00, 0x00], // 0
  half: [0x00, 0x00, 0x40], // 2^22 -> 0.5
}

const fourcc = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)

test("decodes metadata: float32 stereo", () => {
  const w = decodeWav(wav(3, 2, 44100, 32, [...F.one, ...F.half, ...F.neg, ...F.negHalf]))
  expect(w.sampleRate).toBe(44100)
  expect(w.channels).toHaveLength(2)
  expect(w.channels[0]!.length).toBe(2)
})

test("decodes metadata: 24-bit PCM", () => {
  const w = decodeWav(wav(1, 1, 48000, 24, [...P.neg, ...P.zero, ...P.half]))
  expect(w.sampleRate).toBe(48000)
  expect(w.channels).toHaveLength(1)
  expect(w.channels[0]!.length).toBe(3)
})

test("decodes WAVE_FORMAT_EXTENSIBLE", () => {
  const w = decodeWav(wav(3, 2, 48000, 32, [...F.one, ...F.half, ...F.neg, ...F.negHalf], true))
  expect(w.sampleRate).toBe(48000)
  expect(w.channels).toHaveLength(2)
  expect(w.channels[0]!.length).toBe(2)
})

test("rejects invalid headers", () => {
  expect(() => decodeWav(new TextEncoder().encode("hello there"))).toThrow("Not a RIFF/WAVE file")
  expect(() => decodeWav(wav(3, 1, 44100, 32, [...F.one]).subarray(0, 30))).toThrow("Not a RIFF/WAVE file")
  const noFmt = wav(3, 1, 44100, 32, [...F.one])
  noFmt.set([0x4c, 0x49, 0x53, 0x54], 12) // LIST instead of fmt
  expect(() => decodeWav(noFmt)).toThrow("Missing fmt chunk")
  const noData = wav(3, 1, 44100, 32, [...F.one])
  noData.set([0x4c, 0x49, 0x53, 0x54], 36) // LIST instead of data
  new DataView(noData.buffer).setUint32(40, 0, true)
  expect(() => decodeWav(noData)).toThrow("Missing data chunk")
  const zeroCh = wav(1, 1, 44100, 16, [0, 0])
  new DataView(zeroCh.buffer).setUint16(22, 0, true)
  expect(() => decodeWav(zeroCh)).toThrow("channel count")
  const zeroRate = wav(1, 1, 44100, 16, [0, 0])
  new DataView(zeroRate.buffer).setUint32(24, 0, true)
  expect(() => decodeWav(zeroRate)).toThrow("sample rate")
  expect(() => decodeWav(wav(2, 1, 44100, 16, [0, 0]))).toThrow("Unsupported WAV format code 2")
  expect(() => decodeWav(wav(1, 1, 44100, 12, [0]))).toThrow("Unsupported PCM bit depth 12")
  expect(() => decodeWav(wav(3, 1, 44100, 24, [0, 0, 0]))).toThrow("Unsupported float bit depth 24")
  const badAlign = wav(1, 1, 44100, 16, [0, 0, 0, 0])
  new DataView(badAlign.buffer).setUint16(22, 2, true) // claims stereo, align still 2
  expect(() => decodeWav(badAlign)).toThrow("blockAlign mismatch")
  expect(() => decodeWav(wav(3, 1, 44100, 32, [...F.one]).subarray(0, 46))).toThrow("Truncated data chunk")
  // Trailing partial frame: data size not divisible by blockAlign.
  expect(() => decodeWav(wav(1, 1, 48000, 24, [0, 0, 0, 0, 0]))).toThrow("frame-aligned")
  // Extensible fmt truncated below the 40-byte GUID layout.
  const truncExt = wav(3, 1, 48000, 32, [...F.one], true)
  new DataView(truncExt.buffer).setUint32(16, 18, true)
  expect(() => decodeWav(truncExt)).toThrow("Truncated extensible fmt chunk")
})

test("writes canonical headers and decodes them back", () => {
  const src = [Float32Array.from([-1, 0, 0.5, 0.25]), Float32Array.from([0.25, -1, 0, 0.5])]
  const f = encodeWav(src, 48000, "float32")
  const p = encodeWav(src, 48000, "pcm24")
  expect(fourcc(f, 0)).toBe("RIFF")
  expect(fourcc(f, 8)).toBe("WAVE")
  expect(fourcc(f, 12)).toBe("fmt ")
  expect(fourcc(f, 36)).toBe("data")
  const fd = new DataView(f.buffer)
  expect(fd.getUint32(4, true)).toBe(36 + 32) // 4 frames * 8-byte blockAlign
  expect(fd.getUint16(20, true)).toBe(3)
  expect(fd.getUint16(22, true)).toBe(2)
  expect(fd.getUint32(24, true)).toBe(48000)
  expect(fd.getUint32(28, true)).toBe(48000 * 8)
  expect(fd.getUint16(32, true)).toBe(8)
  expect(fd.getUint16(34, true)).toBe(32)
  expect(fd.getUint32(40, true)).toBe(32)
  const pd = new DataView(p.buffer)
  expect(pd.getUint16(20, true)).toBe(1)
  expect(pd.getUint16(34, true)).toBe(24)
  expect(pd.getUint16(32, true)).toBe(6)
  expect(p.length).toBe(44 + 24)
  for (const back of [decodeWav(f), decodeWav(p)]) {
    expect(back.sampleRate).toBe(48000)
    expect(back.channels).toHaveLength(2)
    expect(back.channels[0]!.length).toBe(4)
  }
})

test("pads odd data chunks and handles zero frames", () => {
  const odd = encodeWav([Float32Array.from([0.5, -1, 0.25])], 48000, "pcm24")
  expect(odd.length).toBe(44 + 9 + 1)
  const od = new DataView(odd.buffer)
  expect(od.getUint32(4, true)).toBe(36 + 9 + 1)
  expect(od.getUint32(40, true)).toBe(9)
  expect(decodeWav(odd).channels[0]!.length).toBe(3)
  const empty = encodeWav([new Float32Array()], 48000)
  expect(empty.length).toBe(44)
  expect(decodeWav(empty).channels[0]!.length).toBe(0)
})

test("encodeWav rejects bad input", () => {
  const one = [new Float32Array(1)]
  expect(() => encodeWav([], 48000)).toThrow("at least one channel")
  expect(() => encodeWav([new Float32Array(2), new Float32Array(3)], 48000)).toThrow("channel length mismatch")
  expect(() => encodeWav(one, 0)).toThrow("sampleRate")
  expect(() => encodeWav(one, 1.5)).toThrow("sampleRate")
  expect(() => encodeWav(one, 2 ** 32)).toThrow("sampleRate")
  expect(() => encodeWav(one, 48000, "pcm16" as unknown as "float32")).toThrow("Unknown WAV format")
})

test("rejects header fields that overflow", () => {
  // byteRate = sampleRate * blockAlign exceeds 32 bits.
  expect(() => encodeWav([new Float32Array(1), new Float32Array(1)], 0xffff_ffff)).toThrow("byteRate")
  // blockAlign = channels * bytes-per-sample exceeds 16 bits.
  expect(() => encodeWav(Array.from({ length: 21846 }, () => new Float32Array(1)), 48000, "pcm24")).toThrow("blockAlign")
  // RIFF size: 36 + frames * blockAlign exceeds 32 bits (2^30 mono float32 frames).
  expect(() => encodeWav([new Float32Array(2 ** 30)], 48000)).toThrow("RIFF")
})