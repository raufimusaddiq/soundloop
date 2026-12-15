import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"

const BASE_SCORE = (length: number, clipTranspose: number) => ({
  kind: "pattern" as const,
  id: "p",
  length,
  notes: [{ id: "n1", at: 0, duration: length, pitch: 60, velocity: 100 }],
})

function synth(id: string) {
  return {
    kind: "device" as const, id, type: "stock.synth",
    params: { waveform: "sine", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 },
  }
}

function inventory(root: string, pluginId: string, features: string[]) {
  mkdirSync(join(root, "plugins"), { recursive: true })
  writeFileSync(join(root, "plugins", "inventory.json"), JSON.stringify({
    version: 1,
    updatedAt: "1970-01-01T00:00:00.000Z",
    trustedRoots: [root],
    blocklist: [],
    plugins: [{
      id: pluginId, format: "clap", status: "ok", name: "Unknown Fixture",
      vendor: "Fixture", version: "1", path: join(root, "missing.clap"),
      kind: "effect", headless: true, features,
    }],
  }, null, 2))
}

// ---- 1. freeze publication race: failed/stale freezes must not orphan WAVs ----

type FreezeAct = { op: "freeze"; track: "a" | "b"; base: string; requestId: string }
type FreezeReply =
  | { ok: true; action: FreezeAct; result: unknown }
  | { ok: false; action: FreezeAct; error: string; code: string | null }
interface FreezeApp {
  root: string
  host: Soundloop
  session: string
  initialHead: string
}
interface FreezeSnap {
  head: string
  staleBase: string
  score: any
  orphanAssets: string[]
  missingAssets: string[]
}
interface FreezeState { seq: number }

const freezeModel = host<FreezeApp, FreezeAct, FreezeReply, FreezeSnap>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-gate4-freeze-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const setup = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup",
        remove: [{ kind: "track", id: "main" }],
        replace: [
          BASE_SCORE(4, 0),
          synth("synth-a"),
          synth("synth-b"),
          { kind: "track", id: "a", name: "A", gainDb: -3, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
          { kind: "track", id: "b", name: "B", gainDb: -3, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 7 }] },
          { kind: "chain", id: "c-a", owner: "a", order: ["synth-a"] },
          { kind: "chain", id: "c-b", owner: "b", order: ["synth-b"] },
        ],
      }) as { revision: string }
      return { root, host: sl, session: created.session, initialHead: setup.revision }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },
  async act(app, a) {
    try {
      const result = await app.host.call("freeze", {
        session: app.session, base: a.base, requestId: a.requestId, track: a.track,
      })
      return { ok: true, action: a, result }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      return { ok: false, action: a, error: String(err.message ?? e), code: err.code ?? null }
    }
  },
  async observe(app) {
    const project = app.host.sessions.attach(app.session)
    const head = project.head()
    const score = project.read(head)
    const objects: string[] = []
    const revisionsDir = join(project.dir, "revisions")
    for (const name of existsSync(revisionsDir) ? readdirSync(revisionsDir) : []) {
      if (!name.endsWith(".json")) continue
      const rev = JSON.parse(readFileSync(join(revisionsDir, name), "utf8")) as { score: string }
      const file = join(project.dir, "objects", rev.score)
      if (existsSync(file)) objects.push(readFileSync(file, "utf8"))
    }
    const assetsDir = join(project.dir, "assets")
    const files = existsSync(assetsDir) ? readdirSync(assetsDir) : []
    const orphanAssets = files.filter((file) => !objects.some((text) => text.includes(file))).sort()
    const missingAssets = [...new Set([
      ...(score.assets ?? []).map((a: any) => a.hash),
      ...(score.devices ?? []).filter((d: any) => d.type === "stock.sampler").map((d: any) => d.asset).filter(Boolean),
    ])].filter((hash: any) => !existsSync(join(assetsDir, hash))).sort()
    return { head, staleBase: app.initialHead, score, orphanAssets, missingAssets }
  },
  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export const freezeRace = test<FreezeAct, FreezeState, { project: typeof freezeModel }>({
  id: "gate4-freeze-publication-race",
  maxSteps: 6,
  concurrency: 2,
  hosts: { project: freezeModel },
  state: () => ({ seq: 0 }),
  choices(w): Choice<FreezeAct>[] {
    const snap = w.snapshots.project
    const out: Choice<FreezeAct>[] = []
    for (const track of ["a", "b"] as const) {
      const row = snap.score.tracks.find((t: any) => t.id === track)
      if (!row || row.frozen) continue
      out.push(choice<FreezeAct>({ op: "freeze", track, base: snap.head, requestId: "" }, 2))
      if (snap.staleBase !== snap.head)
        out.push(choice<FreezeAct>({ op: "freeze", track, base: snap.staleBase, requestId: "" }, 2))
    }
    return out.length ? out : [choice<FreezeAct>({ op: "freeze", track: "a", base: snap.staleBase, requestId: "" })]
  },
  act(w, a) {
    w.hosts.project.send({ ...a, requestId: `f-${w.step}-${w.state.seq++}` })
  },
  reply(_w, _sent, raw) {
    const r = raw as FreezeReply
    if (!r.ok) {
      assert(/is not head/.test(r.error) || r.code === "STALE_REVISION", "freeze-only-stale-race-errors",
        `freeze failed: ${r.code} ${r.error}`)
    }
  },
  check(w) {
    const snap = w.snapshots.project as FreezeSnap
    expect(snap.orphanAssets, "failed-freeze-no-orphan-assets").toEqual([])
    expect(snap.missingAssets, "referenced-freeze-assets-present").toEqual([])
    for (const track of snap.score.tracks as any[]) {
      if (!track.frozen) continue
      const stored = snap.score.assets?.find((a: any) => a.hash === track.frozen.asset)
      assert(stored !== undefined, "frozen-asset-indexed", `track ${track.id} asset missing from score.assets`)
    }
  },
})

