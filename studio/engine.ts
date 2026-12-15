/** Linux UAPMD adapter (PLAN.md §runtime.4): tool detection, verified CLI invocations,
 * result classification and scan-cache parsing.
 *
 * Upstream evidence (atsushieno/uapmd @ main, read 2026-12-14):
 * - source/tools/uapmd-apply/main.cpp — cxxopts table + stderr/exit-code contract
 * - source/tools/uapmd-scan/main.cpp — only --help and --timeout exist
 * - source/tools/uapmd-app/main_common.cpp — --scan-only/--force-rescan/--full/--mcp-server
 * - source/uapmd-plugin-hosting/src/ipc/RemoteScanSessionManager.cpp — worker command + errors
 * - docs/uapmd-data/UAPMD_PROJECT_FILE.md — .uapmdz package layout
 * No audio here: processes are prepared and supervised, never rendered in-module.
 */

/** Plugin formats UAPMD hosts per platform (upstream README platform table). */
export const PLUGIN_FORMATS_LINUX = ["VST3", "LV2", "CLAP"] as const
export const PLUGIN_FORMATS_WINDOWS = ["VST3", "CLAP"] as const

export interface UapmdTools {
  /** Offline WAV renderer for *.uapmdz projects. */
  apply: string | null
  /** Standalone full plugin scan (≡ uapmd-app --scan-only --force-rescan --full --remote). */
  scan: string | null
  /** GUI host: MCP server, live sequencer, scan fallback. */
  app: string | null
}

/** Resolve the three uapmd binaries on PATH. Null when absent. */
export function detectTools(): UapmdTools {
  return { apply: Bun.which("uapmd-apply"), scan: Bun.which("uapmd-scan"), app: Bun.which("uapmd-app") }
}

const need = (exe: string | null, name: string): string => {
  if (exe === null) throw new Error(`${name} not found on PATH`)
  return exe
}

export interface ApplyOptions {
  project: string            // existing .uapmdz (or .uapmd) project file
  out?: string               // default: rendered.wav in the working directory
  sampleRate?: number        // default 48000
  bufferSize?: number        // default 1024
  durationSeconds?: number   // override; otherwise derived from project content bounds
}

const posInt = (name: string, v: number): void => {
  if (!Number.isInteger(v) || v <= 0) throw new RangeError(`${name} must be a positive integer, got ${v}`)
}

/** Verified `uapmd-apply` argv: project positional plus the five documented options. */
export function applyArgs(o: ApplyOptions): string[] {
  if (!o.project) throw new Error("project must be a non-empty path")
  const args = [o.project]
  if (o.out !== undefined) {
    if (!o.out) throw new Error("out must be a non-empty path")
    args.push("--out", o.out)
  }
  if (o.sampleRate !== undefined) { posInt("sample rate", o.sampleRate); args.push("--sample-rate", String(o.sampleRate)) }
  if (o.bufferSize !== undefined) { posInt("buffer size", o.bufferSize); args.push("--buffer-size", String(o.bufferSize)) }
  if (o.durationSeconds !== undefined) {
    if (!Number.isFinite(o.durationSeconds) || o.durationSeconds < 0)
      throw new RangeError(`duration must be finite seconds >= 0, got ${o.durationSeconds}`)
    args.push("--duration", String(o.durationSeconds))
  }
  return args
}

/** Verified `uapmd-scan` argv. Omitted timeout keeps the upstream default (120 s per bundle). */
export function scanArgs(timeoutSeconds?: number): string[] {
  if (timeoutSeconds === undefined) return []
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0)
    throw new RangeError(`timeout must be finite seconds >= 0, got ${timeoutSeconds}`)
  return ["--timeout", String(timeoutSeconds)]
}

export interface AppOptions {
  scanOnly?: boolean
  forceRescan?: boolean   // upstream also accepts --rescan
  full?: boolean          // requires scanOnly, like upstream
  mcpPort?: number        // --mcp-server [port]; upstream bare-flag default: 37373
}

/** Verified `uapmd-app` argv (scan fallback and MCP/live worker launch). */
export function appArgs(o: AppOptions = {}): string[] {
  const args: string[] = []
  if (o.full && !o.scanOnly) throw new Error("--full requires --scan-only")
  if (o.scanOnly) args.push("--scan-only")
  if (o.forceRescan) args.push("--force-rescan")
  if (o.full) args.push("--full")
  if (o.mcpPort !== undefined) {
    if (!Number.isInteger(o.mcpPort) || o.mcpPort < 0 || o.mcpPort > 65535)
      throw new RangeError(`mcp port must be 0..65535, got ${o.mcpPort}`)
    args.push("--mcp-server", String(o.mcpPort))
  }
  return args
}

/** Isolated scanner worker argv, mirroring RemoteScanSessionManager::buildCommandArgs:
 * the child matches on --scan-only + --ipc-client and serves the TCP scan protocol.
 * Upstream worker failures: launch failure, no connect, missing handshake, bad token,
 * unexpected disconnect (blocklists the bundle), per-bundle timeout kill. */
