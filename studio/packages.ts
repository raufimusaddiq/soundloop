// Host package manager (PLAN.md "Agent-managed packages (v1)"): registry search,
// verified install with atomic activation, offline cache, project lock entries.
// The registry is host-provided local JSON; nothing executes inside a package.
//
// Cache layout (everything under cacheDir):
//   .objects/<sha256-hex>/artifact  immutable content-addressed store, written once
//   <id>/<version>                  pointer (symlink, or directory junction on Windows) -> .objects/<hex>
//   .staging/                       unique temp entries for staging and pointer swaps
// Activation: digest-verify -> stage object in a unique dir -> atomic object
// rename -> pointer rename. Objects are never modified or deleted by activation, so
// any failure before the pointer rename leaves the previously activated version untouched.
//
// Pointer semantics, per platform (what the code actually guarantees):
//  * POSIX: one rename() atomically replaces the symlink. A reader sees the old or the
//    new pointer, never neither.
//  * Windows: rename() cannot replace a directory (MoveFileEx MOVEFILE_REPLACE_EXISTING
//    rejects directories, and a junction is one), so
//      - creating a pointer that does not exist yet is still one atomic rename;
//      - activating the digest a pointer already has is a no-op (no swap, no gap);
//      - re-pointing an existing pointer is two renames: the old junction is parked at
//        .staging/old-<unix-ms>-<uuid>, then the new one is moved in. Between them the
//        pointer does not exist. Readers in this class (read, installed, install's cache
//        probe) wait up to GAP_WAIT_MS while a parked pointer younger than STALE_SWAP_MS
//        exists; anyone holding a path from `Installed.dir` outside this class can still
//        get ENOENT in that gap and should re-resolve through read()/install().
//      - if the second rename fails the old pointer is renamed back and the swap is
//        retried (SWAP_ATTEMPTS, backoff), so concurrent installers converge on one
//        pointer. A crash inside the gap leaves no pointer and a parked one: nothing is
//        corrupted, and the next install() of that id@version rebuilds the pointer from
//        the stored object without downloading and sweeps parked pointers older than
//        STALE_SWAP_MS.
//  * Pointers are only ever removed with removeLink() (unlink, then non-recursive rmdir).
//    Never rm -r: objects are shared by every id@version with the same digest, and a
//    recursive remove that follows a junction would delete them.
//  * A real directory (or file) at <id>/<version> is never replaced, on any platform.
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { lstat, mkdir, mkdtemp, stat, readFile, readlink, readdir, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"

export interface PackageVersion {
  version: string
  integrity: string        // "sha256-<64 hex>"
  license: string          // SPDX id; code kinds permissive-code only, asset kinds also CC0/CC-BY/Unlicense
  kind?: PackageKind       // default "code"
  attribution?: string     // required for CC-BY-* asset packs ("Title by Author, license, URL")
  platform: string         // "linux" | "macos" | "windows" | "any"
  url: string              // https artifact URL
  summary?: string
}
export type PackageKind = "code" | "instrument-pack" | "ir-pack" | "sample-pack"
export interface Attribution { id: string; version: string; kind: PackageKind; license: string; attribution: string }
export type Registry = Record<string, PackageVersion[]>
export interface RegistryEntry { id: string; versions: PackageVersion[] }
export interface LockEntry { id: string; version: string; hash: string } // Score["packages"]
export interface Installed extends LockEntry {
  license: string
  kind: PackageKind
  attribution?: string
  platform: string
  dir: string
  fromCache: boolean
}

const ID = /^[a-z0-9][a-z0-9._-]*$/                 // no slashes, dots or escapes
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const INTEGRITY = /^sha256-[0-9a-f]{64}$/
// Code runs inside the host: permissive code licenses only. Audio assets are data, so
// public-domain and attribution licenses are allowed there (CC-BY needs recorded attribution).
const CODE_LICENSES = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"])
const ASSET_LICENSES = new Set([...CODE_LICENSES, "CC0-1.0", "CC-BY-4.0", "CC-BY-3.0", "Unlicense"])
const KINDS = new Set<PackageKind>(["code", "instrument-pack", "ir-pack", "sample-pack"])
const needsAttribution = (license: string): boolean => license.startsWith("CC-BY-")
const STAGING = ".staging"
const OBJECTS = ".objects"
const ARTIFACT = "artifact"
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024 // ponytail: fixed ceiling; promote to a registry field if hosts outgrow it
// Junction pointer swaps (see header). A live swap takes milliseconds, so readers give up
// waiting after GAP_WAIT_MS and a parked pointer older than STALE_SWAP_MS is a crash leftover.
const SWAP_PREFIX = "old-"
const SWAP_ATTEMPTS = 8
const GAP_WAIT_MS = 1000
const GAP_POLL_MS = 10
const STALE_SWAP_MS = 5000
// Errors a reader can see while a pointer is parked (ENOENT) or being renamed (Windows sharing violations).
const GAP_ERRORS = new Set(["ENOENT", "EPERM", "EACCES", "EBUSY"])
// A synchronous render must not park the event loop that completes its own
// install. During a local swap both the old and new objects are immutable.
const localSwaps = new Map<string, Set<readonly string[]>>()

export const defaultPlatform = (): string =>
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"

/** "symlink": relative symlink, replaced atomically. "junction": absolute directory junction (Windows without Administrator/Developer Mode), replaced in two renames. */
export type PointerStyle = "symlink" | "junction"

export interface PackagesOptions {
  cacheDir: string
  registry: Registry
  platform?: string        // defaults to host platform
  offline?: boolean        // cache-only: never fetch
  fetch?: (url: string) => Promise<Uint8Array> // injectable; default uses global fetch
  maxBytes?: number        // download cap for the default fetcher only (default 256 MiB)
  /** Pointer implementation; defaults to "junction" on Windows and "symlink" elsewhere. Forcing "junction" on another OS runs the Windows swap protocol over plain symlinks. */
  pointers?: PointerStyle
  /** Test seam: runs while the old pointer is parked and the new one is not yet in place. Throwing fails that swap attempt. */
  onRetargetGap?: () => void | Promise<void>
}

class NotAPointer extends Error {}
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = (ms: number): void => { Atomics.wait(sleepBuf, 0, 0, ms) }
const settle = async (p: Promise<unknown>): Promise<void> => { try { await p } catch { /* best effort */ } }
/** Unix-ms a parked pointer was created, or null when `name` is not one. */
const swapStamp = (name: string): number | null => {
  const m = /^old-(\d+)-/.exec(name)
  return m ? Number(m[1]) : null
}

/**
 * Remove a symlink or junction itself, never what it points at. Non-recursive by
 * construction (unlink, then rmdir on platforms that need it for directory links), and it
 * refuses anything that is not a link, so a pointer can never be used to delete the object
 * behind it. A missing path is not an error.
 */
export async function removeLink(path: string): Promise<void> {
  try { await readlink(path) } catch (e) {
    if (errCode(e) === "ENOENT") return
    throw e // EINVAL: a real file or directory; leave it alone
  }
  try { await unlink(path); return } catch (e) { if (errCode(e) === "ENOENT") return }
  try { await rmdir(path) } catch (e) { if (errCode(e) !== "ENOENT") throw e }
}

export class Packages {
  readonly #cache: string
  readonly #registry: Registry
  readonly #platform: string
  readonly #offline: boolean
  readonly #fetch: (url: string) => Promise<Uint8Array>
  readonly #max: number
  readonly #links: PointerStyle
  readonly #onGap: (() => void | Promise<void>) | undefined

  constructor(o: PackagesOptions) {
    if (!o.cacheDir) throw Error("cacheDir required")
    if (o.maxBytes !== undefined && !(o.maxBytes > 0)) throw Error("maxBytes must be positive")
    if (o.pointers !== undefined && o.pointers !== "symlink" && o.pointers !== "junction") throw Error(`unknown pointer style: ${String(o.pointers)}`)
    this.#cache = o.cacheDir
    this.#registry = o.registry ?? {}
    this.#platform = o.platform ?? defaultPlatform()
    this.#offline = o.offline ?? false
    this.#max = o.maxBytes ?? MAX_ARTIFACT_BYTES
    this.#links = o.pointers ?? (process.platform === "win32" ? "junction" : "symlink")
    this.#onGap = o.onRetargetGap
    this.#fetch = o.fetch ?? (async (url: string) => {
      const r = await globalThis.fetch(url, { redirect: "error" }) // a redirect means the URL moved; fail loudly
      if (!r.ok) throw Error(`fetch failed: ${r.status} ${url}`)
      const claimed = Number(r.headers.get("content-length"))
      if (Number.isFinite(claimed) && claimed > this.#max) throw Error(`artifact too large: ${url}`)
      if (!r.body) {
        const b = new Uint8Array(await r.arrayBuffer())
        if (b.byteLength > this.#max) throw Error(`artifact too large: ${url}`)
        return b
      }
      const chunks: Uint8Array[] = []
      let total = 0
      const reader = r.body.getReader()
      try {
        for (;;) {
          const res = await reader.read()
          if (res.done) break
          const value = res.value
          if (!value) continue
          total += value.byteLength
          if (total > this.#max) throw Error(`artifact too large: ${url}`)
          chunks.push(value)
        }
      } catch (e) {
        try { await reader.cancel() } catch { /* already closed */ }
        try { reader.releaseLock() } catch { /* ignore */ }
        throw e
      }
      const out = new Uint8Array(total)
      let off = 0
      for (const c of chunks) { out.set(c, off); off += c.byteLength }
      return out
    })
  }

  /** Case-insensitive match on id or any version summary; empty query lists all. Sorted by id. */
  search(query: string): RegistryEntry[] {
    const q = query.trim().toLowerCase()
    return Object.entries(this.#registry)
      .filter(([id, vs]) => !q || id.includes(q) || vs.some(v => (v.summary ?? "").toLowerCase().includes(q)))
      .map(([id, versions]) => ({ id, versions }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
  list(): RegistryEntry[] { return this.search("") }

  /**
   * True while a junction re-point is (recently) in flight: a parked pointer younger than
   * STALE_SWAP_MS exists. Never true for symlink pointers, which are replaced atomically.
   */
  #swapping(): boolean {
    if (this.#links !== "junction") return false
    try {
      const now = Date.now()
      return readdirSync(join(this.#cache, STAGING)).some(n => { const t = swapStamp(n); return t !== null && now - t <= STALE_SWAP_MS })
    } catch { return false }
  }

  /** Run a pointer read; a failure that looks like the re-point gap is retried until the swap ends or GAP_WAIT_MS passes. */
  async #pointerRead<T>(op: () => Promise<T>): Promise<T> {
    const until = Date.now() + GAP_WAIT_MS
    for (;;) {
      try { return await op() } catch (e) {
        if (!GAP_ERRORS.has(errCode(e) ?? "") || Date.now() >= until || !this.#swapping()) throw e
        await sleep(GAP_POLL_MS)
      }
    }
  }
  #pointerReadSync<T>(op: () => T): T {
    const until = Date.now() + GAP_WAIT_MS
    for (;;) {
      try { return op() } catch (e) {
        if (!GAP_ERRORS.has(errCode(e) ?? "") || Date.now() >= until || !this.#swapping()) throw e
        sleepSync(GAP_POLL_MS)
      }
    }
  }

  /** Packages present in the cache, as lock entries for Score.packages. */
  async installed(): Promise<LockEntry[]> {
    const out: LockEntry[] = []
    // A pointer parked mid-swap is absent from the directory listing, so let in-flight swaps finish first.
    for (const until = Date.now() + GAP_WAIT_MS; this.#swapping() && Date.now() < until;) await sleep(GAP_POLL_MS)
    let ids: string[]
    try { ids = await readdir(this.#cache) } catch { return out }
    for (const id of ids) {
      if (!ID.test(id)) continue
      let versions: string[]
      try { versions = await readdir(join(this.#cache, id)) } catch { continue }
      for (const version of versions) {
        if (!VERSION.test(version)) continue
        try {
          const ptr = join(this.#cache, id, version)
          const hex = await this.#pointerRead(async () => {
            const h = basename(await readlink(ptr))
            if (!INTEGRITY.test(`sha256-${h}`)) return null
            // Discovery checks the pointer without reading a whole sample bank.
            // ensure/read still verify pinned bytes before use.
            if (!(await stat(join(ptr, ARTIFACT))).isFile()) return null
            return h
          })
          if (hex !== null) out.push({ id, version, hash: `sha256-${hex}` })
        } catch { /* legacy dir, dangling pointer or partial: not installed */ }
      }
    }
    return out
  }

  /** Resolve a registry entry to a pinned, platform-compatible, checked version. */
  #resolve(id: string, version?: string): PackageVersion {
    if (!ID.test(id)) throw Error(`unsafe package ID: ${JSON.stringify(id)}`)
    const entry = Object.hasOwn(this.#registry, id) ? this.#registry[id]! : []
    const pool = entry.filter(v => v.platform === "any" || v.platform === this.#platform)
    if (!pool.length) throw Error(`no ${this.#platform} build for ${id}`)
    const v = version === undefined ? pool[pool.length - 1] : pool.find(x => x.version === version)
    if (!v) throw Error(`unknown version ${JSON.stringify(version)} for ${id}`)
    if (!VERSION.test(v.version)) throw Error(`unsafe version string: ${v.version}`)
    if (!INTEGRITY.test(v.integrity)) throw Error(`bad integrity for ${id}@${v.version}`)
    const kind = v.kind ?? "code"
    if (!KINDS.has(kind)) throw Error(`unknown package kind for ${id}: ${String(kind)}`)
    if (!(kind === "code" ? CODE_LICENSES : ASSET_LICENSES).has(v.license))
      throw Error(`${kind === "code" ? "non-permissive" : "unsupported asset"} license for ${id}: ${v.license}${kind === "code" ? " (code packages must be MIT/ISC/Apache-2.0/BSD)" : ""}`)
    if (needsAttribution(v.license) && (typeof v.attribution !== "string" || !v.attribution.trim() || v.attribution.length > 1000))
      throw Error(`${v.license} pack ${id} requires attribution metadata`)
    const url = new URL(v.url) // throws on garbage
    if (url.protocol !== "https:" || !url.hostname) throw Error(`non-https URL for ${id}`)
    return v
  }

  /** Cache hit iff the version pointer resolves to an object that re-hashes to the pinned integrity. */
  async #cached(dir: string, id: string, v: PackageVersion): Promise<Installed | null> {
    try {
      const bytes = await this.#pointerRead(async () => {
        const hex = basename(await readlink(dir))
        if (hex !== v.integrity.slice(7)) return null
        return readFile(join(dir, ARTIFACT))
      })
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== v.integrity.slice(7)) return null
      return this.#installed(id, v, dir, true)
    } catch { return null }
  }

  #installed(id: string, v: PackageVersion, dir: string, fromCache: boolean): Installed {
    return { id, version: v.version, hash: v.integrity, license: v.license, kind: v.kind ?? "code",
      ...(v.attribution !== undefined ? { attribution: v.attribution } : {}), platform: v.platform, dir, fromCache }
  }

  /** Attribution notices owed for locked packs (CC-BY-*), in lock order. Unresolvable entries are skipped; `ensure` reports those. */
  attributions(locks: readonly LockEntry[]): Attribution[] {
    const out: Attribution[] = []
    for (const k of locks) {
      try {
        const v = this.#resolve(k.id, k.version)
        if (needsAttribution(v.license)) out.push({ id: k.id, version: v.version, kind: v.kind ?? "code", license: v.license, attribution: v.attribution! })
      } catch { /* not in this registry */ }
    }
    return out
  }

  /**
   * Verified artifact bytes of a locked package: the cache object must re-hash to the lock's pinned digest.
   * Synchronous: with junction pointers it blocks (at most GAP_WAIT_MS) while a re-point is in flight.
   */
  read(lock: LockEntry): Uint8Array {
    if (!ID.test(lock.id) || !VERSION.test(lock.version) || !INTEGRITY.test(lock.hash)) throw Error(`bad package lock ${lock.id}@${lock.version}`)
    let bytes: Uint8Array
    const ptr = resolve(this.#cache, lock.id, lock.version)
    const hex = lock.hash.slice(7)
    const local = localSwaps.get(ptr)
    try {
      if (local && [...local].some(pair => pair.includes(hex)))
        bytes = readFileSync(join(this.#cache, OBJECTS, hex, ARTIFACT))
      else bytes = this.#pointerReadSync(() => readFileSync(join(ptr, ARTIFACT)))
    } catch { throw Error(`package not installed: ${lock.id}@${lock.version}`) }
    if (createHash("sha256").update(bytes).digest("hex") !== lock.hash.slice(7)) throw Error(`package ${lock.id}@${lock.version} does not match its pinned digest`)
    return bytes
  }

  /** True iff an immutable object exists whose artifact re-hashes to hex. */
  async #objectOk(dir: string, hex: string): Promise<boolean> {
    try {
      const bytes = await readFile(join(dir, ARTIFACT))
      return createHash("sha256").update(bytes).digest("hex") === hex
    } catch { return false }
  }

  /**
   * Write-once content store: stage in a unique dir, then one atomic rename.
   * ENOTEMPTY means a concurrent writer placed the same object (identical
   * bytes by construction), so drop our copy and reuse theirs.
   */
  async #store(hex: string, bytes: Uint8Array): Promise<void> {
    const dir = join(this.#cache, OBJECTS, hex)
    if (await this.#objectOk(dir, hex)) return
    await mkdir(join(this.#cache, OBJECTS), { recursive: true })
    await mkdir(join(this.#cache, STAGING), { recursive: true })
    const stage = await mkdtemp(join(this.#cache, STAGING, "pkg-"))
    try {
      await writeFile(join(stage, ARTIFACT), bytes)
      await rename(stage, dir)
    } catch (e) {
      await rm(stage, { recursive: true, force: true })
      if (!(await this.#objectOk(dir, hex))) throw e
    }
  }

  /**
   * Point <id>/<version> at the object `hex`. Never replaces an unrelated directory, never
   * removes an object, and never removes anything recursively (see the header for the
   * per-platform guarantees).
   */
  async #activate(id: string, v: PackageVersion, hex: string): Promise<void> {
    const ptr = join(this.#cache, id, v.version)
    await mkdir(join(this.#cache, id), { recursive: true })
    await mkdir(join(this.#cache, STAGING), { recursive: true })
    const tmp = join(this.#cache, STAGING, `lnk-${randomUUID()}`)
    const target = join(this.#cache, OBJECTS, hex)
    if (this.#links === "junction") {
      // Directory junctions work on Windows without Administrator/Developer Mode.
      await symlink(resolve(target), tmp, "junction")
      try { await this.#retarget(ptr, tmp, hex) } catch (e) {
        await settle(removeLink(tmp)) // the junction only; its target is the shared object
        throw e
      }
      return
    }
    await symlink(relative(dirname(ptr), target), tmp)
    try {
      await this.#pointerHex(ptr)
      await rename(tmp, ptr)
    } catch (e) {
      await settle(removeLink(tmp))
      throw e
    }
  }

  /** The object hex `ptr` points at, null if there is no pointer; throws for anything that is not a link. */
  async #pointerHex(ptr: string): Promise<string | null> {
    try { return basename(await readlink(ptr)) } catch (e) {
      if (errCode(e) === "ENOENT") return null
      if (errCode(e) === "EINVAL") {
        // A concurrent rename can invalidate readlink on macOS. Only a confirmed
        // non-link is permanent; let the swap loop retry a changed pointer.
        if (!(await lstat(ptr)).isSymbolicLink()) {
          throw new NotAPointer(`refusing to replace ${ptr}: not a package pointer`)
        }
        return basename(await readlink(ptr))
      }
      throw e
    }
  }

  /**
   * Windows pointer activation: see the header. `tmp` is a ready junction to the object. It
   * is consumed (moved to `ptr`) on success and left for the caller to remove otherwise.
   * Every iteration re-reads the pointer, so racing installers converge instead of failing.
   */
  async #retarget(ptr: string, tmp: string, hex: string): Promise<void> {
    const staging = join(this.#cache, STAGING)
    let last: unknown = Error(`could not activate ${ptr}`)
    for (let attempt = 0; attempt < SWAP_ATTEMPTS; attempt++) {
      if (attempt) await sleep(Math.min(5 * 2 ** attempt, 100) + Math.floor(Math.random() * 5))
      let cur: string | null
      try { cur = await this.#pointerHex(ptr) } catch (e) { if (e instanceof NotAPointer) throw e; last = e; continue }
      if (cur === hex) { await settle(removeLink(tmp)); return }
      if (cur === null) {
        try { await rename(tmp, ptr) } catch (e) { last = e; continue }
        await settle(this.#sweepStale())
        return
      }
      // A different pointer exists and cannot be replaced in one rename: park it, move the new one in.
      const parked = join(staging, `${SWAP_PREFIX}${Date.now()}-${randomUUID()}`)
      const key = resolve(ptr)
      const active = localSwaps.get(key) ?? new Set<readonly string[]>()
      const pair = [cur, hex]
      active.add(pair)
      localSwaps.set(key, active)
      try {
        try { await rename(ptr, parked) } catch (e) { last = e; continue }
        try {
          await this.#onGap?.()
          await rename(tmp, ptr)
        } catch (e) {
          last = e
          try { await rename(parked, ptr) } catch {
            if (await this.#pointerHex(ptr).catch(() => null)) await settle(removeLink(parked))
          }
          continue
        }
      } finally {
        active.delete(pair)
        if (!active.size) localSwaps.delete(key)
      }
      await settle(removeLink(parked))
      await settle(this.#sweepStale())
      return
    }
    // Out of attempts is still success if a concurrent installer activated the same digest.
    if ((await this.#pointerHex(ptr).catch(() => null)) !== hex) throw last
    await settle(removeLink(tmp)) // no-op once tmp was moved into place
    await settle(this.#sweepStale())
  }

  /** Remove parked pointers left behind by a crash inside a swap (links only; objects are untouched). */
  async #sweepStale(): Promise<void> {
    const staging = join(this.#cache, STAGING)
    const now = Date.now()
    for (const n of await readdir(staging)) {
      const t = swapStamp(n)
      if (t !== null && now - t > STALE_SWAP_MS) await settle(removeLink(join(staging, n)))
    }
  }

  /**
   * Install one package. Default version: latest registry entry for this platform.
   * Digest-verify -> immutable object store -> pointer activation. A cache hit
   * skips the network; an object already in the store skips the download too.
   * A failure before the pointer swap leaves the previous version untouched.
   */
  async install(id: string, version?: string): Promise<Installed> {
    const v = this.#resolve(id, version)
    const dir = join(this.#cache, id, v.version)
    const hit = await this.#cached(dir, id, v)
    if (hit) return hit
    const hex = v.integrity.slice(7)
    if (await this.#objectOk(join(this.#cache, OBJECTS, hex), hex)) {
      await this.#activate(id, v, hex) // same bytes already cached: activate without downloading
      return this.#installed(id, v, dir, true)
    }
    if (this.#offline) throw Error(`offline: not cached: ${id}@${v.version}`)
    const bytes = await this.#fetch(v.url)
    if (createHash("sha256").update(bytes).digest("hex") !== hex)
      throw Error(`digest mismatch for ${id}@${v.version}`)
    await this.#store(hex, bytes)
    await this.#activate(id, v, hex)
    return this.#installed(id, v, dir, false)
  }

  /**
   * Check wants (lock entries or bare ids) against cache + registry without
   * changing the project. The pinned hash is validated against the resolved
   * registry entry BEFORE any install, so a republished digest reports missing
   * without fetching or mutating the cache. An already-installed exact match
   * never re-fetches.
   */
  async ensure(wants: { id: string; version?: string; hash?: string }[]):
      Promise<{ ok: boolean; missing: { id: string; version?: string; hash?: string }[] }> {
    const missing: { id: string; version?: string; hash?: string }[] = []
    for (const w of wants) {
      try {
        const v = this.#resolve(w.id, w.version)
        if (w.hash !== undefined && v.integrity !== w.hash) { missing.push(w); continue }
        await this.install(w.id, w.version)
      } catch { missing.push(w) }
    }
    return { ok: missing.length === 0, missing }
  }
}
