// Portable project store (PLAN §3): content-addressed objects, immutable
// revisions, atomic manifest under a single-writer lock, request idempotence.
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi"
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { isPatchRef, pinPatchRef } from "./dsp/device.ts"
import { validateMix } from "./mixer.ts"
import { tempoSegments, validateScore } from "./score.ts"
import { recoverable } from "./errors.ts"
import type { Device, Pattern, Score, Track } from "./types.ts"

type Named = { id: string }

export type Entity =
  | ({ kind: "pattern" } & Pattern)
  | ({ kind: "track" } & Track)
  | ({ kind: "device" } & Device)
  | ({ kind: "chain" } & NonNullable<Score["chains"]>[number])
  | ({ kind: "send" } & NonNullable<Score["sends"]>[number])
  | ({ kind: "return" } & NonNullable<Score["returns"]>[number])
  | ({ kind: "bus" } & NonNullable<Score["buses"]>[number])
  | ({ kind: "automation" } & NonNullable<Score["automation"]>[number])
  | ({ kind: "asset" } & NonNullable<Score["assets"]>[number])
  | ({ kind: "package" } & NonNullable<Score["packages"]>[number])
export type EntityKind = Entity["kind"]

export interface Removal {
  kind: EntityKind
  id: string
}
export type UnsetKey = "assets" | "devices" | "chains"
export interface EditInput extends Pick<Score, "tempoMap" | "meterMap" | "sections"> {
  base: string
  requestId: string
  replace?: Entity[]
  remove?: Removal[]
  bpm?: number
  unset?: UnsetKey[]
  /** Optional final row order per entity kind (must list exactly the current ids). */
  order?: Partial<Record<EntityKind, string[]>>
}

export interface Change {
  kind: string
  id: string
  path: string
  op: "add" | "remove" | "change"
  from?: unknown
  to?: unknown
}

export class ProjectError extends Error {
  constructor(readonly code: string, message: string, readonly head?: string) {
    super(message)
  }
}

export const FIELD: Record<EntityKind, keyof Score> = {
  pattern: "patterns", track: "tracks", device: "devices", chain: "chains",
  send: "sends", "return": "returns", bus: "buses", automation: "automation", asset: "assets", package: "packages",
}

// RFC 8785-shaped canonical JSON: sorted object keys, ES number serialization.
function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value).sort()) out[key] = sortDeep((value as Record<string, unknown>)[key])
    return out
  }
  return value
}
export const canonical = (value: unknown): string => JSON.stringify(sortDeep(value))
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")

// Durable CAS write: skip identical content, else fsync tmp, atomic rename,
// then fsync the containing directory on POSIX so the rename survives a crash.
function save(file: string, content: string): void {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
  try {
    const fd = openSync(tmp, "w")
    try {
      writeSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
  } catch (error) {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* already gone */ }
    throw error
  }
  // ponytail: Windows cannot fsync directories (EPERM); skip there, rename still atomic.
  if (process.platform !== "win32") {
    const dfd = openSync(dir, "r")
    try {
      fsyncSync(dfd)
    } finally {
      closeSync(dfd)
    }
  }
}

interface Manifest {
  format: 1
  head: string
  snapshots: Record<string, string>
  requests: Record<string, { hash: string; revision: string }>
}

// ponytail: rolling window of the most recent 1000 idempotence records keeps
// project.json bounded; older requestIds simply re-execute (idempotent by
// content hash + stale-revision guard). Raise only if retries older than
// 1000 edits must replay.
const MAX_REQUESTS = 1000
function pruneRequests(m: Manifest): void {
  const keys = Object.keys(m.requests)
  if (keys.length <= MAX_REQUESTS) return
  const keep = new Set(keys.slice(-MAX_REQUESTS))
  for (const k of keys) if (!keep.has(k)) delete m.requests[k]
}

function getRows(score: Score, kind: EntityKind): Named[] {
  return (score[FIELD[asKind(kind)]] as Named[] | undefined) ?? []
}
export function validate(score: Score): void {
  validateScore(score)
  for (const asset of score.assets ?? []) {
    if (typeof asset.hash !== "string" || !HEX64.test(asset.hash))
      throw Error("Invalid asset digest")
  }
  const errors = validateMix(score)
  if (errors.length) throw Object.assign(Error(errors.join("; ")), {
    code: "INVALID_MIX",
    details: { entities: errors.slice(0, 20), total: errors.length, truncated: errors.length > 20,
      suggestions: ["Fix every listed problem in one edit; the commit is all-or-nothing and the head did not move.",
        "Run device {type} for parameter ranges and graph for routing."] },
  })
}

