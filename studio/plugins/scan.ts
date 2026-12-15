// studio/plugins/scan.ts — inventory scan over CLAP directories (worker per
// binary with timeout), plus VST3/LV2 format adapters that report UNSUPPORTED
// with the missing toolchain/library named. Writes inventory.json atomically.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, join, resolve } from "node:path"
import type { PluginExtensions, PluginInfo, PluginParamInfo, PluginPorts } from "./protocol.ts"
import { defaultBuildDir, defaultHostPath } from "./build.ts"

export interface PluginInventoryEntry {
  id: string                    // "clap:<plugin id>", "vst3:<name>", "lv2:<uri>"
  format: "clap" | "vst3" | "lv2"
  status: "ok" | "unsupported"
  name: string
  vendor: string
  version: string
  path: string
  kind: "instrument" | "effect" | "unknown"
  headless: boolean
  binaryDigest?: string         // sha256 hex of the binary (clap)
  ports?: PluginPorts
  params?: { count: number }
  latency?: number
  description?: string
  features?: string[]
  reason?: string               // unsupported / failure reason
}

export interface BlocklistEntry {
  path: string
  format: "clap"
  binaryDigest?: string
  reason: string
}

export interface Inventory {
  version: 1
  updatedAt: string
  plugins: PluginInventoryEntry[]
  blocklist: BlocklistEntry[]
}

export interface ScanOptions {
  hostPath?: string
  extraDirs?: string[]          // additional CLAP search directories
  clapDirs?: string[]           // override default CLAP search dirs when provided
  vst3Dirs?: string[]           // override default VST3 dirs when provided
  lv2Dirs?: string[]            // override default LV2 dirs when provided
  includeDefaults?: boolean     // default true
  timeoutMs?: number            // per worker operation, default 2000
  inventoryPath?: string        // default .soundloop/plugins/inventory.json
  write?: boolean               // default true
}

/** Mirrors clap-host.c check_layout: at most one main in/out, mono/stereo. */
export function unsupportedPortLayout(ports: PluginPorts | undefined): string | null {
  if (!ports) return "unsupported audio port layout: missing audio-ports metadata"
  const ins = ports.audioInputs ?? []
  const outs = ports.audioOutputs ?? []
  if (!Array.isArray(ins) || !Array.isArray(outs))
    return "unsupported audio port layout: malformed audio-ports metadata"
  if (ins.length > 1) return `unsupported audio port layout: ${ins.length} input ports (at most 1 supported)`
  if (outs.length > 1) return `unsupported audio port layout: ${outs.length} output ports (at most 1 supported)`
  if (outs.length < 1) return "unsupported audio port layout: no audio output port"
  for (const [dir, list] of [["input", ins], ["output", outs]] as const) {
    for (const p of list) {
      const ch = p?.channels
      if (!Number.isInteger(ch) || ch < 1 || ch > 2)
        return `unsupported audio port layout: ${dir} port has ${String(ch)} channels (only mono/stereo supported)`
    }
  }
  return null
}

export function defaultInventoryPath(): string {
  return join(process.cwd(), ".soundloop", "plugins", "inventory.json")
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export function defaultClapDirs(): string[] {
  const dirs = [join(homedir(), ".clap"), "/usr/lib/clap", "/usr/local/lib/clap"]
  const env = process.env.CLAP_PATH
  if (env) for (const d of env.split(":")) if (d.trim()) dirs.push(d.trim())
  return dirs
}
export function defaultVst3Dirs(): string[] {
  return [join(homedir(), ".vst3"), "/usr/lib/vst3", "/usr/local/lib/vst3"]
}
export function defaultLv2Dirs(): string[] {
  const dirs = [join(homedir(), ".lv2"), "/usr/lib/lv2", "/usr/local/lib/lv2"]
  const env = process.env.LV2_PATH
  if (env) for (const d of env.split(":")) if (d.trim()) dirs.push(d.trim())
  return dirs
}

/** Recursively find CLAP binaries (files ending in .clap). */
function findClapFiles(dir: string, out: string[], seen: Set<string>, depth = 0): void {
  if (depth > 6) return
  let entries: string[]
  try { entries = readdirSync(dir).sort() } catch { return }
  for (const name of entries) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) {
      findClapFiles(p, out, seen, depth + 1)
    } else if (st.isFile() && name.endsWith(".clap")) {
      const abs = resolve(p)
      if (!seen.has(abs)) { seen.add(abs); out.push(abs) }
    }
  }
}

