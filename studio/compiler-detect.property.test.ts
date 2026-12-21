// Compiler detection (studio/plugins/build.ts), run in child processes because detection is cached
// per process and reads PATH / SOUNDLOOP_COMPILER / SOUNDLOOP_CXX.
//
// POSIX: fake gcc/clang/cc/g++ scripts on a private PATH pin the default order, the override
// ("prefers": a missing preferred compiler falls back, it does not fail) and C++ driver selection.
// Windows: the real runner toolchains are checked: MSVC via vswhere/vcvars with and without the
// MinGW gcc that GitHub's Windows images put on PATH, and the default order on that PATH. A
// missing Visual Studio skips locally but fails when CI is set, so CI cannot go green without it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"

const buildUrl = pathToFileURL(join(import.meta.dir, "plugins", "build.ts")).href
const root = mkdtempSync(join(tmpdir(), "soundloop-detect-"))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

const script = join(root, "detect.ts")
writeFileSync(script, `
const b = await import(process.argv[2])
const c = b.detectCompiler()
const x = b.detectCxxCompiler()
console.log(JSON.stringify({
  c: c && { kind: c.kind, bin: c.bin, hasEnv: !!c.env },
  x: x && { kind: x.kind, bin: x.bin },
}))
`)

interface Detected { c: { kind: string; bin: string; hasEnv: boolean } | null; x: { kind: string; bin: string } | null }

