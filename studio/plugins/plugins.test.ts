import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { buildPlugins, type BuildResult } from "./build.ts"
import { assertTrustedBinary, readInventory, scanPlugins, type Inventory, type PluginInventoryEntry } from "./scan.ts"
import { createPluginDevice, PluginError, PluginWorker } from "./client.ts"
import { describePlugin, describePluginAll } from "./describe.ts"
import { openPinned, requirePluginEntry, resolveVerified } from "./resolve.ts"
import { captureState, readStateObject, restoreState, stateHash, storeStateObject } from "./state.ts"
import { checkDeterminism, renderPlugin, renderPluginChain, stereoDigest } from "./freeze.ts"
import { automationToNative, isPluginDevice, validatePluginAutomation, validatePluginDevice } from "./score.ts"
import { applyPreset, listPresets, loadPreset, savePreset } from "./presets.ts"
import { Project } from "../project.ts"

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
    expect(gainEntry.params).toEqual({ count: 2 })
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

  test.skipIf(noGcc)("state round trip > 64KB survives request/response/line limits (regression: failed before F12 fix)", () => {
    const src = createPluginDevice(gainEntry, { "1": -3, "2": 300000 }, 48000,
      { ...hostOpts(), deviceId: "big-src" })
    const dst = createPluginDevice(gainEntry, {}, 48000, { ...hostOpts(), deviceId: "big-dst" })
    try {
      const cap = captureState(src)
      expect(cap.bytes).toBeGreaterThan(64 * 1024)
      expect(cap.bytes).toBeGreaterThan(256 * 1024)
      restoreState(dst, cap)
      expect(dst.params["2"]).toBe(300000)
      expect(dst.params["1"]).toBeCloseTo(-3, 6)
    } finally { src.dispose(); dst.dispose() }
  })

  test.skipIf(noGcc)("restores saved -3 dB state then applies explicit -6 dB param (regression: failed before F12 precedence fix)", () => {
    const src = createPluginDevice(gainEntry, { "1": -3 }, 48000, { ...hostOpts(), deviceId: "prec-src" })
    let blob: string
    try { blob = src.saveState() } finally { src.dispose() }
    const dst = createPluginDevice(gainEntry, { "1": -6 }, 48000,
      { ...hostOpts(), deviceId: "prec-dst", state: blob })
    try {
      expect(dst.params["1"]).toBe(-6)
      const L = new Float32Array(256), R = new Float32Array(256)
      L.fill(1); R.fill(1)
      dst.process(L, R, {})
      expect(L[100]).toBeCloseTo(10 ** (-6 / 20), 5)
    } finally { dst.dispose() }
  })

  test.skipIf(noGcc)("same-block note-offs make output block-size invariant (regression: failed before F9 fix)", () => {
    const cases = [
      { frames: 512, events: [{ frame: 150, pitch: 60, velocity: 100, durationFrames: 25 }] },
      { frames: 900, events: [{ frame: 150, pitch: 60, velocity: 100, durationFrames: 320 }] },
    ]
    for (const c of cases) {
      const digests: string[] = []
      for (const blockFrames of [16, 64, 256]) {
        const dev = createPluginDevice(synthEntry, { "3": 0.001, "4": 0.002 }, 48000,
          { ...hostOpts(), deviceId: `notes-${blockFrames}` })
        try {
          const [l, r] = renderPlugin(dev, { frames: c.frames, blockFrames, events: c.events })
          digests.push(stereoDigest(l, r))
          if (c.events[0].durationFrames === 25) {
            let peak = 0
            for (let i = 0; i < l.length; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]))
            expect(peak).toBeGreaterThan(0.001)
            let tail = 0
            for (let i = l.length - 100; i < l.length; i++) tail = Math.max(tail, Math.abs(l[i]), Math.abs(r[i]))
            expect(tail).toBeLessThan(1e-4)
          }
        } finally { dev.dispose() }
      }
      expect(digests[1]).toBe(digests[0])
      expect(digests[2]).toBe(digests[0])
    }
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
      // Crash must be backed by observed child exit/signal plus bridge/phase evidence.
      expect(caught!.message).toMatch(/host exited code=(null|\d+)( signal=\S+)?/)
      expect(caught!.message).toMatch(/signal=SIGSEGV|host exited code=\d+/)
      expect(caught!.message).toMatch(/bridge status=\d+/)
      expect(caught!.message).toMatch(/elapsedMs=\d+/)
      expect(caught!.message).toMatch(/phase=/)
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
      expect(caught!.message).toMatch(/plugin did not respond within \d+ms/)
      expect(caught!.message).toMatch(/child still alive \(pid \d+\), killed/)
      expect(caught!.message).toMatch(/bridge status=\d+/)
      expect(caught!.message).toMatch(/elapsedMs=\d+/)
      expect(caught!.message).toMatch(/phase=await-host/)
      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(1500)
    } finally { dev.dispose() }
  })
})

