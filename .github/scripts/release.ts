// .github/scripts/release.ts — stage and smoke-test the cross-platform release bundle. Usage:
//   bun .github/scripts/release.ts stage <windows|linux|macos> <version>
//   bun .github/scripts/release.ts smoke <extracted-bundle-dir> [<version>]
//
// The CLI itself is built first with `bun run build:cli` (artifacts/soundloop[.exe]).
// Hosts are Cargo-free Rust (rustc --edition 2024); monitor-daemon stays on C.
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { buildDaemon, DAEMON_BINARY_NAME } from "../../studio/audio/build.ts"
import { buildPlugins, HOST_BINARY_NAME, VST3_HOST_BINARY_NAME } from "../../studio/plugins/build.ts"
import pkg from "../../package.json"

const [mode, ...rest] = process.argv.slice(2)

class ReleaseFailure extends Error {}

function fail(msg: string): never {
  throw new ReleaseFailure(msg)
}

function currentPlatform(): "windows" | "linux" | "macos" {
  return process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
}

function stage(platform: string, version: string): void {
  if (platform !== currentPlatform()) fail(`cannot stage ${platform} on ${currentPlatform()}`)
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) fail(`invalid release version "${version}"`)
  if (version !== pkg.version) fail(`release version "${version}" does not match package.json version "${pkg.version}"`)
  const repo = resolve(import.meta.dir, "..", "..")
  const arch = process.arch === "x64" ? "x64" : process.arch
  const ext = platform === "windows" ? ".exe" : ""
  const out = join(repo, "artifacts", `soundloop-${version}-${platform}-${arch}`)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, "skills", "soundloop"), { recursive: true })

  const cli = join(repo, "artifacts", `soundloop${ext}`)
  if (!existsSync(cli) || statSync(cli).size === 0) fail(`missing CLI build at ${cli}; run bun run build:cli first`)
  copyFileSync(cli, join(out, `soundloop${ext}`))

  const built = buildPlugins({ cacheDir: join(repo, ".soundloop", "release-build"), log: console.log })
  if (built.vst3Status !== "built" || !built.vst3) fail(`Rust VST3 host build failed: ${built.vst3Error ?? "no detail"}`)
  copyFileSync(built.host, join(out, HOST_BINARY_NAME))
  copyFileSync(built.vst3.host, join(out, VST3_HOST_BINARY_NAME))

  const daemon = buildDaemon({ log: console.log }).bin
  if (!existsSync(daemon)) fail(`monitor-daemon build missing at ${daemon}`)
  copyFileSync(daemon, join(out, DAEMON_BINARY_NAME))

  for (const rel of ["LICENSE", "THIRD_PARTY.md", "README.md", "CHANGELOG.md", join("skills", "soundloop", "SKILL.md")]) {
    const src = join(repo, rel)
    if (!existsSync(src)) fail(`missing release file ${rel}`)
    copyFileSync(src, join(out, rel))
  }
  const references = join("skills", "soundloop", "references")
  if (!existsSync(join(repo, references))) fail(`missing release directory ${references}`)
  cpSync(join(repo, references), join(out, references), { recursive: true })
  if (platform !== "windows") {
    for (const bin of [`soundloop${ext}`, HOST_BINARY_NAME, VST3_HOST_BINARY_NAME, DAEMON_BINARY_NAME]) {
      chmodSync(join(out, bin), 0o755)
    }
  }
  console.log(`staged ${out}`)
}

function spawn(bin: string, args: string[], env: Record<string, string | undefined>) {
  const r = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe", env })
  const out = new TextDecoder().decode(r.stdout)
  const err = new TextDecoder().decode(r.stderr)
  return { code: r.exitCode, out, err }
}

function smoke(dirArg: string, versionArg?: string): void {
  const dir = resolve(dirArg)
  const platform = currentPlatform()
  const ext = platform === "windows" ? ".exe" : ""
  const cli = join(dir, `soundloop${ext}`)
  const versionMatch = /^soundloop-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)-(?:windows|linux|macos)-/.exec(dir.split(/[\\/]/).pop() ?? "")
  const expectedVersion = versionArg ?? versionMatch?.[1]
  if (!expectedVersion) fail(`cannot determine expected version from bundle path ${dir}; pass <version> or name the directory soundloop-<version>-<platform>-<arch>`)
  const expected = [
    `soundloop${ext}`, HOST_BINARY_NAME, VST3_HOST_BINARY_NAME, DAEMON_BINARY_NAME,
    "LICENSE", "THIRD_PARTY.md", "README.md", "CHANGELOG.md",
    join("skills", "soundloop", "SKILL.md"), join("skills", "soundloop", "references", "sound-design.md"),
  ]
  for (const rel of expected) {
    const p = join(dir, rel)
    if (!existsSync(p)) fail(`release bundle missing ${rel}`)
    if (statSync(p).size === 0) fail(`release bundle file is empty: ${rel}`)
  }
  const home = mkdtempSync(join(tmpdir(), "soundloop-release-smoke-"))
  const env = { ...process.env, SOUNDLOOP_HOME: home }
  try {
    const help = spawn(cli, ["help"], env)
    if (help.code !== 0 || !help.out.includes("soundloop <command>")) {
      fail(`help failed (${help.code}): ${help.out}\n${help.err}`)
    }
    const describe = spawn(cli, ["describe"], env)
    if (describe.code !== 0) fail(`describe failed (${describe.code}): ${describe.out}\n${describe.err}`)
    let parsed: { tools?: Record<string, unknown>; local?: unknown }
    try { parsed = JSON.parse(describe.out) } catch { fail("describe output is not JSON") }
    if (!parsed.tools || Object.keys(parsed.tools).length === 0 || !Array.isArray(parsed.local)) {
      fail("describe output missing tools/local")
    }
    const version = spawn(cli, ["--version"], env)
    const reported = version.out.trim()
    if (version.code !== 0 || reported !== `soundloop ${expectedVersion}`) {
      fail(`--version mismatch (${version.code}): expected "soundloop ${expectedVersion}", got "${reported}"${version.err ? `\n${version.err}` : ""}`)
    }
    console.log(`smoke: --version ok (${reported})`)
    console.log(`smoke: help + describe ok (${platform})`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

try {
  if (mode === "stage") {
    const [platform, version] = rest
    if (!platform || !version) fail("stage needs <platform> <version>")
    stage(platform, version)
  } else if (mode === "smoke") {
    const [dir, version] = rest
    if (!dir) fail("smoke needs the extracted bundle directory")
    smoke(dir, version)
  } else {
    fail(`unknown mode ${mode ?? "(none)"}; use stage | smoke`)
  }
} catch (e) {
  console.error(`release: ${e instanceof ReleaseFailure ? e.message : e instanceof Error ? e.stack : String(e)}`)
  process.exitCode = 1
}
