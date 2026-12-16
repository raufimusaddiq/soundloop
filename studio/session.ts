// Persistent session manager and portable project bundle (PLAN "Session
// lifecycle" and §3 handoff): warm reattach by id under one root directory,
// and export/import of reachable revisions and assets with hash validation.
// No audio operations, no new dependencies.
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { Project, canonical, validate } from "./project.ts"
import type { Score } from "./types.ts"
import type { Attribution } from "./packages.ts"
import { buildDawproject, verifyDawproject, type DawprojectOptions } from "./dawproject.ts"

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const HEX64 = /^[0-9a-f]{64}$/

const sha256 = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex")

// Durable CAS write: skip identical content, else fsync tmp then atomic rename.
function save(file: string, content: string): void {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return
  saveBytes(file, Buffer.from(content))
}

function saveBytes(file: string, bytes: Uint8Array): void {
  if (existsSync(file)) {
    try {
      if (readFileSync(file).equals(Buffer.from(bytes))) return
    } catch { /* rewrite below */ }
  }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${crypto.randomUUID().slice(0, 8)}.tmp`
  try {
    const fd = openSync(tmp, "w")
    try {
      writeSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* already renamed/gone */ }
    throw e
  }
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

// A session is one project directory under root, addressed by a single
// path-safe id (no arbitrary paths, no symlinks). close() only evicts the
// warm instance: the directory is the session, so attach() reopens it.
export class Sessions {
  // ponytail: bounded LRU (256); a Project is a thin dir handle, eviction is free.
  private readonly warm = new Map<string, Project>()
  private static readonly WARM_MAX = 256

  constructor(readonly root: string) {}

  private warmSet(id: string, p: Project): void {
    this.warm.delete(id); this.warm.set(id, p)
    if (this.warm.size > Sessions.WARM_MAX) this.warm.delete(this.warm.keys().next().value!)
  }

  private dir(id: string): string {
    if (!SAFE_ID.test(id))
      throw new SessionError("BAD_ID", `session id must be one path-safe word, got ${JSON.stringify(id)}`)
    return join(this.root, id)
  }

  create(score: Score): string {
    const id = `s-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
    const dir = join(this.root, id)
    if (existsSync(dir)) throw new SessionError("EXISTS", `session ${id} already exists`)
    const project = Project.create(dir, score)
    this.warmSet(id, project)
    return id
  }

  attach(id: string): Project {
    const dir = this.dir(id)
    const warm = this.warm.get(id)
    if (warm) { this.warm.delete(id); this.warm.set(id, warm); return warm }
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (!st) throw new SessionError("UNKNOWN_SESSION", `no session ${id}`)
    if (st.isSymbolicLink()) throw new SessionError("SYMLINK", `session ${id} is a symlink, not a directory`)
    const project = Project.open(dir)
    this.warmSet(id, project)
    return project
  }

  list(): string[] {
    const st = lstatSync(this.root, { throwIfNoEntry: false })
    if (!st?.isDirectory()) return []
    const out: string[] = []
    for (const e of readdirSync(this.root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue // Dirent never follows symlinks
      if (!existsSync(join(this.root, e.name, "project.json"))) continue
      out.push(e.name)
    }
    return out.sort()
  }

  close(id: string): void {
    const dir = this.dir(id)
    const wasWarm = this.warm.delete(id)
    if (!wasWarm && !existsSync(dir)) throw new SessionError("UNKNOWN_SESSION", `no session ${id}`)
  }

  checkpoint(id: string, name: string): string {
    return this.attach(id).snapshot(name)
  }
}

interface RevisionRecord { parent: string | null; score: string }

export interface Bundle {
  format: 1
  head: string
  snapshots: Record<string, string>
  revisions: Record<string, string> // revision id -> its canonical record text
  objects: Record<string, string>   // score hash -> canonical score JSON
  blobs: Record<string, string>     // binary object hash -> base64 bytes (plugin state, metadata…)
  assets: Record<string, string>    // asset hash -> base64 bytes, when present on disk
  attributions?: Attribution[]      // CC-BY pack notices owed by packages locked in the head score
}

function strings(value: unknown, label: string): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error(`Expected ${label} object`)
  // Null prototype: an own "__proto__" key must survive assignment (Project
  // allows such snapshot names); a plain object would silently drop it.
  const out = Object.create(null) as Record<string, string>
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") throw Error(`${label}.${k} must be a string`)
    out[k] = v
  }
  return out
}

function parseBundle(text: string): Bundle {
  const raw = JSON.parse(text) as Record<string, unknown>
  if (raw.format !== 1) throw Error(`Expected bundle format 1, got ${String(raw.format)}`)
  if (typeof raw.head !== "string") throw Error("Expected bundle head string")
  return {
    format: 1,
    head: raw.head,
    snapshots: strings(raw.snapshots, "snapshots"),
    revisions: strings(raw.revisions, "revisions"),
    objects: strings(raw.objects, "objects"),
    blobs: strings(raw.blobs ?? {}, "blobs"),
    assets: strings(raw.assets, "assets"),
  }
}

