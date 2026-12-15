// studio/plugins/resolve.ts — host-side plugin inventory/runtime resolution.
// Keeps inventory paths native-side; devices see only plugin/param IDs.
// Every native open path must go through resolveVerified/openPinned: it
// constrains the binary to trusted roots and hashes the actual file bytes
// against both the pinned digest and the inventory digest before opening.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { createHash } from "node:crypto"
import { PluginError } from "./protocol.ts"
import { HOST_BINARY_NAME } from "./build.ts"
import { assertTrustedBinary, readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"

export interface PluginRuntimeOptions {
  inventory?: Inventory
  inventoryPath?: string
  hostPath?: string
  objectsDir?: string
  sampleRate?: number // used to convert plugin latency frames to ms for graph planning
  trustedRoots?: string[] // canonical plugin roots enforced at load time
}

export function emptyInventory(): Inventory {
  return { version: 1, updatedAt: new Date(0).toISOString(), plugins: [], blocklist: [] }
}

export function loadInventorySafe(path: string): Inventory {
  try { return readInventory(path) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyInventory()
    throw e
  }
}

export function inventoryForHome(root: string): { inventoryPath: string; buildDir: string; hostPath: string } {
  const buildDir = join(root, "plugins-build")
  return {
    inventoryPath: join(root, "plugins", "inventory.json"),
    buildDir,
    hostPath: join(buildDir, HOST_BINARY_NAME),
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/

// Actual-binary digest cache keyed by canonical path + (size, mtimeNs, inode);
// any change to that tuple forces a re-read and re-hash.
interface CachedDigest { key: string; digest: string }
const digestCache = new Map<string, CachedDigest>()

/** sha256 hex of the actual binary bytes, cached by (path, size, mtime, inode). */
export function hashBinaryFile(path: string): string {
  const real = realpathSync(path)
  const st = statSync(real, { bigint: true })
  const key = `${st.dev}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\0${st.ino}`
  const cached = digestCache.get(real)
  if (cached && cached.key === key) { digestCache.delete(real); digestCache.set(real, cached); return cached.digest }
  const digest = createHash("sha256").update(readFileSync(real)).digest("hex")
  digestCache.set(real, { key, digest })
  if (digestCache.size > 256) digestCache.delete(digestCache.keys().next().value!)
  return digest
}

function pluginIdOf(entry: { id: string; pluginId?: string }): string {
  const id = String(entry.id ?? "")
  const m = /^(clap|vst3):/.exec(id)
  if (m) return id.slice(m[0].length)
  return entry.pluginId ?? id
}

function fullPluginIdOf(entry: { id: string; pluginId?: string; format?: string }): string {
  if (typeof entry.id === "string" && entry.id.includes(":")) return entry.id
  const pid = pluginIdOf(entry)
  return entry.format && entry.format !== "clap" ? `${entry.format}:${pid}` : `clap:${pid}`
}

function mismatchError(deviceId: string, pluginId: string, expected: string, actual: string): PluginError {
  const tag = deviceId ? `[device ${deviceId}, plugin ${pluginId}]` : `[plugin ${pluginId}]`
  return new PluginError(
    "PLUGIN_MISMATCH",
    `${tag} plugin binary mismatch: expected ${expected}, actual ${actual}`,
    { device: deviceId, plugin: pluginId, expected, actual },
  )
}

export interface PluginDeviceRef {
  id: string
  plugin?: string
  binaryDigest?: string
}

export interface PluginEntryLike {
  id: string
  pluginId?: string
  status?: string
  format?: string
  path?: string
  reason?: string
  name?: string
  vendor?: string
  version?: string
  kind?: string
  headless?: boolean
  binaryDigest?: string
  ports?: PluginInventoryEntry["ports"]
  params?: PluginInventoryEntry["params"] | unknown
  latency?: number
  description?: string
  features?: string[]
}

export type PluginEntryInput = string | PluginEntryLike

export interface ResolveVerifiedOptions {
  inventory?: Inventory
  pinnedDigest?: string
  deviceId?: string
  trustedRoots?: string[]
}

export interface VerifiedPlugin {
  entry: PluginInventoryEntry
  id: string              // full plugin id ("clap:<plugin id>")
  pluginId: string        // format-local plugin id
  path: string            // canonical real path that was hashed
  binaryDigest: string    // sha256 hex of the actual binary bytes
  deviceId: string
}

/**
 * Resolve and verify a plugin entry for a native load.
 * - canonicalizes/contains the binary in trustedRoots (default: its directory)
 * - hashes the actual file bytes
 * - compares the hash with the pinned digest AND the inventory digest
 * Throws PLUGIN_MISMATCH with device/plugin/expected/actual on any mismatch.
 */
export function resolveVerified(
  ref: PluginEntryInput,
  opts: ResolveVerifiedOptions = {},
): VerifiedPlugin {
  const inv = opts.inventory
  let base: PluginEntryLike | undefined
  if (typeof ref === "string") {
    base = inv?.plugins.find((p) => p.id === ref) as PluginEntryLike | undefined
    if (!base) {
      throw new PluginError(
        "PLUGIN_MISSING",
        `[plugin ${ref}] plugin is not available in the inventory; scan or install it, or use frozen audio`,
        { device: opts.deviceId, plugin: ref },
      )
    }
  } else {
    base = inv?.plugins.find((p) => p.id === ref.id) ?? ref
    // Explicit fields on the passed entry win, inventory fills gaps (status/format/path/digest).
    if (inv) {
      const invEntry = inv.plugins.find((p) => p.id === ref.id)
      if (invEntry) base = { ...invEntry, ...ref }
    }
  }
  const entry = base as Partial<PluginInventoryEntry> & { id: string; pluginId?: string }
  const id = fullPluginIdOf(entry)
  const pluginId = pluginIdOf(entry)
  const deviceId = opts.deviceId ?? ""
  const errInfo = { device: deviceId || undefined, plugin: id }
  if (entry.status === "unsupported" || (entry.format !== undefined && entry.format !== "clap" && entry.format !== "vst3")) {
    throw new PluginError(
      "UNSUPPORTED",
      `${deviceId ? `[device ${deviceId}, plugin ${id}] ` : `[plugin ${id}] `}${entry.reason ?? `unsupported format ${entry.format ?? "unknown"}`}`,
      errInfo,
    )
  }
  if (!entry.path) {
    throw new PluginError(
      "NOT_FOUND",
      `${deviceId ? `[device ${deviceId}, plugin ${id}] ` : `[plugin ${id}] `}plugin path missing`,
      errInfo,
    )
  }
  const path = String(entry.path)
  if (!existsSync(path)) {
    throw new PluginError(
      "PLUGIN_MISSING",
      `${deviceId ? `[device ${deviceId}, plugin ${id}] ` : `[plugin ${id}] `}plugin binary is missing`,
      errInfo,
    )
  }
  let canonical: string
  try {
    canonical = assertTrustedBinary(path, opts.trustedRoots ?? inv?.trustedRoots ?? [dirname(path)])
  } catch (e) {
    if (e instanceof PluginError) {
      throw new PluginError(
        e.code,
        `${deviceId ? `[device ${deviceId}, plugin ${id}] ` : `[plugin ${id}] `}${e.message}`,
        errInfo,
      )
    }
    throw e
  }
  const actual = hashBinaryFile(canonical)
  const invEntry = inv?.plugins.find((p) => p.id === entry.id)
  const inventoryDigest = invEntry?.binaryDigest ?? (typeof ref === "object" ? ref.binaryDigest : entry.binaryDigest)
  if (inventoryDigest !== undefined) {
    if (typeof inventoryDigest !== "string" || !SHA256_RE.test(inventoryDigest) || actual !== inventoryDigest) {
      throw mismatchError(deviceId, id, String(inventoryDigest), actual)
    }
  }
  if (opts.pinnedDigest !== undefined) {
    if (!SHA256_RE.test(opts.pinnedDigest) || actual !== opts.pinnedDigest) {
      throw mismatchError(deviceId, id, opts.pinnedDigest, actual)
    }
  }
  const resolvedEntry = {
    ...(entry as unknown as PluginInventoryEntry),
    format: (entry.format ?? "clap") as PluginInventoryEntry["format"],
    status: (entry.status ?? "ok") as PluginInventoryEntry["status"],
    path: canonical,
    binaryDigest: actual,
  }
  return { entry: resolvedEntry, id, pluginId, path: canonical, binaryDigest: actual, deviceId }
}

/** Alias for the single verified native-open entry point. */
export function openPinned(ref: PluginEntryInput, opts: ResolveVerifiedOptions = {}): VerifiedPlugin {
  return resolveVerified(ref, opts)
}

/** Resolve and validate a plugin inventory entry metadata/pin; never substitutes
 *  another plugin. Actual binary bytes are verified by resolveVerified/openPinned
 *  before any native open. */
export function requirePluginEntry(
  deviceId: string,
  pluginId: string,
  inventory?: Inventory,
  pinnedDigest?: string,
): PluginInventoryEntry {
  const inv = inventory ?? emptyInventory()
  const entry = inv.plugins.find((p) => p.id === pluginId)
  if (!entry) {
    throw new PluginError(
      "PLUGIN_MISSING",
      `[device ${deviceId}, plugin ${pluginId}] plugin is not available in the inventory; scan or install it, or use frozen audio`,
      { device: deviceId, plugin: pluginId },
    )
  }
  if (entry.status !== "ok") {
    throw new PluginError(
      "PLUGIN_MISSING",
      `[device ${deviceId}, plugin ${pluginId}] plugin unavailable: ${entry.reason ?? "unsupported"}`,
      { device: deviceId, plugin: pluginId },
    )
  }
  if (pinnedDigest !== undefined) {
    const actual = entry.binaryDigest ?? null
    if (!SHA256_RE.test(pinnedDigest) || actual !== pinnedDigest) {
      throw mismatchError(deviceId, pluginId, pinnedDigest, String(actual ?? "unknown"))
    }
  }
  return entry
}

/** Resolve the inventory entry for a score device, honoring its pinned binary digest. */
export function requirePluginDevice(device: PluginDeviceRef, inventory?: Inventory): PluginInventoryEntry {
  return requirePluginEntry(device.id, device.plugin ?? "", inventory, device.binaryDigest)
}

/** Synchronous content-addressed state read for device construction in bounce. */
export function readStateObjectSync(objectsDir: string | undefined, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash))
    throw Object.assign(new Error(`invalid plugin state digest: ${hash}`), { code: "PLUGIN_STATE_MISSING" })
  if (!objectsDir)
    throw Object.assign(new Error(`plugin state ${hash} cannot be resolved without a project object store`), { code: "PLUGIN_STATE_MISSING" })
  const file = join(objectsDir, hash)
  if (!existsSync(file))
    throw Object.assign(new Error(`plugin state object ${hash} is missing`), { code: "PLUGIN_STATE_MISSING" })
  const raw = readFileSync(file)
  const actual = createHash("sha256").update(raw).digest("hex")
  if (actual !== hash)
    throw Object.assign(new Error(`plugin state object ${hash} is corrupted`), { code: "PLUGIN_STATE_MISSING" })
  return raw.toString("base64")
}
