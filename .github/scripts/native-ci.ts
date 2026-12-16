// .github/scripts/native-ci.ts — cross-platform CI checks for the native toolchain and
// the standalone CLI. Usage:
//   bun .github/scripts/native-ci.ts toolchain [--expect built|no-cxx]
//   bun .github/scripts/native-ci.ts standalone <path-to-compiled-soundloop>
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { buildPlugins, detectCompiler, detectCxxCompiler } from "../../studio/plugins/build.ts"

const [mode, ...rest] = process.argv.slice(2)

class CiFailure extends Error {}
/** Throws (never exits directly) so `finally` cleanup of temp dirs always runs. */
function fail(msg: string): never {
  throw new CiFailure(msg)
}

function toolchain(): void {
  const i = rest.indexOf("--expect")
  const expect = i >= 0 ? rest[i + 1] : "built"
  const tc = detectCompiler()
  const cxx = detectCxxCompiler()
  console.log(`C compiler:   ${tc ? `${tc.kind} ${tc.bin}` : "none"}`)
  console.log(`C++ compiler: ${cxx ? `${cxx.kind} ${cxx.bin}` : "none"}`)
  if (!tc) fail("no C compiler detected")
  const dir = mkdtempSync(join(tmpdir(), "soundloop-ci-toolchain-"))
  try {
    const b = buildPlugins({ cacheDir: join(dir, "build"), log: (l) => console.log(l) })
    console.log(`VST3: ${b.vst3Status}${b.vst3Error ? `\n${b.vst3Error}` : ""}`)
    if (b.vst3Status !== expect) fail(`expected VST3 status "${expect}", got "${b.vst3Status}"`)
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
