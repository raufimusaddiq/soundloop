// studio/plugins/build.ts — compile the CLAP host worker and the test plugins
// with the platform C compiler (gcc/clang on POSIX; MSVC cl.exe, gcc or clang
// on Windows). Output is cached under a build dir keyed by a digest of all C
// sources, vendored headers, platform and compiler kind.
import { createHash } from "node:crypto"
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

export const PLUGIN_SOURCE_DIR = dirname(fileURLToPath(import.meta.url)) // studio/plugins
export const TEST_PLUGINS = ["testsynth", "testgain", "crash", "scancrash", "badlayout", "badinit", "badversion", "manyparams", "testmulti"] as const
export type TestPluginName = (typeof TEST_PLUGINS)[number]
export const HOST_BINARY_NAME = process.platform === "win32" ? "clap-host.exe" : "clap-host"
export const VST3_HOST_BINARY_NAME = process.platform === "win32" ? "vst3-host.exe" : "vst3-host"
export const VST3_TEST_PLUGINS = ["testgain", "testcrash"] as const
export type Vst3TestPluginName = (typeof VST3_TEST_PLUGINS)[number]

/** Host binary that serves `format`: VST3 plugins run in the sibling vst3-host, everything else in clap-host. */
export function hostPathFor(format: string | undefined, hostPath: string): string {
  return format === "vst3" ? join(dirname(hostPath), VST3_HOST_BINARY_NAME) : hostPath
}

/** The loadable module inside a VST3 bundle directory (or the file itself for single-file modules). */
export function vst3BundleBinary(bundle: string): string {
  try { if (!statSync(bundle).isDirectory()) return bundle } catch { return bundle }
  return vst3ModulePath(bundle)
}

function vst3ModulePath(bundle: string): string {
  const stem = basename(bundle).replace(/\.vst3$/i, "")
  if (process.platform === "win32") return join(bundle, "Contents", "x86_64-win", `${stem}.vst3`)
  if (process.platform === "darwin") return join(bundle, "Contents", "MacOS", stem)
  return join(bundle, "Contents", `${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux`, `${stem}.so`)
}

export interface Vst3Build {
  host: string
  bundles: Record<Vst3TestPluginName, string>   // <dir>/test-plugins/vst3/<name>.vst3 bundle directories
  binaries: Record<Vst3TestPluginName, string>  // module file inside each bundle
}

export interface BuildResult {
  dir: string
  host: string
  plugins: Record<TestPluginName, string>
  /** null when the C++ toolchain could not build the VST3 host/test plugins (CLAP is unaffected). */
  vst3: Vst3Build | null
  skipped: boolean
  digest: string
}

export interface CompilerToolchain {
  kind: "gcc" | "clang" | "msvc"
  bin: string
  env?: Record<string, string>
}

let cachedCompiler: CompilerToolchain | null | undefined

