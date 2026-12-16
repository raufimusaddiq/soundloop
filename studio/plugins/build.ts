// studio/plugins/build.ts — Cargo-free Rust plugin host + test plugin builder.
// All plugin binaries compile directly with `rustc --edition 2024 -O` (pure
// std, no Cargo). C/C++ detection remains below only for studio/audio/build.ts
// (monitor-daemon stays on C/miniaudio.h).
import { createHash } from "node:crypto"
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join, relative } from "node:path"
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

export type Vst3Status = "built" | "failed"

export interface BuildResult {
  dir: string
  host: string
  plugins: Record<TestPluginName, string>
  /** null when the Rust VST3 host/test plugins failed to build (CLAP is unaffected). */
  vst3: Vst3Build | null
  vst3Status: Vst3Status
  vst3Error: string | null
  skipped: boolean
  digest: string
}

export interface CompilerToolchain {
  kind: "gcc" | "clang" | "msvc"
  bin: string
  env?: Record<string, string>
}

export interface RustToolchain {
  kind: "rustc"
  bin: string
  version: string
}

let cachedCompiler: CompilerToolchain | null | undefined
let cachedCxx: CompilerToolchain | null | undefined
let cachedRustc: RustToolchain | null | undefined

/** Optional override (CI): SOUNDLOOP_COMPILER=msvc|gcc|clang picks that toolchain when it is available. */
function preferredKind(): CompilerToolchain["kind"] | null {
  const v = (process.env.SOUNDLOOP_COMPILER ?? "").trim().toLowerCase()
  return v === "msvc" || v === "gcc" || v === "clang" ? v : null
}

function findMsvcToolchain(): CompilerToolchain | null {
  if (process.platform !== "win32") return null
  const onPath = Bun.which("cl")
  if (onPath && process.env.INCLUDE && process.env.LIB) {
    return { kind: "msvc", bin: onPath }
  }
  // vcvars output contains the entire caller environment. Keep it in the
  // process-local compiler cache only; never persist it in a temp file.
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
    if (clBin) return { kind: "msvc", bin: clBin, env }
  }
  return null
}

