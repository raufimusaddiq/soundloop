// studio/sfz-asset-identity.property.test.ts — SFZ import preserves existing metadata and ids.
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeWav } from "./wav.ts"
import { Project } from "./project.ts"
import { importAsset, instrumentInputs } from "./library.ts"
import { importSfz } from "./sfz-import.ts"
import { decodeAudio, parseSfz } from "./sfz.ts"

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const pcmHash = (a: Float32Array) => createHash("sha256").update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest("hex")
const wav = (v: number) => encodeWav([Float32Array.from([v, -v, v / 2, -v / 2])], 44100)
const other = encodeWav([Float32Array.from([0.1, 0.2, -0.1, -0.2])], 44100)
const EMPTY_SCORE = { version: 1 as const, bpm: 120, patterns: [], tracks: [{ id: "main", name: "Main", clips: [] }] }

async function withTemp<T>(fn: (dir: string) => T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "soundloop-sfz-round2-"))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

exampleTest("identical sample bytes keep existing metadata through import and reimport", async () => {
  await withTemp((dir) => {
    const p = Project.create(join(dir, "p"), EMPTY_SCORE)
    const bytes = wav(0.3), hash = sha(bytes)
    const meta = { kind: "kick", license: "CC-BY", tags: ["mine"], role: "sample" }
    let rev = importAsset(p, bytes, meta, p.head(), "seed")
    const sfzPath = join(dir, "kit.sfz")
    writeFileSync(sfzPath, "<region> sample=hit.wav lokey=60 hikey=60")
    writeFileSync(join(dir, "hit.wav"), bytes)
    const first = importSfz(p, sfzPath, rev, "sfz1")
    rev = first.revision
    const score = p.read(rev)
    expect(score.assets!.filter((a) => a.hash === hash)).toHaveLength(1)
    expect(score.assets!.find((a) => a.hash === hash)!.meta).toEqual(meta)
    expect(first.samples).toEqual([{ name: "hit.wav", asset: hash }])
    expect(parseSfz(readFileSync(join(p.dir, "assets", first.asset), "utf8")).regions[0]!.sample).toBe(hash)
    expect(first.asset).toBe(sha(new TextEncoder().encode(readFileSync(join(p.dir, "assets", first.asset), "utf8"))))

    const again = importSfz(p, sfzPath, rev, "sfz2")
    expect(again.revision).toBe(rev)
    expect(again.asset).toBe(first.asset)
    expect(p.read().assets!.find((a) => a.hash === hash)!.meta).toEqual(meta)

    rev = p.edit({ base: rev, requestId: "dev", replace: [{ kind: "device", id: "ms", type: "stock.multisampler", asset: first.asset, params: {} }] })
    const inst = instrumentInputs(p, rev, 44100).get("ms")!
    expect(inst.regions.map((r) => r.sample)).toEqual([hash])
  })
})