/** Find VST3 bundles (dirs/files ending .vst3) under a search dir. */
function findBundles(dir: string, ext: string, out: string[], seen: Set<string>, depth = 0): void {
  if (depth > 5) return
  let entries: string[]
  try { entries = readdirSync(dir).sort() } catch { return }
  for (const name of entries) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (name.endsWith(ext)) {
      const abs = resolve(p)
      if (!seen.has(abs)) { seen.add(abs); out.push(abs) }
      if (st.isDirectory()) continue // don't descend into a bundle
      continue
    }
    if (st.isDirectory()) findBundles(p, ext, out, seen, depth + 1)
  }
}

/** Minimal line reader over a stream with a per-read timeout. */
class AsyncLines {
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private chunks: Uint8Array[] = []
  private len = 0
  constructor(stream: ReadableStream<Uint8Array>) { this.reader = stream.getReader() }
  private async fill(): Promise<void> {
    const r = await this.reader.read()
    if (r.done || !r.value) throw new Error("EOF")
    this.chunks.push(r.value)
    this.len += r.value.length
  }
  private take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let off = 0
    while (off < n) {
      const c = this.chunks[0]
      const need = n - off
      if (c.length <= need) { out.set(c, off); off += c.length; this.chunks.shift() }
      else { out.set(c.subarray(0, need), off); this.chunks[0] = c.subarray(need); off += need }
    }
    this.len -= n
    return out
  }
  async readLine(limit = 1024 * 1024): Promise<string> {
    const dec = new TextDecoder()
    for (;;) {
      let base = 0, idx = -1
      for (const c of this.chunks) {
        const i = c.indexOf(10)
        if (i >= 0) { idx = base + i; break }
        base += c.length
      }
      if (idx >= 0) {
        const line = this.take(idx)
        this.take(1)
        return dec.decode(line)
      }
      if (this.len > limit) throw new Error("line too long")
      await this.fill()
    }
  }
}

class HostProbe {
  proc: ReturnType<typeof Bun.spawn>
  lines: AsyncLines
  private encoder = new TextEncoder()
  constructor(hostPath: string) {
    this.proc = Bun.spawn([hostPath], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    this.lines = new AsyncLines(this.proc.stdout as ReadableStream<Uint8Array>)
  }
  async send(obj: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const sink = this.proc.stdin as unknown as { write(b: Uint8Array): number; flush?(): number | void }
    sink.write(this.encoder.encode(JSON.stringify(obj) + "\n"))
    if (sink.flush) sink.flush()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { this.proc.kill("SIGKILL") } catch { /* ignore */ }
        reject(new Error(`__TIMEOUT__`))
      }, timeoutMs)
    })
    try {
      const line = await Promise.race([this.lines.readLine(), timeout])
      const parsed = JSON.parse(line) as Record<string, unknown>
      return parsed
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  kill(): void { try { this.proc.kill("SIGKILL") } catch { /* ignore */ } }
  async close(): Promise<void> {
    try { await this.send({ op: "quit" }, 300) } catch { /* ignore */ }
    this.kill()
    try { await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 100))]) } catch { /* ignore */ }
  }
}

function failureReason(err: unknown, proc: { exitCode?: number | null; signalCode?: string | number | null }): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg === "__TIMEOUT__") return "scan timed out"
  const exit = proc.exitCode
  const sig = proc.signalCode
  if (sig) return `scan crashed (signal ${String(sig)})`
  if (exit !== undefined && exit !== null) return `scan crashed (exit ${exit})`
  return `scan crashed (${msg})`
}

interface ClapDescriptor { id: string; name: string; vendor: string; version: string; description?: string; features?: string[] }