// ---- 2. master with unknown live plugin + detached frozen dependency recall ----

type MasterAct =
  | { op: "master"; base: string; requestId: string; maxIterations: number; targetLufs: number; ceilingDbtp: number }
  | { op: "bounce"; base: string; requestId: string }
type MasterReply =
  | { ok: true; action: MasterAct; result: any }
  | { ok: false; action: MasterAct; error: string; code: string | null; head: string }
interface MasterSnap { head: string; score: any; frozenAssetPresent: boolean; missingAssets: string[] }
interface MasterState { seq: number }

const unknownModel = host<FreezeApp, MasterAct, MasterReply, MasterSnap>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-gate4-master-live-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const setup = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup",
        remove: [{ kind: "track", id: "main" }],
        replace: [
          BASE_SCORE(960, 0),
          synth("synth"),
          { kind: "device", id: "fx", type: "plugin", plugin: "clap:fake.live", params: {} },
          { kind: "track", id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
          { kind: "chain", id: "c-main", owner: "main", order: ["synth", "fx"] },
        ],
      }) as { revision: string }
      inventory(root, "clap:fake.live", [])
      return { root, host: sl, session: created.session, initialHead: setup.revision }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },
  async act(app, a) {
    try {
      if (a.op === "bounce") {
        const result = await app.host.call("bounce", {
          session: app.session, tap: "main", maxSeconds: 0.01,
        })
        return { ok: true, action: a, result }
      }
      const result = await app.host.call("master", {
        session: app.session, base: a.base, requestId: a.requestId,
        maxIterations: a.maxIterations, targetLufs: a.targetLufs, ceilingDbtp: a.ceilingDbtp,
      })
      return { ok: true, action: a, result }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      return {
        ok: false, action: a, error: String(err.message ?? e), code: err.code ?? null,
        head: app.host.sessions.attach(app.session).head(),
      }
    }
  },
  async observe(app) {
    const project = app.host.sessions.attach(app.session)
    const head = project.head()
    const score = project.read(head)
    const assetsDir = join(project.dir, "assets")
    const frozen = (score.tracks as any[]).find((t) => t.id === "main")?.frozen
    const missingAssets = (score.assets ?? [])
      .filter((a: any) => !existsSync(join(assetsDir, a.hash)))
      .map((a: any) => a.hash)
    return {
      head, score, missingAssets,
      frozenAssetPresent: frozen ? existsSync(join(assetsDir, frozen.asset)) : true,
    }
  },
  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export const masterUnknownPlugin = test<MasterAct, MasterState, { project: typeof unknownModel }>({
  id: "gate4-master-unknown-plugin",
  maxSteps: 3,
  hosts: { project: unknownModel },
  state: () => ({ seq: 0 }),
  choices(w): Choice<MasterAct>[] {
    const base = w.snapshots.project.head
    return [
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 2, targetLufs: -14, ceilingDbtp: -1 }, 2),
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 4, targetLufs: -18, ceilingDbtp: -2 }, 1),
    ]
  },
  act(w, a) {
    w.hosts.project.send({ ...a, requestId: `m-${w.step}-${w.state.seq++}` })
  },
  reply(_w, _sent, raw) {
    const r = raw as MasterReply
    assert(!r.ok, "master-unknown-plugin-rejected",
      `master unexpectedly succeeded: ${JSON.stringify(r.ok ? r.result : null).slice(0, 200)}`)
    if (r.ok) return
    assert(r.code === "NONDETERMINISTIC_MULTIPASS", "master-unknown-plugin-code",
      `code=${r.code} error=${r.error}`)
    assert(/freeze/i.test(r.error), "master-unknown-plugin-freeze-first", `error=${r.error}`)
  },
  check(w) {
    const snap = w.snapshots.project as MasterSnap
    const masterChain = (snap.score.chains ?? []).find((c: any) => c.owner === "master")
    assert(masterChain === undefined, "master-unknown-no-commit", "master committed despite live unknown plugin")
    expect(snap.missingAssets, "master-unknown-assets-present").toEqual([])
  },
})

