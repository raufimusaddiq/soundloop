// studio/discovery-inline.property.test.ts — focused coverage for host-resolved inline SFZ,
// SFZ asset sample aliasing, referenced-only asset reads, sfzAssets availability, and pack preservation.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodePack } from "./sfz.ts"
import { encodeWav } from "./wav.ts"
import { validateScore } from "./score.ts"
import { Project } from "./project.ts"
import { importAsset, instrumentInputs, renderInputs, sfzAssets } from "./library.ts"
import { FLAC_ST16 } from "./p1-sfz-packs.fixtures.ts"
import type { Score } from "./types.ts"

const SR = 48000
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex")
const b64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"))
const pcm = (hz: number): Uint8Array => encodeWav([
  Float32Array.from({ length: 400 }, (_, i) => 0.25 * Math.sin(2 * Math.PI * hz * i / SR)),
], SR, "float32")

function withProject<T>(dev: Record<string, unknown>, fn: (p: Project) => T, extra: Partial<Score> = {}): T {
  const dir = mkdtempSync(join(tmpdir(), "discovery-inline-"))
  try {
    const score = validateScore({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 60, velocity: 100, duration: 480 }] }],
      tracks: [{ id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [dev as never],
      chains: [{ id: "c", owner: "main", order: [dev.id as string] }],
      ...extra,
    } as Score)
    return fn(Project.create(join(dir, "p"), score))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const inlineSfz = (wavHash: string, flacHash: string): string => [
  "<region> sample=tone-id lokey=60 hikey=60",
  `<region> sample=${wavHash}.wav lokey=61 hikey=61`,
  "<region> sample=flute-id.flac lokey=62 hikey=62",
  `<region> sample=${flacHash} lokey=63 hikey=63`,
  "<region> sample=gen/kick_v0_rr1.wav lokey=64 hikey=64",
].join("\n")

