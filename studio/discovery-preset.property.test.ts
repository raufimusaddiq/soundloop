// studio/discovery-preset.property.test.ts — preset round trips for stock samplers, asset-backed instruments/packs and DSL tables.
import { afterEach, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { importAsset } from "./library.ts"
import { applyPreset, savePreset } from "./plugins/presets.ts"
import { Project } from "./project.ts"
import { encodePack } from "./sfz.ts"
import type { Device, Score } from "./types.ts"
import { encodeWav } from "./wav.ts"

const SR = 48000
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const scratch: string[] = []
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), "preset-discovery-")); scratch.push(d); return d }
afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }) })

const pattern = { id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }
const lead = { id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }
const keys: Device = { id: "d", type: "stock.multisampler", params: {}, preset: "stock.keys" }
function scoreWith(device: Device, extra: Partial<Score> = {}): Score {
  return {
    version: 1, bpm: 120, patterns: [pattern], tracks: [lead],
    devices: [device], chains: [{ id: "c", owner: "lead", order: [device.id] }], ...extra,
  }
}
function project(device: Device = keys, extra: Partial<Score> = {}): Project {
  return Project.create(dir(), scoreWith(device, extra))
}
const replace = (p: Project, device: Device): string =>
  p.edit({ base: p.head(), requestId: `dev-${device.id}-${Math.random()}`, replace: [{ kind: "device", ...device }] })
const deviceOf = (p: Project): Device => p.read().devices!.find((d) => d.id === "d")!

const sampleBytes = encodeWav([Float32Array.from({ length: 512 }, (_, i) => 0.2 * Math.sin((2 * Math.PI * i) / 64))], SR, "float32")
const sampleHash = sha(sampleBytes)

