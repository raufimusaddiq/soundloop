// studio/plugins/resolve.ts — host-side plugin inventory/runtime resolution.
// Keeps inventory paths native-side; devices see only plugin/param IDs.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { PluginError } from "./client.ts"
import { readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"

export interface PluginRuntimeOptions {
  inventory?: Inventory
  inventoryPath?: string
  hostPath?: string
  objectsDir?: string
  sampleRate?: number // used to convert plugin latency frames to ms for graph planning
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
    hostPath: join(buildDir, "clap-host"),
  }
}

/** Resolve and validate a plugin inventory entry; never substitutes another plugin.
 *  When the device pins `binaryDigest`, the inventory entry must match it. */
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
    if (!/^[0-9a-f]{64}$/.test(pinnedDigest) || actual !== pinnedDigest) {
      const err = new PluginError(
        "PLUGIN_MISMATCH",
        `[device ${deviceId}, plugin ${pluginId}] plugin binary mismatch: expected ${pinnedDigest}, actual ${actual ?? "unknown"}`,
        { device: deviceId, plugin: pluginId },
      ) as PluginError & { expected?: string; actual?: string | null }
      err.expected = pinnedDigest
      err.actual = actual
      throw err
    }
  }
  return entry
}

export interface PluginDeviceRef {
  id: string
  plugin?: string
  binaryDigest?: string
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
