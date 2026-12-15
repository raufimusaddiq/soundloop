// Host package manager (PLAN.md "Agent-managed packages (v1)"): registry search,
// verified install with atomic activation, offline cache, project lock entries.
// The registry is host-provided local JSON; nothing executes inside a package.
//
// Cache layout (everything under cacheDir):
//   .objects/<sha256-hex>/artifact  immutable content-addressed store, written once
//   <id>/<version>                  symlink pointer -> ../.objects/<hex>
//   .staging/                       unique temp dirs for staging and pointer swaps
// Activation: digest-verify -> stage object in a unique dir -> atomic object
// rename -> atomic pointer rename. Any failure before the pointer rename leaves
// the previously activated version untouched.
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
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

export const defaultPlatform = (): string =>
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"

export interface PackagesOptions {
  cacheDir: string
  registry: Registry
  platform?: string        // defaults to host platform
  offline?: boolean        // cache-only: never fetch
  fetch?: (url: string) => Promise<Uint8Array> // injectable; default uses global fetch
  maxBytes?: number        // download cap for the default fetcher only (default 256 MiB)
}

export class Packages {
  readonly #cache: string
  readonly #registry: Registry
  readonly #platform: string
  readonly #offline: boolean
  readonly #fetch: (url: string) => Promise<Uint8Array>
  readonly #max: number

  constructor(o: PackagesOptions) {
    if (!o.cacheDir) throw Error("cacheDir required")
    if (o.maxBytes !== undefined && !(o.maxBytes > 0)) throw Error("maxBytes must be positive")
    this.#cache = o.cacheDir
    this.#registry = o.registry ?? {}
    this.#platform = o.platform ?? defaultPlatform()
    this.#offline = o.offline ?? false
    this.#max = o.maxBytes ?? MAX_ARTIFACT_BYTES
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

  /** Packages present in the cache, as lock entries for Score.packages. */
  async installed(): Promise<LockEntry[]> {
    const out: LockEntry[] = []
    let ids: string[]
    try { ids = await readdir(this.#cache) } catch { return out }
    for (const id of ids) {
      if (id.startsWith(".")) continue
      let versions: string[]
      try { versions = await readdir(join(this.#cache, id)) } catch { continue }
      for (const version of versions) {
        try {
          const hex = basename(await readlink(join(this.#cache, id, version)))
          const hash = `sha256-${hex}`
          if (!INTEGRITY.test(hash)) continue
          await readFile(join(this.#cache, id, version, ARTIFACT)) // the pointer must resolve
          out.push({ id, version, hash })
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
      const hex = basename(await readlink(dir))
      if (hex !== v.integrity.slice(7)) return null
      const bytes = await readFile(join(dir, ARTIFACT))
      if (createHash("sha256").update(bytes).digest("hex") !== hex) return null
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

  /** Verified artifact bytes of a locked package: the cache object must re-hash to the lock's pinned digest. */
  read(lock: LockEntry): Uint8Array {
    if (!ID.test(lock.id) || !VERSION.test(lock.version) || !INTEGRITY.test(lock.hash)) throw Error(`bad package lock ${lock.id}@${lock.version}`)
    let bytes: Uint8Array
    try { bytes = readFileSync(join(this.#cache, lock.id, lock.version, ARTIFACT)) } catch { throw Error(`package not installed: ${lock.id}@${lock.version}`) }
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

  /** Never replace an unrelated directory or remove a concurrent writer's object. */
  async #activate(id: string, v: PackageVersion, hex: string): Promise<void> {
    const ptr = join(this.#cache, id, v.version)
    await mkdir(join(this.#cache, id), { recursive: true })
    await mkdir(join(this.#cache, STAGING), { recursive: true })
    const tmp = join(this.#cache, STAGING, `lnk-${randomUUID()}`)
    const target = join(this.#cache, OBJECTS, hex)
    if (process.platform === "win32") {
      // Directory junctions work on Windows without Administrator/Developer Mode.
      await symlink(resolve(target), tmp, "junction")
      let backup: string | null = null
      try {
        try {
          await lstat(ptr)
          backup = join(this.#cache, STAGING, `old-${randomUUID()}`)
          await rename(ptr, backup)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
        }
        await rename(tmp, ptr)
      } catch (e) {
        if (backup) {
          try { await rename(backup, ptr) } catch { /* best effort restore */ }
        }
        await rm(tmp, { recursive: true, force: true })
        throw e
      }
      if (backup) await rm(backup, { recursive: true, force: true })
      return
    }
    await symlink(relative(dirname(ptr), target), tmp)
    try {
      await rename(tmp, ptr)
    } catch (e) {
      await rm(tmp, { force: true })
      throw e
    }
  }

  /**
   * Install one package. Default version: latest registry entry for this platform.
   * Digest-verify -> immutable object store -> atomic pointer swap. A cache hit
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
