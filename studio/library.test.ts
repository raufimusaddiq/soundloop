// studio/library.test.ts — hand-written 16-bit headers and literal sample
// bytes only: no devices, no rendering, no audio generation (wav.test.ts
// precedent). The parent runs the suite.
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { importAsset, library, samplerInputs } from "./library.ts"
import { Project, type Entity } from "./project.ts"
import type { Score } from "./types.ts"

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const score = (): Score => ({
  version: 1,
  bpm: 128,
  patterns: [],
  tracks: [{ id: "t", name: "T", clips: [] }],
})

const fresh = (): Project =>
  Project.create(join(mkdtempSync(join(tmpdir(), "soundloop-library-")), "song.soundloop"), score())

const sampler = (id: string): Entity => ({ kind: "device", id, type: "stock.sampler", params: {} })

// 44-byte RIFF header + literal 16-bit signed samples, interleaved.
function wav(frames: number, channels: number, sampleRate: number, samples: number[]): Uint8Array {
  const align = channels * 2
  const b = new Uint8Array(44 + frames * align)
  const dv = new DataView(b.buffer)
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i)!
  }
  put(0, "RIFF")
  dv.setUint32(4, 36 + frames * align, true)
  put(8, "WAVE")
  put(12, "fmt ")
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, channels, true)
  dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * align, true)
  dv.setUint16(32, align, true)
  dv.setUint16(34, 16, true)
  put(36, "data")
  dv.setUint32(40, frames * align, true)
  let o = 44
  for (const v of samples) {
    dv.setInt16(o, v, true)
    o += 2
  }
  return b
}

test("importAsset publishes bytes and commits the asset with metadata", () => {
  const p = fresh()
  const a = p.head()
  const bytes = wav(2, 1, 48000, [0, 16384])
  const meta = { source: "pack", tags: ["kick"], bpm: 128 }
  const b = importAsset(p, bytes, meta, a, "import-01")
  const hash = sha(bytes)
  const file = join(p.dir, "assets", hash)
  expect(existsSync(file)).toBe(true)
  expect(Buffer.from(readFileSync(file)).equals(Buffer.from(bytes))).toBe(true)
  expect(p.read(b).assets).toEqual([{ id: hash, hash, meta: { source: "pack", tags: ["kick"], bpm: 128 } }])
  // Same requestId replays; identical content at head is a no-op on the base.
  expect(importAsset(p, bytes, meta, a, "import-01")).toBe(b)
  expect(importAsset(p, bytes, meta, b, "import-02")).toBe(b)
})

test("importAsset rejects non-media and byte collisions", () => {
  const p = fresh()
  const bytes = wav(1, 1, 48000, [0])
  const b = importAsset(p, bytes, {}, p.head(), "import-01")
  expect(() => importAsset(p, new TextEncoder().encode("hello there"), {}, b, "bad-01")).toThrow()
  writeFileSync(join(p.dir, "assets", sha(bytes)), new Uint8Array([9, 9, 9]))
  expect(() => importAsset(p, bytes, {}, b, "collide-01")).toThrow(/different bytes/)
})

test("library rebuilds from disk with metadata", () => {
  const p = fresh()
  const bytes = wav(4, 2, 44100, [0, 0, 0, 0, 0, 0, 0, 0])
  const rev = importAsset(
    p, bytes,
    { source: "s", tags: ["pad"], bpm: 90, key: "Am", role: "pad", features: { attackMs: 1, centroidHz: 2, decayMs: 3 } },
    p.head(), "import-01",
  )
  const lib = library(p)
  expect(lib.size).toBe(1)
  const rec = lib.get(sha(bytes))
  expect(rec.source).toBe("s")
  expect(rec.tags).toEqual(["pad"])
  expect(rec.bpm).toBe(90)
  expect(rec.key).toBe("Am")
  expect(rec.role).toBe("pad")
  expect(rec.features).toEqual({ attackMs: 1, centroidHz: 2, decayMs: 3 })
  expect(rec.sampleRate).toBe(44100)
  expect(library(p, rev).size).toBe(1) // explicit revision
})

test("library skips missing media and throws on corrupt bytes", () => {
  const p = fresh()
  const bytes = wav(2, 1, 48000, [0, 0])
  const rev = importAsset(p, bytes, {}, p.head(), "import-01")
  const ghost = p.edit({ base: rev, requestId: "ghost-01", replace: [{ kind: "asset", id: "ghost", hash: "f".repeat(64) }] })
  expect(library(p, ghost).size).toBe(1) // missing asset stays out
  writeFileSync(join(p.dir, "assets", sha(bytes)), new Uint8Array([1, 2, 3]))
  expect(() => library(p)).toThrow(/match its bytes/)
})

test("library narrows malformed metadata", () => {
  const p = fresh()
  const bytes = wav(2, 1, 48000, [0, 0])
  const rev = importAsset(p, bytes, { role: "kick" }, p.head(), "import-01")
  const h = sha(bytes)
  const junk = p.edit({
    base: rev, requestId: "junk-01",
    replace: [{ kind: "asset", id: h, hash: h, meta: { source: 5, tags: "t", bpm: "x", key: 7, role: "kick" } }],
  })
  const rec = library(p, junk).get(h)
  expect(rec.source).toBe("local") // dropped, Samples default
  expect(rec.tags).toEqual([])
  expect(rec.bpm).toBeUndefined()
  expect(rec.key).toBeUndefined()
  expect(rec.role).toBe("kick") // known-good field survives
})

test("samplerInputs pairs sampler devices with their assets and gates rates", () => {
  const p = fresh()
  const stereo = wav(2, 2, 48000, [0, 16384, -16384, 32767])
  const rev = importAsset(p, stereo, {}, p.head(), "import-01")
  const h = sha(stereo)
  expect(samplerInputs(p, rev, 48000).size).toBe(0) // no sampler yet
  const dev = p.edit({ base: rev, requestId: "dev-01", replace: [sampler(h)] })
  const inputs = samplerInputs(p, dev, 48000)
  expect(inputs.size).toBe(1)
  const [l, r] = inputs.get(h)!
  expect(l![0]).toBe(0)
  expect(l![1]).toBeCloseTo(-0.5)
  expect(r![0]).toBeCloseTo(0.5)
  expect(r![1]).toBeCloseTo(32767 / 32768)
  expect(() => samplerInputs(p, dev, 44100)).toThrow(/Hz/)
  expect(() => samplerInputs(p, dev, 0)).toThrow(/rate/)
})

test("samplerInputs duplicates mono and identifies missing bindings and bytes", () => {
  const p = fresh()
  const mono = wav(1, 1, 48000, [8192])
  const rev = importAsset(p, mono, {}, p.head(), "import-01")
  const h = sha(mono)
  const dev = p.edit({ base: rev, requestId: "dev-01", replace: [sampler(h)] })
  const pair = samplerInputs(p, dev, 48000).get(h)!
  expect(pair[1]).toBe(pair[0]) // mono duplicates, like the device fallback
  expect(pair[0]![0]).toBeCloseTo(0.25)
  const lonely = p.edit({ base: dev, requestId: "dev-02", replace: [sampler("lonely")] })
  expect(() => samplerInputs(p, lonely, 48000)).toThrow(/lonely/)
  rmSync(join(p.dir, "assets", h))
  expect(() => samplerInputs(p, lonely, 48000)).toThrow(/missing asset/)
})