export function remoteScannerArgs(exe: string, port: number, token: string): string[] {
  if (!exe) throw new Error("executable must be a non-empty path")
  if (!token) throw new Error("token must be non-empty")
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new RangeError(`port must be 0..65535, got ${port}`)
  return [exe, "--scan-only", "--ipc-client", "--ipc-host", "127.0.0.1", "--ipc-port", String(port), "--ipc-token", token]
}

export const SCANNER_PROTOCOL_VERSION = 1
export const SCANNER_MESSAGES = ["hello", "startScan", "bundleStarted", "bundleFinished", "bundleTotals", "scanResult", "cancelScan"] as const

export interface CommandResult { exitCode: number; stdout: string; stderr: string }

export type ApplyError = "NOT_FOUND" | "LOAD_FAILED" | "NO_DURATION" | "CANCELED" | "RENDER_FAILED"

export interface ApplyOutcome {
  ok: boolean
  error?: ApplyError
  message: string          // final stderr line (uapmd-apply logs to stderr)
  output?: string          // absolute WAV path from the Done line
  seconds?: number         // rendered seconds from the Done line
}

const DONE = /Done\. Output written to: (.+?) \(([\d.]+) s\)/
const lastLine = (s: string): string => s.trim().split(/\r?\n/).pop()?.trim() ?? ""

/** Classify a uapmd-apply result from its exit code and stderr contract. */
export function classifyApply(r: CommandResult): ApplyOutcome {
  if (r.exitCode === 0) {
    const m = DONE.exec(r.stderr)
    return m ? { ok: true, message: lastLine(r.stderr), output: m[1], seconds: Number(m[2]) }
             : { ok: true, message: lastLine(r.stderr) }
  }
  const e = r.stderr
  if (e.includes("Project file not found:")) return { ok: false, error: "NOT_FOUND", message: lastLine(e) }
  if (e.includes("Failed to load project:")) return { ok: false, error: "LOAD_FAILED", message: lastLine(e) }
  if (e.includes("Cannot determine project duration")) return { ok: false, error: "NO_DURATION", message: lastLine(e) }
  if (e.includes("Render canceled.")) return { ok: false, error: "CANCELED", message: lastLine(e) }
  return { ok: false, error: "RENDER_FAILED", message: lastLine(e) }
}

export type ScanError = "NO_TOOL" | "BAD_ARGS" | "SCAN_FAILED"

export interface ScanOutcome {
  ok: boolean
  error?: ScanError
  message: string
  report?: string          // stdout scan plan report on success
}

const BAD_SCAN_ARGS = /--timeout requires a value|Invalid timeout value|Unknown argument|Use --help/

/** Classify a scan result. uapmd-scan exits 0 on success, 1 on scan or verification failure. */
export function classifyScan(r: CommandResult): ScanOutcome {
  if (r.exitCode === 0) return { ok: true, message: lastLine(r.stderr), report: r.stdout }
  return { ok: false, error: BAD_SCAN_ARGS.test(r.stderr) ? "BAD_ARGS" : "SCAN_FAILED", message: lastLine(r.stderr) }
}

export interface CachePlugin { format: string; id: string; bundle?: string; name?: string; vendor?: string; url?: string }

/** Parse the scan cache JSON ((local app data)/remidy-tooling/plugin-list-cache.json;
 * remidy catalog format: { plugins: [{ format, id, bundle, name, vendor, url }] }). */
export function parsePluginCache(json: string): CachePlugin[] {
  const root: unknown = JSON.parse(json)
  const plugins = (root as { plugins?: unknown }).plugins
  if (!Array.isArray(plugins)) throw new TypeError("plugin cache has no plugins array")
  return plugins.map((p: unknown, i: number) => {
    const e = p as Record<string, unknown>
    const str = (k: string): string | undefined => (typeof e[k] === "string" ? (e[k] as string) : undefined)
    const format = str("format")
    const id = str("id")
    if (format === undefined || id === undefined) throw new TypeError(`plugin cache entry ${i} missing format or id`)
    return { format, id, bundle: str("bundle"), name: str("name"), vendor: str("vendor"), url: str("url") }
  })
}

/** Run one uapmd process to completion; stdout/stderr captured, exit code returned. */
export async function runTool(exe: string, args: string[]): Promise<CommandResult> {
  const p = Bun.spawn([exe, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 })
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { exitCode: await p.exited, stdout, stderr }
}

/** Render an existing .uapmdz to WAV via uapmd-apply. */
export async function applyProject(o: ApplyOptions, tools: UapmdTools = detectTools()): Promise<ApplyOutcome> {
  return classifyApply(await runTool(need(tools.apply, "uapmd-apply"), applyArgs(o)))
}

/** Full plugin rescan: uapmd-scan, falling back to uapmd-app --scan-only --force-rescan --full. */
export async function scanPlugins(timeoutSeconds?: number, tools: UapmdTools = detectTools()): Promise<ScanOutcome> {
  if (tools.scan) return classifyScan(await runTool(tools.scan, scanArgs(timeoutSeconds)))
  if (tools.app) return classifyScan(await runTool(tools.app, appArgs({ scanOnly: true, forceRescan: true, full: true })))
  return { ok: false, error: "NO_TOOL", message: "neither uapmd-scan nor uapmd-app is on PATH" }
}