/** Detection in a fresh process. `env` overrides entries; `undefined` removes them. Base env is `base`. */
function detect(base: Record<string, string>, env: Record<string, string | undefined> = {}): Detected {
  const merged: Record<string, string> = { ...base }
  for (const [k, v] of Object.entries(env)) {
    for (const existing of Object.keys(merged)) if (existing.toLowerCase() === k.toLowerCase()) delete merged[existing]
    if (v !== undefined) merged[k] = v
  }
  const r = Bun.spawnSync([process.execPath, script, buildUrl], { cwd: root, env: merged, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout).trim()
  if (r.exitCode !== 0) throw Error(`detect child failed (${r.exitCode}): ${new TextDecoder().decode(r.stderr)}\n${out}`)
  return JSON.parse(out.split(/\r?\n/).pop()!) as Detected
}

describe.skipIf(process.platform === "win32")("detection order and overrides (fake POSIX toolchains)", () => {
  let n = 0
  const OK = "#!/bin/sh\ncat >/dev/null\nexit 0\n"
  const BROKEN = "#!/bin/sh\ncat >/dev/null\necho 'cc1plus missing' >&2\nexit 1\n"
  /** A bin dir holding the named executables (content OK unless given). */
  function bin(files: Record<string, string> | string[]): string {
    const dir = join(root, `bin-${n++}`)
    mkdirSync(dir)
    const entries = Array.isArray(files) ? Object.fromEntries(files.map(f => [f, OK])) : files
    for (const [name, body] of Object.entries(entries)) {
      writeFileSync(join(dir, name), body)
      chmodSync(join(dir, name), 0o755)
    }
    return dir
  }
  const env = (...dirs: string[]): Record<string, string> => ({ PATH: dirs.join(delimiter), HOME: root })
  const kindAndName = (d: Detected): [string, string] | null => (d.c ? [d.c.kind, basename(d.c.bin)] : null)

  exampleTest("default order is gcc, then clang, then plain cc (reported as gcc)", () => {
    expect(kindAndName(detect(env(bin(["gcc", "clang", "cc"]))))).toEqual(["gcc", "gcc"])
    expect(kindAndName(detect(env(bin(["clang", "cc"]))))).toEqual(["clang", "clang"])
    expect(kindAndName(detect(env(bin(["cc"]))))).toEqual(["gcc", "cc"])
    expect(detect(env(bin([])))).toEqual({ c: null, x: null })
  })

  exampleTest("SOUNDLOOP_COMPILER prefers an available toolchain (trimmed, case-insensitive)", () => {
    const both = env(bin(["gcc", "clang"]))
    expect(kindAndName(detect(both, { SOUNDLOOP_COMPILER: "clang" }))).toEqual(["clang", "clang"])
    expect(kindAndName(detect(both, { SOUNDLOOP_COMPILER: "  CLANG " }))).toEqual(["clang", "clang"])
    expect(kindAndName(detect(both, { SOUNDLOOP_COMPILER: "gcc" }))).toEqual(["gcc", "gcc"])
  })

  exampleTest("an unavailable or unknown preference falls back to the default order instead of failing", () => {
    const gccOnly = env(bin(["gcc"]))
    expect(kindAndName(detect(gccOnly, { SOUNDLOOP_COMPILER: "clang" }))).toEqual(["gcc", "gcc"])
    expect(kindAndName(detect(gccOnly, { SOUNDLOOP_COMPILER: "msvc" }))).toEqual(["gcc", "gcc"]) // MSVC only exists on Windows
    expect(kindAndName(detect(gccOnly, { SOUNDLOOP_COMPILER: "tcc" }))).toEqual(["gcc", "gcc"])
    expect(kindAndName(detect(gccOnly, { SOUNDLOOP_COMPILER: "" }))).toEqual(["gcc", "gcc"])
  })

  exampleTest("C++ driver: sibling of the C compiler first, then g++ / c++ / clang++, skipping drivers that cannot compile", () => {
    const a = bin(["gcc", "g++"])
    const b = bin(["g++"])
    const sibling = detect(env(a, b))
    expect(sibling.x?.kind).toBe("gcc")
    expect(realpathSync(dirname(sibling.x!.bin))).toBe(realpathSync(a)) // not the later PATH entry

    const fallsThrough = detect(env(bin({ gcc: OK, "g++": BROKEN, "c++": OK })))
    expect(basename(fallsThrough.x!.bin)).toBe("c++")

    const clang = detect(env(bin(["clang", "clang++"])), { SOUNDLOOP_COMPILER: "clang" })
    expect(clang.x?.kind).toBe("clang")
    expect(basename(clang.x!.bin)).toBe("clang++")

    expect(detect(env(bin({ gcc: OK, "g++": BROKEN }))).x).toBeNull() // a driver that exists but cannot compile C++ is not a C++ compiler
    expect(detect(env(bin(["gcc"]))).x).toBeNull()
  })

  exampleTest("SOUNDLOOP_CXX=none disables C++; a named driver is pinned and never replaced by another", () => {
    const dir = bin({ gcc: OK, "g++": OK, "my-c++": OK, "bad-c++": BROKEN })
    const e = env(dir)
    expect(detect(e, { SOUNDLOOP_CXX: "none" }).x).toBeNull()
    expect(detect(e, { SOUNDLOOP_CXX: " NONE " }).x).toBeNull()
    expect(detect(e, { SOUNDLOOP_CXX: "my-c++" }).x?.bin).toBe(join(dir, "my-c++"))
    expect(detect(e, { SOUNDLOOP_CXX: join(dir, "my-c++") }).x?.bin).toBe(join(dir, "my-c++"))
    expect(detect(e, { SOUNDLOOP_CXX: "bad-c++" }).x).toBeNull() // pinned driver is broken: no silent switch to g++
    expect(detect(e, { SOUNDLOOP_CXX: "missing-c++" }).x).toBeNull()
    expect(detect(e).c?.kind).toBe("gcc") // C is unaffected by every SOUNDLOOP_CXX setting
    expect(detect(e, { SOUNDLOOP_CXX: "none" }).c?.kind).toBe("gcc")
  })
})

describe.skipIf(process.platform !== "win32")("detection on a Windows runner (real MSVC, MinGW gcc)", () => {
  const base = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
  const clean = { SOUNDLOOP_COMPILER: undefined, SOUNDLOOP_CXX: undefined }
  const pathKey = Object.keys(base).find(k => k.toLowerCase() === "path") ?? "PATH"
  const withoutGcc = (): string =>
    (base[pathKey] ?? "").split(delimiter).filter(d => d && !existsSync(join(d, "gcc.exe")) && !existsSync(join(d, "gcc.cmd"))).join(delimiter)

  /** True when Visual Studio's C++ tools are found. Without them: skip locally, fail on CI. */
  function msvcAvailable(): boolean {
    const ok = detect(base, { ...clean, SOUNDLOOP_COMPILER: "msvc" }).c?.kind === "msvc"
    if (!ok && process.env.CI) throw Error("MSVC (Visual Studio C++ Build Tools) was not detected on the CI runner")
    return ok
  }

  exampleTest("SOUNDLOOP_COMPILER=msvc finds cl.exe through vswhere/vcvars and uses it for C and C++", () => {
    if (!msvcAvailable()) return
    const d = detect(base, { ...clean, SOUNDLOOP_COMPILER: "msvc" })
    expect(basename(d.c!.bin).toLowerCase()).toBe("cl.exe")
    expect(d.x).toEqual({ kind: "msvc", bin: d.c!.bin }) // one toolchain, one environment
  }, 120_000)

  exampleTest("without an override the default order is MinGW gcc when it is on PATH, otherwise MSVC", () => {
    const d = detect(base, clean)
    if (Bun.which("gcc")) {
      expect(d.c?.kind).toBe("gcc")
    } else if (msvcAvailable()) {
      expect(d.c?.kind).toBe("msvc")
    }
  }, 120_000)

  exampleTest("with gcc removed from PATH the default is MSVC (the usual developer machine)", () => {
    if (!msvcAvailable()) return
    const d = detect(base, { ...clean, [pathKey]: withoutGcc() })
    expect(d.c?.kind).toBe("msvc")
    expect(d.x?.kind).toBe("msvc")
  }, 120_000)

  exampleTest("preferring gcc picks it when present; SOUNDLOOP_CXX=none drops C++ but keeps C", () => {
    if (Bun.which("gcc")) expect(detect(base, { ...clean, SOUNDLOOP_COMPILER: "gcc" }).c?.kind).toBe("gcc")
    if (!msvcAvailable()) return
    const d = detect(base, { ...clean, SOUNDLOOP_COMPILER: "msvc", SOUNDLOOP_CXX: "none" })
    expect(d.c?.kind).toBe("msvc")
    expect(d.x).toBeNull()
  }, 120_000)
})
