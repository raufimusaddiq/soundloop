import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, sep } from "node:path"
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { classifyApply, classifyScan } from "./engine.ts"
import { Soundloop } from "./host.ts"
import { Packages, type Registry } from "./packages.ts"
import { buildPlugins, buildProtocolTest, detectRustCompiler, hasPluginCompiler, HOST_BINARY_NAME, PLUGIN_SOURCE_DIR, resetCompilerDetectionForTests, VST3_HOST_BINARY_NAME } from "./plugins/build.ts"
import { assertTrustedBinary, defaultClapDirs, defaultLv2Dirs, defaultVst3Dirs, scanPlugins } from "./plugins/scan.ts"
import { Project, ProjectError, resetFlockGuardForTests, setFlockGuardForTests } from "./project.ts"
import { exportProject, importProject } from "./session.ts"
import { renderSheet } from "./visual.ts"

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex")

describe("cross-platform host, locking, packages, and native CLAP support", () => {
  exampleTest("project locking, stale-lock reclamation, and manual fallback work on current OS", () => {
    const dir = mkdtempSync(join(tmpdir(), "soundloop-platform-lock-"))
    try {
      const p = Project.create(dir, {
        version: 1, bpm: 120, patterns: [], tracks: [{ id: "t1", name: "Track 1", clips: [] }],
      })
      const r1 = p.edit({ base: p.head(), requestId: "e1", bpm: 124 })
      expect(p.read(r1).bpm).toBe(124)

      // Stale empty lock older than 5s is reclaimed automatically via the OS guard.
      const lockFile = join(dir, ".lock")
      writeFileSync(lockFile, "")
      utimesSync(lockFile, 1, 1)
      const r2 = p.edit({ base: r1, requestId: "e2", bpm: 126 })
      expect(p.read(r2).bpm).toBe(126)

      // Live writer lock (current PID) is never stolen even when old.
      writeFileSync(lockFile, `${process.pid}-1-1`)
      utimesSync(lockFile, 1, 1)
      expect(() => p.edit({ base: r2, requestId: "e3", bpm: 128 })).toThrow(ProjectError)
      try {
        p.edit({ base: r2, requestId: "e3", bpm: 128 })
      } catch (e) {
        expect((e as ProjectError).code).toBe("LOCKED")
      }

      // Disabling the OS guard switches stale reclamation to STALE_LOCK_MANUAL.
      writeFileSync(lockFile, "")
      utimesSync(lockFile, 1, 1)
      setFlockGuardForTests(null)
      try {
        let code = ""
        try {
          p.edit({ base: r2, requestId: "e4", bpm: 128 })
        } catch (e) {
          code = (e as ProjectError).code
        }
        expect(code).toBe("STALE_LOCK_MANUAL")
      } finally {
        resetFlockGuardForTests()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  exampleTest("session bundle import succeeds into both new and pre-existing empty directories", () => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-platform-bundle-"))
    try {
      const srcDir = join(root, "src")
      const p = Project.create(srcDir, {
        version: 1, bpm: 128, patterns: [], tracks: [{ id: "main", name: "Main", clips: [] }],
      })
      const head = p.head()
      const bundle = exportProject(p)

      const newDir = join(root, "imported-new")
      const pNew = importProject(bundle, newDir)
      expect(pNew.head()).toBe(head)

      const emptyDir = join(root, "imported-empty")
      mkdirSync(emptyDir)
      const pEmpty = importProject(bundle, emptyDir)
      expect(pEmpty.head()).toBe(head)
      expect(pEmpty.read().bpm).toBe(128)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  exampleTest("package cache installs, re-activates, and resolves offline across platforms", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-platform-pkg-"))
    try {
      const payloadV1 = new TextEncoder().encode("soundloop-test-artifact-v1")
      const payloadV2 = new TextEncoder().encode("soundloop-test-artifact-v2")
      const hashV1 = `sha256-${sha256(payloadV1)}`
      const hashV2 = `sha256-${sha256(payloadV2)}`
      const registry: Registry = {
        "test.pack": [
          { version: "1.0.0", integrity: hashV1, license: "MIT", platform: "any", url: "https://example.invalid/v1.bin" },
          { version: "2.0.0", integrity: hashV2, license: "MIT", platform: "any", url: "https://example.invalid/v2.bin" },
        ],
      }
      const blobs = new Map<string, Uint8Array>([
        ["https://example.invalid/v1.bin", payloadV1],
        ["https://example.invalid/v2.bin", payloadV2],
      ])
      let fetches = 0
      const pkgs = new Packages({
        cacheDir,
        registry,
        fetch: async (url) => {
          fetches++
          const b = blobs.get(url)
          if (!b) throw new Error(`unexpected url ${url}`)
          return b
        },
      })
      const first = await pkgs.install("test.pack", "1.0.0")
      expect(first.fromCache).toBe(false)
      expect(fetches).toBe(1)
      expect(readFileSync(join(first.dir, "artifact"), "utf8")).toBe("soundloop-test-artifact-v1")

      // Second install hits cache without fetching.
      const hit = await pkgs.install("test.pack", "1.0.0")
      expect(hit.fromCache).toBe(true)
      expect(fetches).toBe(1)

      // Re-activating the same version path over an existing link/junction succeeds.
      const registryRepoint: Registry = {
        "test.pack": [
          { version: "1.0.0", integrity: hashV2, license: "MIT", platform: "any", url: "https://example.invalid/v2.bin" },
        ],
      }
      const pkgs2 = new Packages({
        cacheDir,
        registry: registryRepoint,
        fetch: async (url) => blobs.get(url)!,
      })
      const updated = await pkgs2.install("test.pack", "1.0.0")
      expect(readFileSync(join(updated.dir, "artifact"), "utf8")).toBe("soundloop-test-artifact-v2")

      const offline = new Packages({ cacheDir, registry: registryRepoint, offline: true })
      const installed = await offline.installed()
      expect(installed).toEqual([{ id: "test.pack", version: "1.0.0", hash: hashV2 }])
      const ensured = await offline.ensure([{ id: "test.pack", version: "1.0.0", hash: hashV2 }])
      expect(ensured.ok).toBe(true)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  exampleTest("plugin environment paths split with platform delimiter and default dirs are populated", () => {
    const prevClap = process.env.CLAP_PATH
    const prevLv2 = process.env.LV2_PATH
    try {
      const a = join(tmpdir(), "sl-clap-a")
      const b = join(tmpdir(), "sl-clap-b")
      process.env.CLAP_PATH = `${a}${delimiter}${b}`
      process.env.LV2_PATH = `${a}${delimiter}${b}`
      const clapDirs = defaultClapDirs()
      expect(clapDirs).toContain(a)
      expect(clapDirs).toContain(b)
      expect(defaultVst3Dirs().length).toBeGreaterThan(0)
      const lv2Dirs = defaultLv2Dirs()
      expect(lv2Dirs).toContain(a)
      expect(lv2Dirs).toContain(b)
    } finally {
      if (prevClap === undefined) delete process.env.CLAP_PATH
      else process.env.CLAP_PATH = prevClap
      if (prevLv2 === undefined) delete process.env.LV2_PATH
      else process.env.LV2_PATH = prevLv2
    }
  })

  exampleTest("Soundloop redacts host paths across separators and splits SOUNDLOOP_PLUGIN_PATH with delimiter", () => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-platform-redact-"))
    const p1 = join(root, "plug-a")
    const p2 = join(root, "plug-b")
    mkdirSync(p1, { recursive: true })
    mkdirSync(p2, { recursive: true })
    const prev = process.env.SOUNDLOOP_PLUGIN_PATH
    try {
      process.env.SOUNDLOOP_PLUGIN_PATH = `${p1}${delimiter}${p2}`
      const host = new Soundloop(root)
      const fwd = root.replaceAll("\\", "/")
      const sample = `error at ${root} and ${fwd}`
      const redacted = host.redact(sample)
      expect(redacted).not.toContain(root)
      expect(redacted).not.toContain(fwd)
      expect(redacted).toContain("<home>")
    } finally {
      if (prev === undefined) delete process.env.SOUNDLOOP_PLUGIN_PATH
      else process.env.SOUNDLOOP_PLUGIN_PATH = prev
      rmSync(root, { recursive: true, force: true })
    }
  })

  exampleTest("engine classifiers handle CRLF output and renderSheet produces valid PNG", async () => {
    const apply = classifyApply({
      exitCode: 0,
      stdout: "",
      stderr: "Rendering...\r\nDone. Output written to: C:\\out\\mix.wav (2.5 s)\r\n",
    })
    expect(apply.ok).toBe(true)
    expect(apply.output).toBe("C:\\out\\mix.wav")
    expect(apply.seconds).toBe(2.5)

    const scan = classifyScan({ exitCode: 1, stdout: "", stderr: "line1\r\nInvalid timeout value\r\n" })
    expect(scan.ok).toBe(false)
    expect(scan.error).toBe("BAD_ARGS")
    expect(scan.message).toBe("Invalid timeout value")

    const sr = 48000
    const left = new Float32Array(4096)
    const right = new Float32Array(4096)
    for (let i = 0; i < left.length; i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 440 * i) / sr)
      left[i] = s
      right[i] = s
    }
    const sheet = await renderSheet([left, right], sr, [{
      fromMs: 0, toMs: (4096 / sr) * 1000, fromBar: 1, toBar: 2,
      lufs: -18, rmsDbfs: -15, centroidHz: 440, energyShare: 1,
    }])
    expect(sheet.svg).toContain("<svg")
    expect(sheet.png.byteLength).toBeGreaterThan(100)
    expect([...sheet.png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })

  exampleTest("native CLAP/VST3 Rust host build, scan containment, and protocol-test pass on current OS", async () => {
    if (!hasPluginCompiler()) return
    const dir = mkdtempSync(join(tmpdir(), "soundloop-platform-clap-"))
    try {
      const built = buildPlugins({ cacheDir: join(dir, "build") })
      expect(built.skipped).toBe(false)
      expect(built.host.endsWith(HOST_BINARY_NAME)).toBe(true)
      expect(existsSync(built.host)).toBe(true)

      const cached = buildPlugins({ cacheDir: join(dir, "build") })
      expect(cached.skipped).toBe(true)

      // Trusted root containment works with platform-native paths and rejects escapes.
      const trustedDir = join(built.dir, "test-plugins")
      const okPath = assertTrustedBinary(built.plugins.testsynth, [trustedDir])
      expect(existsSync(okPath)).toBe(true)
      const outside = join(dir, "outside")
      mkdirSync(outside)
      expect(() => assertTrustedBinary(built.plugins.testsynth, [outside])).toThrow()
      expect(() => assertTrustedBinary(`${trustedDir}${sep}..${sep}test-plugins${sep}testsynth.clap`, [trustedDir])).toThrow()

      // Full scan over test plugins: valid plugins ok, badlayout unsupported, scancrash/badinit/badversion blocklisted.
      const inv = await scanPlugins({
        hostPath: built.host,
        clapDirs: [trustedDir],
        vst3Dirs: [],
        lv2Dirs: [],
        includeDefaults: false,
        inventoryPath: join(dir, "inventory.json"),
        timeoutMs: 4000,
      })
      const byId = new Map(inv.plugins.map((p) => [p.id, p]))
      expect(byId.get("clap:soundloop.testsynth")?.status).toBe("ok")
      expect(byId.get("clap:soundloop.testgain")?.status).toBe("ok")
      expect(byId.get("clap:soundloop.manyparams")?.status).toBe("ok")
      expect(byId.get("clap:soundloop.badlayout.extra")?.status).toBe("unsupported")
      expect(byId.get("clap:soundloop.badlayout.channels")?.status).toBe("unsupported")
      expect(inv.blocklist.length).toBeGreaterThanOrEqual(3)

      // Native protocol test against clap-host, badinit, badversion, testsynth
      // (transport/MIDI/presets) and testgain (no preset discovery).
      const ptExe = join(dir, process.platform === "win32" ? "protocol-test.exe" : "protocol-test")
      buildProtocolTest(ptExe)
      const run = Bun.spawnSync([ptExe, built.host, built.plugins.badinit, built.plugins.badversion,
        built.plugins.testsynth, built.plugins.testgain, built.plugins.testmulti], {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(run.exitCode).toBe(0)
      expect(new TextDecoder().decode(run.stdout)).toContain("protocol-test ok")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  exampleTest("Rust host unit tests: sparse CLAP callbacks and Unicode paths/parameters", () => {
    const tc = detectRustCompiler()
    if (!tc) return
    const root = mkdtempSync(join(tmpdir(), "sl-rust-unit-"))
    try {
      for (const host of ["clap_host", "vst3_host"]) {
        const exe = join(root, host + (process.platform === "win32" ? ".exe" : ""))
        const build = Bun.spawnSync([tc.bin, "--edition", "2024", "--test", join(PLUGIN_SOURCE_DIR, "host", `${host}.rs`), "-o", exe])
        expect(build.exitCode, build.stderr.toString()).toBe(0)
        const run = Bun.spawnSync([exe])
        expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 60_000)

  // The macOS VST3 bundleEntry/bundleExit + CoreFoundation code cannot be linked
  // off macOS; `--cfg soundloop_macos_check` swaps it in for a metadata-only
  // type-check on Linux. Skipped elsewhere: it uses std::os::unix (absent on
  // Windows), and on macOS the real code is compiled by the native build.
  exampleTest.skipIf(process.platform !== "linux")("macOS VST3 module-entry code type-checks off macOS", () => {
    const tc = detectRustCompiler()
    if (!tc) return
    const root = mkdtempSync(join(tmpdir(), "sl-rust-maccheck-"))
    try {
      const sources = [
        { src: join(PLUGIN_SOURCE_DIR, "host", "vst3_host.rs"), args: ["--test"] },
        { src: join(PLUGIN_SOURCE_DIR, "host", "vst3_host.rs"), args: [] },
        ...["testgain", "testcrash"].map((n) => ({
          src: join(PLUGIN_SOURCE_DIR, "test-plugins", "vst3", `${n}.rs`), args: ["--crate-type", "cdylib"],
        })),
      ]
      for (const [i, { src, args }] of sources.entries()) {
        const out = join(root, `check-${i}.rmeta`)
        const build = Bun.spawnSync([tc.bin, "--edition", "2024", ...args, "--cfg", "soundloop_macos_check",
          "--emit=metadata", src, "-o", out])
        expect(build.exitCode, build.stderr.toString()).toBe(0)
        expect(build.stderr.toString()).not.toMatch(/never used|unused import/)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 60_000)

  exampleTest("a prebuilt CLAP host scans without Rust while VST3 is discovery-only", async () => {
    if (!hasPluginCompiler()) return
    const dir = mkdtempSync(join(tmpdir(), "sl-clap-only-"))
    const saved = process.env.SOUNDLOOP_RUSTC
    try {
      const built = buildPlugins({ cacheDir: join(dir, "build") })
      const home = join(dir, "home")
      mkdirSync(join(home, "plugins-build"), { recursive: true })
      copyFileSync(built.host, join(home, "plugins-build", HOST_BINARY_NAME))
      process.env.SOUNDLOOP_RUSTC = "none"
      resetCompilerDetectionForTests()
      const scan = await new Soundloop(home).scanPluginsLocal([join(built.dir, "test-plugins"), join(built.dir, "test-plugins", "vst3")]) as {
        plugins: { id: string; status: string }[]
      }
      expect(scan.plugins).toContainEqual(expect.objectContaining({ id: "clap:soundloop.testgain", status: "ok" }))
      expect(scan.plugins.find(p => p.id === "vst3:testgain")).toMatchObject({
        status: "unsupported",
        reason: { code: "UNSUPPORTED_FORMAT", message: expect.stringContaining("VST3 discovery only") },
      })
    } finally {
      if (saved === undefined) delete process.env.SOUNDLOOP_RUSTC
      else process.env.SOUNDLOOP_RUSTC = saved
      resetCompilerDetectionForTests()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)

  exampleTest("VST3 Rust build failures are not cached and are retried; CLAP keeps working", () => {
    if (!hasPluginCompiler() || process.platform === "win32") return // fake rustc wrapper is a POSIX shell script
    const root = mkdtempSync(join(tmpdir(), "soundloop-platform-rustc-"))
    const saved = { TMPDIR: process.env.TMPDIR, SOUNDLOOP_RUSTC: process.env.SOUNDLOOP_RUSTC }
    const restore = (k: keyof typeof saved): void => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    try {
      const real = detectRustCompiler()!.bin
      // Private shared cache so this test neither reuses nor pollutes the suite-wide one.
      process.env.TMPDIR = join(root, "tmp")
      mkdirSync(process.env.TMPDIR)
      const fakeRustc = join(root, "broken-rustc")
      process.env.SOUNDLOOP_RUSTC = fakeRustc
      for (const version of ["1.84.1", "1.93.1"]) {
        // Too old, or a proxy with no working toolchain behind it.
        writeFileSync(fakeRustc, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'rustc ${version}'; exit 0; fi\nexit 1\n`)
        chmodSync(fakeRustc, 0o755)
        resetCompilerDetectionForTests()
        expect(detectRustCompiler()).toBeNull()
      }
      writeFileSync(fakeRustc, `#!/bin/sh
for a in "$@"; do
  case "$a" in
    *vst3_host.rs|*test-plugins/vst3/*) echo "simulated Rust build error" >&2; exit 1;;
  esac
done
exec "${real}" "$@"
`)
      chmodSync(fakeRustc, 0o755)
      const cacheDir = join(root, "build")
      const run = (rustc: string): { r: ReturnType<typeof buildPlugins>; logs: string[] } => {
        process.env.SOUNDLOOP_RUSTC = rustc
        resetCompilerDetectionForTests()
        const logs: string[] = []
        return { r: buildPlugins({ cacheDir, log: (l) => logs.push(l) }), logs }
      }

      // 1. A failing VST3 compile still yields working CLAP outputs and reports the diagnostics.
      const broken = run(fakeRustc)
      expect(broken.r.skipped).toBe(false)
      expect(broken.r.vst3Status).toBe("failed")
      expect(broken.r.vst3Error).toContain("simulated Rust build error")
      expect(existsSync(broken.r.host)).toBe(true)
      expect(existsSync(join(cacheDir, VST3_HOST_BINARY_NAME))).toBe(false)

      // 2. Failures are not cached: the next build retries the VST3 compile.
      const retry = run(fakeRustc)
      expect(retry.r.skipped).toBe(false)
      expect(retry.r.vst3Status).toBe("failed")
      expect(retry.logs.some((l) => l.includes("VST3 host build failed"))).toBe(true)
      expect(retry.r.vst3Error).toContain("simulated Rust build error")

      // 3. Even when rustc stays at the same path, a different build identity
      // must invalidate the shared CLAP binaries, not just retry VST3.
      writeFileSync(fakeRustc, `#!/bin/sh
if [ "$1" = --version ]; then echo 'rustc 1.94.0 (upgraded)'; exit 0; fi
exec "${real}" "$@"
`)
      const good = run(fakeRustc)
      expect(good.r.digest).not.toBe(broken.r.digest)
      expect(good.r.vst3Status).toBe("built")
      expect(good.r.vst3).not.toBeNull()
      expect(good.r.vst3Error).toBeNull()
      expect(existsSync(join(cacheDir, VST3_HOST_BINARY_NAME))).toBe(true)

      // No lock or work directories are left in the shared cache.
      const shared = join(process.env.TMPDIR, "soundloop-clap-cache")
      expect(readdirSync(shared).filter((n) => n.endsWith(".lock"))).toEqual([])
      for (const d of readdirSync(shared)) expect(readdirSync(join(shared, d)).filter((n) => n.startsWith(".work-"))).toEqual([])
    } finally {
      restore("TMPDIR")
      restore("SOUNDLOOP_RUSTC")
      resetCompilerDetectionForTests()
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})