async function probeClap(
  path: string,
  hostPath: string,
  timeoutMs: number,
): Promise<{ entries: PluginInventoryEntry[]; blocklist: BlocklistEntry[] }> {
  const digest = sha256Hex(readFileSync(path))
  const entries: PluginInventoryEntry[] = []
  const blocklist: BlocklistEntry[] = []
  let probe = new HostProbe(hostPath)
  let plugins: ClapDescriptor[]
  try {
    const res = await probe.send({ op: "list", path }, timeoutMs)
    if (res.ok !== true) {
      blocklist.push({ path, format: "clap", binaryDigest: digest, reason: String(res.error ?? "load failed") })
      await probe.close()
      return { entries, blocklist }
    }
    plugins = Array.isArray(res.plugins) ? (res.plugins as ClapDescriptor[]) : []
  } catch (e) {
    blocklist.push({ path, format: "clap", binaryDigest: digest, reason: failureReason(e, probe.proc) })
    await probe.close()
    return { entries, blocklist }
  }
  await probe.close()
  if (!plugins.length) {
    blocklist.push({ path, format: "clap", binaryDigest: digest, reason: "no plugin descriptors in binary" })
    return { entries, blocklist }
  }
  for (const desc of plugins) {
    probe = new HostProbe(hostPath)
    try {
      const init = await probe.send({ op: "init", path, plugin: desc.id }, timeoutMs)
      if (init.ok !== true) {
        blocklist.push({ path, format: "clap", binaryDigest: digest, reason: String(init.error ?? "init failed") })
        await probe.close()
        continue
      }
      const pl = init.plugin as PluginInfo
      const ports = init.ports as PluginPorts | undefined
      const params = Array.isArray(init.params) ? (init.params as PluginParamInfo[]) : []
      const layoutReason = unsupportedPortLayout(ports)
      if (layoutReason) {
        entries.push({
          id: `clap:${pl.id ?? desc.id}`,
          format: "clap",
          status: "unsupported",
          name: pl.name ?? desc.name ?? desc.id,
          vendor: pl.vendor ?? desc.vendor ?? "",
          version: pl.version ?? desc.version ?? "",
          path,
          kind: init.kind === "instrument" ? "instrument" : init.kind === "effect" ? "effect" : "unknown",
          headless: true,
          binaryDigest: digest,
          ports,
          params: { count: params.length },
          latency: 0,
          description: pl.description ?? desc.description,
          features: Array.isArray(pl.features) ? pl.features : desc.features,
          reason: layoutReason,
        })
        await probe.close()
        continue
      }
      const act = await probe.send({ op: "activate", sampleRate: 48000, maxFrames: 256 }, timeoutMs)
      if (act.ok !== true) {
        const reason = String(act.error ?? "activate failed")
        if (act.code === "UNSUPPORTED" || /unsupported audio port layout/.test(reason)) {
          entries.push({
            id: `clap:${pl.id ?? desc.id}`,
            format: "clap",
            status: "unsupported",
            name: pl.name ?? desc.name ?? desc.id,
            vendor: pl.vendor ?? desc.vendor ?? "",
            version: pl.version ?? desc.version ?? "",
            path,
            kind: init.kind === "instrument" ? "instrument" : init.kind === "effect" ? "effect" : "unknown",
            headless: true,
            binaryDigest: digest,
            ports,
            params: { count: params.length },
            latency: 0,
            description: pl.description ?? desc.description,
            features: Array.isArray(pl.features) ? pl.features : desc.features,
            reason,
          })
        } else {
          blocklist.push({ path, format: "clap", binaryDigest: digest, reason })
        }
        await probe.close()
        continue
      }
      await probe.send({ op: "deactivate" }, timeoutMs).catch(() => {})
      await probe.close()
      entries.push({
        id: `clap:${pl.id ?? desc.id}`,
        format: "clap",
        status: "ok",
        name: pl.name ?? desc.name ?? desc.id,
        vendor: pl.vendor ?? desc.vendor ?? "",
        version: pl.version ?? desc.version ?? "",
        path,
        kind: init.kind === "instrument" ? "instrument" : init.kind === "effect" ? "effect" : "unknown",
        headless: true,
        binaryDigest: digest,
        ports,
        params: { count: params.length },
        latency: typeof act.latency === "number" ? act.latency : 0,
        description: pl.description ?? desc.description,
        features: Array.isArray(pl.features) ? pl.features : desc.features,
      })
    } catch (e) {
      blocklist.push({ path, format: "clap", binaryDigest: digest, reason: failureReason(e, probe.proc) })
      await probe.close()
    }
  }
  return { entries, blocklist }
}

/** Parse the first lv2:Plugin subject URI out of a manifest.ttl, if present. */
function lv2UriFromManifest(bundlePath: string): string | null {
  try {
    const text = readFileSync(join(bundlePath, "manifest.ttl"), "utf8").slice(0, 256 * 1024)
    const m = /<([^>\s]+)>\s*(?:\n[^;]*?\n)?\s*a\s+lv2:Plugin\b/.exec(text)
    if (m) return m[1]
    const m2 = /<([^>\s]+)>[\s\S]{0,200}?a\s+lv2:Plugin\b/.exec(text)
    return m2 ? m2[1] : null
  } catch { return null }
}

function unsupportedVst3(bundle: string): PluginInventoryEntry {
  const base = basename(bundle).replace(/\.vst3$/i, "")
  return {
    id: `vst3:${base}`,
    format: "vst3",
    status: "unsupported",
    name: base,
    vendor: "",
    version: "",
    path: bundle,
    kind: "unknown",
    headless: false,
    reason: "VST3 (C++) host not compiled: missing C++ toolchain (g++/cmake) and VST3 SDK on this machine",
  }
}

