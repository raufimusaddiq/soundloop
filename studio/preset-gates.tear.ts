import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import { buildPlugins, HOST_BINARY_NAME } from "./plugins/build.ts"

type Act =
  | { op: "apply"; name: "unpinned" | "invalid"; requestId: string }
  | { op: "tamper" }
  | { op: "graph" }
  | { op: "save"; name: string }
  | { op: "forge"; requestId: string }
type Outcome =
  | { ok: true; head: string; nodes?: number; saved?: boolean; revision?: string }
  | { ok: false; code: string; message: string; head: string; saved?: boolean }

interface App {
  root: string
  loop: Soundloop
  session: string
  actualDigest: string
  tampered: boolean
}
interface Snap {
  head: string
  pin: string | null
  cutoff: number | null
  presets: string[]
  tampered: boolean
  actualDigest: string
}
interface State {
  expectedHead: string
  tampered: boolean
  pinMustRemain: boolean
  cutoffMustBe1000: boolean
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
const ZERO = "0".repeat(64)

let buildRoot: string | undefined
let buildPromise: Promise<{ host: string; plugin: string }> | undefined
function built() {
  if (!buildPromise) {
    const scratchRoot = tmpdir()
    mkdirSync(scratchRoot, { recursive: true })
    buildRoot = mkdtempSync(join(scratchRoot, "tear-preset-build-"))
    const root = buildRoot
    process.once("exit", () => { try { rmSync(root, { recursive: true, force: true }) } catch {} })
    buildPromise = Promise.resolve(buildPlugins({ cacheDir: join(root, "build") })).then((r) => ({
      host: r.host,
      plugin: r.plugins.testsynth,
    }))
  }
  return buildPromise
}

const project = host<App, Act, Outcome, Snap>({
  async open() {
    const build = await built()
    const root = mkdtempSync(join(tmpdir(), "tear-preset-"))
    const pluginsDir = join(root, "plugins")
    const buildDir = join(root, "plugins-build")
    const presetsDir = join(root, "presets")
    mkdirSync(pluginsDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    mkdirSync(presetsDir, { recursive: true })
    const hostPath = join(buildDir, HOST_BINARY_NAME)
    const pluginPath = join(pluginsDir, "testsynth.clap")
    copyFileSync(build.host, hostPath)
    if (process.platform !== "win32") chmodSync(hostPath, 0o755)
    copyFileSync(build.plugin, pluginPath)
    const actualDigest = sha256(readFileSync(pluginPath))
    const inventory = {
      version: 1,
      trustedRoots: [pluginsDir],
      updatedAt: "1970-01-01T00:00:00.000Z",
      plugins: [{
        id: "clap:soundloop.testsynth", format: "clap", status: "ok",
        name: "Soundloop Test Synth", vendor: "Soundloop", version: "1.0.0",
        path: pluginPath, kind: "instrument", headless: true, binaryDigest: actualDigest,
        latency: 0, params: { count: 4 },
      }],
      blocklist: [],
    }
    writeFileSync(join(pluginsDir, "inventory.json"), JSON.stringify(inventory, null, 2))
    const fixture = (name: string, params: Record<string, number>) => {
      const device = { type: "plugin", plugin: "clap:soundloop.testsynth", params }
      const digest = sha256(JSON.stringify(device))
      writeFileSync(join(presetsDir, `${name}.json`), JSON.stringify({ format: 1, name, digest, device }, null, 2))
    }
    fixture("unpinned", { "1": 1000 })
    fixture("invalid", { "1": 999999 })

    const loop = new Soundloop(root)
    const created = await loop.call("create", {}) as { session: string; revision: string }
    await loop.call("edit", {
      session: created.session, base: created.revision, requestId: "setup",
      replace: [
        {
          kind: "device", id: "synth", type: "plugin", plugin: "clap:soundloop.testsynth",
          params: { "1": 4000 }, binaryDigest: actualDigest,
        },
        { kind: "chain", id: "c1", owner: "main", order: ["synth"] },
      ],
    })
    return { root, loop, session: created.session, actualDigest, tampered: false }
  },

  async act(app, action) {
    const p = app.loop.sessions.attach(app.session)
    const base = p.head()
    try {
      if (action.op === "tamper") {
        const file = join(app.root, "plugins", "inventory.json")
        const inv = JSON.parse(readFileSync(file, "utf8")) as { plugins: { binaryDigest: string }[] }
        inv.plugins[0]!.binaryDigest = ZERO
        writeFileSync(file, JSON.stringify(inv, null, 2))
        app.tampered = true
        return { ok: true, head: p.head() }
      }
      if (action.op === "apply") {
        const res = await app.loop.call("preset.apply", {
          session: app.session, base, requestId: action.requestId, device: "synth", name: action.name,
        }) as { revision: string }
        return { ok: true, head: p.head(), revision: res.revision }
      }
      if (action.op === "graph") {
        const res = await app.loop.call("graph", { session: app.session }) as { nodes: unknown[] }
        return { ok: true, head: p.head(), nodes: res.nodes.length }
      }
      if (action.op === "save") {
        await app.loop.call("preset.save", { session: app.session, device: "synth", name: action.name })
        return { ok: true, head: p.head(), saved: existsSync(join(app.root, "presets", `${action.name}.json`)) }
      }
      const score = p.read(base)
      const track = structuredClone(score.tracks[0]!)
      const forged = {
        ...track,
        frozen: {
          chain: { id: "c1", owner: track.id, order: ["synth"] },
          sampler: "f", asset: ZERO, pattern: "p1", clips: structuredClone(track.clips),
        },
      }
      const bad = {
        kind: "device", id: "synth", type: "plugin", plugin: "clap:soundloop.testsynth",
        params: { "1": 999999 }, binaryDigest: app.actualDigest,
      }
      try {
        const res = await app.loop.call("edit", {
          session: app.session, base, requestId: action.requestId,
          replace: [{ kind: "track", ...forged }, bad],
        }) as { revision: string }
        return { ok: true, head: p.head(), revision: res.revision }
      } catch (e) {
        return { ok: false, code: String((e as { code?: unknown }).code ?? "ERROR"), message: String((e as Error).message).replaceAll(app.root, "<root>"), head: p.head() }
      }
    } catch (e) {
      return {
        ok: false,
        code: String((e as { code?: unknown }).code ?? "ERROR"),
        message: String((e as Error).message).replaceAll(app.root, "<root>"),
        head: p.head(),
        ...(action.op === "save" ? { saved: existsSync(join(app.root, "presets", `${action.name}.json`)) } : {}),
      }
    }
  },

  observe(app) {
    const score = app.loop.sessions.attach(app.session).read()
    const device = (score.devices ?? []).find((d) => d.id === "synth")
    const cutoff = device?.params?.["1"]
    return {
      head: app.loop.sessions.attach(app.session).head(),
      pin: device?.binaryDigest ?? null,
      cutoff: typeof cutoff === "number" ? cutoff : null,
      presets: readdirSync(join(app.root, "presets")).filter((f) => f.endsWith(".json")).sort(),
      tampered: app.tampered,
      actualDigest: app.actualDigest,
    }
  },

  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export default test<Act, State, { project: typeof project }>({
  id: "preset-gates",
  maxSteps: 4,
  hosts: { project },
  state: () => ({ expectedHead: "", tampered: false, pinMustRemain: false, cutoffMustBe1000: false }),

  choices(w): Choice<Act>[] {
    const id = w.step
    return [
      choice<Act>({ op: "apply", name: "unpinned", requestId: `a${id}` }, 2),
      choice<Act>({ op: "apply", name: "invalid", requestId: `b${id}` }, 2),
      choice<Act>({ op: "tamper" }),
      choice<Act>({ op: "graph" }, 2),
      choice<Act>({ op: "save", name: `saved-${id}` }, 2),
      choice<Act>({ op: "forge", requestId: `f${id}` }, 2),
    ]
  },

  act(w, action) {
    w.state.expectedHead = w.snapshots.project.head
    w.hosts.project.send(action)
  },

  reply(w, sent, raw) {
    const action = sent.action
    const r = raw as Outcome
    if (action.op === "tamper") {
      assert(r.ok, "tamper-applied", "fixture inventory tamper failed")
      w.state.tampered = true
      return
    }
    if (action.op === "apply") {
      if (w.state.tampered) {
        assert(!r.ok, "stale-binary-rejected",
          `preset.apply ${action.name} succeeded with stale inventory binary digest`)
      } else if (action.name === "invalid") {
        assert(!r.ok, "invalid-preset-rejected",
          "preset.apply committed a candidate whose plugin params fail metadata validation")
      } else {
        assert(r.ok, "valid-preset-applies", `preset.apply unpinned failed: ${r.ok ? "" : r.message}`)
        w.state.pinMustRemain = true
        w.state.cutoffMustBe1000 = true
      }
    } else if (action.op === "graph") {
      if (w.state.tampered) {
        assert(!r.ok, "stale-graph-rejected", "graph returned a graph with stale plugin binary metadata")
      } else {
        assert(r.ok && (r.nodes ?? 0) > 0, "graph-available", `graph failed: ${r.ok ? "no nodes" : r.message}`)
      }
    } else if (action.op === "save") {
      if (w.state.tampered) {
        assert(!r.ok, "stale-preset-save-rejected", "preset.save succeeded with stale plugin binary metadata")
        if (!r.ok) assert(r.saved !== true, "stale-preset-save-rejected", "stale preset file was written")
      } else {
        assert(r.ok && r.saved === true, "preset-saved", `preset.save failed: ${r.ok ? "file missing" : r.message}`)
      }
    } else if (action.op === "forge") {
      assert(!r.ok, "forged-frozen-rejected", "forged frozen record exempted an active plugin device")
    }
    if (r.ok) {
      if (action.op === "apply") {
        if (w.state.tampered) return
        w.state.expectedHead = r.head
      } else {
        expect(r.head, "unrelated-head-unchanged").toEqual(w.state.expectedHead)
      }
    } else {
      expect(r.head, "rejected-op-keeps-head").toEqual(w.state.expectedHead)
    }
  },

  check(w) {
    const s = w.snapshots.project
    if (w.state.expectedHead) expect(s.head, "head-matches-commits").toEqual(w.state.expectedHead)
    if (w.state.pinMustRemain) expect(s.pin, "apply-preserves-pin").toEqual(s.actualDigest)
    if (w.state.cutoffMustBe1000) expect(s.cutoff, "apply-applies-params").toEqual(1000)
  },
})