/** Object-store digests referenced by a score. Plugin state digests are
 *  required blobs; any other 64-hex string is probed as a blob if present. */
function referencedObjects(score: Score): { required: Set<string>; candidates: Set<string> } {
  const required = new Set<string>()
  const candidates = new Set<string>()
  for (const d of score.devices ?? []) {
    if (d.state === undefined) continue
    if (!HEX64.test(d.state)) throw Error(`device ${d.id} has a bad state digest`)
    required.add(d.state)
    candidates.add(d.state)
  }
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (HEX64.test(value)) candidates.add(value)
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item)
    } else if (value !== null && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item)
    }
  }
  walk(score)
  return { required, candidates }
}

/** Portable handoff: reachable revisions (head + snapshots, closed over
 *  parents), their score objects, and asset bytes found under dir/assets.
 *  Missing assets stay hash references for relinking. No audio is touched. */
export function exportProject(project: Project, attributions: Attribution[] = []): string {
  const dir = project.dir
  const manifestFile = join(dir, "project.json")
  if (!existsSync(manifestFile)) throw Error(`no project at ${dir}`)
  const m = JSON.parse(readFileSync(manifestFile, "utf8")) as
    { format: number; head: string; snapshots: Record<string, string> }
  if (m.format !== 1) throw Error(`unsupported format ${m.format}`)

  const revisions: Record<string, string> = {}
  const objects: Record<string, string> = {}
  const blobCandidates = new Set<string>()
  const requiredBlobs = new Set<string>()
  const hashes = new Set<string>()
  const queue: string[] = [m.head, ...Object.values(m.snapshots)]
  const seen = new Set<string>()
  while (queue.length) {
    const id = queue.pop()!
    if (seen.has(id)) continue
    if (!HEX64.test(id)) throw Error(`revision ${id} is not a digest`) // digest-shaped keys before join()
    const file = join(dir, "revisions", `${id}.json`)
    if (!existsSync(file)) throw Error(`no revision ${id}`)
    const text = readFileSync(file, "utf8")
    if (sha256(text) !== id) throw Error(`corrupt revision ${id}`)
    const rec = JSON.parse(text) as RevisionRecord
    seen.add(id)
    revisions[id] = text
    if (!Object.hasOwn(objects, rec.score)) { // own keys only: "in" sees Object.prototype
      if (typeof rec.score !== "string" || !HEX64.test(rec.score))
        throw Error(`revision ${id} has a bad score digest`)
      const objectFile = join(dir, "objects", rec.score)
      if (!existsSync(objectFile)) throw Error(`missing object ${rec.score}`)
      const objectText = readFileSync(objectFile, "utf8")
      if (sha256(objectText) !== rec.score) throw Error(`corrupt object ${rec.score}`)
      const score = JSON.parse(objectText) as Score
      validate(score) // bundle only scores passing notation + mix validation
      objects[rec.score] = objectText
      for (const a of score.assets ?? []) {
        if (!HEX64.test(a.hash)) throw Error(`asset hash ${a.hash} is not a digest`)
        hashes.add(a.hash)
      }
      const refs = referencedObjects(score)
      for (const h of refs.candidates) blobCandidates.add(h)
      for (const h of refs.required) { blobCandidates.add(h); requiredBlobs.add(h) }
    }
    if (rec.parent !== null) queue.push(rec.parent)
  }

  const blobs: Record<string, string> = {}
  for (const h of [...blobCandidates].sort()) {
    if (Object.hasOwn(objects, h)) continue // score JSON object, not a blob
    const file = join(dir, "objects", h)
    if (!existsSync(file)) {
      if (requiredBlobs.has(h)) throw Error(`missing object ${h}`)
      continue
    }
    const bytes = readFileSync(file)
    if (sha256(bytes) !== h) throw Error(`object ${h} does not match its bytes`)
    blobs[h] = Buffer.from(bytes).toString("base64")
  }

  const assets: Record<string, string> = {}
  for (const h of [...hashes].sort()) {
    const file = join(dir, "assets", h)
    if (!existsSync(file)) continue
    const bytes = readFileSync(file)
    if (sha256(bytes) !== h) throw Error(`asset ${h} does not match its bytes`)
    assets[h] = Buffer.from(bytes).toString("base64")
  }

  const bundle: Bundle = { format: 1, head: m.head, snapshots: m.snapshots, revisions, objects, blobs, assets, ...(attributions.length ? { attributions } : {}) }
  return canonical(bundle)
}

/** Import a bundle into dir: validate every hash, the notation/mix of every
 *  object, reject traversal keys and dangling references, write
 *  objects/revisions/assets, then the manifest. Returns the reopened project.
 *  The destination must not exist or must be empty: content is staged beside
 *  it and renamed into place, so publication is atomic, a failed import
 *  leaves no half project behind, and nothing existing is overwritten. */
