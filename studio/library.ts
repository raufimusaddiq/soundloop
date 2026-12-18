// studio/library.ts — the asset bridge: digest-verified media bytes published
// under <project>/assets/<hash> (the layout session.ts bundles read back), a
// Samples index rebuilt from disk, and sampler PCM for bounce. samples.ts owns
// metadata, wav.ts owns decoding, project.ts owns the edit log. No rendering,
// no playback, no new dependencies.
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Project } from "./project.ts"
import type { Score } from "./types.ts"
import { Samples, type SampleFeatures, type SampleMeta } from "./samples.ts"
import { decodeWav } from "./wav.ts"
import { decodeAudio, decodePack, loadInstrument, parseSfz, resample, type Instrument } from "./sfz.ts"
import { compileDsl } from "./dsp/compiler.ts"
import { resolveDeviceSource } from "./dsp/device.ts"
import { materializeTables, type ResolvedTable } from "./dsp/tables.ts"
import type { Device } from "./types.ts"
import { audioKey, type AudioPcm } from "./audioclip.ts"
import type { PluginRuntimeOptions } from "./plugins/resolve.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

function assetBytes(project: Project, hash: string): Uint8Array {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid asset digest")
  const file = join(project.dir, "assets", hash)
  if (!existsSync(file)) throw Error(`missing asset ${hash}`)
  const bytes = readFileSync(file)
  if (sha256(bytes) !== hash) throw Error(`asset ${hash} does not match its bytes`)
  return bytes
}

// Disk JSON is untrusted: keep the known SampleMeta fields, drop the rest.
function toMeta(raw: Record<string, unknown> | undefined): SampleMeta {
  if (raw === undefined) return {}
  const meta: SampleMeta = {}
  if (typeof raw.source === "string") meta.source = raw.source
  if (typeof raw.key === "string") meta.key = raw.key
  if (typeof raw.role === "string") meta.role = raw.role
  if (typeof raw.bpm === "number") meta.bpm = raw.bpm
  if (Array.isArray(raw.tags)) meta.tags = raw.tags.filter((t): t is string => typeof t === "string")
  if (raw.features !== null && typeof raw.features === "object") meta.features = raw.features as SampleFeatures
  return meta
}

/** Publish media and commit its metadata under the same lock as freeze. The asset id is
 *  the content hash, matching Samples' own ids; metadata rides in
 *  score.assets[].meta. Returns the committed revision. */
export function importAsset(project: Project, bytes: Uint8Array, meta: SampleMeta, base: string, requestId: string): string {
  const hash = sha256(bytes)
  // role "sfz" assets are SFZ text for stock.multisampler; everything else must be decodable media
  if (meta.role === "sfz") parseSfz(new TextDecoder().decode(bytes))
  else new Samples().import(bytes, meta) // reject non-media before anything lands
  return project.editWithAssets({
    base,
    requestId,
    replace: [{ kind: "asset", id: hash, hash, meta: { ...meta } }],
  }, [{ hash, bytes }])
}

/** Rebuild the sample index from disk: every asset of the revision (default
 *  head), bytes sha256-verified, metadata from score.assets[].meta. Missing
 *  media stays out of the index — relink by hash, like session bundles. */
export function library(project: Project, revision?: string): Samples {
  const score = project.read(revision)
  const lib = new Samples()
  for (const asset of score.assets ?? []) {
    if (!/^[a-f0-9]{64}$/.test(asset.hash)) throw Error("Invalid asset digest")
    if (!existsSync(join(project.dir, "assets", asset.hash)) || asset.meta?.role === "sfz") continue
    lib.import(assetBytes(project, asset.hash), toMeta(asset.meta))
  }
  return lib
}

const checkRate = (rate: number): void => {
  if (!Number.isInteger(rate) || rate < 1 || rate > 384_000)
    throw Error(`rate must be an integer 1..384000, got ${String(rate)}`)
}

/** Decoded stereo IR PCM for every stock.convolver whose asset resolves in the project. */
export function convolverInputs(project: Project, revision: string, rate: number, overrides?: Map<string, [Float32Array, Float32Array]>, devices?: readonly Device[]): Map<string, [Float32Array, Float32Array]> {
  checkRate(rate)
  return convolversOf(project, project.read(revision), rate, devices, overrides)
}