// Frozen recall needs its own project setup (freeze then attach a detached unknown plugin).
const frozenModel = host<FreezeApp, MasterAct, MasterReply, MasterSnap>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-gate4-master-frozen-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      const setup = await sl.call("edit", {
        session: created.session, base: created.revision, requestId: "setup",
        remove: [{ kind: "track", id: "main" }],
        replace: [
          BASE_SCORE(1920, 0),
          synth("synth"),
          { kind: "track", id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
          { kind: "chain", id: "c-main", owner: "main", order: ["synth"] },
        ],
      }) as { revision: string }
      const frozen = await sl.call("freeze", {
        session: created.session, base: setup.revision, requestId: "freeze", track: "main",
      }) as { revision: string; asset: string }
      const score = sl.sessions.attach(created.session).read(frozen.revision)
      const track = structuredClone(score.tracks.find((t) => t.id === "main")!)
      track.frozen!.chain!.order.push("oldplug")
      const detached = { kind: "device" as const, id: "oldplug", type: "plugin", plugin: "clap:fake.detached", params: {} }
      const detachedRev = await sl.call("edit", {
        session: created.session, base: frozen.revision, requestId: "detach",
        replace: [{ kind: "track", ...track }, detached],
      }) as { revision: string }
      inventory(root, "clap:fake.detached", [])
      return { root, host: sl, session: created.session, initialHead: detachedRev.revision }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },
  async act(app, a) {
    try {
      if (a.op === "bounce") {
        const result = await app.host.call("bounce", {
          session: app.session, tap: "main", maxSeconds: 0.01,
        })
        return { ok: true, action: a, result }
      }
      const result = await app.host.call("master", {
        session: app.session, base: a.base, requestId: a.requestId,
        maxIterations: a.maxIterations, targetLufs: a.targetLufs, ceilingDbtp: a.ceilingDbtp,
      })
      return { ok: true, action: a, result }
    } catch (e) {
      const err = e as { code?: string; message?: string }
      return {
        ok: false, action: a, error: String(err.message ?? e), code: err.code ?? null,
        head: app.host.sessions.attach(app.session).head(),
      }
    }
  },
  observe: unknownModel.observe as any,
  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export const masterFrozenRecallModel = test<MasterAct, MasterState, { project: typeof frozenModel }>({
  id: "gate4-master-frozen-recall-detached",
  maxSteps: 2,
  hosts: { project: frozenModel },
  state: () => ({ seq: 0 }),
  choices(w): Choice<MasterAct>[] {
    const base = w.snapshots.project.head
    return [
      choice<MasterAct>({ op: "bounce", base, requestId: "" }, 1),
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 2, targetLufs: -18, ceilingDbtp: -1 }, 2),
    ]
  },
  act(w, a) {
    w.hosts.project.send({ ...a, requestId: `f-${w.step}-${w.state.seq++}` })
  },
  reply(_w, _sent, raw) {
    const r = raw as MasterReply
    assert(r.ok, "master-frozen-detached-allowed", `failed: ${r.ok ? "" : `${r.code} ${r.error}`}`)
  },
  check(w) {
    const snap = w.snapshots.project as MasterSnap
    assert(snap.frozenAssetPresent, "master-frozen-detached-asset-present", "frozen asset missing after master")
    expect(snap.missingAssets, "master-frozen-detached-assets-present").toEqual([])
    const track = (snap.score.tracks as any[]).find((t) => t.id === "main")
    assert(track?.frozen && (snap.score.devices ?? []).some((d: any) => d.id === track.frozen.sampler && d.asset === track.frozen.asset),
      "master-frozen-detached-recall-intact", "frozen sampler/asset wiring changed")
  },
})
