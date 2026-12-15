import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile } from "./plugins/resolve.ts"

const BASE_SCORE = (length: number, id = "p") => ({
  kind: "pattern" as const,
  id,
  length,
  notes: [{ id: `n-${id}`, at: 0, duration: length, pitch: 60, velocity: 100 }],
})

function synth(id: string) {
  return {
    kind: "device" as const, id, type: "stock.synth",
    params: { waveform: "sine", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 },
  }
}

// Real CLAP fixture (same build path as freeze.tear.ts): the inventory entry
// carries a real binary but no determinism certification — scanning alone does
// not establish determinism, which is exactly the guard master must enforce.
let builtPlugins: ReturnType<typeof buildPlugins> | undefined
function ensurePluginBuild(): ReturnType<typeof buildPlugins> {
  if (!builtPlugins) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-gate4-plugins-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    builtPlugins = buildPlugins({ cacheDir })
  }
  return builtPlugins
}

function installTestGain(root: string): void {
  const built = ensurePluginBuild()
  mkdirSync(join(root, "plugins"), { recursive: true })
  symlinkSync(built.dir, join(root, "plugins-build"), process.platform === "win32" ? "junction" : undefined)
  const path = built.plugins.testgain
  writeFileSync(join(root, "plugins", "inventory.json"), JSON.stringify({
    version: 1, updatedAt: "", blocklist: [], trustedRoots: [built.dir],
    plugins: [{
      id: "clap:soundloop.testgain", format: "clap", status: "ok",
      name: "Test Gain", vendor: "Soundloop", version: "1", path,
      kind: "effect", headless: true, latency: 64, features: [],
      binaryDigest: hashBinaryFile(path),
    }],
  }))
}

