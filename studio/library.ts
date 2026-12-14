// studio/library.ts — the asset bridge: digest-verified media bytes published
// under <project>/assets/<hash> (the layout session.ts bundles read back), a
// Samples index rebuilt from disk, and sampler PCM for bounce. samples.ts owns
// metadata, wav.ts owns decoding, project.ts owns the edit log. No rendering,
// no playback, no new dependencies.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Project } from "./project.ts"
import { Samples, type SampleFeatures, type SampleMeta } from "./samples.ts"
import { decodeWav } from "./wav.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

// Content-addressed publication: identical bytes are already published;
// different bytes under the same digest are corruption and never rewritten.
// The mkdir closes the fresh-target ENOENT class from the integration review.
// ponytail: tmp+rename without fsync; the digest re-check on read catches a
// lost rename. Add fsync only if assets must survive power loss.
function putAsset(dir: string, hash: string, bytes: Uint8Array): void {
  const file = join(dir, "assets", hash)
  if (existsSync(file)) {
    if (!readFileSync(file).equals(bytes)) throw Error(`asset ${hash} exists with different bytes`)
    return
  }
  mkdirSync(join(dir, "assets"), { recursive: true })
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  writeFileSync(tmp, bytes, { flag: "wx" })
  renameSync(tmp, file)
}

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

/** Publish one media file: verify the digest, store the bytes under
 *  assets/<hash>, then commit the asset through project.edit. The asset id is
 *  the content hash, matching Samples' own ids; metadata rides in
 *  score.assets[].meta. Returns the committed revision. */
export function importAsset(project: Project, bytes: Uint8Array, meta: SampleMeta, base: string, requestId: string): string {
  const hash = sha256(bytes)
  new Samples().import(bytes, meta) // reject non-media before anything lands
  putAsset(project.dir, hash, bytes)
  return project.edit({
    base,
    requestId,
    replace: [{ kind: "asset", id: hash, hash, meta: { ...meta } }],
  })
}

/** Rebuild the sample index from disk: every asset of the revision (default
 *  head), bytes sha256-verified, metadata from score.assets[].meta. Missing
 *  media stays out of the index — relink by hash, like session bundles. */
export function library(project: Project, revision?: string): Samples {
  const score = project.read(revision)
  const lib = new Samples()
  for (const asset of score.assets ?? []) {
    if (!/^[a-f0-9]{64}$/.test(asset.hash)) throw Error("Invalid asset digest")
    if (!existsSync(join(project.dir, "assets", asset.hash))) continue
    lib.import(assetBytes(project, asset.hash), toMeta(asset.meta))
  }
  return lib
}

/** Decoded PCM for every stock.sampler whose device id matches an asset id —
 *  the keys bounce's resolveSample looks up. The rate must be an integer in
 *  1..384000 and equal the file's rate exactly; resampling is somebody else's
 *  job. Mono is duplicated into both channels, matching the sampler device's
 *  own right-channel fallback; more than two channels keeps the first two. */
export function samplerInputs(project: Project, revision: string, rate: number): Map<string, [Float32Array, Float32Array]> {
  if (!Number.isInteger(rate) || rate < 1 || rate > 384_000)
    throw Error(`rate must be an integer 1..384000, got ${String(rate)}`)
  const score = project.read(revision)
  const assets = score.assets ?? []
  const out = new Map<string, [Float32Array, Float32Array]>()
  for (const dev of score.devices ?? []) {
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
