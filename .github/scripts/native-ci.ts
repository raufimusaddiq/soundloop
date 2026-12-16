// .github/scripts/native-ci.ts — cross-platform CI checks for the native toolchain and
// the standalone CLI. Usage:
//   bun .github/scripts/native-ci.ts toolchain [--expect built|no-cxx|any] [--compiler gcc|clang|msvc|default]
//   bun .github/scripts/native-ci.ts standalone <path-to-compiled-soundloop>
//
// toolchain asserts WHICH compiler was picked, not just that one was: `SOUNDLOOP_COMPILER` only
// *prefers* a toolchain (detectCompiler() falls back when it is missing), so a job that asks for
// msvc must fail, not quietly build with the MinGW gcc that Windows runners have on PATH.
// --compiler defaults to $SOUNDLOOP_COMPILER; "default" (or unset) means "the documented
// default order": gcc, then MSVC (Windows) / clang / cc.
// --expect any reports the VST3 status without enforcing it.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { buildPlugins, detectCompiler, detectCxxCompiler, type CompilerToolchain } from "../../studio/plugins/build.ts"

const [mode, ...rest] = process.argv.slice(2)

class CiFailure extends Error {}
/** Throws (never exits directly) so `finally` cleanup of temp dirs always runs. */
function fail(msg: string): never {
  throw new CiFailure(msg)
}

type Kind = CompilerToolchain["kind"]
const KINDS: readonly string[] = ["gcc", "clang", "msvc"]

function flag(name: string): string | undefined {
  const i = rest.indexOf(name)
  if (i < 0) return undefined
  return rest[i + 1] ?? fail(`${name} needs a value`)
}

/** The toolchain the job asked for, or "default" for the built-in detection order. */
function wantedKind(): Kind | "default" {
  const raw = (flag("--compiler") ?? process.env.SOUNDLOOP_COMPILER ?? "").trim().toLowerCase()
  if (raw === "" || raw === "default") return "default"
  return KINDS.includes(raw) ? (raw as Kind) : fail(`unknown compiler "${raw}" (use ${KINDS.join(" | ")} | default)`)
}

/** What detection must pick with no override. Deliberately restates the documented order instead of calling detectCompiler(). */
function defaultKind(): Kind {
  if (Bun.which("gcc")) return "gcc"
  if (process.platform === "win32") return "msvc" // MSVC is probed (vswhere/vcvars) before clang on Windows
  return Bun.which("clang") ? "clang" : "gcc" // plain `cc` is reported as gcc
}

function toolchain(): void {
  const expect = flag("--expect") ?? "built"
  if (expect !== "built" && expect !== "no-cxx" && expect !== "any") fail(`unknown --expect "${expect}"`)
  const want = wantedKind()
  const tc = detectCompiler()
  const cxx = detectCxxCompiler()
  console.log(`requested:    ${want}${process.env.SOUNDLOOP_COMPILER ? ` (SOUNDLOOP_COMPILER=${process.env.SOUNDLOOP_COMPILER})` : ""}`)
  console.log(`C compiler:   ${tc ? `${tc.kind} ${tc.bin}` : "none"}`)
  console.log(`C++ compiler: ${cxx ? `${cxx.kind} ${cxx.bin}` : "none"}`)
  if (!tc) fail("no C compiler detected")
  const must = want === "default" ? defaultKind() : want
  if (tc.kind !== must) fail(`expected the ${want === "default" ? "default" : "requested"} ${must} toolchain, detection chose ${tc.kind} (${tc.bin})`)
  // MSVC cl.exe compiles both languages, so C and C++ must be the very same toolchain (same vcvars environment).
  if (tc.kind === "msvc" && expect !== "no-cxx" && (cxx?.kind !== "msvc" || cxx.bin !== tc.bin)) fail(`MSVC C++ must be cl.exe itself, got ${cxx ? `${cxx.kind} ${cxx.bin}` : "none"}`)
  if (tc.kind === "msvc" && !tc.env) console.log("note: cl.exe was already on PATH with INCLUDE/LIB set (no vswhere/vcvars probe needed)")
  const dir = mkdtempSync(join(tmpdir(), "soundloop-ci-toolchain-"))
  try {
    const b = buildPlugins({ cacheDir: join(dir, "build"), log: (l) => console.log(l) })
    console.log(`VST3: ${b.vst3Status}${b.vst3Error ? `\n${b.vst3Error}` : ""}`)
    if (expect !== "any" && b.vst3Status !== expect) fail(`expected VST3 status "${expect}", got "${b.vst3Status}"`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function run(bin: string, args: string[], env: Record<string, string>): string {
  const r = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env }, cwd: dirname(bin) })
  const out = new TextDecoder().decode(r.stdout)
  const err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) fail(`${args.join(" ")} exited ${r.exitCode}\n${out}\n${err}`)
  return out
}

interface ScanOut { plugins: { id: string; format: string; status: string }[] }

function standalone(): void {
  const bin = rest[0] ? resolve(rest[0]) : fail("standalone needs the compiled binary path")
  const home = mkdtempSync(join(tmpdir(), "soundloop-ci-standalone-"))
  try {
    if (!run(bin, ["help"], {}).includes("soundloop <command>")) fail("help output missing usage line")
    // The compiled CLI does not embed the C sources, so the native hosts are prebuilt
    // into its SOUNDLOOP_HOME; the scan itself runs through the compiled worker.
    const b = buildPlugins({ cacheDir: join(home, "plugins-build") })
    const env = { SOUNDLOOP_HOME: home }
    const clap = JSON.parse(run(bin, ["scan-plugins", join(home, "plugins-build", "test-plugins")], env)) as ScanOut
    const gain = clap.plugins.find((p) => p.id === "clap:soundloop.testgain")
    if (gain?.status !== "ok") fail(`compiled CLI scan did not load testgain.clap: ${JSON.stringify(clap.plugins.map((p) => [p.id, p.status]))}`)
    console.log(`standalone CLAP scan ok (${clap.plugins.length} entries)`)
    if (b.vst3) {
      const vst = JSON.parse(run(bin, ["scan-plugins", dirname(b.vst3.bundles.testgain)], env)) as ScanOut
      const ok = vst.plugins.filter((p) => p.format === "vst3" && p.status === "ok")
      if (ok.length !== 2) fail(`compiled CLI VST3 scan: ${JSON.stringify(vst.plugins.map((p) => [p.id, p.status]))}`)
      console.log("standalone VST3 scan ok")
    } else {
      console.log(`standalone VST3 scan skipped (VST3 ${b.vst3Status})`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

try {
  if (mode === "toolchain") toolchain()
  else if (mode === "standalone") standalone()
  else fail(`unknown mode ${mode ?? "(none)"}; use toolchain | standalone`)
} catch (e) {
  console.error(`native-ci: ${e instanceof CiFailure ? e.message : e instanceof Error ? e.stack : String(e)}`)
  process.exitCode = 1
}
