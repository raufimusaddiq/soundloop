// A built-in patch reference (device.patch, source "patch:name" or a bare built-in name) is pinned to the exact
// source it resolves to when a device is committed, so revisions, frozen chains, presets and cached stems do not
// follow later changes to the patch library. Revisions written before this are immutable: they keep their
// reference, still open, validate and render, and their stem identity follows the text the reference resolves to.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounce } from "./bounce.ts"
import { StemCache, stemKeys } from "./cache.ts"
import { critiqueScore } from "./critique.ts"
import { describeDsl } from "./dsp/compiler.ts"
import { isPatchRef, pinPatchRef } from "./dsp/device.ts"
import { getPatch, listPatches, overridePatchForTests } from "./dsp/patches.ts"
import { Soundloop } from "./host.ts"
import { layers } from "./listening.ts"
import { compileGraph } from "./mixer.ts"
import { applyPreset, loadPreset, savePreset } from "./plugins/presets.ts"
import { canonical, Project, type Entity } from "./project.ts"
import { exportProject, importProject, Sessions } from "./session.ts"
import type { Device, Score } from "./types.ts"

const SR = 48000
const sha = (text: string): string => createHash("sha256").update(text).digest("hex")
const INSTRUMENTS = listPatches().filter((p) => p.kind === "instrument").map((p) => p.name)
/** The library after an "update": same name, different sound. */
const UPDATED = "function voice(v,p,s,d){return 0.25*v.gate}"

type Spelling = "patch" | "prefixed" | "bare"
const SPELLINGS: Spelling[] = ["patch", "prefixed", "bare"]
const reference = (how: Spelling, name: string): Pick<Device, "source" | "patch"> =>
  how === "patch" ? { patch: name } : how === "prefixed" ? { source: `patch:${name}` } : { source: name }

const lead = { id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }
const pattern = { id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }
function scoreWith(devices: Device[] = [], extraTracks: Score["tracks"] = []): Score {
  return {
    version: 1, bpm: 120, patterns: [pattern], tracks: [lead, ...extraTracks],
    ...(devices.length ? { devices, chains: [{ id: "c", owner: "lead", order: devices.map((d) => d.id) }] } : {}),
  }
}
const legacyDevice = (how: Spelling = "patch", name = "rhodes_tine", id = "d"): Device => ({ id, type: "dsl", params: {}, ...reference(how, name) })

const scratch: string[] = []
const dirOf = (): string => { const d = mkdtempSync(join(tmpdir(), "patch-pin-")); scratch.push(d); return d }
/** A revision as written before pinning existed: raw content-addressed files, no Project API in between. */
function legacyProject(score: Score, dir = dirOf()): Project {
  mkdirSync(join(dir, "objects"), { recursive: true }); mkdirSync(join(dir, "revisions"), { recursive: true })
  const text = canonical(score), object = sha(text)
  const revision = canonical({ parent: null, score: object }), id = sha(revision)
  writeFileSync(join(dir, "objects", object), text)
  writeFileSync(join(dir, "revisions", `${id}.json`), revision)
  writeFileSync(join(dir, "project.json"), JSON.stringify({ format: 1, head: id, snapshots: {}, requests: {} }))
  return Project.open(dir)
}
const device_ = (p: Project, rev = p.head(), id = "d"): Device => p.read(rev).devices!.find((d) => d.id === id)!
const entity = (d: Device): Entity => ({ kind: "device", ...d }) as Entity
const render = (s: Score, cache?: StemCache) => bounce(s, { sampleRate: SR, untilFrame: 6000, ...(cache ? { cache } : {}) })
const same = (a: Float32Array[], b: Float32Array[]) => a.every((ch, i) => Buffer.from(ch.buffer).equals(Buffer.from(b[i]!.buffer)))
const keysOf = (s: Score) => stemKeys(s, compileGraph(s), SR, 6000)
/** Run with the built-in library "updated"; always restores it. */
async function updated<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  const restore = overridePatchForTests(name, UPDATED)
  try { return await run() } finally { restore() }
}
const thrown = (fn: () => unknown): Error & { code?: string } => { try { fn() } catch (e) { return e as Error } throw Error("expected a throw") }