function findMsvcToolchain(): CompilerToolchain | null {
  if (process.platform !== "win32") return null
  const onPath = Bun.which("cl")
  if (onPath && process.env.INCLUDE && process.env.LIB) {
    return { kind: "msvc", bin: onPath }
  }
  const cacheFile = join(tmpdir(), `soundloop-msvc-env-v1-${process.arch}.json`)
  try {
    if (existsSync(cacheFile)) {
      const saved = JSON.parse(readFileSync(cacheFile, "utf8")) as { bin?: string; env?: Record<string, string> }
      if (typeof saved.bin === "string" && existsSync(saved.bin) && saved.env && typeof saved.env === "object") {
        return { kind: "msvc", bin: saved.bin, env: saved.env }
      }
    }
  } catch { /* re-probe below */ }
  const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"
  const vswhere = join(pf86, "Microsoft Visual Studio", "Installer", "vswhere.exe")
  const installRoots: string[] = []
  if (existsSync(vswhere)) {
    for (const args of [
      ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
      ["-latest", "-products", "*", "-property", "installationPath"],
    ]) {
      const res = Bun.spawnSync([vswhere, ...args], { stdout: "pipe", stderr: "pipe" })
      if (res.exitCode === 0) {
        const out = new TextDecoder().decode(res.stdout).trim()
        for (const line of out.split(/\r?\n/)) {
          const p = line.trim()
          if (p && !installRoots.includes(p)) installRoots.push(p)
        }
        if (installRoots.length > 0) break
      }
    }
  }
  const vcvarsName = process.arch === "arm64" ? "vcvarsarm64.bat" : process.arch === "ia32" ? "vcvars32.bat" : "vcvars64.bat"
  for (const root of installRoots) {
    const vcvars = join(root, "VC", "Auxiliary", "Build", vcvarsName)
    if (!existsSync(vcvars)) continue
    const cmd = process.env.ComSpec ?? "cmd.exe"
    const probeDir = mkdtempSync(join(tmpdir(), "soundloop-vcvars-"))
    const bat = join(probeDir, "env.cmd")
    let probe
    try {
      writeFileSync(bat, `@echo off\r\ncall "${vcvars}" >nul 2>&1\r\nif errorlevel 1 exit /b 1\r\nset\r\n`)
      probe = Bun.spawnSync([cmd, "/d", "/c", bat], { stdout: "pipe", stderr: "pipe" })
    } finally {
      rmSync(probeDir, { recursive: true, force: true })
    }
    if (probe.exitCode !== 0) continue
    const env: Record<string, string> = {}
    const text = new TextDecoder().decode(probe.stdout)
    for (const line of text.split(/\r?\n/)) {
      const eq = line.indexOf("=")
      if (eq <= 0) continue
      const key = line.slice(0, eq)
      const val = line.slice(eq + 1)
      env[key] = val
    }
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path")
    const pathDirs = (pathKey ? env[pathKey] : "").split(";").filter(Boolean)
    let clBin: string | null = null
    for (const dir of pathDirs) {
      const cand = join(dir, "cl.exe")
      if (existsSync(cand)) { clBin = cand; break }
    }
    if (clBin) {
      try {
        const tmp = `${cacheFile}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify({ bin: clBin, env }))
        renameSync(tmp, cacheFile)
      } catch { /* optional cache */ }
      return { kind: "msvc", bin: clBin, env }
    }
  }
  return null
}

export function detectCompiler(): CompilerToolchain | null {
  if (cachedCompiler !== undefined) return cachedCompiler
  if (process.platform === "win32") {
    const gcc = Bun.which("gcc")
    if (gcc) return (cachedCompiler = { kind: "gcc", bin: gcc })
    const msvc = findMsvcToolchain()
    if (msvc) return (cachedCompiler = msvc)
    const clang = Bun.which("clang")
    if (clang) return (cachedCompiler = { kind: "clang", bin: clang })
    return (cachedCompiler = null)
  }
  const gcc = Bun.which("gcc")
  if (gcc) return (cachedCompiler = { kind: "gcc", bin: gcc })
  const clang = Bun.which("clang")
  if (clang) return (cachedCompiler = { kind: "clang", bin: clang })
  const cc = Bun.which("cc")
  if (cc) return (cachedCompiler = { kind: "gcc", bin: cc })
  return (cachedCompiler = null)
}

export const hasGcc = (): boolean => Bun.which("gcc") !== null
export const hasCCompiler = (): boolean => detectCompiler() !== null

export function defaultBuildDir(): string {
  return join(process.cwd(), ".soundloop", "plugins-build")
}

export function defaultHostPath(): string {
  return join(defaultBuildDir(), HOST_BINARY_NAME)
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

function sourceDigest(sourceDir: string, compilerKind: string): string {
  const h = createHash("sha256")
  h.update(`${process.platform}:${process.arch}:${compilerKind}\0`)
  const files: string[] = [
    join(sourceDir, "host", "clap-host.c"),
    join(sourceDir, "host", "host-common.h"),
    join(sourceDir, "host", "vst3-host.cpp"),
    ...TEST_PLUGINS.map((n) => join(sourceDir, "test-plugins", `${n}.c`)),
    ...VST3_TEST_PLUGINS.map((n) => join(sourceDir, "test-plugins", "vst3", `${n}.cpp`)),
  ]
  for (const v of ["clap", "vst3"]) {
    const vendor = join(sourceDir, "vendor", v)
    if (existsSync(vendor)) files.push(...walk(vendor))
  }
  for (const f of files.sort()) {
    h.update(relative(sourceDir, f).replaceAll("\\", "/"))
    h.update("\0")
    h.update(readFileSync(f))
    h.update("\0")
  }
  return h.digest("hex")
}

/** C++ driver matching a gcc/clang C toolchain (cl.exe compiles both). */
function cxxFor(tc: CompilerToolchain): string {
  if (/gcc(\.exe)?$/.test(tc.bin)) return tc.bin.replace(/gcc(\.exe)?$/, "g++$1")
  if (/clang(\.exe)?$/.test(tc.bin)) return tc.bin.replace(/clang(\.exe)?$/, "clang++$1")
  return Bun.which("c++") ?? Bun.which("g++") ?? tc.bin
}

function compileUnit(
  tc: CompilerToolchain,
  opts: { src: string; out: string; includeDir: string; shared: boolean; workDir: string; cpp?: boolean; sharedExt?: string },
  log: (line: string) => void,
): void {
  const { src, out, includeDir, shared, workDir, cpp = false } = opts
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  if (tc.kind === "msvc") {
    const ext = shared ? (opts.sharedExt ?? ".clap") : ".exe"
    const tmp = join(workDir, `out-${suffix}${ext}`)
    const obj = join(workDir, `obj-${suffix}.obj`)
    const lib = join(workDir, `imp-${suffix}.lib`)
    const args = [
      tc.bin, "/nologo", "/O2", "/W3", "/utf-8", ...(cpp ? ["/std:c++17", "/EHsc", "/TP"] : ["/std:c11"]),
      "/D_CRT_SECURE_NO_WARNINGS",
      ...(shared ? ["/LD"] : []),
      `/I${includeDir}`,
      `/Fo${obj}`,
      `/Fe${tmp}`,
      src,
      ...(shared ? ["/link", `/IMPLIB:${lib}`] : []),
    ]
    const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", env: tc.env ?? process.env })
    if (res.exitCode !== 0) {
      rmSync(tmp, { force: true })
      const outText = new TextDecoder().decode(res.stdout).trim()
      const errText = new TextDecoder().decode(res.stderr).trim()
      const detail = [errText, outText].filter(Boolean).join("\n")
      throw new Error(`cl failed for ${out}: ${detail}`)
    }
    renameSync(tmp, out)
    const diag = new TextDecoder().decode(res.stderr).trim()
    if (diag) log(diag)
    return
  }
  const tmp = `${out}.tmp-${suffix}`
  const isWin = process.platform === "win32"
  const isMac = process.platform === "darwin"
  const cc = cpp ? cxxFor(tc) : tc.bin
  const std = cpp ? ["-std=c++17", "-fno-exceptions", "-fno-rtti"] : []
  let args: string[]
  if (shared) {
    args = [
      cc, "-O2", ...std,
      ...(isMac ? ["-dynamiclib"] : isWin ? ["-shared"] : ["-shared", "-fPIC"]),
      "-Wall", "-I", includeDir, src, "-o", tmp, "-lm",
    ]
  } else {
    args = [
      cc, "-O2", ...std, "-Wall", src, "-I", includeDir, "-o", tmp,
      ...(isWin ? ["-lm"] : isMac ? ["-lm"] : ["-ldl", "-lpthread", "-lm"]),
    ]
  }
  const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", env: tc.env ?? process.env })
  if (res.exitCode !== 0) {
    rmSync(tmp, { force: true })
    const err = new TextDecoder().decode(res.stderr).trim()
    throw new Error(`${tc.kind} failed for ${out}: ${err}`)
  }
  renameSync(tmp, out)
  if (res.stderr.length) log(new TextDecoder().decode(res.stderr).trim())
}

/**
 * Compile `studio/plugins/host/protocol-test.c` into `outPath` (used by native
 * protocol verification tests).
 */
export function buildProtocolTest(outPath: string, opts: { sourceDir?: string; log?: (s: string) => void } = {}): string {
  const sourceDir = opts.sourceDir ?? PLUGIN_SOURCE_DIR
  const log = opts.log ?? (() => {})
  const tc = detectCompiler()
  if (!tc) throw new Error("No C compiler (gcc, clang, or MSVC cl.exe) found; cannot build protocol test")
  const dir = dirname(outPath)
  mkdirSync(dir, { recursive: true })
  const workDir = mkdtempSync(join(dir, ".work-"))
  try {
    compileUnit(tc, {
      src: join(sourceDir, "host", "protocol-test.c"),
      out: outPath,
      includeDir: join(sourceDir, "vendor", "clap"),
      shared: false,
      workDir,
    }, log)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
  return outPath
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms)
}

const VST3_SKIPPED = ".vst3-skipped"

function vst3Paths(root: string): Vst3Build {
  const bundles = {} as Record<Vst3TestPluginName, string>
  const binaries = {} as Record<Vst3TestPluginName, string>
  for (const n of VST3_TEST_PLUGINS) {
    bundles[n] = join(root, "test-plugins", "vst3", `${n}.vst3`)
    binaries[n] = vst3ModulePath(bundles[n])
  }
  return { host: join(root, VST3_HOST_BINARY_NAME), bundles, binaries }
}

/** VST3 outputs are present, or the toolchain could not build them (recorded once, CLAP unaffected). */
function vst3Ready(root: string): boolean {
  if (existsSync(join(root, VST3_SKIPPED))) return true
  const v = vst3Paths(root)
  return existsSync(v.host) && VST3_TEST_PLUGINS.every((n) => existsSync(v.binaries[n]))
}

function vst3Result(root: string): Vst3Build | null {
  return existsSync(join(root, VST3_SKIPPED)) ? null : vst3Paths(root)
}

function sharedCacheReady(sharedDir: string): boolean {
  if (!existsSync(join(sharedDir, ".ready"))) return false
  if (!existsSync(join(sharedDir, HOST_BINARY_NAME))) return false
  return TEST_PLUGINS.every((n) => existsSync(join(sharedDir, "test-plugins", `${n}.clap`))) && vst3Ready(sharedDir)
}

function copyAtomic(src: string, dest: string): void {
  const tmp = `${dest}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    copyFileSync(src, tmp)
    renameSync(tmp, dest)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

function populateFromShared(sharedDir: string, dir: string, host: string, plugins: Record<TestPluginName, string>): void {
  copyAtomic(join(sharedDir, HOST_BINARY_NAME), host)
  for (const name of TEST_PLUGINS) {
    copyAtomic(join(sharedDir, "test-plugins", `${name}.clap`), plugins[name])
  }
  const src = vst3Result(sharedDir)
  if (!src) { writeFileSync(join(dir, VST3_SKIPPED), "skipped\n"); return }
  rmSync(join(dir, VST3_SKIPPED), { force: true })
  const dst = vst3Paths(dir)
  copyAtomic(src.host, dst.host)
  mkdirSync(join(dir, "test-plugins", "vst3"), { recursive: true })
  for (const n of VST3_TEST_PLUGINS) cpSync(src.bundles[n], dst.bundles[n], { recursive: true, force: true })
}

/** Build the VST3 host + test bundles; a failing C++ toolchain only disables VST3, never CLAP. */
function buildVst3(tc: CompilerToolchain, sourceDir: string, outDir: string, workDir: string, log: (s: string) => void): void {
  try {
    const includeDir = join(sourceDir, "vendor", "vst3")
    const v = vst3Paths(outDir)
    compileUnit(tc, { src: join(sourceDir, "host", "vst3-host.cpp"), out: v.host, includeDir, shared: false, workDir, cpp: true }, log)
    for (const n of VST3_TEST_PLUGINS) {
      mkdirSync(dirname(v.binaries[n]), { recursive: true })
      compileUnit(tc, {
        src: join(sourceDir, "test-plugins", "vst3", `${n}.cpp`), out: v.binaries[n], includeDir,
        shared: true, workDir, cpp: true, sharedExt: ".vst3",
      }, log)
    }
  } catch (e) {
    rmSync(join(outDir, "test-plugins", "vst3"), { recursive: true, force: true })
    rmSync(join(outDir, VST3_HOST_BINARY_NAME), { force: true })
    writeFileSync(join(outDir, VST3_SKIPPED), `${e instanceof Error ? e.message : String(e)}\n`)
    log(`VST3 host not built: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * Build hosts + test plugins into `cacheDir` (default `.soundloop/plugins-build`).
 * Skips compilation when the source digest and all outputs already match.
 * Shares compiled binaries by content digest across isolated cacheDirs so
 * parallel test processes compile at most once per source revision.
 */
export function buildPlugins(opts: { cacheDir?: string; sourceDir?: string; log?: (s: string) => void } = {}): BuildResult {
  const sourceDir = opts.sourceDir ?? PLUGIN_SOURCE_DIR
  const dir = opts.cacheDir ?? defaultBuildDir()
  const log = opts.log ?? (() => {})
  const tc = detectCompiler()
  if (!tc) throw new Error("No C compiler (gcc, clang, or MSVC cl.exe) found; cannot build plugin host")
  const vendor = join(sourceDir, "vendor", "clap")
  const hostSrc = join(sourceDir, "host", "clap-host.c")
  const digest = sourceDigest(sourceDir, tc.kind)
  const host = join(dir, HOST_BINARY_NAME)
  const plugins = Object.fromEntries(
    TEST_PLUGINS.map((n) => [n, join(dir, "test-plugins", `${n}.clap`)]),
  ) as Record<TestPluginName, string>
  const stamp = join(dir, ".digest")
  const done = (skipped: boolean): BuildResult => ({ dir, host, plugins, vst3: vst3Result(dir), skipped, digest })
  const allExist = existsSync(host) && TEST_PLUGINS.every((n) => existsSync(plugins[n])) && vst3Ready(dir)
  if (allExist && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === digest) return done(true)
  mkdirSync(join(dir, "test-plugins"), { recursive: true })

  // Content-addressed shared cache keyed by source+platform+compiler digest.
  const sharedRoot = join(tmpdir(), "soundloop-clap-cache")
  const sharedDir = join(sharedRoot, digest)
  const fromShared = (): BuildResult => {
    populateFromShared(sharedDir, dir, host, plugins)
    writeFileSync(stamp, digest + "\n")
    return done(false)
  }
  if (sharedCacheReady(sharedDir)) return fromShared()

  mkdirSync(sharedRoot, { recursive: true })
  const lockPath = join(sharedRoot, `${digest}.lock`)
  let hasLock = false
  const deadline = Date.now() + 60_000
  while (!hasLock) {
    if (sharedCacheReady(sharedDir)) return fromShared()
    try {
      const fd = openSync(lockPath, "wx")
      closeSync(fd)
      hasLock = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > 60_000) unlinkSync(lockPath)
      } catch { /* gone */ }
      if (Date.now() > deadline) break
      sleepSync(50)
    }
  }

  try {
    if (sharedCacheReady(sharedDir)) return fromShared()
    mkdirSync(join(sharedDir, "test-plugins"), { recursive: true })
    const workDir = mkdtempSync(join(sharedDir, ".work-"))
    try {
      const sharedHost = join(sharedDir, HOST_BINARY_NAME)
      compileUnit(tc, { src: hostSrc, out: sharedHost, includeDir: vendor, shared: false, workDir }, log)
      for (const name of TEST_PLUGINS) {
        const src = join(sourceDir, "test-plugins", `${name}.c`)
        const out = join(sharedDir, "test-plugins", `${name}.clap`)
        compileUnit(tc, { src, out, includeDir: vendor, shared: true, workDir }, log)
      }
      buildVst3(tc, sourceDir, sharedDir, workDir, log)
      writeFileSync(join(sharedDir, ".ready"), digest + "\n")
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
    return fromShared()
  } finally {
    if (hasLock) try { unlinkSync(lockPath) } catch { /* ignore */ }
  }
}