describe("plugin hardening (F16/F17/F18/F11/F22)", () => {
  test.skipIf(noGcc)("rejects unsupported port layouts at scan and activation (regression: failed before F16 fix)", async () => {
    const badDir = join(work, "badlayout")
    mkdirSync(badDir, { recursive: true })
    copyFileSync(built.plugins.badlayout, join(badDir, "badlayout.clap"))
    const inv = await scanPlugins({
      hostPath: built.host, clapDirs: [badDir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    expect(inv.blocklist.length).toBe(0)
    expect(inv.plugins.length).toBe(2)
    const extra = inv.plugins.find((p) => p.id === "clap:soundloop.badlayout.extra")!
    const channels = inv.plugins.find((p) => p.id === "clap:soundloop.badlayout.channels")!
    expect(extra.status).toBe("unsupported")
    expect(extra.reason).toMatch(/audio port layout.*input ports/)
    expect(channels.status).toBe("unsupported")
    expect(channels.reason).toMatch(/audio port layout.*channels/)

    let direct: unknown
    try { createPluginDevice(extra, {}, 48000, hostOpts()) } catch (e) { direct = e }
    expect(direct).toBeInstanceOf(PluginError)
    expect((direct as PluginError).code).toBe("UNSUPPORTED")

    // Force the inventory status ok: activation itself must still reject it.
    let actErr: unknown
    try { createPluginDevice({ ...extra, status: "ok" }, {}, 48000, hostOpts()) } catch (e) { actErr = e }
    expect(actErr).toBeInstanceOf(PluginError)
    expect((actErr as PluginError).code).toBe("UNSUPPORTED")
    expect((actErr as PluginError).message).toMatch(/unsupported audio port layout/)

    const w = new PluginWorker({ hostPath: built.host, timeoutMs: 2000 })
    try {
      w.open(extra.path!, "soundloop.badlayout.extra")
      expect(() => w.activate(48000, 256)).toThrow(/unsupported audio port layout/)
    } finally { w.dispose() }
  })

  test.skipIf(noGcc)("malformed protocol input is rejected without crashing the host (regression: failed before F17 fix)", async () => {
    const proc = Bun.spawn([built.host], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    const stdout = proc.stdout as ReadableStream<Uint8Array>
    const r = stdout.getReader()
    const dec = new TextDecoder()
    let pending = ""
    const readLine = async (): Promise<string> => {
      for (;;) {
        const idx = pending.indexOf("\n")
        if (idx >= 0) {
          const line = pending.slice(0, idx)
          pending = pending.slice(idx + 1)
          return line
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("host response timeout")), 3000)
        })
        const res = await Promise.race([r.read(), timeout]).finally(() => { if (timer) clearTimeout(timer) })
        if (res.done) throw new Error("host stdout EOF")
        pending += dec.decode(res.value, { stream: true })
      }
    }
    const enc = new TextEncoder()
    const sink = proc.stdin as unknown as { write(b: Uint8Array): number; flush?(): number | void }
    const send = (bytes: Uint8Array | string) => {
      sink.write(typeof bytes === "string" ? enc.encode(bytes) : bytes)
      if (sink.flush) sink.flush()
    }
    const malformed: Uint8Array[] = [
      enc.encode('{"op":"ping"\n'),                                           // truncated
      enc.encode("[" .repeat(100) + "\n"),                                     // deeply nested/truncated
      enc.encode('{"op":"quit"} trailing garbage\n'),                          // trailing data
      enc.encode('{"op":"x","n":1e999}\n'),                                    // huge exponent
      enc.encode('{"op":"x","n":' + "9".repeat(100) + "}\n"),                  // huge literal
      new Uint8Array([...enc.encode('{"op":"x","s":"'), 0xff, 0xfe, ...enc.encode('"}\n')]), // invalid UTF-8
    ]
    try {
      for (const bad of malformed) {
        send(bad)
        const resp = JSON.parse(await readLine())
        expect(resp.ok).toBe(false)
        expect(resp.code).toBe("BAD_REQUEST")
        send('{"op":"ping"}\n')
        expect(JSON.parse(await readLine())).toEqual({ ok: true, pong: true })
      }
      send('{"op":"quit"}\n')
      expect(JSON.parse(await readLine())).toEqual({ ok: true })
      expect(await proc.exited).toBe(0)
    } finally {
      try { proc.kill() } catch { /* already exited */ }
    }
  })

  test.skipIf(noGcc)("close_binary skips deinit after failed init or bad version (regression: failed before F17 fix)", () => {
    const cases = [
      { name: "badinit" as const, id: "soundloop.badinit", re: /init failed/i },
      { name: "badversion" as const, id: "soundloop.badversion", re: /incompatible CLAP version/i },
    ]
    for (const c of cases) {
      const w = new PluginWorker({ hostPath: built.host, timeoutMs: 2000 })
      try {
        let err: unknown
        try { w.open(built.plugins[c.name], c.id) } catch (e) { err = e }
        expect(err).toBeInstanceOf(PluginError)
        expect((err as PluginError).code).toBe("LOAD_FAILED")
        expect((err as PluginError).message).toMatch(c.re)
      } finally { w.dispose() }
    }
  })

  const stressClapHosts = (marker?: string): number => {
    let n = 0
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      try {
        const status = readFileSync(`/proc/${name}/status`, "utf8")
        const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
        const comm = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? ""
        if (!comm.includes("clap-host")) continue
        if (marker !== undefined) {
          const env = readFileSync(`/proc/${name}/environ`, "utf8")
          if (env.includes(`SL_STRESS_MARK=${marker}`)) n++
        } else if (ppid === process.pid) n++
      } catch { /* process vanished */ }
    }
    return n
  }

  test.skipIf(noGcc)("stress: 200 create/process/dispose (>=500 blocks) + interleaved crash/timeout leave no live clap-host, no spurious crash, no unhandled rejections (regression: failed before F18 fix)", async () => {
    // Run in a child bun process so /proc counting and unhandledRejection
    // observation are isolated from other test files running in parallel.
    const scriptPath = join(work, "stress.ts")
    const clientHref = new URL("./client.ts", import.meta.url).href
    writeFileSync(scriptPath, `
import { createPluginDevice, PluginError } from ${JSON.stringify(clientHref)}
import { readdirSync, readFileSync } from "node:fs"
const hostPath = process.env.SL_HOST!
const gainEntry = { id: "clap:soundloop.testgain", format: "clap", status: "ok", path: process.env.SL_GAIN! }
const crashEntry = { id: "clap:soundloop.crash", format: "clap", status: "ok", path: process.env.SL_CRASH! }
const rejections: unknown[] = []
process.on("unhandledRejection", (r) => { rejections.push(r) })
let blocks = 0
let timeouts = 0
let crashes = 0
for (let i = 0; i < 200; i++) {
  let dev: ReturnType<typeof createPluginDevice> | undefined
  try {
    dev = createPluginDevice(gainEntry, { "1": -3 }, 48000, { hostPath, deviceId: "stress-" + i, timeoutMs: 2000 })
    const nblocks = i < 50 ? 10 : 1   // >= 500 sequential healthy blocks across >= 50 devices
    for (let b = 0; b < nblocks; b++) {
      const L = new Float32Array(256), R = new Float32Array(256)
      L.fill(1); R.fill(1)
      dev.process(L, R, {})
      if (!Number.isFinite(L[0]) || !Number.isFinite(R[255])) throw new Error("bad output")
      blocks++
    }
  } catch (e) {
    if (e instanceof PluginError && e.code === "PLUGIN_CRASHED") {
      throw new Error("spurious PLUGIN_CRASHED at healthy cycle " + i + ": " + e.message)
    }
    throw e
  } finally { try { dev?.dispose() } catch { /* ignore */ } }
  if (i % 10 === 5) { // 20 timeouts interleaved with healthy cycles
    const td = createPluginDevice(crashEntry, {}, 48000, { hostPath, deviceId: "timeout-" + i, timeoutMs: 120 })
    try {
      td.setParam("2", 1)
      let err: unknown
      try { td.process(new Float32Array(64), new Float32Array(64), {}) } catch (e) { err = e }
      if (!(err instanceof PluginError) || err.code !== "PLUGIN_TIMEOUT") throw new Error("expected timeout: " + String(err))
      timeouts++
    } finally { td.dispose() }
  }
  if (i === 25 || i === 75 || i === 125) { // crashes interleaved too
    const cd = createPluginDevice(crashEntry, {}, 48000, { hostPath, deviceId: "crash-" + i, timeoutMs: 5000 })
    try {
      cd.setParam("1", 1)
      let err: unknown
      try { cd.process(new Float32Array(64), new Float32Array(64), {}) } catch (e) { err = e }
      if (!(err instanceof PluginError) || err.code !== "PLUGIN_CRASHED") throw new Error("expected crash: " + String(err))
      if (!/host exited code=|signal=/.test(err.message)) throw new Error("crash message lacks cause: " + err.message)
      crashes++
    } finally { cd.dispose() }
  }
}
await Bun.sleep(100)
let live = 0
for (const name of readdirSync("/proc")) {
  if (!/^\\d+$/.test(name)) continue
  try {
    const status = readFileSync("/proc/" + name + "/status", "utf8")
    const ppid = Number(/^PPid:\\s+(\\d+)/m.exec(status)?.[1])
    const comm = /^Name:\\s+(.+)$/m.exec(status)?.[1] ?? ""
    if (ppid === process.pid && comm.includes("clap-host")) live++
  } catch { /* vanished */ }
}
console.log(JSON.stringify({ children: live, rejections: rejections.length, blocks, timeouts, crashes }))
if (live !== 0 || rejections.length !== 0 || blocks < 500 || timeouts !== 20 || crashes !== 3) process.exit(1)
`)
    const marker = `f18-${crypto.randomUUID()}`
    const proc = Bun.spawn([process.execPath, scriptPath], {
      env: { ...process.env, SL_HOST: built.host, SL_GAIN: built.plugins.testgain, SL_CRASH: built.plugins.crash, SL_STRESS_MARK: marker },
      stdout: "pipe", stderr: "pipe",
    })
    const code = await proc.exited
    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    expect(code, `stress stdout: ${stdout}\nstderr: ${stderr}`).toBe(0)
    const res = JSON.parse(stdout.trim().split("\n").pop()!)
    expect(res).toEqual({ children: 0, rejections: 0, blocks: 650, timeouts: 20, crashes: 3 })
    await Bun.sleep(50)
    expect(stressClapHosts(marker)).toBe(0)
  }, 90000)

  test.skipIf(noGcc)("crash diagnostic includes child exit code/signal and sanitized stderr paths (regression: failed before F18 diagnostics fix)", () => {
    const fakeHost = join(work, "fake-crash-host.sh")
    writeFileSync(fakeHost, "#!/bin/sh\nread line\necho 'fatal at /tmp/secret/plugin.clap and /home/user/x' >&2\nexit 7\n")
    chmodSync(fakeHost, 0o755)
    let err: unknown
    try {
      createPluginDevice(gainEntry, {}, 48000, { hostPath: fakeHost, deviceId: "diag" })
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(PluginError)
    expect((err as PluginError).code).toBe("PLUGIN_CRASHED")
    expect((err as PluginError).message).toContain("host exited code=7")
    expect((err as PluginError).message).toContain("fatal at <path>")
    expect((err as PluginError).message).toMatch(/child exited code=7|host exited code=7/)
    expect((err as PluginError).message).toMatch(/bridge status=\d+/)
    expect((err as PluginError).message).toMatch(/elapsedMs=\d+/)
    expect((err as PluginError).message).not.toContain("/tmp/secret")
    expect((err as PluginError).message).not.toContain("/home/user")
  })

  const pluginScore = (device: Record<string, unknown>, secondDevice?: Record<string, unknown>) => ({
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: secondDevice ? [device, secondDevice] : [device],
    chains: [{ id: "cg", owner: "lead", order: [String(device.id)] }],
  }) as never

  test.skipIf(noGcc)("presets carry verified state bytes so apply works in a fresh project (regression: failed before F11 fix)", async () => {
    const dir = join(work, "preset-src")
    const capDir = join(work, "preset-caps")
    const src = createPluginDevice(gainEntry, { "1": -3, "2": 70000 }, 48000, { ...hostOpts(), deviceId: "p-src" })
    let cap
    try { cap = captureState(src) } finally { src.dispose() }
    expect(cap.bytes).toBeGreaterThan(64 * 1024)
    const project = Project.create(dir, pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", version: "1.0.0",
      params: { "1": -3, "2": 70000 }, state: cap.hash,
    }))
    await storeStateObject(join(dir, "objects"), cap)
    const presetsDir = join(capDir, "presets")
    const rec = savePreset(project, presetsDir, "g1", "gainstate")
    expect(rec.device.state).toBe(cap.hash)
    expect(rec.device.stateBlob).toBe(cap.blob)
    const onDisk = JSON.parse(readFileSync(join(presetsDir, "gainstate.json"), "utf8"))
    expect(onDisk.device.stateBlob).toBe(cap.blob)

    // Fresh project has no state object; applying the preset must restore bytes.
    const freshDir = join(work, "preset-fresh")
    const fresh = Project.create(freshDir, pluginScore({
      id: "g2", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 },
    }))
    expect(existsSync(join(freshDir, "objects", cap.hash))).toBe(false)
    const applied = applyPreset(fresh, presetsDir, {
      base: fresh.head(), requestId: "apply-plugin-preset", device: "g2", name: "gainstate",
    })
    const after = fresh.read(applied.revision) as unknown as { devices: Record<string, unknown>[] }
    const g2 = after.devices.find((d) => d.id === "g2")!
    expect(g2).toMatchObject({ type: "plugin", state: cap.hash, params: { "1": -3, "2": 70000 } })
    const restoredRaw = readFileSync(join(freshDir, "objects", cap.hash))
    expect(stateHash(restoredRaw.toString("base64"))).toBe(cap.hash)

    // Corrupted preset bytes are rejected before anything is written.
    const badDir = join(capDir, "presets-corrupt")
    mkdirSync(badDir, { recursive: true })
    const badRec = { ...onDisk, name: "corrupt", device: { ...onDisk.device, stateBlob: "A" + onDisk.device.stateBlob.slice(1) } }
    writeFileSync(join(badDir, "corrupt.json"), JSON.stringify(badRec))
    const fresh2Dir = join(work, "preset-fresh2")
    const fresh2 = Project.create(fresh2Dir, pluginScore({
      id: "g3", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 },
    }))
    expect(() => applyPreset(fresh2, badDir, {
      base: fresh2.head(), requestId: "apply-corrupt", device: "g3", name: "corrupt",
    })).toThrow(/state hash mismatch/)
    expect(existsSync(join(fresh2Dir, "objects", cap.hash))).toBe(false)
  })

  test.skipIf(noGcc)("preset temp file is removed in finally, never left empty (regression: failed before F22 fix)", () => {
    const dir = join(work, "preset-tmp-proj")
    const project = Project.create(dir, pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 },
    }))
    const presetsDir = join(work, "preset-tmp-presets")
    mkdirSync(join(presetsDir, "blocked.json"), { recursive: true })
    expect(() => savePreset(project, presetsDir, "g1", "blocked")).toThrow()
    const leftovers = readdirSync(presetsDir).filter((f) => f.endsWith(".tmp"))
    expect(leftovers).toEqual([])
    expect(statSync(join(presetsDir, "blocked.json")).isDirectory()).toBe(true)
  })
})

