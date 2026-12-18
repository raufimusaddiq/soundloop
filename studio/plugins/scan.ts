// studio/plugins/scan.ts — inventory scan over CLAP directories (worker per
// binary with timeout), VST3 bundles probed through the sibling vst3-host with
// the same protocol, and an LV2 discovery-only adapter that never loads bundles. Writes inventory.json atomically.
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { MAX_OUT_BUSES, PluginError, type PluginExtensions, type PluginInfo, type PluginParamInfo, type PluginPorts } from "./protocol.ts"
import { defaultBuildDir, defaultHostPath, hostPathFor, vst3BundleBinary } from "./build.ts"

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
  format: "clap" | "vst3"
  binaryDigest?: string
  reason: string
}

export interface Inventory {
  version: 1
  trustedRoots?: string[]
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
  trustedRoots?: string[]       // canonical constraints for every discovered binary (default: search dirs)
}

/** Mirrors clap_host.rs check_layout: main + optional sidechain input, 1..8 output buses, mono/stereo each. */
export function unsupportedPortLayout(ports: PluginPorts | undefined): string | null {
  if (!ports) return "unsupported audio port layout: missing audio-ports metadata"
  const ins = ports.audioInputs ?? []
  const outs = ports.audioOutputs ?? []
  if (!Array.isArray(ins) || !Array.isArray(outs))
    return "unsupported audio port layout: malformed audio-ports metadata"
  if (ins.length > 2) return `unsupported audio port layout: ${ins.length} input ports (at most 2 supported)`
  if (outs.length > MAX_OUT_BUSES) return `unsupported audio port layout: ${outs.length} output ports (at most ${MAX_OUT_BUSES} supported)`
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

function splitEnvPaths(value: string | undefined): string[] {
  if (!value) return []
  return value.split(delimiter).map((d) => d.trim()).filter(Boolean)
}

export function defaultClapDirs(): string[] {
  let dirs: string[]
  if (process.platform === "win32") {
    const common = process.env.COMMONPROGRAMFILES || "C:\\Program Files\\Common Files"
    const localAppData = process.env.LOCALAPPDATA
    dirs = [
      join(common, "CLAP"),
      ...(localAppData ? [join(localAppData, "Programs", "Common", "CLAP")] : []),
      join(homedir(), ".clap"),
    ]
  } else if (process.platform === "darwin") {
    dirs = [
      join(homedir(), "Library", "Audio", "Plug-Ins", "CLAP"),
      "/Library/Audio/Plug-Ins/CLAP",
      join(homedir(), ".clap"),
    ]
  } else {
    dirs = [join(homedir(), ".clap"), "/usr/lib/clap", "/usr/local/lib/clap"]
  }
  dirs.push(...splitEnvPaths(process.env.CLAP_PATH))
  return dirs
}
export function defaultVst3Dirs(): string[] {
  let dirs: string[]
  if (process.platform === "win32") {
    const common = process.env.COMMONPROGRAMFILES || "C:\\Program Files\\Common Files"
    const localAppData = process.env.LOCALAPPDATA
    dirs = [
      join(common, "VST3"),
      ...(localAppData ? [join(localAppData, "Programs", "Common", "VST3")] : []),
    ]
  } else if (process.platform === "darwin") {
    dirs = [
      join(homedir(), "Library", "Audio", "Plug-Ins", "VST3"),
      "/Library/Audio/Plug-Ins/VST3",
    ]
  } else {
    dirs = [join(homedir(), ".vst3"), "/usr/lib/vst3", "/usr/local/lib/vst3"]
  }
  dirs.push(...splitEnvPaths(process.env.VST3_PATH))
  return dirs
}
export function defaultLv2Dirs(): string[] {
  let dirs: string[]
  if (process.platform === "win32") {
    const common = process.env.COMMONPROGRAMFILES || "C:\\Program Files\\Common Files"
    const appData = process.env.APPDATA
    dirs = [
      ...(appData ? [join(appData, "LV2")] : []),
      join(common, "LV2"),
    ]
  } else if (process.platform === "darwin") {
    dirs = [
      join(homedir(), "Library", "Audio", "Plug-Ins", "LV2"),
      "/Library/Audio/Plug-Ins/LV2",
    ]
  } else {
    dirs = [join(homedir(), ".lv2"), "/usr/lib/lv2", "/usr/local/lib/lv2"]
  }
  dirs.push(...splitEnvPaths(process.env.LV2_PATH))
  return dirs
}

const hasDotDot = (p: string): boolean => p.split(/[\\/]+/).some((seg) => seg === "..")
const hasExt = (name: string, ext: string): boolean =>
  process.platform === "win32" ? name.toLowerCase().endsWith(ext.toLowerCase()) : name.endsWith(ext)

function withinRoot(canonicalPath: string, canonicalRoot: string): boolean {
  const p = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath
  const r = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot
  const rel = relative(r, p)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
}

function untrustedError(message: string): PluginError {
  return new PluginError("PLUGIN_UNTRUSTED", `untrusted plugin path: ${message}`)
}

/**
 * Canonicalize `binaryPath` and every trusted root with realpath and require
 * the binary to stay inside a trusted root. Rejects lexical `..` segments and
 * symlink escapes. Returns the canonical binary path; reason messages never
 * include filesystem paths.
 */
export function assertTrustedBinary(binaryPath: string, roots: string[]): string {
  if (typeof binaryPath !== "string" || binaryPath.length === 0) throw untrustedError("empty plugin binary path")
  if (binaryPath.includes("\0")) throw untrustedError("invalid plugin binary path")
  if (hasDotDot(binaryPath)) throw untrustedError("path contains '..'")
  if (!Array.isArray(roots) || roots.length === 0) throw untrustedError("no trusted plugin roots configured")
  const canonicalRoots: string[] = []
  for (const root of roots) {
    if (typeof root !== "string" || root.length === 0 || root.includes("\0") || hasDotDot(root)) continue
    try {
      const realRoot = realpathSync(root)
      if (statSync(realRoot).isDirectory()) canonicalRoots.push(realRoot)
    } catch { /* nonexistent/inaccessible root cannot trust anything */ }
  }
  if (canonicalRoots.length === 0) throw untrustedError("no valid trusted plugin roots")
  let real: string
  try { real = realpathSync(binaryPath) } catch { throw untrustedError("plugin binary not found or inaccessible") }
  if (!canonicalRoots.some((root) => withinRoot(real, root)))
    throw untrustedError("plugin binary escapes trusted plugin roots")
  return real
}

/** Canonicalize configured search/trusted directories, dropping invalid or missing ones. */
function canonicalRootsOf(dirs: string[]): string[] {
  const out: string[] = []
  for (const d of dirs) {
    if (typeof d !== "string" || !d || hasDotDot(d)) continue
    try {
      const real = realpathSync(d)
      if (statSync(real).isDirectory() && !out.includes(real)) out.push(real)
    } catch { /* ignore missing default dirs */ }
  }
  return out
}

/**
 * Recursively find CLAP binaries (files ending in .clap). Every candidate
 * directory and binary is canonicalized and must stay inside canonicalRoots;
 * escapes are recorded in `rejected` with a sanitized reason.
 */
function findClapFiles(
  dir: string,
  roots: string[],
  out: string[],
  seen: Set<string>,
  rejected: { path: string; reason: string }[],
  depth = 0,
): void {
  if (depth > 6) return
  let entries: string[]
  try { entries = readdirSync(dir).sort() } catch { return }
  for (const name of entries) {
    const p = join(dir, name)
    let lst
    try { lst = lstatSync(p) } catch { continue }
    if (lst.isSymbolicLink()) {
      let real: string
      try { real = realpathSync(p) } catch {
        if (hasExt(name, ".clap")) rejected.push({ path: p, reason: "plugin binary is a broken symlink" })
        continue
      }
      if (!roots.some((root) => withinRoot(real, root))) {
        if (hasExt(name, ".clap")) rejected.push({ path: p, reason: "plugin binary escapes trusted plugin roots" })
        continue
      }
      let st
      try { st = statSync(real) } catch { continue }
      if (st.isDirectory()) continue // never follow directory symlinks
      if (st.isFile() && hasExt(name, ".clap") && !seen.has(real)) {
        seen.add(real)
        out.push(real)
      }
      continue
    }
    if (lst.isDirectory()) {
      let realDir: string
      try { realDir = realpathSync(p) } catch { continue }
      if (!roots.some((root) => withinRoot(realDir, root))) continue
      findClapFiles(realDir, roots, out, seen, rejected, depth + 1)
    } else if (lst.isFile() && hasExt(name, ".clap")) {
      let canonical: string
      try {
        canonical = assertTrustedBinary(p, roots)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        rejected.push({
          path: p,
          reason: msg.replace(/^untrusted plugin path:\s*/, ""),
        })
        continue
      }
      if (!seen.has(canonical)) { seen.add(canonical); out.push(canonical) }
    }
  }
}

/** Find VST3 bundles (dirs/files ending .vst3) under a search dir. */
function findBundles(dir: string, ext: string, out: string[], seen: Set<string>, roots: string[] = [], depth = 0): void {
  if (depth > 5) return
  let entries: string[]
  try { entries = readdirSync(dir).sort() } catch { return }
  for (const name of entries) {
    const p = join(dir, name)
    let st
    try { st = lstatSync(p) } catch { continue }
    if (st.isSymbolicLink()) {
      let real: string
      try { real = realpathSync(p) } catch { continue }
      if (!roots.some((root) => withinRoot(real, root))) continue
      let rst
      try { rst = statSync(real) } catch { continue }
      if (hasExt(name, ext) && !seen.has(real)) { seen.add(real); out.push(real) }
      continue // never follow directory symlinks (mirror findClapFiles)
    }
    if (!st.isDirectory() && !st.isFile()) continue
    if (hasExt(name, ext)) {
      const abs = resolve(p)
      if (!seen.has(abs)) { seen.add(abs); out.push(abs) }
      continue
    }
    if (st.isDirectory()) {
      let realDir: string
      try { realDir = realpathSync(p) } catch { continue }
      if (!roots.some((root) => withinRoot(realDir, root))) continue
      findBundles(realDir, ext, out, seen, roots, depth + 1)
    }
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
        return dec.decode(line).replace(/\r$/, "")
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
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) throw new Error("EOF")
    const sink = this.proc.stdin as unknown as {
      write(b: Uint8Array): number | Promise<number>
      flush?(): number | void | Promise<number | void>
    }
    const w = sink.write(this.encoder.encode(JSON.stringify(obj) + "\n"))
    if (w && typeof (w as Promise<number>).then === "function") await w
    if (sink.flush) {
      const f = sink.flush()
      if (f && typeof (f as Promise<number | void>).then === "function") await f
    }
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
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      try { await this.send({ op: "quit" }, 300) } catch { /* ignore */ }
    }
    this.kill()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.proc.exited, new Promise((r) => { timer = setTimeout(r, 100) })])
    } catch { /* ignore */ } finally {
      if (timer) clearTimeout(timer)
    }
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