function convolversOf(project: Project, score: Score, rate: number, devices: readonly Device[] | undefined, overrides?: Map<string, [Float32Array, Float32Array]>): Map<string, [Float32Array, Float32Array]> {
  const assets = score.assets ?? []
  const out = new Map<string, [Float32Array, Float32Array]>()
  for (const dev of devices ?? score.devices ?? []) {
    if (dev.type !== "stock.convolver") continue
    if (overrides?.has(dev.id)) { out.set(dev.id, overrides.get(dev.id)!); continue }
    const hash = dev.asset ?? (typeof dev.params.asset === "string" ? dev.params.asset : undefined)
    if (!hash) continue // built-in preset
    const asset = assets.find((a) => a.hash === hash || a.id === hash)
    if (!asset) throw Error(`Missing convolver asset: ${dev.id} (${hash})`)
    const wav = decodeWav(assetBytes(project, asset.hash))
    if (wav.sampleRate !== rate)
      throw Error(`asset ${asset.id} is ${wav.sampleRate} Hz, expected ${rate} Hz`)
    const left = wav.channels[0]!
    out.set(dev.id, [left, wav.channels[1] ?? left])
  }
  return out
}

/** Decoded stereo PCM of every asset an AudioClip references, converted to the session rate (WAV 8/16/24/32/float or FLAC),
 *  keyed `audio:<hash>`; `sourceRate` carries the asset's native rate for sourceStart/EndFrame trims. */
function audioClipInputs(project: Project, score: Score, rate: number, out: Map<string, [Float32Array, Float32Array]>): void {
  for (const track of score.tracks)
    for (const clip of track.audioClips ?? []) {
      if (out.has(audioKey(clip.asset))) continue
      const asset = (score.assets ?? []).find((a) => a.hash === clip.asset || a.id === clip.asset)
      if (asset === undefined) throw Error(`Missing audio asset ${clip.asset} for clip ${clip.id} on track ${track.id}`)
      const wav = decodeAudio(assetBytes(project, asset.hash))
      const left = resample(wav.channels[0]!, wav.sampleRate, rate)
      const pcm: AudioPcm = [left, wav.channels[1] === undefined ? left : resample(wav.channels[1], wav.sampleRate, rate)]
      pcm.sourceRate = wav.sampleRate
      out.set(audioKey(clip.asset), pcm)
    }
}

/** Decoded PCM for every stock.sampler whose device id matches an asset id —
 *  the keys bounce's resolveSample looks up — plus every AudioClip asset. The rate must be an integer in
 *  1..384000 and equal the sampler file's rate exactly; resampling is somebody else's
 *  job. Mono is duplicated into both channels, matching the sampler device's
 *  own right-channel fallback; more than two channels keeps the first two. */
export function samplerInputs(project: Project, revision: string, rate: number, devices?: readonly Device[]): Map<string, [Float32Array, Float32Array]> {
  checkRate(rate)
  return samplersOf(project, project.read(revision), rate, devices)
}

function samplersOf(project: Project, score: Score, rate: number, devices: readonly Device[] | undefined): Map<string, [Float32Array, Float32Array]> {
  const assets = score.assets ?? []
  const out = new Map<string, [Float32Array, Float32Array]>()
  audioClipInputs(project, score, rate, out)
  for (const dev of devices ?? score.devices ?? []) {
    if (dev.type !== "stock.sampler") continue
    const asset = assets.find((a) => a.id === (dev.asset ?? dev.id))
    if (asset === undefined) throw Error(`Missing sampler asset: ${dev.id}`)
    const wav = decodeWav(assetBytes(project, asset.hash))
    if (wav.sampleRate !== rate)
      throw Error(`asset ${asset.id} is ${wav.sampleRate} Hz, expected ${rate} Hz`)
    const left = wav.channels[0]!
    out.set(dev.id, [left, wav.channels[1] ?? left])
  }
  return out
}

