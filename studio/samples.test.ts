import { join } from "node:path"
import { expect, test } from "bun:test"
import { framesToTicks, Samples, ticksToFrames } from "./samples.ts"

// Hand-written headers: metadata only, no audio generation.
function wav(frames: number, channels = 1, sampleRate = 48000, bits = 16): Uint8Array {
  const align = (channels * bits) / 8
  const dataSize = frames * align
  const b = new Uint8Array(44 + dataSize)
  const dv = new DataView(b.buffer)
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)!
  }
  put(0, "RIFF")
  dv.setUint32(4, 36 + dataSize, true)
  put(8, "WAVE")
  put(12, "fmt ")
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true) // PCM
  dv.setUint16(22, channels, true)
  dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * align, true)
  dv.setUint16(32, align, true)
  dv.setUint16(34, bits, true)
  put(36, "data")
  dv.setUint32(40, dataSize, true)
  for (let i = 0; i < dataSize; i++) b[44 + i] = (i * 7 + channels) & 0xff
  return b
}

function flac(frames: number, channels = 2, sampleRate = 44100, bits = 16, last = true): Uint8Array {
  const b = new Uint8Array(42)
  b.set([0x66, 0x4c, 0x61, 0x43], 0) // fLaC
  b[4] = last ? 0x80 : 0 // last-metadata flag | STREAMINFO type 0
  b[5] = 0
  b[6] = 0
  b[7] = 34 // STREAMINFO, 34 bytes
  b[8] = 0x10 // min block size 4096
  b[10] = 0x10 // max block size 4096
  // STREAMINFO data byte 10 = file byte 18: sampleRate(20) channels-1(3) bps-1(5) totalSamples(36)
  const sr = sampleRate, ch = channels - 1, bps = bits - 1
  b[18] = sr >> 12
  b[19] = (sr >> 4) & 0xff
  b[20] = ((sr & 0xf) << 4) | ((ch & 7) << 1) | (bps >> 4)
  b[21] = ((bps & 0xf) << 4) | (Math.floor(frames / 2 ** 32) & 0xf)
  b[22] = Math.floor(frames / 2 ** 24) & 0xff
  b[23] = Math.floor(frames / 2 ** 16) & 0xff
  b[24] = Math.floor(frames / 2 ** 8) & 0xff
  b[25] = frames & 0xff
  return b
}

const perc = (attackMs: number, centroidHz: number, decayMs: number) => ({ attackMs, centroidHz, decayMs })

test("imports hand-written WAV header", () => {
  const s = new Samples()
  const rec = s.import(wav(48000), { source: "pack", role: "kick", tags: ["drums"] })
  expect(rec.format).toBe("wav")
  expect(rec.frames).toBe(48000)
  expect(rec.channels).toBe(1)
  expect(rec.sampleRate).toBe(48000)
  expect(rec.bitDepth).toBe(16)
  expect(rec.durationSec).toBe(1)
  expect(rec.id).toMatch(/^[0-9a-f]{64}$/)
  expect(rec.id).toBe(rec.hash)
  expect(s.assets()).toEqual([{ id: rec.id, hash: rec.hash }])
})

test("imports hand-written FLAC header", () => {
  const s = new Samples()
  const rec = s.import(flac(44100, 2), { role: "loop" })
  expect(rec.format).toBe("flac")
  expect(rec.frames).toBe(44100)
  expect(rec.channels).toBe(2)
  expect(rec.sampleRate).toBe(44100)
  expect(rec.bitDepth).toBe(16)
})

test("parses a correctly encoded STREAMINFO with the last-block flag set", () => {
  const bytes = flac(44100, 2, 44100, 16, true)
  expect(bytes[4]).toBe(0x80)
  const rec = new Samples().import(bytes)
  expect(rec.format).toBe("flac")
  expect(rec.frames).toBe(44100)
  expect(rec.channels).toBe(2)
  expect(rec.sampleRate).toBe(44100)
  expect(rec.bitDepth).toBe(16)
})

test("rejects malformed WAV metadata and chunks past the buffer", () => {
  const s = new Samples()
  const mutate = (edit: (dv: DataView) => void) => {
    const b = wav(100)
    edit(new DataView(b.buffer))
    return s.import(b)
  }
  expect(() => mutate((dv) => dv.setUint16(22, 0, true))).toThrow(/channel/)
  expect(() => mutate((dv) => dv.setUint32(24, 0, true))).toThrow(/sample rate/)
  expect(() => mutate((dv) => dv.setUint16(34, 0, true))).toThrow(/bit depth/)
  expect(() => mutate((dv) => dv.setUint16(32, 4, true))).toThrow(/blockAlign/)
  expect(() => mutate((dv) => dv.setUint32(16, 9999, true))).toThrow(/Truncated/)
  expect(() => mutate((dv) => dv.setUint32(40, 9999, true))).toThrow(/Truncated/)
})

test("rejects non-audio and truncated media", () => {
  const s = new Samples()
  expect(() => s.import(new TextEncoder().encode("hello there"))).toThrow()
  expect(() => s.import(wav(100).subarray(0, 30))).toThrow()
})