function unsupportedLv2(bundle: string): PluginInventoryEntry {
  const base = basename(bundle).replace(/\.lv2$/i, "")
  const uri = lv2UriFromManifest(bundle)
  const name = uri ? (uri.split("#").pop() || uri.split("/").pop() || base) : base
  return {
    id: `lv2:${uri ?? base}`,
    format: "lv2",
    status: "unsupported",
    name,
    vendor: "",
    version: "",
    path: bundle,
    kind: "unknown",
    headless: false,
    reason: "LV2 host not built: missing lilv library (lilv/lilv.h, -llilv) and LV2 headers on this machine",
  }
}

/** Run a scan with a worker per binary. Returns the inventory; writes it atomically when write !== false. */
export async function scanPlugins(opts: ScanOptions = {}): Promise<Inventory> {
  const hostPath = opts.hostPath ?? defaultHostPath()
  const timeoutMs = opts.timeoutMs ?? 2000
  if (!existsSync(hostPath)) {
    throw new Error(`plugin host not built: ${hostPath} (run buildPlugins() first)`)
  }
  const includeDefaults = opts.includeDefaults ?? true
  const clapDirs = [...(opts.clapDirs ?? (includeDefaults ? defaultClapDirs() : [])), ...(opts.extraDirs ?? [])]
  const vst3Dirs = opts.vst3Dirs ?? (includeDefaults ? defaultVst3Dirs() : [])
  const lv2Dirs = opts.lv2Dirs ?? (includeDefaults ? defaultLv2Dirs() : [])

  const clapFiles: string[] = []
  const seen = new Set<string>()
  for (const d of clapDirs) findClapFiles(d, clapFiles, seen)
  clapFiles.sort()

  const plugins = new Map<string, PluginInventoryEntry>()
  const blocklist: BlocklistEntry[] = []
  for (const file of clapFiles) {
    const r = await probeClap(file, hostPath, timeoutMs)
    for (const e of r.entries) plugins.set(e.id, e)
    blocklist.push(...r.blocklist)
  }

  const vst3Seen = new Set<string>()
  const vst3: string[] = []
  for (const d of vst3Dirs) findBundles(d, ".vst3", vst3, vst3Seen)
  for (const b of vst3.sort()) {
    const e = unsupportedVst3(b)
    plugins.set(e.id, e)
  }

  const lv2Seen = new Set<string>()
  const lv2: string[] = []
  for (const d of lv2Dirs) findBundles(d, ".lv2", lv2, lv2Seen)
  for (const b of lv2.sort()) {
    if (!existsSync(join(b, "manifest.ttl"))) continue
    const e = unsupportedLv2(b)
    plugins.set(e.id, e)
  }

  const inventory: Inventory = {
    version: 1,
    updatedAt: new Date().toISOString(),
    plugins: [...plugins.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    blocklist: blocklist.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  }
  if (opts.write !== false) writeInventoryAtomic(inventory, opts.inventoryPath ?? defaultInventoryPath())
  return inventory
}

export function writeInventoryAtomic(inventory: Inventory, path: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.inventory-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify(inventory, null, 2) + "\n")
    renameSync(tmp, path)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

export function readInventory(path = defaultInventoryPath()): Inventory {
  const raw = readFileSync(path, "utf8")
  const parsed = JSON.parse(raw) as Inventory
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.plugins)) {
    throw new Error(`invalid plugin inventory: ${path}`)
  }
  if (!Array.isArray(parsed.blocklist)) parsed.blocklist = []
  return parsed
}

/** Paged inventory query for plugins.list {query, format, kind, offset, limit}. */
export function listPlugins(
  inventory: Inventory,
  opts: { query?: string; format?: string; kind?: string; offset?: number; limit?: number } = {},
): { total: number; offset: number; limit: number; plugins: PluginInventoryEntry[] } {
  const q = (opts.query ?? "").trim().toLowerCase()
  const offset = opts.offset ?? 0
  const limit = opts.limit ?? 50
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError(`offset must be a non-negative integer, got ${offset}`)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError(`limit must be 1..500, got ${limit}`)
  const all = inventory.plugins.filter((p) => {
    if (opts.format && p.format !== opts.format) return false
    if (opts.kind && p.kind !== opts.kind) return false
    if (!q) return true
    return p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.vendor.toLowerCase().includes(q)
  })
  return { total: all.length, offset, limit, plugins: all.slice(offset, offset + limit) }
}

export { defaultBuildDir, defaultHostPath }
