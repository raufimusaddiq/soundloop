// studio/sfz-import.ts — local-CLI SFZ import: read an explicit SFZ file and
// its explicitly-relative sample files, validate both, rewrite sample references
// to content-addressed project asset hashes, and publish every asset atomically.
// MCP never reaches this module: paths are a CLI-only convenience.
import { createHash } from "node:crypto"
import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import type { Project } from "./project.ts"
import { builtinSample, decodeAudio, parseSfz, type SfzRegion } from "./sfz.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export interface SfzImportOptions {
  /** Maximum SFZ text size in bytes (default 256 KiB, same as inline sfz). */
  maxSfzBytes?: number
  /** Maximum bytes per sample file (default 128 MiB). */
  maxSampleBytes?: number
  /** Maximum bytes across unique sample files (default 256 MiB). */
  maxTotalBytes?: number
  /** Maximum unique sample files (default 256). */
  maxSamples?: number
  /** Maximum rewritten SFZ asset size (default 4 MiB). */
  maxMappedBytes?: number
}
export interface SfzImportResult {
  revision: string
  /** Digest/asset id of the rewritten SFZ text. */
  asset: string
  sfz: { asset: string; bytes: number; warnings: string[] }
  samples: { name: string; asset: string }[]
}

const LIMITS = {
  maxSfzBytes: 256 * 1024,
  maxSampleBytes: 128 * 1024 ** 2,
  maxTotalBytes: 256 * 1024 ** 2,
  maxSamples: 256,
  maxMappedBytes: 4 * 1024 ** 2,
}

function readBounded(file: string, max: number, label: string): Uint8Array {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw Error(`${label} is not a regular file`)
    if (st.size > max) throw Error(`${label} exceeds ${max} bytes`)
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, max + 1))
    for (;;) {
      const want = Math.min(buf.length, max + 1 - total)
      if (want <= 0) throw Error(`${label} exceeds ${max} bytes`)
      const n = readSync(fd, buf, 0, want, null)
      if (n === 0) break
      total += n
      if (total > max) throw Error(`${label} exceeds ${max} bytes`)
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return new Uint8Array(Buffer.concat(chunks, total))
  } finally {
    closeSync(fd)
  }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)
}

/** Resolve a parsed SFZ sample reference against the explicit SFZ parent. */
function sampleTarget(name: string, parent: string): { kind: "gen"; name: string } | { kind: "file"; file: string; name: string } {
  if (!name || name.includes("\0")) throw Error("SFZ: invalid empty sample reference")
  if (name.includes("\\")) throw Error(`SFZ: unsafe sample path ${JSON.stringify(name)}`)
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw Error(`SFZ: absolute sample path is not allowed: ${JSON.stringify(name)}`)
  const parts = name.split("/")
  if (parts.some((p) => p === "..")) throw Error(`SFZ: sample path escapes the SFZ directory: ${JSON.stringify(name)}`)
  if (name.startsWith("gen/")) {
    if (!builtinSample(name)) throw Error("SFZ: unknown generated sample " + name)
    return { kind: "gen", name }
  }
  const candidate = resolve(parent, name)
  if (!inside(parent, candidate)) throw Error(`SFZ: sample path escapes the SFZ directory: ${JSON.stringify(name)}`)
  let real: string
  try { real = realpathSync(candidate) } catch { throw Error(`SFZ: missing sample file ${JSON.stringify(name)}`) }
  if (!inside(parent, real)) throw Error(`SFZ: sample symlink escapes the SFZ directory: ${JSON.stringify(name)}`)
  return { kind: "file", file: real, name }
}

const num = (n: number): string => String(Number(n.toPrecision(12)))