describe("committing a device pins the built-in it names", () => {
  propTest("any spelling of any instrument patch is committed as that patch's exact source", { maxRuns: 30 },
    property(gen.constantFrom(...INSTRUMENTS), gen.constantFrom(...SPELLINGS), (name, how) => {
      const p = Project.create(dirOf(), scoreWith())
      const rev = p.edit({ base: p.head(), requestId: "e", replace: [entity(legacyDevice(how, name))] })
      const d = device_(p, rev)
      expect(d.source).toBe(getPatch(name).source)
      expect(d.patch).toBeUndefined()
      expect(isPatchRef(d)).toBe(false)
    }))

  propTest("every spelling of one reference commits the identical revision", { maxRuns: 20 },
    property(gen.constantFrom(...INSTRUMENTS), (name) => {
      const heads = SPELLINGS.map((how) => {
        const p = Project.create(dirOf(), scoreWith())
        return p.edit({ base: p.head(), requestId: "e", replace: [entity(legacyDevice(how, name))] })
      })
      expect(new Set(heads).size).toBe(1)
    }))

  exampleTest("project creation pins the devices of the initial score; params, chain and ids are untouched", () => {
    const params = Object.fromEntries(describeDsl(getPatch("rhodes_tine").source).params.map((q) => [q.name, q.default]))
    const base = scoreWith([{ ...legacyDevice("prefixed"), params }])
    const p = Project.create(dirOf(), { ...base, devices: [...base.devices!, legacyDevice("bare", "organ", "o")] }) // "o" is detached
    const s = p.read()
    expect(s.devices!.map((d) => [d.id, d.source, d.patch])).toEqual([["d", getPatch("rhodes_tine").source, undefined], ["o", getPatch("organ").source, undefined]])
    expect(s.devices![0]!.params).toEqual(params)
    expect(s.chains).toEqual([{ id: "c", owner: "lead", order: ["d"] }])
  })

  exampleTest("inline source, stock devices and tables are never rewritten; precedence matches rendering (patch wins)", () => {
    const inline: Device = { id: "i", type: "dsl", params: {}, source: UPDATED }
    const stock: Device = { id: "g", type: "stock.gain", params: { trimDb: -3 } }
    expect(pinPatchRef(inline)).toBe(inline)
    expect(pinPatchRef(stock)).toBe(stock)
    expect(isPatchRef(inline) || isPatchRef(stock)).toBe(false)
    const both = pinPatchRef({ id: "b", type: "dsl", params: {}, patch: "organ", source: UPDATED })
    expect(both.source).toBe(getPatch("organ").source)
    expect("patch" in both).toBe(false)
    const tabled = pinPatchRef({ ...legacyDevice(), tables: { wt: "builtin:analog_morph" } })
    expect(tabled.tables).toEqual({ wt: "builtin:analog_morph" })
  })

  exampleTest("an unknown built-in is rejected as before: head unmoved, the same message, no pinning", () => {
    const p = Project.create(dirOf(), scoreWith())
    const head = p.head()
    for (const [how, name] of [["patch", "nope_nope"], ["prefixed", "nope_nope"]] as const) {
      const e = thrown(() => p.edit({ base: head, requestId: `bad-${how}`, replace: [entity(legacyDevice(how, name))] }))
      expect(e.code).toBe("INVALID_MIX")
      expect(e.message).toMatch(/device d: unknown built-in patch "nope_nope"/)
    }
    const bare = thrown(() => p.edit({ base: head, requestId: "bad-bare", replace: [entity(legacyDevice("bare", "nope_nope"))] }))
    expect(bare.message).toMatch(/dsl compile error/) // a bare word that is not a built-in is just (invalid) inline source
    expect(p.head()).toBe(head)
  })

  exampleTest("re-sending a pinned device is a no-op, a replayed request id returns the same revision, a stale base is refused", () => {
    const p = Project.create(dirOf(), scoreWith())
    const base = p.head()
    const first = p.edit({ base, requestId: "a", replace: [entity(legacyDevice("prefixed"))] })
    expect(first).not.toBe(base)
    expect(p.edit({ base, requestId: "a", replace: [entity(legacyDevice("prefixed"))] })).toBe(first) // replay
    expect(p.edit({ base: first, requestId: "b", replace: [entity(legacyDevice("bare"))] })).toBe(first) // same sound, same bytes
    expect(p.edit({ base: first, requestId: "c", replace: [entity(device_(p))] })).toBe(first)
    expect(thrown(() => p.edit({ base, requestId: "d", replace: [entity(legacyDevice())] })).code).toBe("STALE_REVISION")
  })

  exampleTest("a saved preset carries the exact source of a legacy reference", () => {
    const presets = dirOf()
    const legacy = legacyProject(scoreWith([{ ...legacyDevice("patch"), source: UPDATED }])) // patch wins over source when rendering
    const saved = savePreset(legacy, presets, "d", "keys")
    expect(saved.device.source).toBe(getPatch("rhodes_tine").source)
    expect(saved.device.patch).toBeUndefined()
    expect(loadPreset(presets, "keys").device.source).toBe(saved.device.source)
  })

  exampleTest("applying a preset written with a reference commits the exact source", () => {
    const presets = dirOf()
    const device = { type: "dsl", params: {}, patch: "rhodes_tine" }
    writeFileSync(join(presets, "old.json"), JSON.stringify({ format: 1, name: "old", digest: sha(canonical(device)), device }))
    const p = Project.create(dirOf(), scoreWith([legacyDevice("patch", "organ")]))
    expect(device_(p).source).toBe(getPatch("organ").source)
    const { revision } = applyPreset(p, presets, { base: p.head(), requestId: "apply", device: "d", name: "old" })
    expect(device_(p, revision)).toMatchObject({ id: "d", source: getPatch("rhodes_tine").source })
    expect(device_(p, revision).patch).toBeUndefined()
  })
})

