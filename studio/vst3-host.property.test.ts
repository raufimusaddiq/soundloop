// studio/vst3-host.property.test.ts — verification: out-of-process VST3
// hosting through the unified plugin runtime (scan -> resolve/pin -> PluginWorker
// -> vst3-host), native build + fault isolation, mixed CLAP+VST3 bounce.
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce } from "./bounce.ts"
import { projectPluginReason } from "./host.ts"
import {
  buildPlugins, hasPluginCompiler, HOST_BINARY_NAME, VST3_HOST_BINARY_NAME, vst3BundleBinary, vst3InfoPlist, type BuildResult, type Vst3Build,
} from "./plugins/build.ts"
import { createPluginDevice, PluginWorker, type PluginDeviceEntry } from "./plugins/client.ts"
import { describePlugin } from "./plugins/describe.ts"
import { hashBinaryFile } from "./plugins/resolve.ts"
import { defaultVst3Dirs, scanPlugins, type Inventory, type PluginInventoryEntry } from "./plugins/scan.ts"
import type { Score } from "./types.ts"

const SR = 48000

// Plugins are Cargo-free Rust (rustc --edition 2024). With rustc available,
// a VST3 build error is a test failure.
const have = hasPluginCompiler()
const vtest = have ? exampleTest : exampleTest.skip
const ctest = have ? exampleTest : exampleTest.skip

const tempDirs: string[] = []
function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(d)
  return d
}
afterAll(() => {
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* temp cleanup best-effort */ }
  }
})

let clapShared: { dir: string; built: BuildResult } | null = null
/** The Rust build may have produced only CLAP if VST3 failed. */
function clapBuild(): { dir: string; built: BuildResult } {
  if (!clapShared) {
    const dir = tempDir("soundloop-p3b-")
    clapShared = { dir, built: buildPlugins({ cacheDir: join(dir, "build") }) }
  }
  return clapShared
}
function built(): { dir: string; built: BuildResult; vst3: Vst3Build } {
  const { dir, built: b } = clapBuild()
  if (!b.vst3) throw new Error(`VST3 host/test plugins failed to build (${b.vst3Status}): ${b.vst3Error ?? "no detail"}`)
  return { dir, built: b, vst3: b.vst3 }
}

const vst3Dir = (): string => dirname(built().vst3.bundles.testgain)

/** Discovery-only stand-ins for the test bundles: directory layout + dummy module bytes. */
function syntheticBundles(root: string): string {
  const dir = join(root, "vst3")
  for (const n of ["testgain", "testcrash"]) {
    const module = vst3BundleBinary(join(dir, `${n}.vst3`))
    mkdirSync(dirname(module), { recursive: true })
    writeFileSync(module, `not a real ${n} module\n`)
  }
  return dir
}

/** Scan the clap test dir + the VST3 test dir through the real VST3_PATH delimiter parsing. */
let invCache: Inventory | null = null
async function inventory(): Promise<Inventory> {
  if (invCache) return invCache
  const { built: b } = built()
  const saved = process.env.VST3_PATH
  process.env.VST3_PATH = [vst3Dir(), join(vst3Dir(), "does-not-exist")].join(delimiter)
  try {
    const dirs = defaultVst3Dirs().filter((d) => d.startsWith(vst3Dir()))
    expect(dirs).toEqual([vst3Dir(), join(vst3Dir(), "does-not-exist")])
    invCache = await scanPlugins({
      hostPath: b.host,
      clapDirs: [join(b.dir, "test-plugins")],
      vst3Dirs: dirs, lv2Dirs: [],
      includeDefaults: false, write: false, timeoutMs: 5000,
    })
  } finally {
    if (saved === undefined) delete process.env.VST3_PATH
    else process.env.VST3_PATH = saved
  }
  return invCache
}
const vst3Entry = (inv: Inventory, name: string): PluginInventoryEntry => {
  const e = inv.plugins.find((p) => p.format === "vst3" && p.name === name)
  if (!e) throw new Error(`vst3 plugin ${name} not scanned: ${JSON.stringify(inv.plugins.map((p) => p.id))}`)
  return e
}
const GAIN = "Soundloop VST3 Test Gain"
const CRASH = "Soundloop VST3 Crash Test — 音"

function rms(buf: Float32Array): number {
  let s = 0
  for (const v of buf) s += v * v
  return Math.sqrt(s / Math.max(1, buf.length))
}

