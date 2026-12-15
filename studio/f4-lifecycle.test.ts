import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { accumulateTelemetry, bounce, newTelemetryAcc, planRenderMemory } from "./bounce.ts"
import { StemCache, stemKeys } from "./cache.ts"
import { Soundloop } from "./host.ts"
import { compileGraph } from "./mixer.ts"
import { buildPlugins, type BuildResult } from "./plugins/build.ts"
import { requirePluginEntry } from "./plugins/resolve.ts"
import { scanPlugins, type Inventory } from "./plugins/scan.ts"
import { Project } from "./project.ts"
import { exportProject, importProject } from "./session.ts"
import type { Score } from "./types.ts"

const noGcc = Bun.which("gcc") === null
const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex")
const tempRoot = (tag: string): string => mkdtempSync(join(tmpdir(), `soundloop-f4-${tag}-`))

const clapChildCount = (): number => {
  let n = 0
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const status = readFileSync(`/proc/${name}/status`, "utf8")
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
      const comm = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? ""
      if (ppid === process.pid && comm.includes("clap-host")) n++
    } catch { /* process vanished */ }
  }
  return n
}

const waitNoClapChildren = async (): Promise<number> => {
  const deadline = Date.now() + 3000
  for (;;) {
    const n = clapChildCount()
    if (n === 0 || Date.now() >= deadline) return n
    await Bun.sleep(25)
  }
}

const pluginScore = (devices: Score["devices"], chains: Score["chains"], opts: { bars?: number } = {}): Score => ({
  version: 1, bpm: 120,
  patterns: [{
    id: "p", length: 3840,
    notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }],
  }],
  tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: opts.bars ?? 1, transpose: 0 }] }],
  devices, chains,
})

