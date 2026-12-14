// studio/plugins/describe.ts — paged live parameter description for a plugin.
import { PluginError, PluginWorker, type PluginDeviceEntry } from "./client.ts"
import { readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"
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

function findEntry(id: string, opts: DescribeOptions): PluginInventoryEntry {
  const inv = opts.inventory ?? (() => {
    try { return readInventory(opts.inventoryPath) } catch (e) {
      throw new PluginError("NOT_FOUND", `plugin not found: ${id} (${e instanceof Error ? e.message : String(e)})`, { plugin: id })
    }
  })()
  const found = inv.plugins.find((p) => p.id === id)
  if (!found) throw new PluginError("NOT_FOUND", `plugin not found in inventory: ${id}`, { plugin: id })
  return found
}

/**
 * Describe a plugin by inventory ID ("clap:<plugin id>") or an inventory entry.
 * Launches an isolated worker briefly to read live parameter metadata.
 */
export function describePlugin(idOrEntry: string | PluginDeviceEntry, opts: DescribeOptions = {}): DescribeResult {
  const offset = opts.offset ?? 0
  const limit = opts.limit ?? 50
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError(`offset must be a non-negative integer, got ${offset}`)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError(`limit must be 1..500, got ${limit}`)
  const invEntry = typeof idOrEntry === "string" ? findEntry(idOrEntry, opts) : null
  const entry: PluginDeviceEntry = invEntry ?? (idOrEntry as PluginDeviceEntry)
  const id = entry.id
  const pluginId = id.startsWith("clap:") ? id.slice(5) : (entry.pluginId ?? id)
  if (entry.status === "unsupported" || (entry.format !== undefined && entry.format !== "clap")) {
    throw new PluginError("UNSUPPORTED", `[plugin ${id}] ${entry.reason ?? `unsupported format ${entry.format ?? "unknown"}`}`, { plugin: id })
  }
  if (!entry.path) throw new PluginError("NOT_FOUND", `[plugin ${id}] plugin path missing`, { plugin: id })
  const worker = new PluginWorker({
    hostPath: opts.hostPath ?? defaultHostPath(),
    pluginId,
    timeoutMs: opts.timeoutMs ?? 2000,
  })
  try {
    const opened = worker.open(entry.path, pluginId)
    const act = worker.activate(opts.sampleRate ?? 48000, 256)
    const live = worker.params()
    worker.deactivate()
    const q = (opts.query ?? "").trim().toLowerCase()
    const all = live.params.filter((p) => {
      if (!q) return true
      return p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.module.toLowerCase().includes(q)
    })
    const page = all.slice(offset, offset + limit).map((p) => ({
      ...p,
      choices: p.choices ?? null,
    }))
    const info: PluginInfo = opened.plugin
    return {
      id,
      name: invEntry?.name ?? info.name,
      vendor: invEntry?.vendor ?? info.vendor,
      version: invEntry?.version ?? info.version,
      format: invEntry?.format ?? (entry.format ?? "clap"),
      kind: opened.kind,
      path: entry.path,
      headless: true,
      latency: act.latency,
      extensions: live.extensions ?? opened.extensions,
      ports: opened.ports,
      params: page,
      total: all.length,
      offset,
      limit,
    }
  } finally {
    worker.dispose()
  }
}