type PackReader = (lock: { id: string; version: string; hash: string }) => Uint8Array

/** Lightweight inventory of SFZ text assets (`meta.role: "sfz"`) in one revision: no paths, no decoding.
 *  `available` means the digest-verified bytes exist; a missing or corrupt file is reported as unavailable. */
export function sfzAssets(project: Project, revision: string): { id: string; hash: string; available: boolean }[] {
  const out: { id: string; hash: string; available: boolean }[] = []
  for (const asset of project.read(revision).assets ?? []) {
    if (asset.meta?.role !== "sfz") continue
    let available = false
    try { assetBytes(project, asset.hash); available = true } catch { /* missing or corrupt */ }
    out.push({ id: asset.id, hash: asset.hash, available })
  }
  return out
}

/** Only read and digest-verify project assets named by this SFZ's regions, matching exact asset ids/hashes
 *  or their .wav/.flac aliases. Never opens arbitrary SFZ paths; gen/ names fall through to built-ins. */
function sfzSampleFiles(project: Project, score: Score, sfz: string, skipHash?: string): Map<string, Uint8Array> {
  const refs = new Set(parseSfz(sfz).regions.map((r) => r.sample))
  const files = new Map<string, Uint8Array>()
  const byId = new Map((score.assets ?? []).map(a => [a.id, a.hash]))
  const hashes = new Set(byId.values())
  const resolve = (key: string) => byId.get(key) ?? (hashes.has(key) ? key : undefined)
  const loaded = new Map<string, Uint8Array>()
  for (const name of refs) {
    // Exact IDs have priority over hashes and extension aliases, independent
    // of score order. Generated names remain reserved for built-in samples.
    if (name.startsWith("gen/")) continue
    const hash = resolve(name) ?? resolve(name.replace(/\.(wav|flac)$/i, ""))
    if (!hash || hash === skipHash) continue
    let bytes = loaded.get(hash)
    if (!bytes) { bytes = assetBytes(project, hash); loaded.set(hash, bytes) }
    files.set(name, bytes)
  }
  return files
}

/** Decoded, rate-converted instruments for every stock.multisampler that needs the host: a locked pack
 *  (digest-verified artifact via readPack), an SFZ asset, or inline SFZ referencing project asset ids/hashes
 *  (optionally with a .wav/.flac suffix). Built-in presets and gen/ samples resolve inside the device.
 *  `devices`/`packages` resolve e.g. a probe chain against the revision's assets instead of its own devices/locks. */
export function instrumentInputs(project: Project, revision: string, rate: number,
    readPack?: PackReader, devices?: readonly Device[], packages?: Score["packages"]): Map<string, Instrument> {
  checkRate(rate)
  return instrumentsOf(project, project.read(revision), rate, readPack, devices, packages)
}

function instrumentsOf(project: Project, score: Score, rate: number, readPack: PackReader | undefined,
    devices: readonly Device[] | undefined, packages: Score["packages"] | undefined): Map<string, Instrument> {
  const out = new Map<string, Instrument>()
  for (const dev of devices ?? score.devices ?? []) {
    if (dev.type !== "stock.multisampler") continue
    if (dev.pack !== undefined) {
      const lock = (packages ?? score.packages ?? []).find((k) => k.id === dev.pack)
      if (!lock) throw Error(`Missing package lock for multisampler pack ${dev.pack}: ${dev.id}`)
      if (!readPack) throw Error(`multisampler pack ${dev.pack} needs a package cache`)
      out.set(dev.id, loadInstrument({ ...decodePack(readPack(lock)), name: dev.pack }, rate))
    } else if (dev.asset !== undefined) {
      const asset = score.assets?.find(a => a.id === dev.asset) ?? score.assets?.find(a => a.hash === dev.asset)
      if (!asset) throw Error(`Missing SFZ asset: ${dev.id} (${dev.asset})`)
      const sfz = new TextDecoder().decode(assetBytes(project, asset.hash))
      const files = sfzSampleFiles(project, score, sfz, asset.hash)
      out.set(dev.id, loadInstrument({ name: asset.id, sfz, files }, rate))
    } else if (dev.sfz !== undefined) {
      const files = sfzSampleFiles(project, score, dev.sfz)
      out.set(dev.id, loadInstrument({ name: dev.id, sfz: dev.sfz, files }, rate))
    }
  }
  return out
}