test("dedupes by content hash and merges supplied metadata", () => {
  const s = new Samples()
  const bytes = wav(1000)
  const a = s.import(bytes, { tags: ["drums"] })
  const b = s.import(bytes, { source: "other", tags: ["drums", "kick"] })
  expect(a.id).toBe(b.id)
  expect(s.size).toBe(1)
  expect(b.tags).toEqual(["drums", "kick"])
  expect(b.source).toBe("other")
})

test("filters by role, tags, bpm, key and channels", () => {
  const s = new Samples()
  s.import(wav(1000), { role: "kick", tags: ["drums"], bpm: 128 })
  s.import(wav(1200, 2), { role: "pad", tags: ["texture"], key: "Fm", bpm: 90 })
  s.import(wav(1400, 2, 44100), { role: "kick", tags: ["drums", "kick"], bpm: 140 })
  expect(s.filter({ role: "kick" }).map(r => r.frames).sort((x, y) => x - y)).toEqual([1000, 1400])
  expect(s.filter({ tags: ["drums", "kick"] }).length).toBe(1)
  expect(s.filter({ bpm: { min: 135 } }).length).toBe(1)
  expect(s.filter({ channels: 2 }).length).toBe(2)
  expect(s.filter({ key: "Fm", format: "wav" }).length).toBe(1)
})

test("ranks similar sounds by explicit features only", () => {
  const s = new Samples()
  const a = s.import(wav(1000), { role: "kick", features: perc(2, 900, 60) })
  const b = s.import(wav(1001), { role: "clap", features: perc(3, 1400, 80) })
  const c = s.import(wav(1002), { role: "pad", features: perc(300, 3000, 900) })
  const d = s.import(wav(1003), { role: "fx" }) // no features: unrankable
  const rank = s.similar(a.id, 3)
  expect(rank.length).toBe(3)
  expect(rank[0]!.id).toBe(b.id)
  expect(rank[1]!.id).toBe(c.id)
  expect(rank[2]!.id).toBe(d.id)
  expect(rank[2]!.distance).toBe(Number.POSITIVE_INFINITY)
})

test("frame timing matches the plan checks", () => {
  expect(ticksToFrames(30720, 128, 48000)).toBe(720000) // bar 9 at 128 BPM
  expect(ticksToFrames(240, 128, 48000)).toBe(5625) // the delayed bass edit
  expect(framesToTicks(5625, 128, 48000)).toBe(240)
})

test("clip slicing is non-destructive", () => {
  const s = new Samples()
  const rec = s.import(wav(4800))
  const clip = s.resolve({ sample: rec.id, from: 100, to: 400, reverse: true, gainDb: -3, fadeIn: 10, fadeOut: 20 })
  expect(clip).toMatchObject({
    startFrame: 100, endFrame: 400, frames: 300, playbackRate: 1,
    reverse: true, gainDb: -3, fadeIn: 10, fadeOut: 20, anchorFrame: 0,
  })
  expect(s.get(rec.id).frames).toBe(4800) // source record untouched
  expect(() => s.resolve({ sample: rec.id, to: 4801 })).toThrow()
  expect(() => s.resolve({ sample: rec.id, from: 400, to: 400 })).toThrow()
})

test("tune, loop and target-tick stretch math", () => {
  const s = new Samples()
  const rec = s.import(wav(48000))
  expect(s.resolve({ sample: rec.id, tune: 12 }).playbackRate).toBe(2)
  expect(s.resolve({ sample: rec.id, tune: -12 }).playbackRate).toBeCloseTo(0.5)
  expect(s.resolve({ sample: rec.id, tune: 7 }).playbackRate).toBeCloseTo(2 ** (7 / 12), 10)
  const looped = s.resolve({ sample: rec.id, from: 0, to: 4000, loop: { start: 1000, end: 1500, count: 3 } })
  expect(looped.frames).toBe(1500)
  expect(looped.endFrame).toBe(1500)
  // 48000 frames = 1 s; 1024 ticks at 128 BPM = 0.5 s, so rate doubles.
  const stretched = s.resolve({ sample: rec.id, targetTicks: 1024 }, 128)
  expect(stretched.playbackRate).toBe(2)
  expect(stretched.durationSec).toBe(0.5)
  expect(() => s.resolve({ sample: rec.id, tune: 3, rate: 2 })).toThrow()
})

test("anchors: musical tick or absolute frame, never both", () => {
  const s = new Samples()
  const rec = s.import(wav(4800))
  expect(s.resolve({ sample: rec.id, anchorTick: 30720 }, 128).anchorFrame).toBe(720000)
  expect(s.resolve({ sample: rec.id, anchorFrame: 12345 }).anchorFrame).toBe(12345)
  expect(() => s.resolve({ sample: rec.id, anchorTick: 1, anchorFrame: 2 })).toThrow()
})

test("imports a real project WAV by path", () => {
  const s = new Samples()
  const path = join(import.meta.dir, "air.wav")
  const rec = s.import(path)
  expect(rec.format).toBe("wav")
  expect(rec.frames).toBeGreaterThan(0)
  expect(rec.path).toBe(path)
  expect(rec.source).toBe(path)
  expect(s.import(path).id).toBe(rec.id)
  expect(s.size).toBe(1)
})