function emitRegion(r: SfzRegion): string {
  const op: [string, string | number | undefined][] = [
    ["sample", r.sample],
    ["lokey", r.lokey], ["hikey", r.hikey],
    ["pitch_keycenter", r.keycenter], ["pitch_keytrack", num(r.keytrack)],
    ["tune", num(r.tune)], ["transpose", num(r.transpose)],
    ["lovel", r.lovel], ["hivel", r.hivel],
    ["amp_veltrack", num(r.ampVeltrack * 100)], ["volume", num(r.volumeDb)], ["pan", num(r.pan)],
    ["xfin_lokey", r.xfinLokey], ["xfin_hikey", r.xfinHikey], ["xfout_lokey", r.xfoutLokey], ["xfout_hikey", r.xfoutHikey],
    ["xfin_lovel", r.xfinLovel], ["xfin_hivel", r.xfinHivel], ["xfout_lovel", r.xfoutLovel], ["xfout_hivel", r.xfoutHivel],
    ["xf_keycurve", r.xfCurve], ["xf_velcurve", r.xfCurve],
    ["seq_length", r.seqLength], ["seq_position", r.seqPosition],
    ["trigger", r.trigger === "release" ? "release" : undefined],
    ["rt_decay", num(r.rtDecay)], ["group", r.group], ["off_by", r.offBy], ["off_time", num(r.offTime)],
    ["sw_lokey", r.swLokey], ["sw_hikey", r.swHikey], ["sw_last", r.swLast], ["sw_default", r.swDefault], ["sw_label", r.swLabel],
    ["offset", r.offset], ["end", r.end],
    ["loop_mode", r.loopMode], ["loop_start", r.loopStart], ["loop_end", r.loopEnd],
    ["ampeg_delay", num(r.ampeg.delay)], ["ampeg_attack", num(r.ampeg.attack)], ["ampeg_hold", num(r.ampeg.hold)],
    ["ampeg_decay", num(r.ampeg.decay)], ["ampeg_sustain", num(r.ampeg.sustain * 100)], ["ampeg_release", num(r.ampeg.release)],
    ["cutoff", r.cutoff === undefined ? undefined : num(r.cutoff)],
    ["resonance", num(r.resonanceDb)], ["fil_type", r.filType],
  ]
  return "<region>" + op.filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}=${v}`).join("")
}

/** Rewrite an SFZ's sample opcodes into canonical regions pointing at asset hashes or built-in gen/ names. */
export function rewriteSfzForAssets(text: string, assetOf: (sample: string) => string): string {
  const parsed = parseSfz(text)
  const out = parsed.regions.map((r) => emitRegion({ ...r, sample: assetOf(r.sample) })).join("\n") + "\n"
  // Ensure the canonical output parses before it becomes an asset.
  parseSfz(out)
  return out
}

/** Import an SFZ file and all explicitly-contained WAV/FLAC samples into one project revision. */
export function importSfz(project: Project, sfzPath: string, base: string, requestId: string, options: SfzImportOptions = {}): SfzImportResult {
  const limits = { ...LIMITS, ...options }
  const requested = resolve(sfzPath)
  const parent = realpathSync(dirname(requested))
  const sfzReal = realpathSync(requested)
  if (!inside(parent, sfzReal)) throw Error("SFZ: file symlink escapes its explicit parent directory")
  const sfzBytes = readBounded(sfzReal, limits.maxSfzBytes, "SFZ file")
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(sfzBytes) } catch { throw Error("SFZ file is not valid UTF-8") }
  const uncommented = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, "")
  if (/\#include\b/i.test(uncommented)) throw Error("SFZ: #include is not supported (inline the file)")
  const parsed = parseSfz(text)

  const sampleAssets = new Map<string, Uint8Array>() // hash -> validated bytes
  const fileHash = new Map<string, string>() // real path -> hash
  const sampleMap = new Map<string, string>() // parsed reference -> hash or built-in gen/ name
  let totalBytes = 0, remaining = 64 * 1024 ** 2

  for (const r of parsed.regions) {
    if (sampleMap.has(r.sample)) continue
    const target = sampleTarget(r.sample, parent)
    if (target.kind === "gen") { sampleMap.set(r.sample, target.name); continue }
    if (r.sample.endsWith("/")) throw Error(`SFZ: sample path is a directory: ${JSON.stringify(r.sample)}`)
    let hash = fileHash.get(target.file)
    if (hash === undefined) {
      if (fileHash.size >= limits.maxSamples) throw Error(`SFZ import exceeds ${limits.maxSamples} sample files`)
      const bytes = readBounded(target.file, limits.maxSampleBytes, `sample ${r.sample}`)
      totalBytes += bytes.length
      if (totalBytes > limits.maxTotalBytes) throw Error(`SFZ sample bytes exceed ${limits.maxTotalBytes}`)
      try {
        const audio = decodeAudio(bytes)
        remaining -= Math.ceil(audio.channels[0].length * 48000 / audio.sampleRate) * Math.min(2, audio.channels.length)
        if (remaining < 0) throw Error("converted samples exceed 256 MiB")
      } catch (error) {
        throw Error(`SFZ sample ${JSON.stringify(r.sample)} is not valid WAV/FLAC: ${error instanceof Error ? error.message : String(error)}`)
      }
      hash = sha256(bytes)
      fileHash.set(target.file, hash)
      if (!sampleAssets.has(hash)) sampleAssets.set(hash, bytes)
    }
    sampleMap.set(r.sample, hash)
  }

  // Preserve existing rows (metadata and ids) for identical bytes; never let a new
  // row replace an unrelated asset that happens to occupy its preferred id.
  const existing = new Map<string, string>()
  const idHash = new Map<string, string>()
  const usedIds = new Set<string>()
  for (const asset of project.read(base).assets ?? []) {
    usedIds.add(asset.id)
    idHash.set(asset.id, asset.hash)
    if (!existing.has(asset.hash)) existing.set(asset.hash, asset.id)
  }
  const uniqueId = (seed: string): string => {
    let id = seed
    for (let i = 1; usedIds.has(id); i++) id = `${seed}-${i}`
    usedIds.add(id)
    return id
  }
  const idOf = new Map<string, string>()
  const idFor = (hash: string): string => {
    let id = idOf.get(hash)
    if (id === undefined) {
      id = existing.get(hash) ?? uniqueId(hash)
      idOf.set(hash, id)
    }
    return id
  }
  const safeRef = (id: string): boolean => /^[A-Za-z0-9_-]+$/.test(id)
  const refOf = new Map<string, string>()
  const sampleRef = (hash: string): string => {
    let ref = refOf.get(hash)
    if (ref !== undefined) return ref
    const rowId = idFor(hash)
    // sfzSampleFiles resolves exact asset IDs before hashes: if an unrelated
    // asset occupies this hash as its ID, write a safe unambiguous ID instead.
    const occupant = idHash.get(hash)
    if (occupant === undefined || occupant === hash) ref = hash
    else if (rowId !== hash && safeRef(rowId)) ref = rowId
    else throw Error(`SFZ: cannot reference sample ${hash}: asset id collision requires a safe identifier`)
    refOf.set(hash, ref)
    return ref
  }
  for (const hash of [...sampleAssets.keys()].sort()) idFor(hash)
  const mapped = rewriteSfzForAssets(text, (name) => {
    const hash = sampleMap.get(name)
    if (hash === undefined) throw Error(`SFZ: internal sample mapping missing for ${JSON.stringify(name)}`)
    return sampleRef(hash)
  })
  const mappedBytes = new TextEncoder().encode(mapped)
  if (mappedBytes.length > limits.maxMappedBytes) throw Error(`Rewritten SFZ exceeds ${limits.maxMappedBytes} bytes`)
  const sfzHash = sha256(mappedBytes)
  const sfzId = idFor(sfzHash)

  const replace: NonNullable<import("./project.ts").EditInput["replace"]> = []
  const assets: { hash: string; bytes: Uint8Array }[] = [{ hash: sfzHash, bytes: mappedBytes }]
  if (!existing.has(sfzHash)) {
    replace.push({
      kind: "asset", id: sfzId, hash: sfzHash,
      meta: { source: "sfz-import", role: "sfz", tags: ["sfz"] },
    })
  }
  for (const hash of [...sampleAssets.keys()].sort()) {
    const bytes = sampleAssets.get(hash)!
    if (!existing.has(hash)) {
      replace.push({
        kind: "asset", id: idOf.get(hash)!, hash,
        meta: { source: "sfz-import", role: "sample", tags: ["sfz"] },
      })
    }
    assets.push({ hash, bytes })
  }
  const revision = project.editWithAssets({ base, requestId, replace }, assets)
  const samples = [...sampleMap.entries()].map(([name, hash]) => ({ name, asset: idOf.get(hash)! }))
  return {
    revision, asset: sfzId,
    sfz: { asset: sfzId, bytes: mappedBytes.length, warnings: parsed.warnings },
    samples,
  }
}