describe("multisampler preset round trips", () => {
  exampleTest("built-in preset selector saves and replaces the old selector", () => {
    const presets = dir()
    const p = project()
    const saved = savePreset(p, presets, "d", "keys")
    expect(saved.device).toMatchObject({ type: "stock.multisampler", preset: "stock.keys" })
    const target = project({ id: "d", type: "stock.multisampler", params: {}, preset: "stock.kit" })
    const { revision } = applyPreset(target, presets, { base: target.head(), requestId: "a", device: "d", name: "keys" })
    expect(deviceOf(target)).toMatchObject({ preset: "stock.keys" })
    expect(deviceOf(target).pack).toBeUndefined()
    expect(deviceOf(target).sfz).toBeUndefined()
    expect(deviceOf(target).asset).toBeUndefined()
    expect(target.read(revision).devices![0]).toMatchObject({ preset: "stock.keys" })
  })

  exampleTest("inline SFZ selector round-trips; a missing built-in sample fails atomically", () => {
    const presets = dir()
    const sfz = "<region> sample=gen/kick_v0_rr1.wav"
    const p = project()
    replace(p, { id: "d", type: "stock.multisampler", params: {}, sfz })
    const saved = savePreset(p, presets, "d", "inline")
    expect(saved.device.sfz).toBe(sfz)
    const target = project()
    applyPreset(target, presets, { base: target.head(), requestId: "a", device: "d", name: "inline" })
    expect(deviceOf(target).sfz).toBe(sfz)
    expect(deviceOf(target).preset).toBeUndefined()

    const badDir = dir()
    const badSfz = "<region> sample=missing.wav"
    replace(p, { id: "d", type: "stock.multisampler", params: {}, sfz: badSfz })
    savePreset(p, badDir, "d", "bad")
    const head = target.head()
    expect(() => applyPreset(target, badDir, { base: head, requestId: "b", device: "d", name: "bad" })).toThrow(/missing sample missing\.wav/)
    expect(target.head()).toBe(head)
  })

  exampleTest("SFZ asset selector round-trips and rejects missing samples or SFZ assets atomically", () => {
    const presets = dir()
    const sfz = `<region> sample=${sampleHash}.wav`
    const sfzBytes = new TextEncoder().encode(sfz)
    const sfzHash = sha(sfzBytes)
    const source = project()
    importAsset(source, sampleBytes, { source: "s.wav" }, source.head(), "s")
    importAsset(source, sfzBytes, { source: "i.sfz", role: "sfz" }, source.head(), "f")
    replace(source, { id: "d", type: "stock.multisampler", params: {}, asset: sfzHash })
    const saved = savePreset(source, presets, "d", "asset")
    expect(saved.device.asset).toBe(sfzHash)

    const good = project()
    importAsset(good, sampleBytes, { source: "s.wav" }, good.head(), "s")
    importAsset(good, sfzBytes, { source: "i.sfz", role: "sfz" }, good.head(), "f")
    applyPreset(good, presets, { base: good.head(), requestId: "a", device: "d", name: "asset" })
    expect(deviceOf(good).asset).toBe(sfzHash)
    expect(deviceOf(good).preset).toBeUndefined()

    const noSample = project()
    importAsset(noSample, sfzBytes, { source: "i.sfz", role: "sfz" }, noSample.head(), "f")
    const h1 = noSample.head()
    expect(() => applyPreset(noSample, presets, { base: h1, requestId: "b", device: "d", name: "asset" })).toThrow(/missing sample/)
    expect(noSample.head()).toBe(h1)

    const noSfz = project()
    const h2 = noSfz.head()
    expect(() => applyPreset(noSfz, presets, { base: h2, requestId: "c", device: "d", name: "asset" })).toThrow(/Missing SFZ asset/)
    expect(noSfz.head()).toBe(h2)
  })

  exampleTest("pack selector round-trips with a verifier and rejects missing lock/artifact atomically", () => {
    const presets = dir()
    const pack = encodePack(`<region> sample=sample.wav`, { "sample.wav": sampleBytes })
    const lock = { id: "pk", version: "1.0.0", hash: `sha256-${sha(pack)}` }
    const source = project({ id: "d", type: "stock.multisampler", params: {}, pack: "pk" }, { packages: [lock] })
    const saved = savePreset(source, presets, "d", "pack")
    expect(saved.device.pack).toBe("pk")

    const target = project(keys, { packages: [lock] })
    applyPreset(target, presets, { base: target.head(), requestId: "a", device: "d", name: "pack" }, { readPack: () => pack })
    expect(deviceOf(target).pack).toBe("pk")
    expect(deviceOf(target).preset).toBeUndefined()

    const noLock = project()
    const h1 = noLock.head()
    expect(() => applyPreset(noLock, presets, { base: h1, requestId: "b", device: "d", name: "pack" }, { readPack: () => pack })).toThrow(/not in score\.packages/)
    expect(noLock.head()).toBe(h1)

    const noArtifact = project(keys, { packages: [lock] })
    const h2 = noArtifact.head()
    expect(() => applyPreset(noArtifact, presets, { base: h2, requestId: "c", device: "d", name: "pack" }, {
      readPack: () => { throw Error("package not installed: pk@1.0.0") },
    })).toThrow(/package not installed/)
    expect(noArtifact.head()).toBe(h2)

    const noVerifier = project(keys, { packages: [lock] })
    const h3 = noVerifier.head()
    expect(() => applyPreset(noVerifier, presets, { base: h3, requestId: "d", device: "d", name: "pack" })).toThrow(/needs a package cache/)
    expect(noVerifier.head()).toBe(h3)
  })

  exampleTest("one-selector validation rejects forged multi-selector presets atomically", () => {
    const presets = dir()
    const p = project()
    const forged = { type: "stock.multisampler", params: {}, preset: "stock.keys", sfz: "<region> sample=gen/kick_v0_rr1.wav</region>" }
    const text = JSON.stringify({ format: 1, name: "forged", digest: sha(new TextEncoder().encode(JSON.stringify(forged))), device: forged })
    writeFileSync(join(presets, "forged.json"), text)
    const h = p.head()
    expect(() => applyPreset(p, presets, { base: h, requestId: "a", device: "d", name: "forged" })).toThrow(/needs exactly one of preset/)
    expect(p.head()).toBe(h)
  })
})