const HEX64 = /^[0-9a-f]{64}$/
let lockSeq = 0

// Serialize lock-file mutations (acquire, stale reclaim, release) with an OS
// advisory lock: POSIX flock(2) on the project directory inode, or a Win32
// kernel named mutex on Windows. The OS releases it on crash, so concurrent
// stale-lock reclaimers can never unlink each other's lock.
const LOCK_EX = 2
const LOCK_UN = 8
type FlockFn = (fd: number, operation: number) => number
function loadFlock(): FlockFn | null {
  if (process.platform === "win32") return null
  try {
    const lib = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6"
    return dlopen(lib, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols.flock
  } catch {
    return null
  }
}
interface Win32MutexApi {
  CreateMutexW(attrs: Pointer | null, initialOwner: number, name: Pointer): Pointer | null
  WaitForSingleObject(handle: Pointer, ms: number): number
  ReleaseMutex(handle: Pointer): number
  CloseHandle(handle: Pointer): number
}
function loadWin32Mutex(): Win32MutexApi | null {
  if (process.platform !== "win32") return null
  try {
    return dlopen("kernel32.dll", {
      CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
      WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
      ReleaseMutex: { args: [FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    }).symbols as unknown as Win32MutexApi
  } catch {
    return null
  }
}
let flock: FlockFn | null = loadFlock()
let win32Mutex: Win32MutexApi | null = loadWin32Mutex()
let guardOverride: FlockFn | null | undefined = undefined
function hasOsGuard(): boolean {
  if (guardOverride !== undefined) return guardOverride !== null
  return process.platform === "win32" ? win32Mutex !== null : flock !== null
}
// Test seam for exercising the no-flock guard fallback.
export function setFlockGuardForTests(guard: FlockFn | null): void { guardOverride = guard; flock = guard }
export function resetFlockGuardForTests(): void { guardOverride = undefined; flock = loadFlock(); win32Mutex = loadWin32Mutex() }

// Trust-boundary validation. FIELD is a plain record, so prototype members
// ("constructor", "toString") must not pass for entity kinds.
function asKind(value: unknown): EntityKind {
  if (typeof value === "string" && Object.hasOwn(FIELD, value)) return value as EntityKind
  throw new ProjectError("BAD_KIND", `unknown entity kind: ${String(value)}`)
}
function asId(value: unknown, what: string): string {
  if (typeof value === "string" && value.trim()) return value
  throw new ProjectError("BAD_ID", `invalid ${what} id: ${String(value)}`)
}
function asName(value: string, what: string): string {
  if (typeof value === "string" && value.trim()) return value
  throw new ProjectError("BAD_NAME", `invalid ${what} name: ${String(value)}`)
}

function setRows(score: Score, kind: EntityKind, rows: Named[]): void {
  ;(score as unknown as Record<string, Named[]>)[FIELD[asKind(kind)]] = rows
}
function applyEntity(score: Score, e: Entity): Score {
  const { kind, ...entity } = e
  // Copy-on-write: getRows validates the kind; never mutate the array the
  // previous score shares, and clone the entity so callers cannot reach in.
  const rows = [...getRows(score, kind)]
  const id = asId(entity.id, kind)
  const copy = structuredClone(entity)
  const at = rows.findIndex((r) => r.id === id)
  if (at >= 0) rows[at] = copy
  else rows.push(copy)
  const draft: Score = { ...score }
  setRows(draft, kind, rows)
  return draft
}

/** Authoring may name a built-in patch (`patch: "x"`, `source: "patch:x"`, bare name); a committed device carries
 *  the exact source instead, so a revision keeps its sound when the built-in library changes. Entities written
 *  before this existed keep their reference (revisions are immutable) until an edit writes them again. */
function pinEntity(e: Entity): Entity {
  return e.kind === "device" ? pinPatchRef(e) : e
}
/** Device entities among `ids` that still reference a built-in patch, already pinned to the source they render now.
 *  Add them to an edit's `replace` when the edit freezes those devices into a track or brings them back live, so a
 *  frozen chain thaws to the sound that was baked. Devices that are exact or unresolvable are not returned. */
export function patchPins(score: Score, ids: Iterable<string>): Entity[] {
  const wanted = new Set(ids)
  const out: Entity[] = []
  for (const d of score.devices ?? []) {
    if (!wanted.has(d.id)) continue
    const pinned = pinPatchRef(d)
    if (pinned !== d) out.push({ kind: "device", ...pinned })
  }
  return out
}
/** Pin every device of a whole score (project creation). Untouched when nothing references a built-in. */
export function pinScore(score: Score): Score {
  if (!Array.isArray(score?.devices) || !score.devices.some((d) => isPatchRef(d))) return score
  return { ...score, devices: score.devices.map((d) => pinPatchRef(d)) }
}

const isNamed = (v: unknown): v is Named =>
  typeof v === "object" && v !== null && typeof (v as Named).id === "string"
const sub = (path: string, key: string): string => (path ? `${path}.${key}` : key)

function walk(out: Change[], kind: string, id: string, path: string, a: unknown, b: unknown): void {
  if (canonical(a) === canonical(b)) return
  const bothArrays = Array.isArray(a) && Array.isArray(b)
  if (bothArrays && a.every(isNamed) && b.every(isNamed)) {
    const ma = new Map((a as Named[]).map((x) => [x.id, x] as const))
    const mb = new Set((b as Named[]).map((x) => x.id))
    for (const x of b as Named[]) walk(out, kind, id, sub(path, x.id), ma.get(x.id), x)
    for (const x of a as Named[]) if (!mb.has(x.id)) walk(out, kind, id, sub(path, x.id), x, undefined)
    return
  }
  if (bothArrays) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) walk(out, kind, id, sub(path, String(i)), a[i], b[i])
    return
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      walk(out, kind, id, sub(path, k), (a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    return
  }
  out.push({ kind, id, path, op: "change", from: a, to: b })
}

export interface AssetInput {
  hash: string
  bytes: Uint8Array
}

export interface AssetPublishOptions {
  /** Test seam called after the temp asset is written and before publication. */
  onPublish?: (tmp: string, dest: string) => void
}

function sha256Bytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
}

// Content-addressed asset publication: hard-link from an exclusive temp file so
// an existing immutable asset is never overwritten and a concurrent publisher
// with the same bytes is recognized as sharing the file.
function publishAsset(dir: string, asset: AssetInput, onPublish?: (tmp: string, dest: string) => void): boolean {
  const { hash, bytes } = asset
  if (!HEX64.test(hash)) throw new ProjectError("BAD_ASSET", `invalid asset digest ${hash}`)
  if (sha256Bytes(bytes) !== hash) throw new ProjectError("BAD_ASSET", `asset ${hash} bytes do not match digest`)
  const file = join(dir, "assets", hash)
  if (existsSync(file)) {
    if (!readFileSync(file).equals(Buffer.from(bytes)))
      throw new ProjectError("CORRUPT", `asset ${hash} exists with different bytes`)
    return false
  }
  mkdirSync(join(dir, "assets"), { recursive: true })
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(tmp, bytes, { flag: "wx" })
    onPublish?.(tmp, file)
    try {
      linkSync(tmp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (!readFileSync(file).equals(Buffer.from(bytes)))
        throw new ProjectError("CORRUPT", `asset ${hash} exists with different bytes`)
      return false
    }
    return true
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* already gone */ }
  }
}

// Conservative: if any revision/object is unreadable, keep the bytes.
function assetReferencedByAnyRevision(dir: string, hash: string): boolean {
  try {
    const revisionDir = join(dir, "revisions")
    if (!existsSync(revisionDir)) return false
    for (const name of readdirSync(revisionDir)) {
      if (!name.endsWith(".json")) continue
      let rev: { score?: unknown }
      try { rev = JSON.parse(readFileSync(join(revisionDir, name), "utf8")) as { score?: unknown } }
      catch { return true }
      if (typeof rev?.score !== "string" || !HEX64.test(rev.score)) return true
      const objectFile = join(dir, "objects", rev.score)
      if (!existsSync(objectFile)) return true
      if (readFileSync(objectFile, "utf8").includes(hash)) return true
    }
    return false
  } catch {
    return true
  }
}

function cleanupPublishedAssets(dir: string, hashes: string[]): void {
  for (const hash of new Set(hashes)) {
    if (assetReferencedByAnyRevision(dir, hash)) continue
    try { unlinkSync(join(dir, "assets", hash)) } catch { /* already gone */ }
  }
}

/** Omitted timeline fields retain their old value. An empty map restores
 * the base BPM/meter without creating another session or resetting history. */
export function withTimeline(score: Score, { bpm, tempoMap, meterMap, sections }: EditInput): Score {
  const next = {
    ...score,
    ...(bpm !== undefined && { bpm }),
    ...(tempoMap !== undefined && { tempoMap }),
    ...(meterMap !== undefined && { meterMap }),
    ...(sections !== undefined && { sections }),
  }
  // A frozen note plays a fixed frame count and a tempo change can shorten
  // its tick gate. Never silently truncate the recording on the next bounce.
  if (bpm !== undefined || tempoMap !== undefined) {
    const frozen = score.tracks.filter(t => t.frozen)
    if (frozen.length) {
      validateScore(next)
      if (canonical(tempoSegments(next)) !== canonical(tempoSegments(score)))
        throw recoverable("FROZEN_TIMELINE", "Thaw frozen tracks before changing tempo.", {
          entities: frozen.map(t => ({ kind: "track", id: t.id })),
          suggestions: ["Run thaw for each listed track, edit the tempo and then freeze again."],
        })
    }
  }
  return next
}

function applyEdit(score: Score, input: EditInput): Score {
  const { replace, remove, unset, order } = input
  let next = score
  for (const rem of remove ?? []) {
    const kind = asKind(rem.kind)
    const id = asId(rem.id, kind)
    const rows = getRows(next, kind)
    const kept = rows.filter((r) => r.id !== id)
    if (kept.length === rows.length) throw new ProjectError("NO_ENTITY", `no ${kind} ${id}`)
    const draft: Score = { ...next }
    setRows(draft, kind, kept)
    next = draft
  }
  for (const e of replace ?? []) next = applyEntity(next, pinEntity(e))
  next = withTimeline(next, input)
  for (const key of unset ?? []) {
    const rows = next[key]
    if (Array.isArray(rows) && rows.length === 0) {
      const draft: Score = { ...next }
      delete draft[key]
      next = draft
    }
  }
  for (const [rawKind, ids] of Object.entries(order ?? {})) {
    const kind = asKind(rawKind)
    const rows = getRows(next, kind)
    if (!Array.isArray(ids) || ids.length !== rows.length)
      throw new ProjectError("BAD_ORDER", `order for ${kind} must list all ${rows.length} ids`)
    const byId = new Map(rows.map((r) => [r.id, r] as const))
    if (new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id)))
      throw new ProjectError("BAD_ORDER", `order for ${kind} must contain each current id once`)
    const draft: Score = { ...next }
    setRows(draft, kind, ids.map((id) => byId.get(id)!))
    next = draft
  }
  validate(next)
  return next
}