function vst3HostCount(): number {
  if (process.platform === "win32") {
    const r = Bun.spawnSync(["tasklist", "/FI", `IMAGENAME eq ${VST3_HOST_BINARY_NAME}`, "/FO", "CSV", "/NH"], { stdout: "pipe" })
    return new TextDecoder().decode(r.stdout).split(/\r?\n/).filter((l) => l.toLowerCase().includes(VST3_HOST_BINARY_NAME)).length
  }
  // Count only this suite's vst3-host (spawned by absolute path) so concurrent test processes don't skew it.
  const pattern = `^${built().vst3.host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`
  const r = Bun.spawnSync(["pgrep", "-f", pattern], { stdout: "pipe" })
  // BSD pgrep has no -c. Exit 1 means no matches; other errors must fail the check.
  if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(r.stderr.toString())
  return r.stdout.toString().split(/\r?\n/).filter(Boolean).length
}

describe("out-of-process VST3 hosting", () => {
  exampleTest("macOS bundle-entry load errors project to LOAD_FAILED without paths", () => {
    for (const raw of [
      "bundleEntry failed", "invalid CFBundleRef",
      "missing bundleEntry symbol (required on macOS)", "missing bundleExit symbol (required on macOS)",
      "CFBundleCreate failed for /Users/me/Library/Audio/Plug-Ins/VST3/A.vst3",
      "bundle /Users/me/A.vst3 has no executable",
      "bundle executable /Users/me/A.vst3/Contents/MacOS/B does not match module binary /Users/me/A.vst3/Contents/MacOS/A",
      "macOS VST3 module must be a .vst3 bundle or its Contents/MacOS/<executable>",
    ]) expect(projectPluginReason(raw, "plugin")).toEqual({ code: "LOAD_FAILED", message: "plugin failed to load" })
  })

  exampleTest("macOS test bundle Info.plist names the module binary as CFBundleExecutable", () => {
    for (const n of ["testgain", "testcrash"]) {
      const xml = vst3InfoPlist(n)
      expect(xml).toContain(`<key>CFBundleExecutable</key><string>${n}</string>`)
      expect(xml).toContain("<key>CFBundlePackageType</key><string>BNDL</string>")
    }
  })

  ctest("toolchain: Cargo-free rustc builds both CLAP and VST3 hosts and plugins", () => {
    const b = clapBuild().built
    expect(existsSync(b.host)).toBe(true)
    if (b.vst3Status !== "built") throw new Error(`VST3 build failed with rustc available: ${b.vst3Error}`)
    expect(b.vst3).not.toBeNull()
    expect(b.vst3Error).toBeNull()
    // Cache hit stays built and reports it.
    const again = buildPlugins({ cacheDir: b.dir })
    expect(again.skipped).toBe(true)
    expect(again.vst3Status).toBe("built")
  })

  vtest("native build: vst3-host + testgain/testcrash bundles", () => {
    const { vst3 } = built()
    expect(existsSync(vst3.host)).toBe(true)
    for (const n of ["testgain", "testcrash"] as const) {
      expect(statSync(vst3.bundles[n]).isDirectory()).toBe(true)
      expect(vst3.binaries[n]).toBe(vst3BundleBinary(vst3.bundles[n]))
      expect(statSync(vst3.binaries[n]).size).toBeGreaterThan(0)
      // macOS: CFBundle must resolve CFBundleExecutable to the pinned module binary.
      const plist = join(vst3.bundles[n], "Contents", "Info.plist")
      if (process.platform === "darwin") expect(readFileSync(plist, "utf8")).toBe(vst3InfoPlist(n))
      else expect(existsSync(plist)).toBe(false)
    }
    // Same control protocol as clap-host: ping/quit answer in JSON lines.
    const r = Bun.spawnSync([vst3.host], { stdin: Buffer.from('{"op":"ping"}\n{"op":"bogus"}\n{"op":"quit"}\n'), stdout: "pipe" })
    const lines = new TextDecoder().decode(r.stdout).trim().split(/\r?\n/)
    expect(JSON.parse(lines[0]!)).toEqual({ ok: true, pong: true })
    expect(JSON.parse(lines[1]!).code).toBe("UNKNOWN_OP")
    expect(JSON.parse(lines[2]!)).toEqual({ ok: true })
    expect(r.exitCode).toBe(0)
  })

  vtest("scan: narrow and Unicode-only VST3 classes are digest-pinned, VST3_PATH honoured", async () => {
    const { vst3 } = built()
    const inv = await inventory()
    const vst = inv.plugins.filter((p) => p.format === "vst3")
    expect(vst.map((p) => p.name).sort()).toEqual([CRASH, GAIN].sort())
    for (const e of vst) {
      expect(e.status).toBe("ok")
      expect(e.id).toMatch(/^vst3:[0-9a-f]{32}$/)
      expect(e.kind).toBe("effect")
      expect(e.vendor).toBe("Soundloop")
      expect(e.version).toBe("1.0.0")
      expect(e.ports?.audioInputs.map((p) => p.channels)).toEqual([2])
      expect(e.ports?.audioOutputs.map((p) => p.channels)).toEqual([2])
      expect(e.features).toEqual(["Fx"])
    }
    const g = vst3Entry(inv, GAIN)
    expect(g.params?.count).toBe(1)
    expect(g.path.toLowerCase()).toBe(vst3.binaries.testgain.toLowerCase()) // bundle resolved to its module binary
    expect(g.binaryDigest).toBe(createHash("sha256").update(readFileSync(vst3.binaries.testgain)).digest("hex"))
    expect(inv.trustedRoots?.some((r) => r.toLowerCase() === vst3Dir().toLowerCase())).toBe(true)
    expect(inv.blocklist.filter((x) => x.format === "vst3")).toEqual([])
    // CLAP entries coexist in the same inventory.
    expect(inv.plugins.some((p) => p.id === "clap:soundloop.testgain" && p.status === "ok")).toBe(true)
  })

  ctest("scan: junction/symlink escaping the trusted root is ignored; .lv2 stays discovery-only", async () => {
    const { built: b } = clapBuild()
    const root = tempDir("soundloop-p3b-esc-")
    try {
      const outside = join(root, "outside")
      const scanRoot = join(root, "scan")
      mkdirSync(outside, { recursive: true })
      mkdirSync(scanRoot, { recursive: true })
      const gainBundle = b.vst3 ? b.vst3.bundles.testgain : join(syntheticBundles(root), "testgain.vst3")
      cpSync(gainBundle, join(outside, "evil.vst3"), { recursive: true })
      symlinkSync(join(outside, "evil.vst3"), join(scanRoot, "evil.vst3"), "junction")
      const lv2 = join(root, "lv2", "demo.lv2")
      mkdirSync(lv2, { recursive: true })
      writeFileSync(join(lv2, "manifest.ttl"), "<urn:soundloop:demo> a lv2:Plugin .\n")
      const inv = await scanPlugins({
        hostPath: b.host, clapDirs: [], vst3Dirs: [scanRoot], lv2Dirs: [join(root, "lv2")],
        includeDefaults: false, write: false, timeoutMs: 5000,
      })
      expect(inv.plugins.filter((p) => p.format === "vst3")).toEqual([])
      const lv = inv.plugins.find((p) => p.format === "lv2")
      expect(lv?.status).toBe("unsupported")
      expect(lv?.reason).toMatch(/discovery only/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  ctest("without vst3-host built, .vst3 stays discovery-only (unsupported)", async () => {
    // Real bundles when built, synthetic ones otherwise.
    const { built: b } = clapBuild()
    const lonely = tempDir("soundloop-p3b-nohost-")
    try {
      const host = join(lonely, HOST_BINARY_NAME)
      cpSync(b.host, host)
      expect(existsSync(join(lonely, VST3_HOST_BINARY_NAME))).toBe(false)
      const bundleDir = b.vst3 ? dirname(b.vst3.bundles.testgain) : syntheticBundles(lonely)
      const inv = await scanPlugins({
        hostPath: host, clapDirs: [], vst3Dirs: [bundleDir], lv2Dirs: [], includeDefaults: false, write: false,
      })
      const e = inv.plugins.filter((p) => p.format === "vst3")
      expect(e.map((x) => x.id).sort()).toEqual(["vst3:testcrash", "vst3:testgain"])
      for (const x of e) { expect(x.status).toBe("unsupported"); expect(x.reason).toMatch(/discovery only/) }
      if (b.vst3) expect(existsSync(b.vst3.host)).toBe(true)
    } finally {
      rmSync(lonely, { recursive: true, force: true })
    }
  })

  vtest("describe + pin: live params through vst3-host, wrong digest rejected", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const g = vst3Entry(inv, GAIN)
    const d = describePlugin(g.id, { inventory: inv, hostPath: b.host })
    expect(d.format).toBe("vst3")
    expect(d.kind).toBe("effect")
    expect(d.total).toBe(1)
    const p = d.params[0]!
    expect([p.id, p.name, p.min, p.max, p.default, p.current]).toEqual(["1", "Gain", -60, 24, 0, 0])
    expect(p.automatable).toBe(true)
    expect(d.latency).toBe(0)
    let code = ""
    try {
      describePlugin(g.id, { inventory: inv, hostPath: b.host, pinnedDigest: "0".repeat(64) })
    } catch (e) { code = (e as { code?: string }).code ?? "" }
    expect(code).toBe("PLUGIN_MISMATCH")
  })

  const makeGain = (inv: Inventory, hostPath: string, params: Record<string, number> = {}, id = "g", state?: string): ReturnType<typeof createPluginDevice> =>
    createPluginDevice(vst3Entry(inv, GAIN) as PluginDeviceEntry, params, SR, {
      deviceId: id, hostPath, inventory: inv, trustedRoots: inv.trustedRoots, timeoutMs: 5000, startupTimeoutMs: 15000, state,
    })

  vtest("process: gain accuracy and block-split invariance", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const N = 1000
    const input = Float32Array.from({ length: N }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR))
    const render = (blocks: number[], gainDb: number): [Float32Array, Float32Array] => {
      const dev = makeGain(inv, b.host, { "1": gainDb })
      try {
        const L = new Float32Array(N), R = new Float32Array(N)
        let at = 0
        for (const n of blocks) {
          const l = input.slice(at, at + n), r = input.slice(at, at + n).map((v) => -v)
          dev.process(l, r, {})
          L.set(l, at); R.set(r, at)
          at += n
        }
        expect(at).toBe(N)
        return [L, R]
      } finally { dev.dispose() }
    }
    for (const gainDb of [-6, 0, 12.5]) {
      const [L, R] = render([N], gainDb)
      const k = 10 ** (gainDb / 20)
      for (let i = 0; i < N; i++) {
        expect(L[i]).toBeCloseTo(input[i]! * k, 5)
        expect(R[i]).toBeCloseTo(-input[i]! * k, 5)
      }
    }
    const whole = render([N], -6)
    for (const split of [[500, 500], [333, 333, 334], [1, 999], Array<number>(10).fill(100)]) {
      const parts = render(split, -6)
      expect(Buffer.from(parts[0].buffer).equals(Buffer.from(whole[0].buffer))).toBe(true)
      expect(Buffer.from(parts[1].buffer).equals(Buffer.from(whole[1].buffer))).toBe(true)
    }
  })

  vtest("state save/load is deterministic and restores parameters", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const dev = makeGain(inv, b.host, { "1": -12 })
    try {
      const a = dev.saveState()
      expect(dev.saveState()).toBe(a)
      expect(Buffer.from(a, "base64").length).toBeGreaterThan(8)
      dev.setParam("1", 6)
      dev.loadState(a)
      expect(dev.params["1"]).toBeCloseTo(-12, 9)
      expect(dev.saveState()).toBe(a)
    } finally { dev.dispose() }
    // A fresh device given the saved state starts from it; explicit params still win.
    const saved = (() => { const d = makeGain(inv, b.host, { "1": -12 }); try { return d.saveState() } finally { d.dispose() } })()
    const restored = makeGain(inv, b.host, {}, "restored", saved)
    try {
      expect(restored.params["1"]).toBeCloseTo(-12, 9)
      expect(restored.saveState()).toBe(saved)
    } finally { restored.dispose() }
  })

  vtest("MIDI CC and parameter automation reach the plugin (IMidiMapping / IParameterChanges)", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const dev = makeGain(inv, b.host)
    try {
      const cc = new Float32Array(256).fill(0.25), ccR = new Float32Array(256).fill(0.25)
      dev.process(cc, ccR, { events: [{ cc: 7, value: 64, offset: 0 }] } as never)
      const plain = -60 + (64 / 127) * 84 // CC7 -> normalized 64/127 -> -60..24 dB
      const expected = 0.25 * 10 ** (plain / 20)
      expect(cc[255]).toBeCloseTo(expected, 4)
      expect(ccR[255]).toBeCloseTo(expected, 4)
    } finally { dev.dispose() }
    // Sample-accurate automation: gain steps at frame 100 inside one block.
    const w = new PluginWorker({ hostPath: join(dirname(b.host), VST3_HOST_BINARY_NAME), pluginId: vst3Entry(inv, GAIN).id.slice(5), timeoutMs: 5000, trustedRoots: inv.trustedRoots })
    try {
      w.open(vst3Entry(inv, GAIN).path, vst3Entry(inv, GAIN).id.slice(5))
      w.activate(SR, 256)
      w.reset() // gain reports kNotImplemented on both start and restart
      const L = new Float32Array(200).fill(0.5), R = new Float32Array(200).fill(0.5)
      w.process(L, R, 200, [], [], [{ id: 1, value: -6, offset: 100 }])
      expect(L[99]).toBeCloseTo(0.5, 6)
      expect(L[100]).toBeCloseTo(0.5 * 10 ** (-6 / 20), 5)
      expect(L[199]).toBeCloseTo(0.5 * 10 ** (-6 / 20), 5)
    } finally { w.dispose() }
  })

  vtest("crash isolation: testcrash.vst3 dies alone, healthy sibling continues, no stray vst3-host", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const baseline = vst3HostCount()
    const healthy = makeGain(inv, b.host, { "1": -6 }, "healthy")
    const crash = createPluginDevice(vst3Entry(inv, CRASH) as PluginDeviceEntry, { "1": 1 }, SR, {
      deviceId: "vst3-crash", hostPath: b.host, inventory: inv, trustedRoots: inv.trustedRoots, timeoutMs: 3000, startupTimeoutMs: 15000,
    })
    const probe = (): number => {
      const l = new Float32Array(64).fill(0.25), r = new Float32Array(64).fill(0.25)
      healthy.process(l, r, {})
      return l[63]!
    }
    try {
      expect(probe()).toBeCloseTo(0.25 * 10 ** (-6 / 20), 5)
      let err: { code?: string; message?: string } = {}
      try { crash.process(new Float32Array(32), new Float32Array(32), {}) } catch (e) { err = e as typeof err }
      expect(err.code).toBe("PLUGIN_CRASHED")
      expect(err.message).toContain("vst3-crash")
      expect(probe()).toBeCloseTo(0.25 * 10 ** (-6 / 20), 5) // sibling unaffected
      expect(healthy.disposed).toBe(false)
      expect(vst3HostCount()).toBe(baseline + 1) // only the healthy host is left
    } finally {
      crash.dispose()
      healthy.dispose()
    }
    const deadline = Date.now() + 5000
    while (vst3HostCount() > baseline && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(vst3HostCount()).toBe(baseline)
  })

  vtest("hang isolation: testcrash.vst3 hang param times out and is reaped", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const baseline = vst3HostCount()
    const hang = createPluginDevice(vst3Entry(inv, CRASH) as PluginDeviceEntry, { "2": 1 }, SR, {
      deviceId: "vst3-hang", hostPath: b.host, inventory: inv, trustedRoots: inv.trustedRoots, timeoutMs: 300, startupTimeoutMs: 15000,
    })
    let code = ""
    try { hang.process(new Float32Array(32), new Float32Array(32), {}) } catch (e) { code = (e as { code?: string }).code ?? "" } finally { hang.dispose() }
    expect(code).toBe("PLUGIN_TIMEOUT")
    const deadline = Date.now() + 5000
    while (vst3HostCount() > baseline && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(vst3HostCount()).toBe(baseline)
  })

  vtest("mixed CLAP + VST3 score renders through bounce.ts", async () => {
    const { built: b } = built()
    const inv = await inventory()
    const g = vst3Entry(inv, GAIN)
    const score = (devices: Score["devices"]): Score => ({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }], gainDb: 0, pan: 0, mute: false }],
      devices,
      chains: [{ id: "c", owner: "lead", order: (devices ?? []).map((d) => d.id) }],
    })
    const clap = { id: "fx-clap", type: "plugin", plugin: "clap:soundloop.testgain", params: {} }
    const vst = { id: "fx-vst3", type: "plugin", plugin: g.id, params: { "1": -6 }, binaryDigest: g.binaryDigest }
    const opts = { untilFrame: SR, plugins: { hostPath: b.host, inventory: inv } }
    const clapOnly = await bounce(score([clap] as Score["devices"]), opts)
    const mixed = await bounce(score([clap, vst] as Score["devices"]), opts)
    expect(rms(clapOnly[0])).toBeGreaterThan(1e-4)
    expect(rms(mixed[0]) / rms(clapOnly[0])).toBeCloseTo(10 ** (-6 / 20), 2)
    // Deterministic across runs.
    const again = await bounce(score([clap, vst] as Score["devices"]), opts)
    expect(Buffer.from(again[0].buffer).equals(Buffer.from(mixed[0].buffer))).toBe(true)
  })

  vtest("hashBinaryFile pins the real module bytes of a bundle", async () => {
    const inv = await inventory()
    expect(hashBinaryFile(vst3Entry(inv, GAIN).path)).toBe(vst3Entry(inv, GAIN).binaryDigest!)
  })
})