async function probeBinary(
  format: "clap" | "vst3",
  path: string,
  hostPath: string,
  timeoutMs: number,
  trustedRoots?: string[],
): Promise<{ entries: PluginInventoryEntry[]; blocklist: BlocklistEntry[] }> {
  if (trustedRoots) assertTrustedBinary(path, trustedRoots)
  const digest = sha256Hex(readFileSync(path))
  const entries: PluginInventoryEntry[] = []
  const blocklist: BlocklistEntry[] = []
  let probe = new HostProbe(hostPath)
  let plugins: ClapDescriptor[]
  try {
    const res = await probe.send({ op: "list", path }, timeoutMs)
    if (res.ok !== true) {
      blocklist.push({ path, format, binaryDigest: digest, reason: String(res.error ?? "load failed") })
      await probe.close()
      return { entries, blocklist }
    }
    plugins = Array.isArray(res.plugins) ? (res.plugins as ClapDescriptor[]) : []
  } catch (e) {
    blocklist.push({ path, format, binaryDigest: digest, reason: failureReason(e, probe.proc) })
    await probe.close()
    return { entries, blocklist }
  }
  await probe.close()
  if (!plugins.length) {
    blocklist.push({ path, format, binaryDigest: digest, reason: "no plugin descriptors in binary" })
    return { entries, blocklist }
  }
  for (const desc of plugins) {
    probe = new HostProbe(hostPath)
    try {
      const init = await probe.send({ op: "init", path, plugin: desc.id }, timeoutMs)
      if (init.ok !== true) {
        blocklist.push({ path, format, binaryDigest: digest, reason: String(init.error ?? "init failed") })
        await probe.close()
        continue
      }
      const pl = init.plugin as PluginInfo
      const ports = init.ports as PluginPorts | undefined
      const params = Array.isArray(init.params) ? (init.params as PluginParamInfo[]) : []
      const layoutReason = unsupportedPortLayout(ports)
      if (layoutReason) {
        entries.push({
          id: `${format}:${pl.id ?? desc.id}`,
          format,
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
            id: `${format}:${pl.id ?? desc.id}`,
            format,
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
          blocklist.push({ path, format, binaryDigest: digest, reason })
        }
        await probe.close()
        continue
      }
      await probe.send({ op: "deactivate" }, timeoutMs).catch(() => {})
      await probe.close()
      entries.push({
        id: `${format}:${pl.id ?? desc.id}`,
        format,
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
      blocklist.push({ path, format, binaryDigest: digest, reason: failureReason(e, probe.proc) })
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
    reason: "VST3 host not built: this build supports discovery only",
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
    reason: "LV2 host not built: this build supports discovery only",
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

  const allowedRoots = opts.trustedRoots !== undefined ? canonicalRootsOf(opts.trustedRoots) : canonicalRootsOf(clapDirs)
  const clapFiles: string[] = []
  const seen = new Set<string>()
  const rejected: { path: string; reason: string }[] = []
  for (const d of clapDirs) {
    if (hasDotDot(d)) {
      rejected.push({ path: resolve(d), reason: "path contains '..'" })
      continue
    }
    let realDir: string
    try { realDir = realpathSync(d) } catch { continue } // missing default/search dir
    if (!existsSync(realDir)) continue
    let isDir = false
    try { isDir = statSync(realDir).isDirectory() } catch { /* ignore */ }
    if (!isDir) continue
    // When explicit trustedRoots are supplied, only search inside them; otherwise
    // every canonical search directory is itself a trusted root.
    if (opts.trustedRoots !== undefined && !allowedRoots.some((root) => withinRoot(realDir, root))) {
      rejected.push({ path: resolve(d), reason: "plugin directory escapes trusted plugin roots" })
      continue
    }
    findClapFiles(realDir, allowedRoots, clapFiles, seen, rejected)
  }
  clapFiles.sort()

  const plugins = new Map<string, PluginInventoryEntry>()
  const blocklist: BlocklistEntry[] = rejected.map((r) => ({
    path: r.path, format: "clap" as const, reason: r.reason,
  }))
  for (const file of clapFiles) {
    const r = await probeBinary("clap", file, hostPath, timeoutMs, allowedRoots)
    for (const e of r.entries) plugins.set(e.id, e)
    blocklist.push(...r.blocklist)
  }

  const vst3Seen = new Set<string>()
  const vst3: string[] = []
  const vst3Roots = canonicalRootsOf(vst3Dirs)
  const bundleRoots = canonicalRootsOf([...vst3Dirs, ...lv2Dirs])
  for (const d of vst3Dirs) findBundles(d, ".vst3", vst3, vst3Seen, bundleRoots)
  const vst3Host = hostPathFor("vst3", hostPath)
  const vst3Trusted = new Set<string>()
  for (const b of vst3.sort()) {
    if (!existsSync(vst3Host)) {
      const e = unsupportedVst3(b)
      plugins.set(e.id, e)
      continue
    }
    let binary: string
    try {
      binary = assertTrustedBinary(vst3BundleBinary(b), vst3Roots)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      blocklist.push({ path: b, format: "vst3", reason: msg.replace(/^untrusted plugin path:\s*/, "") })
      continue
    }
    const root = vst3Roots.find((r) => withinRoot(binary, r))
    if (root) vst3Trusted.add(root)
    const r = await probeBinary("vst3", binary, vst3Host, timeoutMs, vst3Roots)
    for (const e of r.entries) plugins.set(e.id, e)
    blocklist.push(...r.blocklist)
  }

  const lv2Seen = new Set<string>()
  const lv2: string[] = []
  for (const d of lv2Dirs) findBundles(d, ".lv2", lv2, lv2Seen, bundleRoots)
  for (const b of lv2.sort()) {
    try {
      const manifest = lstatSync(join(b, "manifest.ttl"))
      if (!manifest.isFile() || manifest.size > 256 * 1024) continue
    } catch { continue }
    const e = unsupportedLv2(b)
    plugins.set(e.id, e)
  }

  const inventory: Inventory = {
    version: 1,
    trustedRoots: [...new Set([...allowedRoots, ...vst3Trusted])],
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
  for (const entry of parsed.plugins) {
    if (!entry || typeof entry !== "object" ||
      !["clap", "vst3", "lv2"].includes(entry.format) ||
      !["instrument", "effect", "unknown"].includes(entry.kind) ||
      !["ok", "unsupported"].includes(entry.status) ||
      [entry.id, entry.name, entry.vendor, entry.path].some(x => typeof x !== "string" || x.includes("\0")))
      throw Error("Invalid plugin inventory entry; scan plugins again")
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
