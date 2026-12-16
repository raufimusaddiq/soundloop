// studio/plugins/describe.ts — paged live parameter description for a plugin.
import { PluginError, PluginWorker, type PluginDeviceEntry } from "./client.ts"
import { readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"
import { resolveVerified } from "./resolve.ts"
import { dirname } from "node:path"
import { defaultHostPath, hostPathFor } from "./build.ts"
import type { PluginExtensions, PluginInfo, PluginParamInfo, PluginPorts, PluginPreset } from "./protocol.ts"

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

/** Resolve an entry (trusted containment + binary hash) and spawn its worker. */
function openPlugin(
  idOrEntry: string | PluginDeviceEntry,
  opts: DescribeOptions,
): { entry: PluginDeviceEntry; pluginId: string; verified: ReturnType<typeof resolveVerified>; worker: PluginWorker } {
  let inv: Inventory | undefined = opts.inventory
  let invEntry: PluginInventoryEntry | null = null
  if (typeof idOrEntry === "string") {
    const loaded = loadDescribeEntry(idOrEntry, opts)
    inv = loaded.inv
    invEntry = loaded.entry
  }
  const entry: PluginDeviceEntry = invEntry ?? (idOrEntry as PluginDeviceEntry)
  const id = entry.id
  const pluginId = /^(clap|vst3):/.test(id) ? id.slice(id.indexOf(":") + 1) : (entry.pluginId ?? id)
  const verified = resolveVerified(entry, {
    inventory: inv,
    pinnedDigest: opts.pinnedDigest,
    deviceId: opts.deviceId ?? id,
    trustedRoots: opts.trustedRoots,
  })
  const worker = new PluginWorker({
    hostPath: hostPathFor(verified.entry.format, opts.hostPath ?? defaultHostPath()),
    pluginId,
    timeoutMs: opts.timeoutMs ?? 2000,
    trustedRoots: opts.trustedRoots ?? [dirname(verified.path)],
  })
  return { entry, pluginId, verified, worker }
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
  const { entry, pluginId, verified, worker } = openPlugin(idOrEntry, opts)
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
      id: entry.id,
      name: entry.name ?? info.name,
      vendor: entry.vendor ?? info.vendor,
      version: entry.version ?? info.version,
      format: entry.format ?? "clap",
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

export interface PresetsResult {
  id: string
  name: string
  /** False when the binary exports no CLAP preset discovery factory. */
  supported: boolean
  presets: PluginPreset[]
}

/**
 * List the native CLAP presets of a plugin ("clap:<plugin id>" or an entry)
 * via CLAP preset discovery; `supported` is false with an empty list when the
 * binary exports no discovery factory.
 */
export function describePresets(idOrEntry: string | PluginDeviceEntry, opts: DescribeOptions = {}): PresetsResult {
  const { entry, pluginId, verified, worker } = openPlugin(idOrEntry, opts)
  try {
    worker.open(verified.path, pluginId)
    const res = worker.presets()
    return {
      id: entry.id,
      name: entry.name ?? "",
      supported: res.supported === true,
      presets: res.presets ?? [],
    }
  } finally {
    worker.dispose()
  }
}

/**
 * Load a discovered native preset (by loadKey from describePresets) into a
 * fresh instance of the plugin and report the resulting parameter values.
 */
export function loadPluginPreset(
  idOrEntry: string | PluginDeviceEntry,
  loadKey: string,
  opts: DescribeOptions = {},
): { id: string; loadKey: string; params: PluginParamInfo[] } {
  const { entry, pluginId, verified, worker } = openPlugin(idOrEntry, opts)
  try {
    worker.open(verified.path, pluginId)
    worker.loadPreset({ loadKey })
    const live = worker.params()
    return { id: entry.id, loadKey, params: live.params }
  } finally {
    worker.dispose()
  }
}
