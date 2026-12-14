import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildPlugins, type BuildResult } from "./build.ts"
import { readInventory, scanPlugins, type Inventory, type PluginInventoryEntry } from "./scan.ts"
import { createPluginDevice, PluginError } from "./client.ts"
import { describePlugin } from "./describe.ts"
import { captureState, readStateObject, restoreState, stateHash, storeStateObject } from "./state.ts"
import { checkDeterminism, renderPlugin, renderPluginChain, stereoDigest } from "./freeze.ts"
import { automationToNative, isPluginDevice, validatePluginAutomation, validatePluginDevice } from "./score.ts"

const noGcc = Bun.which("gcc") === null
const work = mkdtempSync(join(tmpdir(), "soundloop-plugins-test-"))
const clapDir = join(work, "claps")

let built: BuildResult
let inventory: Inventory
let synthEntry: PluginInventoryEntry
let gainEntry: PluginInventoryEntry
let crashEntry: PluginInventoryEntry
const hostOpts = () => ({ hostPath: built.host })

beforeAll(async () => {
  if (noGcc) return
  built = buildPlugins({ cacheDir: join(work, "build") })
  mkdirSync(clapDir, { recursive: true })
  for (const name of ["testsynth", "testgain", "crash"] as const) {
    copyFileSync(built.plugins[name], join(clapDir, `${name}.clap`))
  }
  inventory = await scanPlugins({
    hostPath: built.host,
    clapDirs: [clapDir],
    vst3Dirs: [],
    lv2Dirs: [],
    write: false,
    timeoutMs: 3000,
  })
  synthEntry = inventory.plugins.find((p) => p.id === "clap:soundloop.testsynth")!
  gainEntry = inventory.plugins.find((p) => p.id === "clap:soundloop.testgain")!
  crashEntry = inventory.plugins.find((p) => p.id === "clap:soundloop.crash")!
})

afterAll(() => {
  rmSync(work, { recursive: true, force: true })
})