export class Project {
  private constructor(readonly dir: string) {}

  static create(dir: string, input: Score): Project {
    mkdirSync(dir, { recursive: true })
    if (existsSync(join(dir, "project.json")))
      throw new ProjectError("EXISTS", `project already exists at ${dir}`)
    const score = pinScore(input)
    validate(score)
    const project = new Project(dir)
    const unlock = project.lock()
    try {
      // Recheck under the lock: another writer may have created it since the
      // fast check above.
      if (existsSync(join(dir, "project.json")))
        throw new ProjectError("EXISTS", `project already exists at ${dir}`)
      const head = project.putScore(score, null)
      project.saveManifest({ format: 1, head, snapshots: {}, requests: {} })
    } finally {
      unlock()
    }
    return project
  }

  static open(dir: string): Project {
    const project = new Project(dir)
    project.manifest() // throws NO_PROJECT / FORMAT if not openable
    return project
  }

  head(): string {
    return this.manifest().head
  }

  snapshotRevision(name: string): string {
    const m = this.manifest()
    const revision = m.snapshots[asName(name, "snapshot")]
    if (typeof revision !== "string") throw new ProjectError("UNKNOWN_SNAPSHOT", `no snapshot ${name}`, m.head)
    return revision
  }

  read(revision = this.head()): Score {
    if (!HEX64.test(revision)) throw new ProjectError("BAD_REVISION", `revision ${revision} is not a digest`)
    const file = join(this.dir, "revisions", `${revision}.json`)
    if (!existsSync(file)) throw new ProjectError("UNKNOWN_REVISION", `no revision ${revision}`)
    const text = readFileSync(file, "utf8")
    if (sha256(text) !== revision)
      throw new ProjectError("CORRUPT", `revision ${revision} does not match its digest`)
    const rev = JSON.parse(text) as { parent: string | null; score: string }
    if (rev.parent !== null && !(typeof rev.parent === "string" && HEX64.test(rev.parent)))
      throw new ProjectError("CORRUPT", `revision ${revision} has a bad parent`)
    if (typeof rev.score !== "string" || !HEX64.test(rev.score))
      throw new ProjectError("CORRUPT", `revision ${revision} has a bad score digest`)
    const objFile = join(this.dir, "objects", rev.score)
    if (!existsSync(objFile)) throw new ProjectError("CORRUPT", `missing object ${rev.score}`)
    const objText = readFileSync(objFile, "utf8")
    if (sha256(objText) !== rev.score)
      throw new ProjectError("CORRUPT", `object ${rev.score} does not match its digest`)
    return JSON.parse(objText) as Score
  }