describe("discovery inline SFZ", () => {
  exampleTest("inline SFZ resolves project ids/hashes with .wav/.flac aliases and keeps gen/ samples; unreferenced corrupt assets are not read", () => {
    withProject({ id: "ms", type: "stock.multisampler", sfz: "<region> sample=gen/kick_v0_rr1.wav", params: {} }, (p) => {
      const wav = pcm(440), flac = b64(FLAC_ST16)
      const wh = sha(wav), fh = sha(flac)
      const sfz = inlineSfz(wh, fh)
      let rev = importAsset(p, wav, { source: "tone.wav", role: "sample" }, p.head(), "imp-wav")
      rev = importAsset(p, flac, { source: "flute.flac", role: "sample" }, rev, "imp-flac")
      rev = p.edit({ base: rev, requestId: "alias-ids", replace: [
        { kind: "asset", id: "tone-id", hash: wh, meta: { role: "sample" } },
        { kind: "asset", id: "flute-id", hash: fh, meta: { role: "sample" } },
        { kind: "device", id: "ms", type: "stock.multisampler", sfz, params: {} },
      ] as never })
      const unused = pcm(220), uh = sha(unused)
      rev = importAsset(p, unused, { source: "unused.wav", role: "sample" }, rev, "imp-unused")
      writeFileSync(join(p.dir, "assets", uh), "deliberately corrupt")

      const out = renderInputs(p, rev, SR)
      const inst = out.instruments.get("ms")!
      expect(inst.warnings).toEqual([])
      expect(inst.regions.map((r) => r.sample)).toEqual([
        "tone-id", `${wh}.wav`, "flute-id.flac", fh, "gen/kick_v0_rr1.wav",
      ])
      expect(inst.regions.every((r) => r.data[0].length > 0)).toBe(true)

      // An arbitrary filesystem path matching no asset alias is never opened.
      const bad = { id: "bad", type: "stock.multisampler", params: {},
        sfz: `<region> sample=${join(p.dir, "assets", wh)}` }
      expect(() => renderInputs(p, rev, SR, { devices: [bad] })).toThrow(/missing sample/)
    })
  })

  exampleTest("SFZ asset resolves referenced sample aliases and ignores unreferenced corrupt assets", () => {
    const wav = pcm(330), flac = b64(FLAC_ST16)
    const wh = sha(wav), fh = sha(flac)
    const sfz = [
      `<region> sample=tone-id.wav lokey=60 hikey=60`,
      `<region> sample=${wh} lokey=61 hikey=61`,
      `<region> sample=flute-id.flac lokey=62 hikey=62`,
      `<region> sample=${fh} lokey=63 hikey=63`,
      "<region> sample=gen/kick_v0_rr1.wav lokey=64 hikey=64",
    ].join("\n")
    const sfzBytes = new TextEncoder().encode(sfz), sfzh = sha(sfzBytes)
    withProject({ id: "ms", type: "stock.multisampler", asset: sfzh, params: {} }, (p) => {
      let rev = importAsset(p, sfzBytes, { source: "inline.sfz", role: "sfz" }, p.head(), "imp-sfz")
      rev = importAsset(p, wav, { source: "tone.wav", role: "sample" }, rev, "imp-wav")
      rev = importAsset(p, flac, { source: "flute.flac", role: "sample" }, rev, "imp-flac")
      rev = p.edit({ base: rev, requestId: "alias-ids", replace: [
        { kind: "asset", id: "tone-id", hash: wh, meta: { role: "sample" } },
        { kind: "asset", id: "flute-id", hash: fh, meta: { role: "sample" } },
      ] as never })
      const unused = pcm(110), uh = sha(unused)
      rev = importAsset(p, unused, { source: "unused.wav", role: "sample" }, rev, "imp-unused")
      writeFileSync(join(p.dir, "assets", uh), "deliberately corrupt")

      const inst = renderInputs(p, rev, SR).instruments.get("ms")!
      expect(inst.regions.map((r) => r.sample)).toEqual([
        "tone-id.wav", wh, "flute-id.flac", fh, "gen/kick_v0_rr1.wav",
      ])
      expect(inst.regions.every((r) => r.data[0].length > 0)).toBe(true)
    })
  })

  exampleTest("sfzAssets reports id/hash/available only, for valid, missing, corrupt and non-SFZ assets", () => {
    const sfzBytes = new TextEncoder().encode("<region> sample=gen/kick_v0_rr1.wav")
    const sfzh = sha(sfzBytes)
    withProject({ id: "ms", type: "stock.multisampler", preset: "stock.keys", params: {} }, (p) => {
      let rev = importAsset(p, sfzBytes, { source: "ok.sfz", role: "sfz" }, p.head(), "imp-sfz")
      rev = p.edit({ base: rev, requestId: "sfz-alias", replace: [
        { kind: "asset", id: "library-alias", hash: sfzh, meta: { role: "sfz" } },
        { kind: "asset", id: "ghost", hash: "12".repeat(32), meta: { role: "sfz" } },
      ] as never })
      const corruptBytes = new TextEncoder().encode("<region> sample=gen/kick_v0_rr0.wav")
      const ch = sha(corruptBytes)
      rev = importAsset(p, corruptBytes, { source: "corrupt.sfz", role: "sfz" }, rev, "imp-corrupt")
      writeFileSync(join(p.dir, "assets", ch), "corrupt")
      const sample = pcm(440)
      rev = importAsset(p, sample, { source: "tone.wav", role: "sample" }, rev, "imp-sample")

      const rows = sfzAssets(p, rev)
      expect(rows.find((r) => r.id === sfzh)).toEqual({ id: sfzh, hash: sfzh, available: true })
      expect(rows.find((r) => r.id === "library-alias")).toEqual({ id: "library-alias", hash: sfzh, available: true })
      expect(rows.find((r) => r.id === "ghost")).toEqual({ id: "ghost", hash: "12".repeat(32), available: false })
      expect(rows.find((r) => r.id === ch)).toEqual({ id: ch, hash: ch, available: false })
      expect(rows).toHaveLength(4)
      expect(rows.every((r) => Object.keys(r).sort().join(",") === "available,hash,id")).toBe(true)
      expect(JSON.stringify(rows)).not.toContain(p.dir)
    })
  })

  exampleTest("locked packs still resolve through the pack cache unchanged", () => {
    const wav = pcm(440)
    const artifact = encodePack("<region> sample=tone.wav", { "tone.wav": wav })
    const lockHash = `sha256-${sha(artifact)}`
    withProject(
      { id: "ms", type: "stock.multisampler", pack: "tone-pack", params: {} },
      (p) => {
        const inst = instrumentInputs(p, p.head(), SR, (lock) => {
          expect(lock).toEqual({ id: "tone-pack", version: "1.0.0", hash: lockHash })
          return artifact
        }).get("ms")!
        expect(inst.regions.map((r) => r.sample)).toEqual(["tone.wav"])
        expect(inst.regions[0]!.data[0].length).toBe(400)
      },
      { packages: [{ id: "tone-pack", version: "1.0.0", hash: lockHash }] },
    )
  })
})