/** C compiler for studio/audio/build.ts (monitor-daemon stays on C/miniaudio.h). */
export function detectCompiler(): CompilerToolchain | null {
  if (cachedCompiler !== undefined) return cachedCompiler
  const want = preferredKind()
  if (want === "msvc") { const m = findMsvcToolchain(); if (m) return (cachedCompiler = m) }
  else if (want) { const b = Bun.which(want); if (b) return (cachedCompiler = { kind: want, bin: b }) }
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

/** Cargo-free Rust plugin compiler (rustc on PATH or SOUNDLOOP_RUSTC override). */
export function detectRustCompiler(): RustToolchain | null {
  if (cachedRustc !== undefined) return cachedRustc
  const forced = (process.env.SOUNDLOOP_RUSTC ?? "").trim()
  if (forced.toLowerCase() === "none") return (cachedRustc = null)
  const bin = Bun.which(forced || "rustc")
  if (!bin) return (cachedRustc = null)
  let dir: string | undefined
  try {
    const result = Bun.spawnSync([bin, "--version", "--verbose"], { timeout: 15_000 })
    const version = new TextDecoder().decode(result.stdout).trim()
    const match = /^rustc (\d+)\.(\d+)\./.exec(version)
    if (result.exitCode !== 0 || !match || (+match[1] === 1 && +match[2] < 85) || +match[1] < 1)
      return (cachedRustc = null)
    // A rustup proxy can be present without std or a working native linker.
    dir = mkdtempSync(join(tmpdir(), "soundloop-rust-probe-"))
    const output = join(dir, process.platform === "win32" ? "probe.exe" : "probe")
    const probe = Bun.spawnSync([bin, "--edition", "2024", "--crate-name", "probe", "-", "-o", output], {
      stdin: Buffer.from("fn main() {}"), timeout: 30_000,
    })
    return (cachedRustc = probe.exitCode === 0 && existsSync(output) ? { kind: "rustc", bin, version } : null)
  } catch { return (cachedRustc = null) }
  finally { if (dir) rmSync(dir, { recursive: true, force: true }) }
}

export const hasRustCompiler = (): boolean => detectRustCompiler() !== null
/** Plugin hosts and test plugins are built with Cargo-free Rust (rustc only). */
export const hasPluginCompiler = (): boolean => hasRustCompiler()

/** C++ driver candidates matching a gcc/clang C toolchain, most specific first. */
function cxxCandidates(tc: CompilerToolchain): string[] {
  const out: string[] = []
  const add = (p: string | null | undefined): void => { if (p && !out.includes(p)) out.push(p) }
  const dir = dirname(tc.bin)
  const ext = process.platform === "win32" ? ".exe" : ""
  const m = /^(.*?)(gcc|clang|cc)(-[\d.]+)?(\.exe)?$/i.exec(basename(tc.bin))
  if (m) {
    const [, prefix, drv, ver = ""] = m
    const cxx = drv.toLowerCase() === "gcc" ? "g++" : drv.toLowerCase() === "clang" ? "clang++" : "c++"
    const sibling = join(dir, `${prefix}${cxx}${ver}${ext}`)
    if (existsSync(sibling)) add(sibling)
  }
  const order = tc.kind === "clang" ? ["clang++", "c++", "g++"] : ["g++", "c++", "clang++"]
  for (const name of order) add(Bun.which(name))
  return out
}

function cxxWorks(bin: string, env?: Record<string, string>): boolean {
  try {
    const res = Bun.spawnSync([bin, "-x", "c++", "-std=c++17", "-fsyntax-only", "-"], {
      stdin: Buffer.from("#include <stdint.h>\n#include <string.h>\nstruct S { virtual ~S() {} };\nint main() { uint32_t x = 0; return (int)strlen(\"\") + (int)x; }\n"),
      stdout: "pipe", stderr: "pipe", env: env ?? process.env,
    })
    return res.exitCode === 0
  } catch { return false }
}

/** Legacy C++ detection kept for compatibility; plugins no longer use a C++ toolchain. */
export function detectCxxCompiler(): CompilerToolchain | null {
  if (cachedCxx !== undefined) return cachedCxx
  const tc = detectCompiler()
  if (!tc) return (cachedCxx = null)
  const forced = (process.env.SOUNDLOOP_CXX ?? "").trim()
  if (forced.toLowerCase() === "none") return (cachedCxx = null)
  if (tc.kind === "msvc" && (!forced || /^cl(\.exe)?$/i.test(basename(forced)))) return (cachedCxx = tc)
  for (const bin of forced ? [Bun.which(forced) ?? forced] : cxxCandidates(tc)) {
    if (cxxWorks(bin, tc.env)) return (cachedCxx = { kind: /clang/i.test(basename(bin)) ? "clang" : "gcc", bin, env: tc.env })
  }
  return (cachedCxx = null)
}

export const hasCxxCompiler = (): boolean => detectCxxCompiler() !== null

/** Forget detected toolchains (tests that change PATH/SOUNDLOOP_* settings). */
export function resetCompilerDetectionForTests(): void {
  cachedCompiler = undefined
  cachedCxx = undefined
  cachedRustc = undefined
}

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

function sourceDigest(sourceDir: string, rustc: RustToolchain): string {
  const h = createHash("sha256")
  h.update(`${process.platform}:${process.arch}:${rustc.kind}:${rustc.bin}\0${rustc.version}\0`)
  const files: string[] = []
  for (const sub of ["host", "test-plugins"]) {
    const dir = join(sourceDir, sub)
    if (existsSync(dir)) files.push(...walk(dir).filter((f) => extname(f) === ".rs"))
  }
  for (const f of files.sort()) {
    h.update(relative(sourceDir, f).replaceAll("\\", "/"))
    h.update("\0")
    h.update(readFileSync(f))
    h.update("\0")
  }
  return h.digest("hex")
}

function compileRust(
  tc: RustToolchain,
  opts: { src: string; out: string; shared: boolean; workDir: string },
  log: (line: string) => void,
): void {
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const ext = opts.shared
    ? (process.platform === "win32" ? ".dll" : process.platform === "darwin" ? ".dylib" : ".so")
    : (process.platform === "win32" ? ".exe" : "")
  mkdirSync(dirname(opts.out), { recursive: true })
  const tmp = join(opts.workDir, `out-${suffix}${ext}`)
  const args = [tc.bin, "--edition", "2024", "-O"]
  if (opts.shared) args.push("--crate-type", "cdylib")
  args.push(opts.src, "-o", tmp)
  const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" })
  if (res.exitCode !== 0) {
    rmSync(tmp, { force: true })
    const err = new TextDecoder().decode(res.stderr).trim()
    const outText = new TextDecoder().decode(res.stdout).trim()
    const detail = [err, outText].filter(Boolean).join("\n")
    throw new Error(`rustc failed for ${opts.out}: ${detail}`)
  }
  renameSync(tmp, opts.out)
  const diag = new TextDecoder().decode(res.stderr).trim()
  if (diag) log(diag)
}

/** Compile `studio/plugins/host/protocol_test.rs` into `outPath`. */
export function buildProtocolTest(outPath: string, opts: { sourceDir?: string; log?: (s: string) => void } = {}): string {
  const sourceDir = opts.sourceDir ?? PLUGIN_SOURCE_DIR
  const log = opts.log ?? (() => {})
  const tc = detectRustCompiler()
  if (!tc) throw new Error("No Rust compiler (rustc) found; cannot build protocol test")
  const dir = dirname(outPath)
  mkdirSync(dir, { recursive: true })
  const workDir = mkdtempSync(join(dir, ".work-"))
  try {
    compileRust(tc, {
      src: join(sourceDir, "host", "protocol_test.rs"),
      out: outPath,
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

const VST3_MARKER = ".vst3-status"
interface Vst3Marker { status: "failed"; error: string | null }

function vst3Paths(root: string): Vst3Build {
  const bundles = {} as Record<Vst3TestPluginName, string>
  const binaries = {} as Record<Vst3TestPluginName, string>
  for (const n of VST3_TEST_PLUGINS) {
    bundles[n] = join(root, "test-plugins", "vst3", `${n}.vst3`)
    binaries[n] = vst3ModulePath(bundles[n])
  }
  return { host: join(root, VST3_HOST_BINARY_NAME), bundles, binaries }
}

function readVst3Marker(root: string): Vst3Marker | null {
  try {
    const m = JSON.parse(readFileSync(join(root, VST3_MARKER), "utf8")) as Partial<Vst3Marker>
    if (m.status === "failed") return { status: "failed", error: typeof m.error === "string" ? m.error : null }
  } catch { /* absent or unreadable */ }
  return null
}

function writeVst3Marker(root: string, m: Vst3Marker | null): void {
  const file = join(root, VST3_MARKER)
  if (!m) { rmSync(file, { force: true }); return }
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(m) + "\n")
  renameSync(tmp, file)
}

/** macOS bundles carry Contents/Info.plist so CFBundle resolves CFBundleExecutable (the host checks it is the loaded binary). */
function vst3InfoPlistPath(bundle: string): string {
  return join(bundle, "Contents", "Info.plist")
}

export function vst3InfoPlist(name: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>English</string>
  <key>CFBundleExecutable</key><string>${name}</string>
  <key>CFBundleIdentifier</key><string>dev.soundloop.test.vst3.${name}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundlePackageType</key><string>BNDL</string>
  <key>CFBundleSignature</key><string>????</string>
  <key>CFBundleVersion</key><string>1.0.0</string>
</dict>
</plist>
`
}

function vst3Built(root: string): boolean {
  const v = vst3Paths(root)
  return existsSync(v.host) && VST3_TEST_PLUGINS.every((n) => existsSync(v.binaries[n]) &&
    (process.platform !== "darwin" || existsSync(vst3InfoPlistPath(v.bundles[n]))))
}

function vst3Info(root: string): Pick<BuildResult, "vst3" | "vst3Status" | "vst3Error"> {
  if (vst3Built(root)) return { vst3: vst3Paths(root), vst3Status: "built", vst3Error: null }
  const m = readVst3Marker(root)
  return { vst3: null, vst3Status: "failed", vst3Error: m?.error ?? "VST3 outputs missing" }
}

function clapBuilt(root: string): boolean {
  return existsSync(join(root, HOST_BINARY_NAME)) && TEST_PLUGINS.every((n) => existsSync(join(root, "test-plugins", `${n}.clap`)))
}

function sharedCacheReady(sharedDir: string): boolean {
  return existsSync(join(sharedDir, ".ready")) && clapBuilt(sharedDir) && vst3Built(sharedDir)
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

function removeVst3Outputs(root: string): void {
  rmSync(join(root, "test-plugins", "vst3"), { recursive: true, force: true })
  rmSync(join(root, VST3_HOST_BINARY_NAME), { force: true })
}

function populateFromShared(sharedDir: string, dir: string, host: string, plugins: Record<TestPluginName, string>): void {
  copyAtomic(join(sharedDir, HOST_BINARY_NAME), host)
  for (const name of TEST_PLUGINS) {
    copyAtomic(join(sharedDir, "test-plugins", `${name}.clap`), plugins[name])
  }
  if (!vst3Built(sharedDir)) {
    removeVst3Outputs(dir)
    writeVst3Marker(dir, readVst3Marker(sharedDir) ?? { status: "failed", error: "VST3 outputs missing from shared cache" })
    return
  }
  const src = vst3Paths(sharedDir)
  const dst = vst3Paths(dir)
  copyAtomic(src.host, dst.host)
  mkdirSync(join(dir, "test-plugins", "vst3"), { recursive: true })
  for (const n of VST3_TEST_PLUGINS) cpSync(src.bundles[n], dst.bundles[n], { recursive: true, force: true })
  writeVst3Marker(dir, null)
}

function buildVst3(tc: RustToolchain, sourceDir: string, outDir: string, workDir: string, log: (s: string) => void): void {
  removeVst3Outputs(outDir)
  try {
    const v = vst3Paths(outDir)
    compileRust(tc, { src: join(sourceDir, "host", "vst3_host.rs"), out: v.host, shared: false, workDir }, log)
    for (const n of VST3_TEST_PLUGINS) {
      mkdirSync(dirname(v.binaries[n]), { recursive: true })
      compileRust(tc, {
        src: join(sourceDir, "test-plugins", "vst3", `${n}.rs`), out: v.binaries[n],
        shared: true, workDir,
      }, log)
      if (process.platform === "darwin") writeFileSync(vst3InfoPlistPath(v.bundles[n]), vst3InfoPlist(n))
    }
    writeVst3Marker(outDir, null)
  } catch (e) {
    removeVst3Outputs(outDir)
    const msg = e instanceof Error ? e.message : String(e)
    writeVst3Marker(outDir, { status: "failed", error: msg })
    log(`VST3 host build failed: ${msg}`)
  }
}

/**
 * Build hosts + test plugins into `cacheDir` (default `.soundloop/plugins-build`)
 * with Cargo-free rustc. Skips compilation when the source digest and all
 * outputs already match; shares binaries through a content-addressed cache.
 */
export function buildPlugins(opts: { cacheDir?: string; sourceDir?: string; log?: (s: string) => void } = {}): BuildResult {
  const sourceDir = opts.sourceDir ?? PLUGIN_SOURCE_DIR
  const dir = opts.cacheDir ?? defaultBuildDir()
  const log = opts.log ?? (() => {})
  const tc = detectRustCompiler()
  if (!tc) throw new Error("Plugin hosts require a working rustc 1.85+ (Edition 2024) and native linker")
  const digest = sourceDigest(sourceDir, tc)
  const host = join(dir, HOST_BINARY_NAME)
  const plugins = Object.fromEntries(
    TEST_PLUGINS.map((n) => [n, join(dir, "test-plugins", `${n}.clap`)]),
  ) as Record<TestPluginName, string>
  const stamp = join(dir, ".digest")
  const done = (skipped: boolean): BuildResult => ({ dir, host, plugins, ...vst3Info(dir), skipped, digest })
  if (clapBuilt(dir) && vst3Built(dir) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === digest) return done(true)
  mkdirSync(join(dir, "test-plugins"), { recursive: true })

  // Content-addressed shared cache keyed by source+platform+rustc digest.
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
      if (!(existsSync(join(sharedDir, ".ready")) && clapBuilt(sharedDir))) {
        rmSync(join(sharedDir, ".ready"), { force: true })
        const sharedHost = join(sharedDir, HOST_BINARY_NAME)
        compileRust(tc, { src: join(sourceDir, "host", "clap_host.rs"), out: sharedHost, shared: false, workDir }, log)
        for (const name of TEST_PLUGINS) {
          const src = join(sourceDir, "test-plugins", `${name}.rs`)
          const out = join(sharedDir, "test-plugins", `${name}.clap`)
          compileRust(tc, { src, out, shared: true, workDir }, log)
        }
      }
      if (!vst3Built(sharedDir)) buildVst3(tc, sourceDir, sharedDir, workDir, log)
      writeFileSync(join(sharedDir, ".ready"), digest + "\n")
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
    return fromShared()
  } finally {
    if (hasLock) try { unlinkSync(lockPath) } catch { /* ignore */ }
  }
}
