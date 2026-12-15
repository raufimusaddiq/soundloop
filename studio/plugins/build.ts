// studio/plugins/build.ts — compile the CLAP host worker and the test plugins
// with gcc (argv arrays, no shell). Output is cached under a build dir keyed by
// a digest of all C sources and vendored headers.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

export const PLUGIN_SOURCE_DIR = dirname(fileURLToPath(import.meta.url)) // studio/plugins
export const TEST_PLUGINS = ["testsynth", "testgain", "crash", "scancrash", "badlayout", "badinit", "badversion", "manyparams"] as const
export type TestPluginName = (typeof TEST_PLUGINS)[number]

export interface BuildResult {
  dir: string
  host: string
  plugins: Record<TestPluginName, string>
  skipped: boolean
  digest: string
}

export const hasGcc = (): boolean => Bun.which("gcc") !== null

export function defaultBuildDir(): string {
  return join(process.cwd(), ".soundloop", "plugins-build")
}

export function defaultHostPath(): string {
  return join(defaultBuildDir(), "clap-host")
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

function sourceDigest(sourceDir: string): string {
  const h = createHash("sha256")
  const files: string[] = [
    join(sourceDir, "host", "clap-host.c"),
    ...TEST_PLUGINS.map((n) => join(sourceDir, "test-plugins", `${n}.c`)),
  ]
  const vendor = join(sourceDir, "vendor", "clap")
  if (existsSync(vendor)) files.push(...walk(vendor))
  for (const f of files.sort()) {
    h.update(relative(sourceDir, f))
    h.update("\0")
    h.update(readFileSync(f))
    h.update("\0")
  }
  return h.digest("hex")
}

function gcc(args: string[], out: string, log: (line: string) => void): void {
  const tmp = `${out}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const res = Bun.spawnSync(["gcc", ...args, "-o", tmp], { stdout: "pipe", stderr: "pipe" })
  if (res.exitCode !== 0) {
    rmSync(tmp, { force: true })
    const err = new TextDecoder().decode(res.stderr).trim()
    throw new Error(`gcc failed for ${out}: ${err}`)
  }
  renameSync(tmp, out)
  if (res.stderr.length) log(new TextDecoder().decode(res.stderr).trim())
}

/**
 * Build host + test plugins into `cacheDir` (default `.soundloop/plugins-build`).
 * Skips compilation when the source digest and all outputs already match.
 */
export function buildPlugins(opts: { cacheDir?: string; sourceDir?: string; log?: (s: string) => void } = {}): BuildResult {
  const sourceDir = opts.sourceDir ?? PLUGIN_SOURCE_DIR
  const dir = opts.cacheDir ?? defaultBuildDir()
  const log = opts.log ?? (() => {})
  if (!hasGcc()) throw new Error("gcc not found on PATH; cannot build plugin host")
  const vendor = join(sourceDir, "vendor", "clap")
  const hostSrc = join(sourceDir, "host", "clap-host.c")
  const digest = sourceDigest(sourceDir)
  const host = join(dir, "clap-host")
  const plugins = Object.fromEntries(
    TEST_PLUGINS.map((n) => [n, join(dir, "test-plugins", `${n}.clap`)]),
  ) as Record<TestPluginName, string>
  const stamp = join(dir, ".digest")
  const allExist = existsSync(host) && TEST_PLUGINS.every((n) => existsSync(plugins[n]))
  if (allExist && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === digest) {
    return { dir, host, plugins, skipped: true, digest }
  }
  mkdirSync(join(dir, "test-plugins"), { recursive: true })
  gcc(["-O2", "-Wall", hostSrc, "-I", vendor, "-ldl", "-lpthread", "-lm"], host, log)
  for (const name of TEST_PLUGINS) {
    const src = join(sourceDir, "test-plugins", `${name}.c`)
    gcc(["-O2", "-shared", "-fPIC", "-Wall", "-I", vendor, src, "-lm"], plugins[name], log)
  }
  writeFileSync(stamp, digest + "\n")
  return { dir, host, plugins, skipped: false, digest }
}