// Ducked-chain fixture: synth -> real testgain -> keyed compressor ducked by
// the pad track. One bar long so master's iterative renders stay tiny.
// Measured at unity gain through this chain: master-tap LUFS -4.921,
// true peak -3.792 (deterministic DSP, stable across runs).
function duckedEntities(): unknown[] {
  return [
    BASE_SCORE(960),
    { kind: "pattern", id: "pp", length: 960, notes: [{ id: "n-pp", at: 0, duration: 960, pitch: 55, velocity: 100 }] },
    synth("synth"),
    synth("pad-synth"),
    { kind: "device", id: "fx", type: "plugin", plugin: "clap:soundloop.testgain", params: {} },
    { kind: "device", id: "duck", type: "stock.compressor", key: { track: "pad", tap: "postInsert" }, params: { thresholdDbfs: -36, ratio: 8, attackMs: 0 } },
    { kind: "track", id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
    { kind: "track", id: "pad", name: "Pad", clips: [{ pattern: "pp", at: 0, repeats: 1, transpose: 7 }] },
    { kind: "chain", id: "c-main", owner: "main", order: ["synth", "fx", "duck"] },
    { kind: "chain", id: "c-pad", owner: "pad", order: ["pad-synth"] },
  ]
}

async function openDuckedProject(root: string): Promise<FreezeApp> {
  installTestGain(root)
  const sl = new Soundloop(root)
  const created = await sl.call("create", {}) as { session: string; revision: string }
  const setup = await sl.call("edit", {
    session: created.session, base: created.revision, requestId: "setup",
    remove: [{ kind: "track", id: "main" }],
    replace: duckedEntities(),
  }) as { revision: string }
  return { root, host: sl, session: created.session, initialHead: setup.revision }
}

function duckedHost() {
  return host<FreezeApp, MasterAct, MasterReply, MasterSnap>({
    async open() {
      const root = mkdtempSync(join(tmpdir(), "soundloop-gate4-master-live-"))
      try { return await openDuckedProject(root) } catch (e) {
        rmSync(root, { recursive: true, force: true })
        throw e
      }
    },
    act: masterAct,
    observe: masterObserve,
    close: masterClose,
  })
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
          BASE_SCORE(4),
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

// ---- 2. master + live unknown plugin: guard, single pass, frozen recall ----

type MasterAct =
  | { op: "master"; base: string; requestId: string; maxIterations: number; targetLufs: number; ceilingDbtp: number }
  | { op: "bounce"; base: string; requestId: string }
type MasterReply =
  | { ok: true; action: MasterAct; result: any }
  | { ok: false; action: MasterAct; error: string; code: string | null; head: string }
interface MasterSnap { head: string; score: any; frozenAssetPresent: boolean; missingAssets: string[] }
interface MasterState { seq: number }

async function masterAct(app: FreezeApp, a: MasterAct): Promise<MasterReply> {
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
}

async function masterObserve(app: FreezeApp): Promise<MasterSnap> {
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
}

function masterClose(app: FreezeApp): void {
  rmSync(app.root, { recursive: true, force: true })
}

// Guard on the real CLAP inside the ducked chain: every live plugin lacks a
// determinism certification, so every multi-pass master must be rejected
// before any render, and nothing may commit.
export const masterUnknownPlugin = test<MasterAct, MasterState, { project: ReturnType<typeof duckedHost> }>({
  id: "gate4-master-unknown-plugin",
  maxSteps: 3,
  hosts: { project: duckedHost() },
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

// Single pass on real PCM: maxIterations 1 skips the determinism guard, so
// the live testgain renders exactly once. Target -5 LUFS sits within the
// fixture's ±0.3 LU of its measured -4.921 LUFS at unity gain and must
// converge and commit; -14 cannot be reached by one measurement and must
// report MASTER_NOT_COMPLIANT with the single-pass workaround hint.
export const masterSinglePass = test<MasterAct, MasterState, { project: ReturnType<typeof duckedHost> }>({
  id: "gate4-master-single-pass-live-plugin",
  maxSteps: 3,
  hosts: { project: duckedHost() },
  state: () => ({ seq: 0 }),
  choices(w): Choice<MasterAct>[] {
    const base = w.snapshots.project.head
    return [
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 1, targetLufs: -5, ceilingDbtp: -1 }, 1),
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 1, targetLufs: -14, ceilingDbtp: -1 }, 1),
    ]
  },
  act(w, a) {
    w.hosts.project.send({ ...a, requestId: `s-${w.step}-${w.state.seq++}` })
  },
  reply(_w, sent, raw) {
    const r = raw as MasterReply
    assert(r.ok, "single-pass-no-throw",
      `master threw on live plugin with maxIterations 1: ${r.ok ? "" : `${r.code} ${r.error}`}`)
    if (!r.ok) return
    const res = r.result as any
    const target = (sent.action as Extract<MasterAct, { op: "master" }>).targetLufs
    if (target === -5) {
      assert(res.ok === true && res.committed === true, "single-pass-converges",
        JSON.stringify(res).slice(0, 200))
      assert(Math.abs(res.lufs - -5) <= 0.3, "single-pass-lufs-in-tolerance", `lufs=${res.lufs}`)
      assert(res.truePeakDbtp <= -1 + 1e-9, "single-pass-under-ceiling", `tp=${res.truePeakDbtp}`)
      assert(res.iterations === 1, "single-pass-one-render", `iterations=${res.iterations}`)
    } else {
      assert(res.ok === false && res.committed === false, "single-pass-noncompliant",
        JSON.stringify(res).slice(0, 200))
      assert(res.code === "MASTER_NOT_COMPLIANT", "single-pass-code", `code=${res.code}`)
      assert(/maxIterations/i.test(res.message), "single-pass-hint-workaround", `message=${res.message}`)
    }
  },
  check(w) {
    const snap = w.snapshots.project as MasterSnap
    expect(snap.missingAssets, "single-pass-assets-present").toEqual([])
    const masterChain = (snap.score.chains ?? []).find((c: any) => c.owner === "master")
    if (masterChain) {
      const lastId = masterChain.order[masterChain.order.length - 1]
      const last = (snap.score.devices ?? []).find((d: any) => d.id === lastId)
      assert(last?.type === "stock.limiter", "single-pass-commits-limiter",
        `committed master chain does not end in a limiter: ${JSON.stringify(last)}`)
    }
  },
})