describe("sampler asset and DSL table selectors", () => {
  exampleTest("stock.sampler asset round-trips and missing sampler asset fails atomically", () => {
    const presets = dir()
    const source = project()
    importAsset(source, sampleBytes, { source: "s.wav" }, source.head(), "s")
    replace(source, { id: "d", type: "stock.sampler", params: {}, asset: sampleHash })
    const saved = savePreset(source, presets, "d", "sampler")
    expect(saved.device.asset).toBe(sampleHash)

    const target = project()
    importAsset(target, sampleBytes, { source: "s.wav" }, target.head(), "s")
    applyPreset(target, presets, { base: target.head(), requestId: "a", device: "d", name: "sampler" })
    expect(deviceOf(target)).toMatchObject({ type: "stock.sampler", asset: sampleHash })

    const noAsset = project()
    const head = noAsset.head()
    expect(() => applyPreset(noAsset, presets, { base: head, requestId: "b", device: "d", name: "sampler" })).toThrow(/Missing sampler asset/)
    expect(noAsset.head()).toBe(head)
  })

  exampleTest("dsl table bindings round-trip and missing table assets fail atomically", () => {
    const presets = dir()
    const source = `const tables = { wt: { frames: 2 } }
function voice(v, p, s, d, t) { return readTable2D(t.wt, 0.5, 0.1) }`
    const device: Device = { id: "d", type: "dsl", params: {}, source, tables: { wt: sampleHash } }
    const p = project()
    importAsset(p, sampleBytes, { source: "s.wav" }, p.head(), "s")
    replace(p, device)
    const saved = savePreset(p, presets, "d", "tables")
    expect(saved.device.tables).toEqual({ wt: sampleHash })

    const target = project()
    importAsset(target, sampleBytes, { source: "s.wav" }, target.head(), "s")
    applyPreset(target, presets, { base: target.head(), requestId: "a", device: "d", name: "tables" })
    expect(deviceOf(target).tables).toEqual({ wt: sampleHash })
    expect(deviceOf(target).source).toBe(source)

    const noAsset = project()
    const head = noAsset.head()
    expect(() => applyPreset(noAsset, presets, { base: head, requestId: "b", device: "d", name: "tables" })).toThrow(/Missing table asset/)
    expect(noAsset.head()).toBe(head)
  })
})

exampleTest("digest-valid mapping text is not a playable sample; failed recall leaves the revision unchanged", () => {
  const presets = dir(), target = project()
  const bytes = new TextEncoder().encode("<region> sample=gen/key_60_mid.wav")
  importAsset(target, bytes, { role: "sfz" }, target.head(), "mapping")
  const source = project({ id: "d", type: "stock.multisampler", params: {}, sfz: `<region> sample=${sha(bytes)}` })
  savePreset(source, presets, "d", "text-instead-of-audio")
  const base = target.head()
  expect(() => applyPreset(target, presets, { base, requestId: "invalid", device: "d", name: "text-instead-of-audio" }))
    .toThrow(/audio|WAV|sample/)
  expect(target.head()).toBe(base)
})

exampleTest("recall rejects a locked instrument pack with an undecodable sample", () => {
  const presets = dir()
  const pack = encodePack("<region> sample=tone.wav", { "tone.wav": new Uint8Array([1,2,3,4]) })
  const packages = [{ id: "bank", version: "1.0.0", hash: `sha256-${sha(pack)}` }]
  const p = project({ id: "d", type: "stock.multisampler", params: {}, pack: "bank" }, { packages })
  savePreset(p, presets, "d", "invalid-pack")
  const target = project(keys, { packages })
  const base = target.head()
  expect(() => applyPreset(target, presets, { base, requestId: "bad", device: "d", name: "invalid-pack" }, { readPack: () => pack }))
    .toThrow(/audio|WAV|sample/)
  expect(target.head()).toBe(base)
})