export function importProject(text: string, dir: string): Project {
  const b = parseBundle(text)
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (st && !st.isDirectory()) throw Error(`${dir} is not a directory`)
  if (st?.isDirectory() && readdirSync(dir).length > 0)
    throw Error(`import target ${dir} is not empty`)

  for (const id of Object.keys(b.revisions))
    if (!HEX64.test(id)) throw Error(`bad revision id ${id}`)
  for (const h of Object.keys(b.objects))
    if (!HEX64.test(h)) throw Error(`bad object hash ${h}`)
  for (const h of Object.keys(b.blobs))
    if (!HEX64.test(h)) throw Error(`bad blob hash ${h}`)
  for (const h of Object.keys(b.assets))
    if (!HEX64.test(h)) throw Error(`bad asset hash ${h}`)

  const records = new Map<string, RevisionRecord>()
  for (const [id, recText] of Object.entries(b.revisions)) {
    if (sha256(recText) !== id) throw Error(`revision ${id} does not match its record`)
    const rec = JSON.parse(recText) as RevisionRecord
    if (typeof rec.score !== "string" || !HEX64.test(rec.score))
      throw Error(`revision ${id} has a bad score digest`)
    if (rec.parent !== null && (typeof rec.parent !== "string" || !HEX64.test(rec.parent)))
      throw Error(`revision ${id} has a bad parent`)
    records.set(id, rec)
  }
  for (const [h, objectText] of Object.entries(b.objects)) {
    if (sha256(objectText) !== h) throw Error(`object ${h} does not match its content`)
    const score = JSON.parse(objectText) as Score
    validate(score) // notation + mix before publication
    for (const d of score.devices ?? []) if (d.state !== undefined) {
      if (!HEX64.test(d.state)) throw Error(`device ${d.id} has a bad state digest`)
      if (!Object.hasOwn(b.blobs, d.state)) throw Error(`object ${h} references missing blob ${d.state}`)
    }
  }

  const blobs = new Map<string, Uint8Array>()
  for (const [h, b64] of Object.entries(b.blobs)) {
    if (Object.hasOwn(b.objects, h)) throw Error(`object ${h} is both score JSON and a blob`)
    const bytes = Buffer.from(b64, "base64")
    if (sha256(bytes) !== h) throw Error(`blob ${h} does not match its bytes`)
    blobs.set(h, bytes)
  }

  if (!records.has(b.head)) throw Error(`head ${b.head} is not among the bundled revisions`)
  for (const [name, rev] of Object.entries(b.snapshots))
    if (!records.has(rev)) throw Error(`snapshot ${name} points at missing revision ${rev}`)
  for (const [id, rec] of records) {
    if (rec.parent !== null && !records.has(rec.parent))
      throw Error(`revision ${id} has missing parent ${rec.parent}`)
    if (!Object.hasOwn(b.objects, rec.score))
      throw Error(`revision ${id} has missing object ${rec.score}`)
  }

  const assets = new Map<string, Uint8Array>()
  for (const [h, b64] of Object.entries(b.assets)) {
    const bytes = Buffer.from(b64, "base64")
    if (sha256(bytes) !== h) throw Error(`asset ${h} does not match its bytes`)
    assets.set(h, bytes)
  }

  // Stage beside the target, then rename into place: publication is atomic
  // and every failure above leaves dir untouched (no overwrite, no cleanup).
  const existingEmptyDir = Boolean(st?.isDirectory())
  const stage = `${dir}.import-${crypto.randomUUID().slice(0, 8)}`
  mkdirSync(stage, { recursive: true })
  try {
    for (const [h, objectText] of Object.entries(b.objects)) save(join(stage, "objects", h), objectText)
    for (const [h, bytes] of blobs) saveBytes(join(stage, "objects", h), bytes)
    for (const [id, recText] of Object.entries(b.revisions)) save(join(stage, "revisions", `${id}.json`), recText)
    mkdirSync(join(stage, "assets"), { recursive: true })
    for (const [h, bytes] of assets) saveBytes(join(stage, "assets", h), bytes)
    save(join(stage, "project.json"),
      JSON.stringify({ format: 1, head: b.head, snapshots: b.snapshots, requests: {} }, null, 2))
    if (process.platform === "win32" && existingEmptyDir) {
      // Windows MoveFileEx rejects renaming a directory onto an existing empty directory.
      rmdirSync(dir)
      try {
        renameSync(stage, dir)
      } catch (e) {
        try { mkdirSync(dir) } catch { /* best effort restore */ }
        throw e
      }
    } else {
      renameSync(stage, dir)
    }
  } catch (e) {
    rmSync(stage, { recursive: true, force: true })
    throw e
  }
  return Project.open(dir)
}
/** Open-standard .dawproject of one revision (head by default): the archive, its summary and a decompress-and-parse verification. */
export function exportDawproject(project: Project, opts: DawprojectOptions & { attributions?: Attribution[] } = {}) {
  const revision = opts.revision ?? project.head()
  const notices = (opts.attributions ?? []).map((a) => a.attribution).filter(Boolean)
  const { archive, summary } = buildDawproject(project.read(revision), {
    ...opts, revision, title: opts.title ?? project.dir.split(/[\/]/).pop(),
    comment: [opts.comment, ...notices].filter(Boolean).join("; ") || undefined,
  })
  return { revision, archive, summary, verification: verifyDawproject(archive) }
}
