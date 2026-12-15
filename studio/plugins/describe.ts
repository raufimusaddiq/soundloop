// studio/plugins/describe.ts — paged live parameter description for a plugin.
import { PluginError, PluginWorker, type PluginDeviceEntry } from "./client.ts"
import { readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"
import { resolveVerified } from "./resolve.ts"
import { dirname } from "node:path"
import { defaultHostPath } from "./build.ts"
import type { PluginExtensions, PluginInfo, PluginParamInfo, PluginPorts } from "./protocol.ts"

export interface DescribeOptions {
  query?: string                 // case-insensitive substring on name/module/id
  offset?: number                // default 0
  limit?: number                 // default 50
  hostPath?: string
  sampleRate?: number            // default 48000
  timeoutMs?: number
  inventory?: Inventory          // preloaded inventory (else read inventoryPath)
  inventoryPath?: string
  pinnedDigest?: string          // optional pinned binary sha256
  deviceId?: string              // context for PLUGIN_MISMATCH diagnostics
  trustedRoots?: string[]        // canonical plugin roots enforced before native open
}

export interface DescribeResult {
  id: string
  name: string
  vendor: string
  version: string
  format: string
  kind: "instrument" | "effect" | "unknown"
  path: string
  headless: boolean
  latency: number
  extensions: PluginExtensions
  ports: PluginPorts
  params: PluginParamInfo[]
  total: number
  offset: number
  limit: number
}

function loadDescribeEntry(id: string, opts: DescribeOptions): { inv: Inventory; entry: PluginInventoryEntry } {
  const inv = opts.inventory ?? (() => {
    try { return readInventory(opts.inventoryPath) } catch (e) {
      throw new PluginError("NOT_FOUND", `plugin not found: ${id} (${e instanceof Error ? e.message : String(e)})`, { plugin: id })
    }
  })()
  const found = inv.plugins.find((p) => p.id === id)
  if (!found) throw new PluginError("NOT_FOUND", `plugin not found in inventory: ${id}`, { plugin: id })
  return { inv, entry: found }
}

function normalizeParam(p: PluginParamInfo): PluginParamInfo {
  const readonly = p.readonly === true
  return {
    ...p,
    readonly,
    writable: !readonly,
    stepped: p.stepped === true,
    automatable: p.automatable === true,
    hidden: p.hidden === true,
    choices: p.choices ?? null,
  }
}

function describeInternal(
  idOrEntry: string | PluginDeviceEntry,
  opts: DescribeOptions,
  unpaged: boolean,
): DescribeResult {
  const offset = unpaged ? 0 : (opts.offset ?? 0)
  const limit = unpaged ? 0 : (opts.limit ?? 50)
  if (!unpaged) {
    if (!Number.isInteger(offset) || offset < 0) throw new RangeError(`offset must be a non-negative integer, got ${offset}`)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError(`limit must be 1..500, got ${limit}`)
  }
  let inv: Inventory | undefined = opts.inventory
  let invEntry: PluginInventoryEntry | null = null
  if (typeof idOrEntry === "string") {
    const loaded = loadDescribeEntry(idOrEntry, opts)
    inv = loaded.inv
    invEntry = loaded.entry
  }
  const entry: PluginDeviceEntry = invEntry ?? (idOrEntry as PluginDeviceEntry)
  const id = entry.id
  const pluginId = id.startsWith("clap:") ? id.slice(5) : (entry.pluginId ?? id)
  // Trusted containment + actual binary hash vs pin/inventory digest before any native open.
  const verified = resolveVerified(entry, {
    inventory: inv,
    pinnedDigest: opts.pinnedDigest,
    deviceId: opts.deviceId ?? id,
    trustedRoots: opts.trustedRoots,
  })
  const worker = new PluginWorker({
    hostPath: opts.hostPath ?? defaultHostPath(),
    pluginId,
    timeoutMs: opts.timeoutMs ?? 2000,
    trustedRoots: opts.trustedRoots ?? [dirname(verified.path)],
  })
  try {
    const opened = worker.open(verified.path, pluginId)
    const act = worker.activate(opts.sampleRate ?? 48000, 256)
    const live = worker.params()
    worker.deactivate()
    const q = (opts.query ?? "").trim().toLowerCase()
    const all = live.params
      .filter((p) => {
        if (unpaged || !q) return true
        return p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.module.toLowerCase().includes(q)
      })
      .map(normalizeParam)
    const page = unpaged ? all : all.slice(offset, offset + limit)
    const info: PluginInfo = opened.plugin
    return {
      id,
      name: invEntry?.name ?? info.name,
      vendor: invEntry?.vendor ?? info.vendor,
      version: invEntry?.version ?? info.version,
      format: invEntry?.format ?? (entry.format ?? "clap"),
      kind: opened.kind,
      path: verified.path,
      headless: true,
      latency: act.latency,
      extensions: live.extensions ?? opened.extensions,
      ports: opened.ports,
      params: page,
      total: all.length,
      offset: unpaged ? 0 : offset,
      limit: unpaged ? all.length : limit,
    }
  } finally {
    worker.dispose()
  }
}

/**
 * Describe a plugin by inventory ID ("clap:<plugin id>") or an inventory entry.
 * Launches an isolated worker briefly to read live parameter metadata.
 */
export function describePlugin(idOrEntry: string | PluginDeviceEntry, opts: DescribeOptions = {}): DescribeResult {
  return describeInternal(idOrEntry, opts, false)
}

/**
 * Internal unpaged metadata API: returns every parameter (no 50-item page cap)
 * with {id, name, min, max, default, stepped, readonly, writable, automatable}.
 */
export function describePluginAll(idOrEntry: string | PluginDeviceEntry, opts: DescribeOptions = {}): DescribeResult {
  return describeInternal(idOrEntry, opts, true)
}