  edit(input: EditInput): string {
    return this.editWithAssets(input, [])
  }

  /** Edit plus content-addressed asset publication under one lock. A failed or
   *  stale edit publishes nothing; any newly published unreferenced asset is
   *  withdrawn without touching bytes reachable from any revision. */
  editWithAssets(input: EditInput, assets: AssetInput[], options: AssetPublishOptions = {}): string {
    const { base, requestId, replace, remove, bpm, tempoMap, meterMap, sections, unset, order } = input
    return this.commit(
      base, requestId, { base, replace, remove, bpm, tempoMap, meterMap, sections, unset, order },
      (score) => applyEdit(score, input), assets, options,
    )
  }

  snapshot(name: string): string {
    asName(name, "snapshot")
    const unlock = this.lock()
    try {
      const m = this.manifest()
      m.snapshots[name] = m.head
      this.saveManifest(m)
      return m.head
    } finally {
      unlock()
    }
  }

  restore(name: string, base: string, requestId: string): string {
    asName(name, "snapshot")
    return this.commit(base, requestId, { base, snapshot: name }, () => {
      const snap = this.manifest().snapshots[name]
      if (typeof snap !== "string") throw new ProjectError("UNKNOWN_SNAPSHOT", `no snapshot ${name}`)
      return this.read(snap)
    })
  }