// Frozen recall: freeze the ducked chain (real CLAP + keyed compression, the
// shape 989d015 fixed), then detach a second real plugin device that exists
// only inside track.frozen. Multi-pass master must succeed — the detached
// dependency is not a live graph insert — and recall must stay intact.
function frozenDuckHost() {
  return host<FreezeApp, MasterAct, MasterReply, MasterSnap>({
    async open() {
      const root = mkdtempSync(join(tmpdir(), "soundloop-gate4-master-frozen-"))
      try {
        const app = await openDuckedProject(root)
        const sl = app.host
        const frozen = await sl.call("freeze", {
          session: app.session, base: app.initialHead, requestId: "freeze", track: "main",
        }) as { revision: string }
        const score = sl.sessions.attach(app.session).read(frozen.revision)
        const track = structuredClone(score.tracks.find((t) => t.id === "main")!)
        track.frozen!.chain!.order.push("oldplug")
        const detached = { kind: "device" as const, id: "oldplug", type: "plugin", plugin: "clap:soundloop.testgain", params: {} }
        const detachedRev = await sl.call("edit", {
          session: app.session, base: frozen.revision, requestId: "detach",
          replace: [{ kind: "track", ...track }, detached],
        }) as { revision: string }
        return { ...app, initialHead: detachedRev.revision }
      } catch (e) {
        rmSync(root, { recursive: true, force: true })
        throw e
      }
    },
    act: masterAct,
    observe: masterObserve,
    close: masterClose,
  })
}

export const masterFrozenRecallModel = test<MasterAct, MasterState, { project: ReturnType<typeof frozenDuckHost> }>({
  id: "gate4-master-frozen-recall-detached",
  maxSteps: 2,
  hosts: { project: frozenDuckHost() },
  state: () => ({ seq: 0 }),
  choices(w): Choice<MasterAct>[] {
    const base = w.snapshots.project.head
    return [
      choice<MasterAct>({ op: "bounce", base, requestId: "" }, 1),
      choice<MasterAct>({ op: "master", base, requestId: "", maxIterations: 4, targetLufs: -14, ceilingDbtp: -1 }, 2),
    ]
  },
  act(w, a) {
    w.hosts.project.send({ ...a, requestId: `f-${w.step}-${w.state.seq++}` })
  },
  reply(_w, sent, raw) {
    const r = raw as MasterReply
    assert(r.ok, "master-frozen-detached-allowed", `failed: ${r.ok ? "" : `${r.code} ${r.error}`}`)
    if (!r.ok) return
    if ((sent.action as MasterAct).op === "master") {
      const res = r.result as any
      assert(res.ok === true && res.committed === true, "master-frozen-converges",
        JSON.stringify(res).slice(0, 200))
      assert(Math.abs(res.lufs - -14) <= 0.3, "master-frozen-lufs-in-tolerance", `lufs=${res.lufs}`)
      assert(res.truePeakDbtp <= -1 + 1e-9, "master-frozen-under-ceiling", `tp=${res.truePeakDbtp}`)
    }
  },
  check(w) {
    const snap = w.snapshots.project as MasterSnap
    assert(snap.frozenAssetPresent, "master-frozen-detached-asset-present", "frozen asset missing after master")
    expect(snap.missingAssets, "master-frozen-detached-assets-present").toEqual([])
    const track = (snap.score.tracks as any[]).find((t) => t.id === "main")
    assert(track?.frozen && (snap.score.devices ?? []).some((d: any) => d.id === track.frozen.sampler && d.asset === track.frozen.asset),
      "master-frozen-detached-recall-intact", "frozen sampler/asset wiring changed")
    const masterChain = (snap.score.chains ?? []).find((c: any) => c.owner === "master")
    if (masterChain) {
      const lastId = masterChain.order[masterChain.order.length - 1]
      const last = (snap.score.devices ?? []).find((d: any) => d.id === lastId)
      assert(last?.type === "stock.limiter", "master-frozen-commits-limiter",
        `committed master chain does not end in a limiter: ${JSON.stringify(last)}`)
    }
  },
})