describe("build and scan", () => {
  test.skipIf(noGcc)("builds host + test plugins and skips when up to date", () => {
    expect(built.skipped).toBe(false)
    const again = buildPlugins({ cacheDir: join(work, "build") })
    expect(again.skipped).toBe(true)
    expect(again.host).toBe(built.host)
  })

  test.skipIf(noGcc)("scans three CLAP plugins into inventory with metadata", () => {
    expect(inventory.plugins.length).toBe(3)
    expect(inventory.blocklist.length).toBe(0)
    expect(synthEntry).toBeDefined()
    expect(synthEntry.format).toBe("clap")
    expect(synthEntry.status).toBe("ok")
    expect(synthEntry.kind).toBe("instrument")
    expect(synthEntry.headless).toBe(true)
    expect(synthEntry.name).toBe("Soundloop Test Synth")
    expect(synthEntry.vendor).toBe("Soundloop")
    expect(synthEntry.version).toBe("1.0.0")
    expect(synthEntry.binaryDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(synthEntry.params).toEqual({ count: 4 })
    expect(synthEntry.latency).toBe(0)
    expect(synthEntry.ports?.noteInputs).toBe(1)
    expect(synthEntry.ports?.audioOutputs[0].channels).toBe(2)
    expect(gainEntry.kind).toBe("effect")
    expect(gainEntry.params).toEqual({ count: 1 })
    expect(gainEntry.latency).toBe(64)
    expect(gainEntry.ports?.audioInputs[0].channels).toBe(2)
    expect(crashEntry.kind).toBe("effect")
    expect(crashEntry.params).toEqual({ count: 2 })
  })

  test.skipIf(noGcc)("writes inventory.json atomically and records VST3/LV2 unsupported entries", async () => {
    const vst3Root = join(work, "vst3")
    const lv2Root = join(work, "lv2")
    mkdirSync(join(vst3Root, "TinySynth.vst3"), { recursive: true })
    mkdirSync(join(lv2Root, "rev.lv2"), { recursive: true })
    writeFileSync(join(lv2Root, "rev.lv2", "manifest.ttl"),
      "@prefix lv2: <http://lv2plug.in/ns/lv2core#> .\n<http://example.org/rev> a lv2:Plugin ; lv2:minorVersion 1 .\n")
    const invPath = join(work, "inv", "inventory.json")
    const inv = await scanPlugins({
      hostPath: built.host,
      clapDirs: [clapDir],
      vst3Dirs: [vst3Root],
      lv2Dirs: [lv2Root],
      inventoryPath: invPath,
      timeoutMs: 3000,
    })
    expect(inv.plugins.length).toBe(5)
    const vst = inv.plugins.find((p) => p.format === "vst3")!
    expect(vst.status).toBe("unsupported")
    expect(vst.id).toBe("vst3:TinySynth")
    expect(vst.reason).toMatch(/g\+\+|cmake|VST3 SDK/)
    const lv2 = inv.plugins.find((p) => p.format === "lv2")!
    expect(lv2.status).toBe("unsupported")
    expect(lv2.id).toBe("lv2:http://example.org/rev")
    expect(lv2.reason).toMatch(/lilv/)
    const onDisk = readInventory(invPath)
    expect(onDisk.plugins.map((p) => p.id)).toEqual(inv.plugins.map((p) => p.id))
    expect(JSON.parse(readFileSync(invPath, "utf8")).version).toBe(1)
  })

  test.skipIf(noGcc)("blocklists crashing and hanging binaries with reasons", async () => {
    const badDir = join(work, "badclaps")
    mkdirSync(badDir, { recursive: true })
    copyFileSync(built.plugins.scancrash, join(badDir, "scancrash.clap"))
    const invCrash = await scanPlugins({
      hostPath: built.host, clapDirs: [badDir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 4000,
    })
    expect(invCrash.plugins.length).toBe(0)
    expect(invCrash.blocklist.length).toBe(1)
    expect(invCrash.blocklist[0].reason).toContain("crashed")
    expect(invCrash.blocklist[0].binaryDigest).toMatch(/^[0-9a-f]{64}$/)

    // hanging binary: fake host that never answers
    const hangHost = join(work, "hang-host.sh")
    writeFileSync(hangHost, "#!/bin/sh\nsleep 5\n")
    chmodSync(hangHost, 0o755)
    const invHang = await scanPlugins({
      hostPath: hangHost, clapDirs: [badDir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 150,
    })
    expect(invHang.plugins.length).toBe(0)
    expect(invHang.blocklist.length).toBe(1)
    expect(invHang.blocklist[0].reason).toContain("timed out")
  })
})

describe("describe", () => {
  test.skipIf(noGcc)("describes parameters and filters by query", () => {
    const res = describePlugin("clap:soundloop.testsynth", { inventory, ...hostOpts(), query: "cut" })
    expect(res.total).toBe(1)
    expect(res.params.length).toBe(1)
    const p = res.params[0]
    expect(p.id).toBe("1")
    expect(p.name).toBe("Cutoff")
    expect(p.module).toBe("Filter")
    expect(p.min).toBe(20)
    expect(p.max).toBe(20000)
    expect(p.default).toBe(4000)
    expect(p.current).toBe(4000)
    expect(p.stepped).toBe(false)
    expect(p.automatable).toBe(true)
    expect(res.kind).toBe("instrument")
    expect(res.headless).toBe(true)
  })

  test.skipIf(noGcc)("pages large parameter lists", () => {
    const all = describePlugin("clap:soundloop.testsynth", { inventory, ...hostOpts() })
    expect(all.total).toBe(4)
    expect(all.params.length).toBe(4)
    const page = describePlugin("clap:soundloop.testsynth", { inventory, ...hostOpts(), offset: 1, limit: 2 })
    expect(page.total).toBe(4)
    expect(page.params.map((p) => p.id)).toEqual(["2", "3"])
    const none = describePlugin("clap:soundloop.testsynth", { inventory, ...hostOpts(), query: "zzz" })
    expect(none.total).toBe(0)
    expect(none.params.length).toBe(0)
    expect(() => describePlugin("clap:soundloop.testsynth", { inventory, ...hostOpts(), offset: -1 }))
      .toThrow(RangeError)
    const stepped = describePlugin("clap:soundloop.crash", { inventory, ...hostOpts(), query: "crash" })
    expect(stepped.params[0].stepped).toBe(true)
    expect(stepped.params[0].choices).toEqual(["off", "on"])
  })

  test.skipIf(noGcc)("describe unsupported plugin reports UNSUPPORTED", () => {
    const inv: Inventory = {
      version: 1, updatedAt: new Date().toISOString(),
      plugins: [{
        id: "vst3:Tiny", format: "vst3", status: "unsupported", name: "Tiny", vendor: "", version: "",
        path: "/nonexistent", kind: "unknown", headless: false, reason: "VST3 not hosted: missing g++/cmake",
      }],
      blocklist: [],
    }
    try {
      describePlugin("vst3:Tiny", { inventory: inv, ...hostOpts() })
      throw new Error("should have thrown")
    } catch (e) {
      expect(e).toBeInstanceOf(PluginError)
      expect((e as PluginError).code).toBe("UNSUPPORTED")
    }
  })
})

describe("CLAP devices", () => {
  test.skipIf(noGcc)("testsynth renders non-silent audio and is deterministic", () => {
    const events = [
      { frame: 0, pitch: 60, velocity: 100, durationFrames: 1500 },
      { frame: 512, pitch: 67, velocity: 90, durationFrames: 1200 },
    ]
    const dev = createPluginDevice(synthEntry, {}, 48000, { ...hostOpts(), deviceId: "synth1", timeoutMs: 2000 })
    try {
      const [l, r] = renderPlugin(dev, { frames: 4096, events })
      let peak = 0
      let maxDiff = 0
      for (let i = 0; i < l.length; i++) {
        peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]))
        maxDiff = Math.max(maxDiff, Math.abs(l[i] - r[i]))
      }
      expect(peak).toBeGreaterThan(0.01)
      expect(maxDiff).toBeLessThan(1e-6)
      expect(dev.latency).toBe(0)
      expect(dev.telemetry().frames).toBe(4096)
    } finally { dev.dispose() }

    const det = checkDeterminism(
      () => createPluginDevice(synthEntry, {}, 48000, { ...hostOpts(), deviceId: "synth-det" }),
      { frames: 4096, events },
    )
    expect(det.deterministic).toBe(true)
    expect(det.digestA).toBe(det.digestB)
    expect(det.digestA).toMatch(/^[0-9a-f]{64}$/)
  })

  test.skipIf(noGcc)("testgain applies gain, reports latency 64 and setParam changes output", () => {
    const dev = createPluginDevice(gainEntry, { "1": 0 }, 48000, { ...hostOpts(), deviceId: "gain1" })
    try {
      expect(dev.latency).toBe(64)
      const L = new Float32Array(256), R = new Float32Array(256)
      L.fill(1); R.fill(0.5)
      dev.process(L, R, {})
      expect(L[0]).toBe(0) // 64-sample latency
      expect(L[63]).toBe(0)
      expect(L[64]).toBeCloseTo(1, 5)
      expect(L[255]).toBeCloseTo(1, 5)
      expect(R[64]).toBeCloseTo(0.5, 5)
      dev.setParam("1", -6)
      L.fill(1); R.fill(0.5)
      dev.process(L, R, {})
      const g = 10 ** (-6 / 20)
      expect(L[0]).toBeCloseTo(g, 5)
      expect(R[255]).toBeCloseTo(0.5 * g, 5)
      expect(dev.params["1"]).toBe(-6)
      expect(dev.telemetry().latency).toBe(64)
      expect(dev.telemetry().blocks).toBe(2)
    } finally { dev.dispose() }
  })

  test.skipIf(noGcc)("setParam changes testsynth output", () => {
    const low = createPluginDevice(synthEntry, { "1": 800 }, 48000, { ...hostOpts(), deviceId: "low" })
    const high = createPluginDevice(synthEntry, { "1": 12000 }, 48000, { ...hostOpts(), deviceId: "high" })
    try {
      const opts = { frames: 2048, events: [{ frame: 0, pitch: 60, velocity: 100, durationFrames: 800 }] }
      const a = renderPlugin(low, opts)
      const b = renderPlugin(high, opts)
      expect(stereoDigest(a[0], a[1])).not.toBe(stereoDigest(b[0], b[1]))
      high.setParam("1", 800)
      high.loadState(high.saveState())
      expect(high.params["1"]).toBe(800)
    } finally { low.dispose(); high.dispose() }
  })

  test.skipIf(noGcc)("state save -> load round trip reproduces output and is content-addressed", async () => {
    const src = createPluginDevice(synthEntry, { "1": 900, "2": 0.85, "3": 0.02, "4": 0.15 }, 48000,
      { ...hostOpts(), deviceId: "src" })
    const dst = createPluginDevice(synthEntry, {}, 48000, { ...hostOpts(), deviceId: "dst" })
    try {
      const captured = captureState(src)
      expect(captured.hash).toMatch(/^[0-9a-f]{64}$/)
      expect(captured.hash).toBe(stateHash(captured.blob))
      expect(captured.bytes).toBeGreaterThan(0)
      restoreState(dst, captured)
      expect(dst.params["1"]).toBe(900)
      expect(dst.params["2"]).toBeCloseTo(0.85, 6)
      const opts = { frames: 3072, events: [{ frame: 0, pitch: 60, velocity: 100, durationFrames: 1000 }] }
      const a = renderPlugin(src, opts)
      const b = renderPlugin(dst, opts)
      expect(stereoDigest(a[0], a[1])).toBe(stereoDigest(b[0], b[1]))

      const objectsDir = join(work, "objects")
      expect(await storeStateObject(objectsDir, captured)).toBe(captured.hash)
      expect(await readStateObject(objectsDir, captured.hash)).toBe(captured.blob)
      expect(await readStateObject(objectsDir, "0".repeat(64))).toBeNull()

      expect(() => restoreState(dst, { ...captured, hash: "f".repeat(64) })).toThrow(/hash mismatch/)
    } finally { src.dispose(); dst.dispose() }
  })

  test.skipIf(noGcc)("renderPluginChain composes instrument then latency-bearing effect", () => {
    const synth = createPluginDevice(synthEntry, {}, 48000, { ...hostOpts(), deviceId: "chain-synth" })
    const gain = createPluginDevice(gainEntry, { "1": -6 }, 48000, { ...hostOpts(), deviceId: "chain-gain" })
    try {
      const opts = { frames: 1024, events: [{ frame: 0, pitch: 60, velocity: 100, durationFrames: 400 }] }
      const [l, r] = renderPluginChain([synth, gain], opts)
      let peak = 0
      for (let i = 0; i < l.length; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]))
      expect(peak).toBeGreaterThan(0.001)
    } finally { synth.dispose(); gain.dispose() }
  })

  test.skipIf(noGcc)("crash plugin throws PLUGIN_CRASHED naming device and Bun survives", () => {
    const dev = createPluginDevice(crashEntry, {}, 48000,
      { ...hostOpts(), deviceId: "crash-device", timeoutMs: 5000 })
    try {
      dev.setParam("1", 1)
      let caught: PluginError | null = null
      try {
        dev.process(new Float32Array(256), new Float32Array(256), {})
      } catch (e) {
        caught = e as PluginError
      }
      expect(caught).toBeInstanceOf(PluginError)
      expect(caught!.code).toBe("PLUGIN_CRASHED")
      expect(caught!.device).toBe("crash-device")
      expect(caught!.plugin).toBe("clap:soundloop.crash")
      expect(caught!.message).toContain("crash-device")
      // subsequent call still fails cleanly; process is alive
      expect(() => dev.process(new Float32Array(256), new Float32Array(256), {})).toThrow(/crash-device/)
      expect(1 + 1).toBe(2)
    } finally { dev.dispose() }
  })

  test.skipIf(noGcc)("hang plugin throws PLUGIN_TIMEOUT within the block timeout", () => {
    const dev = createPluginDevice(crashEntry, {}, 48000,
      { ...hostOpts(), deviceId: "hang-device", timeoutMs: 250 })
    try {
      dev.setParam("2", 1)
      const t0 = performance.now()
      let caught: PluginError | null = null
      try {
        dev.process(new Float32Array(256), new Float32Array(256), {})
      } catch (e) {
        caught = e as PluginError
      }
      const elapsed = performance.now() - t0
      expect(caught).toBeInstanceOf(PluginError)
      expect(caught!.code).toBe("PLUGIN_TIMEOUT")
      expect(caught!.device).toBe("hang-device")
      expect(caught!.plugin).toBe("clap:soundloop.crash")
      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(1500)
    } finally { dev.dispose() }
  })
})