  diff(a: string, b: string): Change[] {
    const A = this.read(a)
    const B = this.read(b)
    const out: Change[] = []
    if (A.bpm !== B.bpm) out.push({ kind: "score", id: "", path: "bpm", op: "change", from: A.bpm, to: B.bpm })
    for (const field of ["tempoMap", "meterMap", "sections"] as const)
      walk(out, "score", "", field, A[field], B[field])
    for (const kind of Object.keys(FIELD) as EntityKind[]) {
      const ma = new Map(getRows(A, kind).map((r) => [r.id, r] as const))
      const mb = new Map(getRows(B, kind).map((r) => [r.id, r] as const))
      for (const [id, ea] of ma) if (!mb.has(id)) out.push({ kind, id, path: "", op: "remove", from: ea })
      for (const [id, eb] of mb) {
        const ea = ma.get(id)
        if (!ea) out.push({ kind, id, path: "", op: "add", to: eb })
        else walk(out, kind, id, "", ea, eb)
      }
    }
    return out
  }

  // Write object then revision (content-addressed), then the manifest.
  private putScore(score: Score, parent: string | null): string {
    const canonicalScore = canonical(score)
    const objectHash = sha256(canonicalScore)
    save(join(this.dir, "objects", objectHash), canonicalScore)
    const revision = canonical({ parent, score: objectHash })
    const id = sha256(revision)
    save(join(this.dir, "revisions", `${id}.json`), revision)
    return id
  }