/** Decoded wavetables for dsl devices that declare `const tables`: asset refs (`asset:<sha256>` in source or a
 *  device `tables` binding) become channel 0 of the digest-verified WAV/FLAC at its native rate; built-ins
 *  and literal arrays resolve too, so the result alone lets bounce/probe build the device. Keyed by device id.
 *  Pass `devices` (e.g. a probe chain) to resolve those instead of the revision's. */
export function tableInputs(project: Project, revision: string, devices?: readonly Device[]): Map<string, Record<string, ResolvedTable>> {
  return tablesOf(project, project.read(revision), devices)
}

function tablesOf(project: Project, score: Score, devices: readonly Device[] | undefined): Map<string, Record<string, ResolvedTable>> {
  const assets = score.assets ?? []
  const loadAsset = (hash: string): Float32Array => {
    const asset = assets.find((a) => a.hash === hash || a.id === hash)
    if (!asset) throw Error(`Missing table asset ${hash}`)
    return decodeAudio(assetBytes(project, asset.hash)).channels[0]!
  }
  const out = new Map<string, Record<string, ResolvedTable>>()
  for (const dev of devices ?? score.devices ?? []) {
    if (dev.type !== "dsl") continue
    const source = resolveDeviceSource(dev.source, dev.patch)
    if (source === undefined) continue
    const r = compileDsl(source)
    if (!r.ok || !r.compiled.layout.tables.length) continue // compile errors surface when the device is built
    try { out.set(dev.id, materializeTables(r.compiled.layout.tables, dev.tables, loadAsset)) }
    catch (e) { throw Error(`device ${dev.id}: ${e instanceof Error ? e.message.replace(/^dsl: /, "") : String(e)}`) }
  }
  return out
}

/** Every project-backed input a render of one revision can need, decoded once from digest-verified assets:
 *  sampler + audio-clip PCM, convolver IRs, multisampler packs/SFZ assets, dsl wavetables, and the caller's
 *  plugin runtime (inventory, trusted roots, pins and the project's objects dir) passed through untouched.
 *  Spread the result into BounceOptions so bounce, freeze, analysis, lab, live preview and stem exports
 *  render the same graph. Without `devices`, only devices wired into a chain are resolved: frozen
 *  originals stay detached until thaw (like plugin checks) and cannot block a render. */
export interface RenderInputs {
  samples: Map<string, [Float32Array, Float32Array]>
  irAssets: Map<string, [Float32Array, Float32Array]>
  instruments: Map<string, Instrument>
  tables: Map<string, Record<string, ResolvedTable>>
  plugins?: PluginRuntimeOptions
}
export interface RenderInputOptions {
  readPack?: PackReader
  plugins?: PluginRuntimeOptions
  /** Resolve these devices (e.g. a probe chain) against the revision's assets instead of its live chains. */
  devices?: readonly Device[]
  /** Pack locks for `devices` (default: the revision's). */
  packages?: Score["packages"]
}
/** Resolves a revision's render inputs at a sample rate; live preview takes one from the host. */
export type RenderInputResolver = (project: Project, revision: string, rate: number) => RenderInputs

export function liveChainDevices(score: Score): Device[] {
  const live = new Set<string>()
  for (const c of score.chains ?? []) for (const id of c.order) live.add(id)
  return (score.devices ?? []).filter((d) => live.has(d.id))
}

export function renderInputs(project: Project, revision: string, rate: number, options: RenderInputOptions = {}): RenderInputs {
  checkRate(rate)
  const score = project.read(revision)
  const devices = options.devices ?? liveChainDevices(score)
  return {
    samples: samplersOf(project, score, rate, devices),
    irAssets: convolversOf(project, score, rate, devices),
    instruments: instrumentsOf(project, score, rate, options.readPack, devices, options.packages),
    tables: tablesOf(project, score, devices),
    ...(options.plugins ? { plugins: options.plugins } : {}),
  }
}