describe("a committed device does not follow the built-in library", () => {
  exampleTest("pinned: sound is stable; legacy reference: follows the library, and its stem keys and warm cache follow it too", async () => {
    const pinned = Project.create(dirOf(), scoreWith([legacyDevice("patch")])).read()
    const legacy = legacyProject(scoreWith([legacyDevice("patch")])).read()
    expect(pinned.devices![0]!.patch).toBeUndefined()
    expect(legacy.devices![0]!.patch).toBe("rhodes_tine") // immutable history keeps its reference

    const cache = new StemCache()
    const before = await render(pinned, cache)
    expect(same(before, await render(legacy, cache))).toBe(true) // pinning preserved the sound exactly
    const [pinnedKeys, legacyKeys] = [keysOf(pinned), keysOf(legacy)]

    await updated("rhodes_tine", async () => {
      expect(same(await render(pinned, cache), before)).toBe(true) // pinned warm
      expect(same(await render(pinned), before)).toBe(true) // pinned cold
      const cold = await render(legacy)
      expect(same(cold, before)).toBe(false) // the reference followed the library
      expect(same(await render(legacy, cache), cold)).toBe(true) // warm == cold: no stale stem replayed
      for (const id of ["lead", "premaster", "master"]) {
        expect(keysOf(pinned).get(id)).toBe(pinnedKeys.get(id))
        expect(keysOf(legacy).get(id)).not.toBe(legacyKeys.get(id))
      }
    })
    expect(same(await render(legacy), before)).toBe(true) // back to the original library
  })

  propTest("for any built-in and spelling, a library update moves a reference's stem keys and never a pinned device's", { maxRuns: 24 },
    property(gen.constantFrom(...INSTRUMENTS), gen.constantFrom(...SPELLINGS), (name, how) => {
      const ref = scoreWith([legacyDevice(how, name)])
      const pinned = scoreWith([pinPatchRef(legacyDevice(how, name))])
      const [refBefore, pinnedBefore] = [keysOf(ref), keysOf(pinned)]
      const restore = overridePatchForTests(name, UPDATED)
      try {
        for (const id of ["lead", "premaster", "master"]) { // downstream nodes inherit through their input keys
          expect(keysOf(ref).get(id)).not.toBe(refBefore.get(id))
          expect(keysOf(pinned).get(id)).toBe(pinnedBefore.get(id))
        }
      } finally { restore() }
      expect(keysOf(ref).get("lead")).toBe(refBefore.get("lead")) // restored library, same identity
    }))

  exampleTest("a reference to a removed built-in has a stable, unresolvable identity instead of throwing", () => {
    const restore = overridePatchForTests("organ", undefined)
    try {
      const keys = keysOf(scoreWith([legacyDevice("patch", "organ")]))
      expect(keys.get("lead")).toMatch(/^[0-9a-f]{64}$/)
    } finally { restore() }
  })

  exampleTest("legacy projects open, edit and bundle untouched; only writing the device again pins it", async () => {
    const p = legacyProject(scoreWith([legacyDevice("prefixed")]))
    const head = p.head()
    const bpm = p.edit({ base: head, requestId: "bpm", bpm: 100 })
    expect(device_(p, bpm)).toEqual(legacyDevice("prefixed")) // unrelated edit: reference retained, not rewritten
    expect(p.diff(head, bpm).map((c) => c.path)).toEqual(["bpm"])

    const copy = importProject(exportProject(p), join(dirOf(), "imported"))
    expect(copy.head()).toBe(p.head()) // hash-verified history is imported as written
    expect(device_(copy)).toEqual(legacyDevice("prefixed"))
    expect(same(await render(copy.read()), await render(p.read()))).toBe(true)

    const pinned = p.edit({ base: bpm, requestId: "again", replace: [entity(device_(p, bpm))] })
    expect(device_(p, pinned)).toMatchObject({ id: "d", type: "dsl", source: getPatch("rhodes_tine").source })
    expect(device_(p, pinned).patch).toBeUndefined()
  })

  exampleTest("critique recognises a library patch by what it renders, however the device names it", () => {
    const evidence = (d: Device) => critiqueScore(scoreWith([d])).find((c) => c.id === "signatureSound")!.evidence
    for (const d of [legacyDevice("patch"), legacyDevice("prefixed"), legacyDevice("bare"), pinPatchRef(legacyDevice("patch"))])
      expect(evidence(d)).toContain("library patch rhodes_tine at defaults")
  })

  exampleTest("layers: a legacy reference, another spelling and committed text are one source; a different patch is not", () => {
    const track = (id: string) => ({ ...lead, id, name: id })
    const s = (...ds: Device[]): Score => ({
      ...scoreWith(ds.map((d, i) => ({ ...d, id: `d${i}` }))),
      tracks: ds.map((_, i) => track(`t${i}`)), chains: ds.map((_, i) => ({ id: `c${i}`, owner: `t${i}`, order: [`d${i}`] })),
    })
    const common = (...ds: Device[]) => layers(s(...ds)).pairs[0]!.commonSource
    const text: Device = { id: "x", type: "dsl", params: {}, source: getPatch("rhodes_tine").source }
    expect(common(legacyDevice("patch"), legacyDevice("prefixed"))).toBe(true)
    expect(common(legacyDevice("patch"), text)).toBe(true)
    expect(common(text, text)).toBe(true)
    expect(common(legacyDevice("patch"), legacyDevice("patch", "organ"))).toBe(false)
  })
})