describe("F4 render lifecycle", () => {
  const root = tempRoot("plugins")
  let built: BuildResult
  let inventory: Inventory

  beforeAll(async () => {
    if (noGcc) return
    built = buildPlugins({ cacheDir: join(root, "build") })
    const clapDir = join(root, "claps")
    mkdirSync(clapDir, { recursive: true })
    copyFileSync(built.plugins.testgain, join(clapDir, "testgain.clap"))
    copyFileSync(built.plugins.testsynth, join(clapDir, "testsynth.clap"))
    inventory = await scanPlugins({
      hostPath: built.host,
      clapDirs: [clapDir],
      vst3Dirs: [],
      lv2Dirs: [],
      write: false,
      timeoutMs: 3000,
    })
  })

  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  test.skipIf(noGcc)("F5: partial plugin chain failure closes already-created workers", async () => {
    expect(await waitNoClapChildren()).toBe(0)
    // g1 constructs a real plugin worker + clap-host child; g2 then fails
    // during device construction on a missing state object (not validation).
    const missingState = "b".repeat(64)
    const score = pluginScore(
      [
        { id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -3 } },
        { id: "g2", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -6 }, state: missingState },
      ],
      [{ id: "c", owner: "lead", order: ["g1", "g2"] }],
    )
    const err = await bounce(score, {
      untilFrame: 256,
      plugins: { inventory, hostPath: built.host, objectsDir: join(root, "objects") },
    }).catch((e) => e) as Error & { code?: string }
    expect(err.code).toBe("PLUGIN_STATE_MISSING")
    expect(err.message).toContain(missingState)
    expect(await waitNoClapChildren()).toBe(0)
  })

  test.skipIf(noGcc)("F5: aborting mid-render closes plugin workers", async () => {
    expect(await waitNoClapChildren()).toBe(0)
    const score = pluginScore(
      [{ id: "g", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -3 } }],
      [{ id: "c", owner: "lead", order: ["g"] }],
    )
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15)
    let abortErr: unknown
    try {
      await bounce(score, {
        untilFrame: 30 * 48000,
        signal: controller.signal,
        plugins: { inventory, hostPath: built.host },
      })
    } catch (e) { abortErr = e } finally {
      clearTimeout(timer)
    }
    expect((abortErr as Error)?.name).toBe("AbortError")
    expect(controller.signal.aborted).toBe(true)
    expect(await waitNoClapChildren()).toBe(0)
  })

  test.skipIf(noGcc)("F13: binary digest pins are enforced and stem cache keys follow rescans", async () => {
    const dir = tempRoot("f13")
    try {
      const clapDir = join(dir, "claps")
      mkdirSync(clapDir, { recursive: true })
      const clapPath = join(clapDir, "testgain.clap")
      copyFileSync(built.plugins.testgain, clapPath)
      const inv1 = await scanPlugins({
        hostPath: built.host, clapDirs: [clapDir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
      })
      const entry1 = inv1.plugins.find((p) => p.id === "clap:soundloop.testgain")!
      expect(entry1.binaryDigest).toMatch(/^[0-9a-f]{64}$/)

      // Pinned digest mismatch names device/plugin/expected/actual.
      let mismatch: any
      try {
        requirePluginEntry("gain-dev", "clap:soundloop.testgain", inv1, "f".repeat(64))
      } catch (e) { mismatch = e }
      expect(mismatch?.code).toBe("PLUGIN_MISMATCH")
      expect(mismatch.message).toContain("device gain-dev")
      expect(mismatch.message).toContain("clap:soundloop.testgain")
      expect(mismatch.message).toContain("f".repeat(64))
      expect(mismatch.message).toContain(entry1.binaryDigest!)
      expect(requirePluginEntry("gain-dev", "clap:soundloop.testgain", inv1, entry1.binaryDigest).id)
        .toBe("clap:soundloop.testgain")

      const score = pluginScore(
        [{ id: "g", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -6 } }],
        [{ id: "c", owner: "lead", order: ["g"] }],
      )
      const cache = new StemCache()
      const end = 48000 + 64 // untilFrame + testgain's reported 64-frame latency
      const opts1 = { cache, plugins: { inventory: inv1, hostPath: built.host, sampleRate: 48000 } }
      const keys1 = stemKeys(score, compileGraph(score, opts1.plugins), 48000, end, opts1.plugins)
      const oldKey = keys1.get("master")!
      await bounce(score, { untilFrame: 48000, ...opts1 })
      expect(cache.peek(oldKey)).toBeDefined()

      appendFileSync(clapPath, Buffer.from([0, 0, 0, 0]))
      const inv2 = await scanPlugins({
        hostPath: built.host, clapDirs: [clapDir], vst3Dirs: [], lv2Dirs: [], write: false, timeoutMs: 3000,
      })
      const entry2 = inv2.plugins.find((p) => p.id === "clap:soundloop.testgain")!
      expect(entry2.binaryDigest).not.toBe(entry1.binaryDigest)
      const opts2 = { cache, plugins: { inventory: inv2, hostPath: built.host, sampleRate: 48000 } }
      const keys2 = stemKeys(score, compileGraph(score, opts2.plugins), 48000, end, opts2.plugins)
      expect(keys2.get("master")).not.toBe(oldKey)
      expect(cache.peek(keys2.get("master")!)).toBeUndefined() // cache miss after rescan
      await bounce(score, { untilFrame: 48000, ...opts2 })
      expect(cache.peek(keys2.get("master")!)).toBeDefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test("F14: multi-tap long render is planned in batches within the 512 MB budget", () => {
    const clip = { pattern: "p", at: 0, repeats: 1, transpose: 0 }
    const tracks = Array.from({ length: 16 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, clips: [clip] }))
    const buses = Array.from({ length: 14 }, (_, i) => ({ id: `b${i}`, output: "premaster" }))
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks, buses: buses as any,
    }
    const taps = [...tracks.map((t) => t.id), ...buses.map((b) => b.id)]
    const frames = 600 * 48000
    const mem = planRenderMemory(score, { untilFrame: frames, plugins: undefined }, taps)
    expect(mem.tapIds.length).toBe(31) // 30 requested nodes + default primary master
    expect(mem.perTapBytes).toBe(frames * 8)
    expect(mem.totalBytes).toBeGreaterThan(mem.budgetBytes)
    expect(mem.batches.length).toBeGreaterThan(1)
    expect(mem.batches.flat().sort()).toEqual(["master", ...taps].sort())
    expect(mem.peakBytes).toBeLessThanOrEqual(mem.budgetBytes)
    for (const bytes of mem.batchBytes) expect(bytes).toBeLessThanOrEqual(mem.budgetBytes)
    const single = planRenderMemory(score, { untilFrame: frames }, [])
    expect(single.batches.length).toBe(1)
    expect(single.batchBytes[0]!).toBeLessThanOrEqual(single.budgetBytes)

    // One tap that cannot fit even alone reports a clear budget error.
    const slow = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks: [
        { id: "a", name: "A", clips: [clip], output: "premaster" },
        { id: "b", name: "B", clips: [clip], output: "premaster" },
      ],
      devices: [{ id: "slow", type: "plugin", plugin: "clap:fake.slow", params: {} }],
      chains: [{ id: "c", owner: "a", order: ["slow"] }],
    }
    const fakeInv: Inventory = {
      version: 1, updatedAt: new Date(0).toISOString(), blocklist: [],
      plugins: [{
        id: "clap:fake.slow", format: "clap", status: "ok", name: "Slow", vendor: "", version: "1",
        path: "/nonexistent/slow.clap", kind: "effect", headless: true, binaryDigest: "a".repeat(64),
        latency: 70_000_000,
      }],
    }
    expect(() => planRenderMemory(slow as Score, {
      untilFrame: 480, plugins: { inventory: fakeInv, hostPath: "/nonexistent/host" },
    })).toThrow(/memory budget exceeded/)
  })

  test("F8: telemetry accumulator uses positive gainReductionDb and keeps other keys signed", () => {
    const acc = newTelemetryAcc("stock.limiter")
    accumulateTelemetry(acc, { gainReductionDb: 0.05, other: -5, ignored: "x" })
    accumulateTelemetry(acc, { gainReductionDb: 1.5, other: -2 })
    accumulateTelemetry(acc, { gainReductionDb: 0.5, other: -7 })
    expect(acc.blocks).toBe(3)
    expect(acc.activeBlocks).toBe(2)
    expect(acc.max.gainReductionDb).toBe(1.5)
    expect(acc.max.other).toBe(-2)
    expect(acc.sum.gainReductionDb).toBeCloseTo(2.05, 6)
  })

  test("F11: pack carries plugin state blobs hash-verified; unpack into fresh home bounces identically", async () => {
    if (noGcc) return
    const srcRoot = tempRoot("f11-src")
    const dstRoot = tempRoot("f11-dst")
    try {
      const setupHome = async (home: string): Promise<Soundloop> => {
        mkdirSync(join(home, "plugins-build"), { recursive: true })
        const hostDest = join(home, "plugins-build", "clap-host")
        copyFileSync(built.host, hostDest)
        chmodSync(hostDest, 0o755)
        mkdirSync(join(home, "claps"), { recursive: true })
        copyFileSync(built.plugins.testgain, join(home, "claps", "testgain.clap"))
        const h = new Soundloop(home)
        await h.scanPluginsLocal([join(home, "claps")]) // trusted local scan; MCP has no path arguments
        return h
      }
      const hostA = await setupHome(srcRoot)
      const score = pluginScore(
        [{ id: "g", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -3 } }],
        [{ id: "c", owner: "lead", order: ["g"] }],
      )
      const created = await hostA.call("create", { source: `return ${JSON.stringify(score)}` }) as any
      const state = await hostA.call("plugins.state", { session: created.session, device: "g" }) as any
      const edited = await hostA.call("edit", {
        session: created.session, base: created.revision, requestId: "with-state",
        replace: [{
          kind: "device", id: "g", type: "plugin", plugin: "clap:soundloop.testgain",
          version: "1.0.0", state: state.digest, params: { "1": -3 },
        }],
      }) as any
      const original = await hostA.call("bounce", { session: created.session, revision: edited.revision, maxSeconds: 1 }) as any
      const packed = await hostA.call("pack", { session: created.session }) as any
      const packedPath = join(srcRoot, "sessions", created.session, packed.name)
      const bundle = JSON.parse(readFileSync(packedPath, "utf8")) as any
      expect(bundle.blobs[state.digest]).toBeTruthy()
      expect(sha256(Buffer.from(bundle.blobs[state.digest], "base64"))).toBe(state.digest)

      // Corrupt blob is rejected by import.
      const bad = { ...bundle, blobs: { ...bundle.blobs, [state.digest]: Buffer.from("x").toString("base64") } }
      expect(() => importProject(JSON.stringify(bad), join(dstRoot, "bad"))).toThrow(/blob .* does not match/)

      // Fresh home unpack via CLI.
      const cli = Bun.spawn(["bun", "studio/cli.ts", "unpack", packedPath], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, SOUNDLOOP_HOME: dstRoot },
        stdout: "pipe", stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([
        new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited,
      ])
      expect(code, err).toBe(0)
      const unpacked = JSON.parse(out) as { session: string; revision: string }
      const hostB = await setupHome(dstRoot)
      expect(existsSync(join(dstRoot, "sessions", unpacked.session, "objects", state.digest))).toBe(true)
      const restored = await hostB.call("bounce", { session: unpacked.session, maxSeconds: 1 }) as any
      expect(restored.id).toBe(original.id)
    } finally {
      rmSync(srcRoot, { recursive: true, force: true })
      rmSync(dstRoot, { recursive: true, force: true })
    }
  })

  test("F15: concurrent stale-lock reclaim across processes loses no commits", async () => {
    const dir = tempRoot("f15")
    try {
      const projectDir = join(dir, "song.soundloop")
      const initial = pluginScore([], [])
      const p = Project.create(projectDir, initial)
      const stale = join(projectDir, ".lock")
      writeFileSync(stale, "999999-0-1")
      const old = new Date(Date.now() - 3600_000)
      utimesSync(stale, old, old)

      const worker = join(dir, "worker.ts")
      const projectUrl = new URL("./project.ts", import.meta.url).href
      writeFileSync(worker, `
import { Project } from ${JSON.stringify(projectUrl)}
const dir = process.argv[2], index = Number(process.argv[3])
const p = Project.open(dir)
const deadline = Date.now() + 30000
for (;;) {
  if (Date.now() > deadline) { console.log(JSON.stringify({ ok: false, code: "TIMEOUT" })); process.exit(1) }
  const head = p.head()
  try {
    p.edit({
      base: head,
      requestId: "stress-" + index,
      replace: [{ kind: "pattern", id: "stress-" + index, length: 960,
        notes: [{ id: "n-" + index, at: 0, duration: 240, pitch: 60 + (index % 12), velocity: 100 }] }],
    })
    console.log(JSON.stringify({ ok: true, index, head: p.head() }))
    process.exit(0)
  } catch (e) {
    const code = e && e.code
    if (code === "STALE_REVISION" || code === "LOCKED") { await Bun.sleep(2 + Math.random() * 4); continue }
    console.log(JSON.stringify({ ok: false, code, message: String(e && e.message || e) }))
    process.exit(1)
  }
}
`)
      const N = 10
      const procs = Array.from({ length: N }, (_, i) => Bun.spawn(["bun", worker, projectDir, String(i)], {
        stdout: "pipe", stderr: "pipe",
      }))
      const results = await Promise.all(procs.map(async (proc) => {
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
        ])
        return { out, err, code }
      }))
      for (const r of results) {
        expect(r.code, r.err).toBe(0)
        const line = JSON.parse(r.out.trim()) as { ok: boolean }
        expect(line.ok).toBe(true)
      }
      expect(p.read().patterns.map((x) => x.id).sort())
        .toEqual([...Array.from({ length: N }, (_, i) => `stress-${i}`), "p"].sort())
      const manifest = JSON.parse(readFileSync(join(projectDir, "project.json"), "utf8")) as {
        head: string; requests: Record<string, unknown>
      }
      expect(Object.keys(manifest.requests).sort())
        .toEqual(Array.from({ length: N }, (_, i) => `stress-${i}`).sort())
      // Walk history: exactly N commits after the initial revision.
      let rev = manifest.head
      let commits = 0
      for (;;) {
        const rec = JSON.parse(readFileSync(join(projectDir, "revisions", `${rev}.json`), "utf8")) as {
          parent: string | null; score: string
        }
        expect(sha256(readFileSync(join(projectDir, "objects", rec.score)))).toBe(rec.score)
        expect(statSync(join(projectDir, "objects", rec.score)).size).toBeGreaterThan(0)
        if (rec.parent === null) break
        commits++
        rev = rec.parent
      }
      expect(commits).toBe(N)
      expect(existsSync(join(projectDir, ".lock"))).toBe(false)
      expect(readdirSync(projectDir).filter((f) => f.startsWith(".lock."))).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