  private commit(
    base: string,
    requestId: string,
    payload: unknown,
    mutate: (score: Score) => Score,
    assets: AssetInput[] = [],
    options: AssetPublishOptions = {},
  ): string {
    if (!requestId.trim()) throw new ProjectError("BAD_REQUEST_ID", "requestId must be non-empty")
    const unlock = this.lock()
    const published: string[] = []
    let createdRevision: string | undefined
    let pendingRevision: string | undefined
    try {
      const m = this.manifest()
      const hash = sha256(canonical(payload))
      const seen = m.requests[requestId]
      if (seen) {
        if (seen.hash !== hash)
          throw new ProjectError("CONFLICT", `requestId ${requestId} was used with a different payload`, m.head)
        return seen.revision
      }
      if (base !== m.head) throw new ProjectError("STALE_REVISION", `base ${base} is not head ${m.head}`, m.head)
      const current = this.read(base)
      const next = mutate(current)
      // Re-importing missing bytes can relink existing metadata without
      // changing the canonical score or creating an extra revision.
      for (const asset of assets)
        if (publishAsset(this.dir, asset, options.onPublish)) published.push(asset.hash)
      if (canonical(next) === canonical(current)) {
        m.requests[requestId] = { hash, revision: base }
        pruneRequests(m)
        this.saveManifest(m)
        return base
      }
      const canonicalScore = canonical(next)
      const objectHash = sha256(canonicalScore)
      const objectFile = join(this.dir, "objects", objectHash)
      const revisionText = canonical({ parent: base, score: objectHash })
      const revision = sha256(revisionText)
      const revisionFile = join(this.dir, "revisions", `${revision}.json`)
      const revisionExisted = existsSync(revisionFile)
      save(objectFile, canonicalScore)
      save(revisionFile, revisionText)
      if (!revisionExisted) createdRevision = revisionFile
      pendingRevision = revision
      m.head = revision
      m.requests[requestId] = { hash, revision }
      pruneRequests(m)
      this.saveManifest(m)
      createdRevision = undefined
      pendingRevision = undefined
      return revision
    } catch (error) {
      // A manifest write may have landed before a later sync/report error: if
      // the new head is durable, keep its revision/object/asset reachable.
      let landed = false
      if (pendingRevision) {
        // If we cannot verify publication, never risk removing durable data.
        try { landed = this.manifest().head === pendingRevision } catch { throw error }
      }
      if (landed) return pendingRevision!
      if (createdRevision) try { unlinkSync(createdRevision) } catch { /* already gone */ }
      cleanupPublishedAssets(this.dir, published)
      throw error
    } finally {
      unlock()
    }
  }

  private manifest(): Manifest {
    const file = join(this.dir, "project.json")
    if (!existsSync(file)) throw new ProjectError("NO_PROJECT", `no project at ${this.dir}`)
    const m = JSON.parse(readFileSync(file, "utf8")) as Manifest
    if (m.format !== 1) throw new ProjectError("FORMAT", `unsupported format ${m.format}`)
    if (!HEX64.test(m.head)) throw new ProjectError("CORRUPT", `manifest head ${m.head} is not a digest`)
    // Null-prototype records: "constructor"/"__proto__" become ordinary keys
    // and lookups cannot see inherited members.
    const bare = <T>(rec: Record<string, T> | undefined): Record<string, T> =>
      Object.assign(Object.create(null) as Record<string, T>, rec ?? {})
    return { ...m, snapshots: bare(m.snapshots), requests: bare(m.requests) }
  }

  private saveManifest(m: Manifest): void {
    save(join(this.dir, "project.json"), JSON.stringify(m, null, 2))
  }