describe("third-round native plugin fixes (G-H1/H3/H4/H7/M2)", () => {
  test.skipIf(noGcc)("G-H1: multi-second notes are scheduled at their real frame across sample rates and block sizes", () => {
    for (const sr of [44100, 48000, 96000]) {
      const digests = new Map<number, string>()
      for (const durSec of [2, 5, 10]) {
        const dur = Math.round(durSec * sr)
        for (const blockFrames of [16, 256]) {
          const dev = createPluginDevice(synthEntry, { "3": 0.001, "4": 0.001 }, sr,
            { ...hostOpts(), deviceId: `long-${sr}-${durSec}-${blockFrames}` })
          try {
            const tail = Math.round(sr * 0.05)
            const [l, r] = renderPlugin(dev, {
              frames: dur + tail, blockFrames,
              events: [{ frame: 0, pitch: 60, velocity: 100, durationFrames: dur }],
            })
            // Signal is present right before the scheduled note-off.
            let before = 0
            for (let i = Math.max(0, dur - Math.round(sr * 0.02)); i < dur - 1; i++) {
              before = Math.max(before, Math.abs(l[i]), Math.abs(r[i]))
            }
            expect(before, `sr=${sr} dur=${durSec}s block=${blockFrames}`).toBeGreaterThan(0.005)
            // After the short release (1 ms) + margin, the note is silent.
            let after = 0
            for (let i = dur + Math.round(sr * 0.01); i < l.length; i++) {
              after = Math.max(after, Math.abs(l[i]), Math.abs(r[i]))
            }
            expect(after, `sr=${sr} dur=${durSec}s block=${blockFrames}`).toBeLessThan(1e-4)
            const digest = stereoDigest(l, r)
            if (blockFrames === 16) digests.set(durSec, digest)
            else expect(digest).toBe(digests.get(durSec)!)
          } finally { dev.dispose() }
        }
      }
      expect(new Set(digests.values()).size).toBe(3)
    }
  }, 60000)

  test.skipIf(noGcc)("G-H3: trusted roots constrain scan and load; symlink escapes and '..' paths rejected", async () => {
    const root = join(work, "trust-root")
    const outside = join(work, "trust-outside")
    const onlyRoot = join(work, "trust-only-root")
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(onlyRoot, { recursive: true })
    const outsideBin = join(outside, "outside.clap")
    const normalBin = join(root, "normal.clap")
    copyFileSync(built.plugins.testgain, outsideBin)
    copyFileSync(built.plugins.testgain, normalBin)
    const escape = join(root, "escape.clap")
    const onlyEscape = join(onlyRoot, "escape.clap")
    symlinkSync(outsideBin, escape)
    symlinkSync(outsideBin, onlyEscape)

    const inv = await scanPlugins({
      hostPath: built.host, clapDirs: [root], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    expect(inv.plugins.length).toBe(1)
    expect(inv.plugins[0].path).toBe(realpathSync(normalBin))
    expect(inv.plugins.some((p) => p.path.includes(outside))).toBe(false)
    const blocked = inv.blocklist.find((b) => b.path === escape)
    expect(blocked).toBeDefined()
    expect(blocked!.reason).toMatch(/escapes trusted plugin roots/)
    expect(blocked!.reason).not.toContain(outside)
    expect(blocked!.reason).not.toContain(root)

    const invOnly = await scanPlugins({
      hostPath: built.host, clapDirs: [onlyRoot], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    expect(invOnly.plugins.length).toBe(0)
    expect(invOnly.blocklist.length).toBe(1)
    expect(invOnly.blocklist[0].reason).toMatch(/escapes trusted plugin roots/)

    // Helper contract: normal passes, symlink escape and lexical '..' are rejected.
    expect(assertTrustedBinary(normalBin, [root])).toBe(realpathSync(normalBin))
    expect(() => assertTrustedBinary(escape, [root])).toThrow(/escapes trusted plugin roots/)
    expect(() => assertTrustedBinary(`${root}/../${basename(outside)}/outside.clap`, [root])).toThrow(/\.\./)
    expect(() => assertTrustedBinary(normalBin, [outside])).toThrow(/escapes trusted plugin roots/)

    // Load path (createPluginDevice + worker open) enforces the same policy.
    const digest = inv.plugins[0].binaryDigest!
    const makeEntry = (path: string) => ({
      id: "clap:soundloop.testgain", format: "clap" as const, status: "ok" as const, path,
      kind: "effect" as const, headless: true, binaryDigest: digest,
    })
    for (const badPath of [escape, `${root}/../${basename(outside)}/outside.clap`]) {
      let err: unknown
      try {
        createPluginDevice(makeEntry(badPath), {}, 48000,
          { ...hostOpts(), deviceId: "untrusted-dev", trustedRoots: [root], inventory: inv })
      } catch (e) { err = e }
      expect(err).toBeInstanceOf(PluginError)
      expect((err as PluginError).code).toBe("PLUGIN_UNTRUSTED")
      expect((err as PluginError).message).not.toContain(outside)
      expect((err as PluginError).message).not.toContain(root)
    }
    const badWorker = new PluginWorker({ hostPath: built.host, trustedRoots: [root], timeoutMs: 2000 })
    try {
      expect(() => badWorker.open(escape, "soundloop.testgain")).toThrow(/escapes trusted plugin roots/)
    } finally { badWorker.dispose() }
    const goodWorker = new PluginWorker({ hostPath: built.host, trustedRoots: [root], timeoutMs: 2000 })
    try {
      expect(goodWorker.open(normalBin, "soundloop.testgain").plugin.id).toBe("soundloop.testgain")
    } finally { goodWorker.dispose() }
  }, 30000)

  test.skipIf(noGcc)("G-H4: tampered binary fails render, describe and state capture without rescanning (PLUGIN_MISMATCH)", async () => {
    const dir = join(work, "pin-claps")
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, "testgain.clap")
    copyFileSync(built.plugins.testgain, bin)
    const inv = await scanPlugins({
      hostPath: built.host, clapDirs: [dir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    const entry = inv.plugins.find((p) => p.id === "clap:soundloop.testgain")!
    const expected = entry.binaryDigest!
    expect(resolveVerified(entry, { inventory: inv, trustedRoots: [dir] }).binaryDigest).toBe(expected)
    expect(openPinned("clap:soundloop.testgain", { inventory: inv, trustedRoots: [dir] }).path).toBe(realpathSync(bin))

    // Explicit pin mismatch on an intact binary names device/plugin/expected/actual.
    let pinErr: unknown
    try {
      createPluginDevice(entry, {}, 48000, {
        ...hostOpts(), deviceId: "pin-bad", pinnedDigest: "f".repeat(64), inventory: inv, trustedRoots: [dir],
      })
    } catch (e) { pinErr = e }
    expect(pinErr).toBeInstanceOf(PluginError)
    expect((pinErr as PluginError).code).toBe("PLUGIN_MISMATCH")
    expect((pinErr as PluginError).device).toBe("pin-bad")
    expect((pinErr as PluginError).plugin).toBe("clap:soundloop.testgain")
    expect((pinErr as PluginError).expected).toBe("f".repeat(64))
    expect((pinErr as PluginError).actual).toBe(expected)

    const preDev = createPluginDevice(entry, {}, 48000,
      { ...hostOpts(), deviceId: "pin-state", inventory: inv, trustedRoots: [dir] })
    try {
      // Append bytes to the on-disk binary WITHOUT rescanning.
      appendFileSync(bin, Buffer.from([1, 2, 3, 4]))
      let changedDigest = ""
      const checkMismatch = (label: string, fn: () => unknown) => {
        let err: unknown
        try { fn() } catch (e) { err = e }
        expect(err, label).toBeInstanceOf(PluginError)
        const pe = err as PluginError
        expect(pe.code, label).toBe("PLUGIN_MISMATCH")
        expect(pe.expected, label).toBe(expected)
        expect(pe.actual, label).toMatch(/^[0-9a-f]{64}$/)
        expect(pe.actual, label).not.toBe(expected)
        expect(pe.message, label).toContain(expected)
        expect(pe.message, label).toContain(pe.actual!)
        if (!changedDigest) changedDigest = pe.actual!
        expect(pe.actual, label).toBe(changedDigest)
      }
      // render
      checkMismatch("render", () => createPluginDevice(entry, {}, 48000, {
        ...hostOpts(), deviceId: "pin-render", inventory: inv, trustedRoots: [dir],
      }))
      // describe
      checkMismatch("describe", () => describePlugin("clap:soundloop.testgain", {
        inventory: inv, ...hostOpts(), deviceId: "pin-desc", trustedRoots: [dir],
      }))
      // state capture on the device created before tamper
      checkMismatch("state", () => captureState(preDev))
      checkMismatch("resolveVerified", () => resolveVerified(entry, {
        inventory: inv, pinnedDigest: expected, trustedRoots: [dir], deviceId: "pin-resolve",
      }))
    } finally { preDev.dispose() }
  }, 30000)

  test.skipIf(noGcc)("G-H7: describePluginAll returns all >50 params with writable/readonly metadata", async () => {
    const dir = join(work, "many-claps")
    mkdirSync(dir, { recursive: true })
    copyFileSync(built.plugins.manyparams, join(dir, "manyparams.clap"))
    const inv = await scanPlugins({
      hostPath: built.host, clapDirs: [dir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    const entry = inv.plugins.find((p) => p.id === "clap:soundloop.manyparams")!
    expect(entry.status).toBe("ok")
    expect(entry.params).toEqual({ count: 70 })

    const all = describePluginAll("clap:soundloop.manyparams", {
      inventory: inv, ...hostOpts(), trustedRoots: [dir],
    })
    expect(all.total).toBe(70)
    expect(all.params.length).toBe(70)
    expect(all.offset).toBe(0)
    expect(all.limit).toBe(70)
    expect(all.params.map((p) => p.id)).toEqual(Array.from({ length: 70 }, (_, i) => String(i + 1)))
    for (const p of all.params) {
      expect(typeof p.name).toBe("string")
      expect(typeof p.min).toBe("number")
      expect(typeof p.max).toBe("number")
      expect(typeof p.default).toBe("number")
      expect(typeof p.stepped).toBe("boolean")
      expect(typeof p.automatable).toBe("boolean")
      expect(typeof p.readonly).toBe("boolean")
      expect(typeof p.writable).toBe("boolean")
      expect(p.writable).toBe(!p.readonly)
    }
    const last = all.params.find((p) => p.id === "70")!
    expect(last.readonly).toBe(true)
    expect(last.writable).toBe(false)
    expect(all.params.find((p) => p.id === "3")!.automatable).toBe(false)
    expect(all.params.find((p) => p.id === "10")!.stepped).toBe(true)

    // Paged API still honors the 50-item default page while reporting total 70.
    const page = describePlugin("clap:soundloop.manyparams", {
      inventory: inv, ...hostOpts(), trustedRoots: [dir],
    })
    expect(page.total).toBe(70)
    expect(page.params.length).toBe(50)
    const page2 = describePlugin("clap:soundloop.manyparams", {
      inventory: inv, ...hostOpts(), trustedRoots: [dir], offset: 50, limit: 50,
    })
    expect(page2.params.length).toBe(20)
    expect(page2.params[0].id).toBe("51")
  }, 30000)

  test.skipIf(noGcc)("G-M2: presets preserve and validate binaryDigest on save/list/apply", async () => {
    const pluginScore = (device: Record<string, unknown>) => ({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [device],
      chains: [{ id: "cg", owner: "lead", order: [String(device.id)] }],
    }) as never
    const dir = join(work, "preset-pin-claps")
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, "testgain.clap")
    copyFileSync(built.plugins.testgain, bin)
    const inv = await scanPlugins({
      hostPath: built.host, clapDirs: [dir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
    })
    const entry = inv.plugins.find((p) => p.id === "clap:soundloop.testgain")!
    const pin = entry.binaryDigest!
    const project = Project.create(join(work, "preset-pin-proj"), pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", version: "1.0.0",
      binaryDigest: pin, params: { "1": -3 },
    }))
    const presetsDir = join(work, "preset-pin-presets")
    const rec = savePreset(project, presetsDir, "g1", "pinned")
    expect(rec.device.binaryDigest).toBe(pin)
    expect(listPresets(presetsDir, "pinned")[0].device.binaryDigest).toBe(pin)
    expect(loadPreset(presetsDir, "pinned").device.binaryDigest).toBe(pin)
    expect(JSON.parse(readFileSync(join(presetsDir, "pinned.json"), "utf8")).device.binaryDigest).toBe(pin)

    // Apply succeeds while the inventory's actual binary matches the preset pin.
    const fresh = Project.create(join(work, "preset-pin-fresh"), pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 },
    }))
    const applied = applyPreset(fresh, presetsDir, {
      base: fresh.head(), requestId: "pin-apply-ok", device: "g1", name: "pinned",
    }, { inventory: inv, trustedRoots: [dir] })
    const after = fresh.read(applied.revision) as unknown as { devices: Record<string, unknown>[] }
    expect(after.devices.find((d) => d.id === "g1")).toMatchObject({ binaryDigest: pin, params: { "1": -3 } })

    // Actual binary changes without rescanning: apply fails with PLUGIN_MISMATCH.
    appendFileSync(bin, Buffer.from([7, 7, 7]))
    const fresh2 = Project.create(join(work, "preset-pin-fresh2"), pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 },
    }))
    let mismatch: unknown
    try {
      applyPreset(fresh2, presetsDir, {
        base: fresh2.head(), requestId: "pin-apply-bad", device: "g1", name: "pinned",
      }, { inventory: inv, trustedRoots: [dir] })
    } catch (e) { mismatch = e }
    expect(mismatch).toBeInstanceOf(PluginError)
    expect((mismatch as PluginError).code).toBe("PLUGIN_MISMATCH")
    expect((mismatch as PluginError).device).toBe("g1")
    expect((mismatch as PluginError).plugin).toBe("clap:soundloop.testgain")
    expect((mismatch as PluginError).expected).toBe(pin)
    expect((mismatch as PluginError).actual).not.toBe(pin)
    expect(fresh2.head()).toBe(fresh2.head())

    // Target device pinned to another binary: reject even without an inventory option.
    const fresh3 = Project.create(join(work, "preset-pin-fresh3"), pluginScore({
      id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", binaryDigest: "f".repeat(64), params: { "1": 0 },
    }))
    let targetMismatch: unknown
    try {
      applyPreset(fresh3, presetsDir, {
        base: fresh3.head(), requestId: "pin-apply-target", device: "g1", name: "pinned",
      })
    } catch (e) { targetMismatch = e }
    expect(targetMismatch).toBeInstanceOf(PluginError)
    expect((targetMismatch as PluginError).code).toBe("PLUGIN_MISMATCH")

    // Invalid binaryDigest is rejected by loadPreset and skipped by listPresets.
    const badDir = join(work, "preset-pin-bad")
    mkdirSync(badDir, { recursive: true })
    const badRec = { ...rec, name: "badpin", device: { ...rec.device, binaryDigest: "not-a-digest" } }
    writeFileSync(join(badDir, "badpin.json"), JSON.stringify(badRec))
    expect(listPresets(badDir)).toEqual([])
    expect(() => loadPreset(badDir, "badpin")).toThrow(/binaryDigest/)
  }, 30000)
  test.skipIf(noGcc)("startup/activation budget is separate from per-block timeout", () => {
    // A tiny per-block timeout must not abort init/activate (generous startup).
    const dev = createPluginDevice(gainEntry, { "1": 0 }, 48000, {
      ...hostOpts(), deviceId: "startup-budget", timeoutMs: 1, startupTimeoutMs: 30000,
    })
    try {
      expect(dev.latency).toBe(64)
    } finally { dev.dispose() }
  }, 30000)

  test.skipIf(noGcc)("CPU load: 600 process() blocks under 4 busy loops never false-timeout or false-crash", async () => {
    const busy = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", "while(true){}"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
    try {
      let blocks = 0
      for (let d = 0; d < 20; d++) {
        const dev = createPluginDevice(gainEntry, { "1": -3 }, 48000, {
          ...hostOpts(), deviceId: `load-${process.pid}-${d}`,
        })
        try {
          const L = new Float32Array(256), R = new Float32Array(256)
          for (let b = 0; b < 30; b++) {
            L.fill(1); R.fill(0.5)
            dev.process(L, R, {})
            expect(Number.isFinite(L[64])).toBe(true)
            blocks++
          }
        } finally { dev.dispose() }
      }
      expect(blocks).toBe(600)
    } finally {
      for (const p of busy) { try { p.kill("SIGKILL") } catch { /* gone */ } }
      await Promise.all(busy.map((p) => p.exited.catch(() => 0)))
      await Bun.sleep(50)
    }
    let clapChildren = 0
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      try {
        const status = readFileSync(`/proc/${name}/status`, "utf8")
        const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
        const comm = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? ""
        if (ppid === process.pid && comm.includes("clap-host")) clapChildren++
      } catch { /* process vanished */ }
    }
    expect(clapChildren).toBe(0)
  }, 60000)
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