exampleTest("existing alias ids stay usable and new rows avoid occupied ids", async () => {
  await withTemp((dir) => {
    const p = Project.create(join(dir, "p"), EMPTY_SCORE)
    const aliasBytes = wav(0.4), aliasHash = sha(aliasBytes)
    const aliasMeta = { role: "sample", license: "CC0", tags: ["alias"] }
    let rev = importAsset(p, aliasBytes, aliasMeta, p.head(), "alias-asset")
    rev = p.edit({ base: rev, requestId: "rename", remove: [{ kind: "asset", id: aliasHash }], replace: [{ kind: "asset", id: "kick-alias", hash: aliasHash, meta: aliasMeta }] })

    const freshBytes = wav(0.5), freshHash = sha(freshBytes)
    const otherHash = sha(other)
    // An unrelated asset already occupies the fresh sample's natural id.
    rev = p.editWithAssets({ base: rev, requestId: "occupy", replace: [{ kind: "asset", id: freshHash, hash: otherHash, meta: { role: "sample" } }] }, [{ hash: otherHash, bytes: other }])
    const sfzPath = join(dir, "kit.sfz")
    writeFileSync(sfzPath, "<region> sample=a.wav lokey=60 hikey=60\n<region> sample=b.wav lokey=61 hikey=61")
    writeFileSync(join(dir, "a.wav"), aliasBytes)
    writeFileSync(join(dir, "b.wav"), freshBytes)
    const res = importSfz(p, sfzPath, rev, "sfz")
    rev = res.revision
    const score = p.read(rev)
    const ids = score.assets!.map((a) => a.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(score.assets!.find((a) => a.hash === aliasHash)).toMatchObject({ id: "kick-alias", hash: aliasHash, meta: aliasMeta })
    expect(score.assets!.find((a) => a.id === freshHash)!.hash).toBe(otherHash)
    const freshRow = score.assets!.find((a) => a.hash === freshHash)!
    expect(freshRow.id).not.toBe(freshHash)
    expect(freshRow.hash).toBe(freshHash)
    expect(res.samples).toEqual([{ name: "a.wav", asset: "kick-alias" }, { name: "b.wav", asset: freshRow.id }])
    const mapped = parseSfz(readFileSync(join(p.dir, "assets", res.asset), "utf8"))
    expect(mapped.regions.map((r) => r.sample)).toEqual([aliasHash, freshRow.id])

    rev = p.edit({ base: rev, requestId: "dev", replace: [{ kind: "device", id: "ms", type: "stock.multisampler", asset: res.asset, params: {} }] })
    const inst = instrumentInputs(p, rev, 44100).get("ms")!
    expect(inst.regions.map((r) => r.sample)).toEqual([aliasHash, freshRow.id])
    const aliasExpected = decodeAudio(aliasBytes).channels[0]!
    const freshExpected = decodeAudio(freshBytes).channels[0]!
    expect(pcmHash(inst.regions[0]!.data[0])).toBe(pcmHash(aliasExpected))
    expect(pcmHash(inst.regions[1]!.data[0])).toBe(pcmHash(freshExpected))
    expect(inst.regions.map((r) => r.data[0].length)).toEqual([4, 4])
  })
})

exampleTest("all five previously unsafe asset-id aliases play the imported bytes", async () => {
  const aliases = ["gen/key_60_mid.wav", "gen/kick", "a//b", "Kick volume=-20", "a=b"]
  for (const [i, alias] of aliases.entries()) {
    await withTemp((dir) => {
      const p = Project.create(join(dir, "p"), EMPTY_SCORE)
      const bytes = wav(0.3 + i / 100), hash = sha(bytes)
      const meta = { role: "sample", license: "CC0", tags: ["alias", alias] }
      let rev = importAsset(p, bytes, meta, p.head(), "alias-asset")
      rev = p.edit({ base: rev, requestId: "rename", remove: [{ kind: "asset", id: hash }], replace: [{ kind: "asset", id: alias, hash, meta }] })
      const sampleName = `hit-${i}.wav`
      const sfzPath = join(dir, "kit.sfz")
      writeFileSync(sfzPath, `<region> sample=${sampleName} lokey=60 hikey=60`)
      writeFileSync(join(dir, sampleName), bytes)
      const res = importSfz(p, sfzPath, rev, "sfz")
      rev = res.revision
      const score = p.read(rev)
      expect(score.assets!.filter((a) => a.hash === hash)).toHaveLength(1)
      expect(score.assets!.find((a) => a.hash === hash)).toMatchObject({ id: alias, hash, meta })
      expect(res.samples).toEqual([{ name: sampleName, asset: alias }])
      expect(parseSfz(readFileSync(join(p.dir, "assets", res.asset), "utf8")).regions[0]!.sample).toBe(hash)

      rev = p.edit({ base: rev, requestId: "dev", replace: [{ kind: "device", id: "ms", type: "stock.multisampler", asset: res.asset, params: {} }] })
      const inst = instrumentInputs(p, rev, 44100).get("ms")!
      expect(inst.regions).toHaveLength(1)
      expect(inst.regions[0]!.sample).toBe(hash)
      const expected = decodeAudio(bytes).channels[0]!
      expect(inst.regions[0]!.data[0].length).toBe(4)
      expect(pcmHash(inst.regions[0]!.data[0])).toBe(pcmHash(expected))
    })
  }
})

exampleTest("hash-id collision with an unsafe existing alias rejects before mutation", async () => {
  await withTemp((dir) => {
    const p = Project.create(join(dir, "p"), EMPTY_SCORE)
    const bytes = wav(0.7), hash = sha(bytes)
    const meta = { role: "sample", license: "CC0", tags: ["unsafe-alias"] }
    let rev = importAsset(p, bytes, meta, p.head(), "alias-asset")
    rev = p.edit({ base: rev, requestId: "rename", remove: [{ kind: "asset", id: hash }], replace: [{ kind: "asset", id: "a//b", hash, meta }] })
    rev = p.editWithAssets({ base: rev, requestId: "occupy", replace: [{ kind: "asset", id: hash, hash: sha(other), meta: { role: "sample" } }] }, [{ hash: sha(other), bytes: other }])
    writeFileSync(join(dir, "hit.wav"), bytes)
    const sfzPath = join(dir, "kit.sfz")
    writeFileSync(sfzPath, "<region> sample=hit.wav lokey=60 hikey=60")
    const before = p.head()
    expect(() => importSfz(p, sfzPath, rev, "sfz")).toThrow(/safe identifier/)
    expect(p.head()).toBe(before)
    expect(p.read().assets!.find((a) => a.hash === hash)!.meta).toEqual(meta)
  })
})

exampleTest("failed sample leaves head and asset rows unchanged", async () => {
  await withTemp((dir) => {
    const p = Project.create(join(dir, "p"), EMPTY_SCORE)
    writeFileSync(join(dir, "good.wav"), wav(0.2))
    writeFileSync(join(dir, "bad.wav"), new Uint8Array([1, 2, 3, 4]))
    const sfzPath = join(dir, "kit.sfz")
    writeFileSync(sfzPath, "<region> sample=good.wav\n<region> sample=bad.wav")
    const before = p.head()
    expect(() => importSfz(p, sfzPath, before, "bad")).toThrow()
    expect(p.head()).toBe(before)
    expect(p.read().assets ?? []).toEqual([])
  })
})