  private withGuard<T>(fn: () => T): T {
    if (process.platform === "win32") {
      if (guardOverride !== undefined) {
        if (guardOverride === null) return fn()
        for (let tries = 0; guardOverride(0, LOCK_EX) !== 0; tries++) {
          if (tries >= 100) throw lockError(this.dir, new Error("flock failed"))
        }
        try { return fn() } finally { try { guardOverride(0, LOCK_UN) } catch { /* ignore */ } }
      }
      if (win32Mutex === null) return fn()
      let keyPath: string
      try { keyPath = realpathSync(this.dir) } catch { keyPath = resolve(this.dir) }
      const mutexName = `Local\\soundloop-lock-${sha256(keyPath.toLowerCase())}\0`
      const nameBuf = Buffer.from(mutexName, "utf16le")
      const handle = win32Mutex.CreateMutexW(null, 0, ptr(nameBuf))
      if (!handle) throw lockError(this.dir, new Error("CreateMutexW failed"))
      const wait = win32Mutex.WaitForSingleObject(handle, 0xffffffff)
      // WAIT_OBJECT_0 (0) or WAIT_ABANDONED (0x80) both grant ownership.
      if (wait !== 0 && wait !== 0x80) {
        win32Mutex.CloseHandle(handle)
        throw lockError(this.dir, new Error(`WaitForSingleObject failed (${wait})`))
      }
      try {
        return fn()
      } finally {
        try { win32Mutex.ReleaseMutex(handle) } catch { /* ignore */ }
        try { win32Mutex.CloseHandle(handle) } catch { /* ignore */ }
      }
    }
    const activeFlock = guardOverride !== undefined ? guardOverride : flock
    let fd: number
    try { fd = openSync(this.dir, "r") } catch (error) { throw lockError(this.dir, error) }
    try {
      if (activeFlock !== null) {
        for (let tries = 0; activeFlock(fd, LOCK_EX) !== 0; tries++) {
          if (tries >= 100) throw lockError(this.dir, new Error("flock failed"))
        }
      }
      return fn()
    } finally {
      if (activeFlock !== null) try { activeFlock(fd, LOCK_UN) } catch { /* ignore */ }
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }

  // Never steal a live writer's lock just because the commit is slow.
  // Token is written to a temp file then hard-linked into place so `.lock`
  // never exists empty; an empty/unparseable lock older than 5 s is stale.
  // All `.lock` mutations happen under the OS directory guard.
  private lock(): () => void {
    const file = join(this.dir, ".lock")
    const token = `${process.pid}-${Date.now()}-${++lockSeq}`
    const tmp = join(this.dir, `.lock.${token}.tmp`)
    let fd: number
    try { fd = openSync(tmp, "wx") } catch (error) { throw lockError(this.dir, error) }
    try {
      try { writeSync(fd, token) } catch (error) { throw lockError(this.dir, error) } finally { closeSync(fd) }
      this.withGuard(() => {
        let reclaimed = false
        for (;;) {
          try {
            linkSync(tmp, file)
            break
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code !== "EEXIST") throw lockError(this.dir, error)
            if (!reclaimed && this.reclaimStale(file)) { reclaimed = true; continue }
            throw new ProjectError("LOCKED", `project ${this.dir} is locked`)
          }
        }
      })
    } finally {
      try { unlinkSync(tmp) } catch { /* temp already gone */ }
    }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        this.withGuard(() => {
          // Unlink only our own lock: a stale reclaimer may have replaced it.
          if (readFileSync(file, "utf8") === token) unlinkSync(file)
        })
      } catch {
        /* lock file already gone */
      }
    }
  }

  private reclaimStale(file: string): boolean {
    const held = statSync(file, { throwIfNoEntry: false })
    if (!held || Date.now() - held.mtimeMs <= 5_000) return false
    let owner: string
    try { owner = readFileSync(file, "utf8") } catch { return false }
    const pid = Number(owner.split("-")[0])
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return false } catch (error) { // live writer blocks
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false
      }
    }
    if (!hasOsGuard()) {
      throw new ProjectError(
        "STALE_LOCK_MANUAL",
        `project ${this.dir} has a stale lock ${file} and the OS flock guard is unavailable; ` +
        `automatic stale-lock reclamation is disabled. Verify no writer process is running, ` +
        `then remove the lock file manually: rm ${file}`,
      )
    }
    try {
      if (readFileSync(file, "utf8") !== owner) return false // replaced meanwhile
      unlinkSync(file)
      return true
    } catch { return false }
  }
}

export function lockError(dir: string, error: unknown): ProjectError {
  const err = error as NodeJS.ErrnoException
  const code = err?.code === "ENOSPC" || err?.code === "EDQUOT" ? "DISK_FULL" : "IO"
  return new ProjectError(code, `project ${dir}: ${err?.message ?? String(error)}`)
}