describe("score contract", () => {
  test("validatePluginDevice accepts valid plugin devices and rejects malformed ones", () => {
    const valid = {
      id: "bass-synth", type: "plugin", plugin: "clap:soundloop.testsynth", version: "1.0.0",
      params: { "1": 800, "2": 0.5 }, state: "a".repeat(64),
    }
    expect(validatePluginDevice(valid)).toEqual([])
    expect(isPluginDevice(valid)).toBe(true)
    expect(isPluginDevice({ id: "x", type: "stock.synth" })).toBe(false)
    expect(validatePluginDevice(null).length).toBe(1)
    expect(validatePluginDevice({ id: "x", type: "stock.synth", plugin: "clap:a" }).join(";")).toContain('type must be "plugin"')
    expect(validatePluginDevice({ id: "x", type: "plugin", plugin: "bad-id" }).join(";")).toContain("format")
    expect(validatePluginDevice({ id: "x", type: "plugin", plugin: "clap:a", params: { "1": "loud" } }).join(";")).toContain("finite number")
    expect(validatePluginDevice({ id: "x", type: "plugin", plugin: "clap:a", state: "abc" }).join(";")).toContain("sha256")
    expect(validatePluginDevice({ id: "x", type: "plugin", plugin: "clap:a", asset: "nope" }).join(";")).toContain("unknown field")
  })

  test("automation contract uses param IDs and normalized/native units", () => {
    const spec = { id: "1", name: "Cutoff", module: "Filter", min: 20, max: 20000, default: 4000, current: 4000, stepped: false, automatable: true }
    expect(automationToNative(0, spec, "normalized")).toBe(20)
    expect(automationToNative(0.5, spec, "normalized")).toBe(10010)
    expect(automationToNative(1, spec, "normalized")).toBe(20000)
    expect(automationToNative(250, spec, "native")).toBe(250)
    expect(automationToNative(99999, spec, "native")).toBe(20000)
    expect(() => automationToNative(0.5, spec, "bogus")).toThrow(RangeError)
    const stepped = { min: 0, max: 2, stepped: true }
    expect(automationToNative(0.4, stepped, "normalized")).toBe(1)
    expect(validatePluginAutomation({ device: "d", parameter: "1", unit: "normalized" }, [spec])).toEqual([])
    expect(validatePluginAutomation({ device: "d", parameter: "nope", unit: "normalized" }, [spec]).length).toBe(1)
    expect(validatePluginAutomation({ device: "d", parameter: "1", unit: "Hz" }, [spec]).length).toBe(1)
    const nonAuto = { ...spec, id: "2", automatable: false }
    expect(validatePluginAutomation({ device: "d", parameter: "2", unit: "normalized" }, [nonAuto]).length).toBe(1)
  })
})