describe("frozen tracks", () => {
  /** A host whose session directory already holds a project written the old way. */
  function legacySession(score: Score, id = "s-legacy") {
    const root = dirOf()
    const sl = new Soundloop(root)
    const sessions = new Sessions(join(root, "sessions"))
    legacyProject(score, join(root, "sessions", id))
    return { sl, p: sessions.attach(id), id }
  }
  const call = async (sl: Soundloop, op: "freeze" | "thaw", session: string, base: string, track = "lead") =>
    (await sl.call(op, { session, base, requestId: `${op}-${base.slice(0, 8)}`, track }) as { revision: string }).revision

  exampleTest("whole-WAV cache follows legacy patch updates and separates DSP backends", async () => {
    const { sl, id } = legacySession(scoreWith([legacyDevice("patch"), { id: "fx", type: "stock.reverb", params: {} }]))
    const render = () => sl.call("bounce", { session: id, untilFrame: 12000 }) as Promise<{ id: string; job: string; kernels: string }>
    const previous = process.env.SOUNDLOOP_KERNELS
    try {
      process.env.SOUNDLOOP_KERNELS = "wasm"
      const first = await render()
      await updated("rhodes_tine", async () => expect((await render()).id).not.toBe(first.id))
      expect((await render()).job).toBe(first.job)
      process.env.SOUNDLOOP_KERNELS = "ts"
      const reference = await render()
      expect(reference.kernels).toBe("ts")
      if (first.kernels === "wasm") expect(reference.job).not.toBe(first.job)
    } finally {
      if (previous === undefined) delete process.env.SOUNDLOOP_KERNELS
      else process.env.SOUNDLOOP_KERNELS = previous
    }
  })

  exampleTest("freezing a legacy chain pins what was baked; thawing after a library update restores that sound", async () => {
    const { sl, p, id } = legacySession(scoreWith([legacyDevice("patch")]))
    const original = p.read()
    const text = getPatch("rhodes_tine").source
    const before = await render(original)
    const frozen = await call(sl, "freeze", id, p.head())
    expect(device_(p, frozen)).toMatchObject({ id: "d", source: text })
    expect(device_(p, frozen).patch).toBeUndefined()
    expect(p.read(frozen).tracks[0]!.frozen!.chain!.order).toEqual(["d"])

    await updated("rhodes_tine", async () => {
      const thawed = await call(sl, "thaw", id, frozen)
      const score = p.read(thawed)
      expect(score.devices!.map((d) => d.id)).toEqual(["d"]) // sampler gone, original device back
      expect(device_(p, thawed).source).toBe(text)
      expect(same(await render(score), before)).toBe(true) // thawed sound == sound at freeze, despite the update
      expect(same(await render(original), before)).toBe(false) // while the unpinned original moved
    })
  }, 60000)

  exampleTest("a chain frozen before pinning existed is pinned when it thaws", async () => {
    const first = legacySession(scoreWith([legacyDevice("patch")]), "s-first")
        const baked = first.p.read(await call(first.sl, "freeze", first.id, first.p.head()))
    // what an older build left behind: a frozen track whose detached chain device still names the built-in
    const old = legacySession({ ...baked, devices: baked.devices!.map((d) => (d.id === "d" ? legacyDevice("patch") : d)) }, "s-old")
    expect(device_(old.p).patch).toBe("rhodes_tine")
    const thawed = await call(old.sl, "thaw", old.id, old.p.head())
    expect(old.p.read(thawed).devices!.map((d) => [d.id, d.patch, d.source])).toEqual([["d", undefined, getPatch("rhodes_tine").source]])
  }, 60000)

  exampleTest("freeze then thaw of a chain authored through the host restores devices and chain exactly", async () => {
    const root = dirOf()
    const sl = new Soundloop(root)
    const created = await sl.call("create", {}) as { session: string; revision: string }
    const edit = await sl.call("edit", {
      session: created.session, base: created.revision, requestId: "setup",
      replace: [
        { kind: "pattern", ...pattern }, { kind: "track", ...lead },
        { kind: "device", id: "d", type: "dsl", patch: "rhodes_tine", params: {} },
        { kind: "chain", id: "c", owner: "lead", order: ["d"] },
      ],
    }) as { revision: string }
    const p = new Sessions(join(root, "sessions")).attach(created.session)
    expect(device_(p, edit.revision).source).toBe(getPatch("rhodes_tine").source) // pinned through the host edit tool
    const frozen = await call(sl, "freeze", created.session, edit.revision)
    expect(p.read(frozen).devices!.filter((d) => d.id === "d")).toEqual(p.read(edit.revision).devices!)
    const thawed = await call(sl, "thaw", created.session, frozen)
    expect(p.read(thawed).devices).toEqual(p.read(edit.revision).devices!)
    expect(p.read(thawed).chains).toEqual(p.read(edit.revision).chains)
  }, 60000)
})

// Sibling test files may share this process's tmp directory; leave nothing behind.
process.on("exit", () => { for (const d of scratch) rmSync(d, { recursive: true, force: true }) })
