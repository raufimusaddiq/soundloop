import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile } from "./plugins/resolve.ts"
import { decodeWav } from "./wav.ts"
import type { Track } from "./types.ts"

type TrackId = "lead" | "solo" | "pad"
type FreezeAction =
  | { op: "freeze"; track: TrackId; base: string; requestId: string }
  | { op: "thaw"; track: TrackId; base: string; requestId: string }
  | {
      op: "edit-add"; entity: "automation" | "send" | "track"; id?: string
      gainDb: number; pan: number; transpose: number; base: string; requestId: string
    }
  | { op: "edit-change"; target: "pad" | "solo"; gainDb: number; pan: number; base: string; requestId: string }
type Act = FreezeAction

type Reply =
  | { ok: true; action: Act; result: unknown }
  | { ok: false; action: Act; error: string; code: string | null }
interface Snap { head: string; score: any; missingAssets: string[]; recallMaxDiff: number | null; until: number; defaultMaxDiff: number | null }
interface App {
  root: string; host: Soundloop; session: string
  initialLead: [Float32Array, Float32Array]
  initialDefault: [Float32Array, Float32Array]
  initialUntil: number
}
interface PreThaw {
  automation: string[]; sends: string[]
  bakedAutomation: string[]; incomingSends: string[]
  sampler: string; pattern: string; asset: string
}
interface State {
  seq: number; initialLeadScore: string | null
  initialAutomation: string[]; initialSends: string[]
  thawedAtStep: number; edits: number
  changedTracks: Record<string, { gainDb: number; pan: number }>
  addedTracks: string[]; preThaw: PreThaw | null
}

const RENDER_UNTIL_FRAME = Math.round(0.07 * 48000)
const PATTERN_TICKS = 64

function canon(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canon).join(",") + "]"
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>
    return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canon(obj[k])).join(",") + "}"
  }
  return JSON.stringify(value)
}

async function renderLead(app: { root: string; host: Soundloop; session: string }): Promise<[Float32Array, Float32Array]> {
  const out = await app.host.call("bounce", {
    session: app.session, tap: "lead", format: "float32", untilFrame: RENDER_UNTIL_FRAME,
  }) as { id: string }
  const bytes = readFileSync(join(app.root, "sessions", app.session, "exports", `${out.id}.wav`))
  const wav = decodeWav(bytes)
  return [wav.channels[0]!, wav.channels[1] ?? wav.channels[0]!]
}

async function renderDefault(app: { root: string; host: Soundloop; session: string }): Promise<[Float32Array, Float32Array]> {
  const out = await app.host.call("bounce", { session: app.session, format: "float32" }) as { id: string }
  const bytes = readFileSync(join(app.root, "sessions", app.session, "exports", `${out.id}.wav`))
  const wav = decodeWav(bytes)
  return [wav.channels[0]!, wav.channels[1] ?? wav.channels[0]!]
}

function maxDiff(a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]): number {
  if (a[0].length !== b[0].length || a[1].length !== b[1].length) return Infinity
  let diff = 0
  for (let ch = 0; ch < 2; ch++)
    for (let i = 0; i < a[ch].length; i++) diff = Math.max(diff, Math.abs(a[ch][i]! - b[ch][i]!))
  return diff
}

let builtPlugins: ReturnType<typeof buildPlugins> | undefined
function ensurePluginBuild(): ReturnType<typeof buildPlugins> {
  if (!builtPlugins) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-freeze-plugins-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    builtPlugins = buildPlugins({ cacheDir })
  }
  return builtPlugins
}

function installPluginFixture(root: string): void {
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

interface ProjectOptions {
  lookaheadMs: number
  plugin?: boolean
  orderModel?: boolean
}

async function openProject(opts: ProjectOptions) {
  const root = mkdtempSync(join(tmpdir(), "soundloop-freeze-tear-"))
  try {
    if (opts.plugin) installPluginFixture(root)
    const sl = new Soundloop(root)
    const created = await sl.call("create", {}) as { session: string; revision: string }
    const pattern = (id: string, pitch: number) => ({
      kind: "pattern", id, length: PATTERN_TICKS,
      notes: [{ id: `n-${id}`, at: 0, duration: PATTERN_TICKS, pitch, velocity: 100 }],
    })
    const synth = (id: string) => ({
      kind: "device", id, type: "stock.synth",
      params: { waveform: "sine", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 },
    })
    const leadChain = ["synth", ...(opts.plugin ? ["plug", "duck"] : []), "lim", "fx"]
    const replace: unknown[] = [
      pattern("p", 60),
      pattern("pp", 55),
      synth("synth"),
      ...(opts.plugin
        ? [
            { kind: "device", id: "plug", type: "plugin", plugin: "clap:soundloop.testgain", params: {} },
            { kind: "device", id: "duck", type: "stock.compressor", key: { track: "pad", tap: "postInsert" },
              params: { thresholdDbfs: -36, ratio: 8, attackMs: 0 } },
          ]
        : []),
      { kind: "device", id: "lim", type: "stock.limiter", params: { lookaheadMs: opts.lookaheadMs, inputGainDb: 0, ceilingDbtp: 0, releaseMs: 100 } },
      { kind: "device", id: "fx", type: "stock.gain", params: { trimDb: 0 } },
      synth("pad-synth"),
      synth("solo-synth"),
      { kind: "track", id: "lead", name: "Lead", gainDb: -3, pan: 0.25, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      { kind: "track", id: "pad", name: "Pad", clips: [{ pattern: "pp", at: 0, repeats: 1, transpose: 12 }] },
      { kind: "track", id: "solo", name: "Solo", clips: [{ pattern: "pp", at: 0, repeats: 1, transpose: -12 }] },
      { kind: "chain", id: "c-lead", owner: "lead", order: leadChain },
      { kind: "chain", id: "c-pad", owner: "pad", order: ["pad-synth"] },
      { kind: "chain", id: "c-solo", owner: "solo", order: ["solo-synth"] },
      { kind: "send", id: "s1", from: "pad", to: "lead", tap: "postInsert", gainDb: -6 },
      { kind: "send", id: "s0", from: "pad", to: "premaster", tap: "postFader", gainDb: -12 },
      { kind: "send", id: "s2", from: "solo", to: "premaster", tap: "postFader", gainDb: -20 },
      {
        kind: "automation", id: "a-fx", device: "fx", parameter: "trimDb", unit: "dB", curve: "linear",
        points: [{ tick: 0, value: 0 }, { tick: 16, value: -12 }, { tick: 32, value: 0 }, { tick: PATTERN_TICKS, value: -6 }],
      },
      {
        kind: "automation", id: "a-send", target: { kind: "send", id: "s1", parameter: "gainDb" },
        unit: "dB", curve: "linear", points: [{ tick: 0, value: -6 }, { tick: 24, value: -18 }, { tick: PATTERN_TICKS, value: -3 }],
      },
      {
        kind: "automation", id: "a-lead", target: { kind: "track", id: "lead", parameter: "gainDb" },
        unit: "dB", curve: "linear", points: [{ tick: 0, value: -3 }, { tick: 8, value: -12 }, { tick: 48, value: 0 }, { tick: PATTERN_TICKS, value: -6 }],
      },
      {
        kind: "automation", id: "a-pad", target: { kind: "track", id: "pad", parameter: "gainDb" },
        unit: "dB", curve: "linear", points: [{ tick: 0, value: -6 }, { tick: 32, value: -12 }, { tick: PATTERN_TICKS, value: -6 }],
      },
      {
        kind: "automation", id: "a-solo", target: { kind: "track", id: "solo", parameter: "gainDb" },
        unit: "dB", curve: "linear", points: [{ tick: 0, value: -20 }, { tick: 32, value: -6 }, { tick: PATTERN_TICKS, value: -20 }],
      },
    ]
    await sl.call("edit", {
      session: created.session, base: created.revision, requestId: "init",
      remove: [{ kind: "track", id: "main" }],
      replace,
    })
    const base = { root, host: sl, session: created.session }
    const { untilFrame } = await sl.call("plan", { session: created.session }) as { untilFrame: number }
    return {
      ...base,
      initialLead: await renderLead(base),
      initialDefault: await renderDefault(base),
      initialUntil: untilFrame,
    }
  } catch (e) {
    rmSync(root, { recursive: true, force: true })
    throw e
  }
}

function makeHost(opts: ProjectOptions) {
  return host<App, Act, Reply, Snap>({
    open: () => openProject(opts),
    async act(app, a) {
      try {
        let result: unknown
        if (a.op === "freeze" || a.op === "thaw") {
          result = await app.host.call(a.op, {
            session: app.session, base: a.base, requestId: a.requestId, track: a.track,
          })
        } else if (a.op === "edit-add") {
          let entity: Record<string, unknown>
          if (a.entity === "automation") {
            entity = {
              kind: "automation", id: a.id,
              target: { kind: "track", id: "solo", parameter: "gainDb" }, unit: "dB", curve: "linear",
              points: [{ tick: 0, value: a.gainDb }, { tick: PATTERN_TICKS, value: a.pan }],
            }
          } else if (a.entity === "send") {
            entity = {
              kind: "send", id: a.id, from: "solo", to: "premaster",
              tap: "postFader", gainDb: a.gainDb,
            }
          } else {
            entity = {
              kind: "track", id: a.id, name: "Aux", gainDb: a.gainDb, pan: a.pan,
              clips: [{ pattern: "pp", at: 0, repeats: 1, transpose: a.transpose }],
            }
          }
          result = await app.host.call("edit", {
            session: app.session, base: a.base, requestId: a.requestId, replace: [entity],
          })
        } else {
          const { score } = await app.host.call("read", { session: app.session }) as { score: any }
          const track = score.tracks.find((t: any) => t.id === a.target)
          result = await app.host.call("edit", {
            session: app.session, base: a.base, requestId: a.requestId,
            replace: [{ kind: "track", ...track, gainDb: a.gainDb, pan: a.pan }],
          })
        }
        return { ok: true, action: a, result }
      } catch (e) {
        const err = e as { code?: string; message?: string }
        return { ok: false, action: a, error: String(err.message ?? e), code: err.code ?? null }
      }
    },
    async observe(app) {
      const { revision, score } = await app.host.call("read", { session: app.session }) as { revision: string; score: any }
      const missingAssets = (score.assets ?? [])
        .filter((a: any) => !existsSync(join(app.root, "sessions", app.session, "assets", a.hash)))
        .map((a: any) => a.id)
      const lead = score.tracks.find((t: any) => t.id === "lead")
      const anyFrozen = (score.tracks as any[]).some((t) => t.frozen)
      const recallMaxDiff = lead?.frozen ? maxDiff(app.initialLead, await renderLead(app)) : null
      const defaultMaxDiff = anyFrozen ? maxDiff(app.initialDefault, await renderDefault(app)) : null
      const { untilFrame } = await app.host.call("plan", { session: app.session }) as { untilFrame: number }
      return { head: revision, score, missingAssets, recallMaxDiff, until: untilFrame, defaultMaxDiff }
    },
    close(app) {
      rmSync(app.root, { recursive: true, force: true })
    },
  })
}

function defaultState(): State {
  return {
    seq: 0, initialLeadScore: null, initialAutomation: [], initialSends: [],
    thawedAtStep: -1, edits: 0, changedTracks: {}, addedTracks: [], preThaw: null,
  }
}

function checkFrozenInvariants(snap: Snap): void {
  const score = snap.score
  expect(snap.missingAssets, "referenced-assets-present").toEqual([])
  for (const t of score.tracks as any[]) {
    if (!t.frozen) continue
    const f = t.frozen
    const device = (score.devices ?? []).find((d: any) => d.id === f.sampler)
    assert(device?.type === "stock.sampler" && device.asset === f.asset,
      "frozen-sampler-recalled", `track ${t.id} sampler ${f.sampler} missing or wrong asset`)
    const pattern = (score.patterns ?? []).find((p: any) => p.id === f.pattern)
    assert(pattern, "frozen-pattern-recalled", `track ${t.id} pattern ${f.pattern} missing`)
    assert(pattern.length > 1 && pattern.length <= PATTERN_TICKS,
      "frozen-pattern-length", `track ${t.id} frozen pattern length ${pattern.length}`)
    const chain = (score.chains ?? []).find((c: any) => c.owner === t.id)
    assert(chain && chain.order.length === 1 && chain.order[0] === f.sampler,
      "frozen-chain-wiring", `track ${t.id} chain ${JSON.stringify(chain)} is not just ${f.sampler}`)
    assert((score.assets ?? []).some((a: any) => a.hash === f.asset && a.id === f.asset),
      "frozen-asset-indexed", `track ${t.id} asset ${f.asset} missing from score.assets`)
    const sendsToFrozen = (score.sends ?? []).filter((s: any) => s.to === t.id)
    expect(sendsToFrozen, "frozen-baked-inputs-removed").toEqual([])
    const bakedIds = new Set((f.bakedAutomation ?? []).map((l: any) => l.id))
    const remainingBaked = (score.automation ?? []).filter((l: any) =>
      bakedIds.has(l.id) || (f.chain?.order ?? []).includes(l.device))
    expect(remainingBaked, "frozen-baked-inputs-removed").toEqual([])
  }
  if (snap.recallMaxDiff !== null) {
    assert(snap.recallMaxDiff < 1e-6, "freeze-recalls-strip-automation",
      `max sample diff after freeze ${snap.recallMaxDiff}`)
  }
}

function checkExactRestore(snap: Snap, initialScore: string | null, thawedAtStep: number, step: number): void {
  const score = snap.score
  if (thawedAtStep === step && (score.tracks as any[]).every((t) => !t.frozen)) {
    expect(canon(score), "thaw-restores-score").toEqual(initialScore ?? "missing")
  }
}

function roundTrip(id: string, lookaheadMs: number, opts: Omit<ProjectOptions, "lookaheadMs"> = {}) {
  const project = makeHost({ lookaheadMs, ...opts })
  const phaseGated = opts.plugin === true || opts.orderModel === true
  return test<Act, State, { project: typeof project }>({
    id,
    maxSteps: opts.orderModel ? 4 : phaseGated ? 2 : 4,
    ...(phaseGated ? {} : { concurrency: 2 }),
    hosts: { project },
    state: defaultState,
    choices(w): Choice<Act>[] {
      const score = w.snapshots.project.score
      const head = w.snapshots.project.head
      if (opts.orderModel) {
        const lead = score.tracks.find((t: any) => t.id === "lead")
        if (!lead?.frozen) {
          if (w.state.thawedAtStep >= 0) return []
          return [choice<Act>({ op: "freeze", track: "lead", base: head, requestId: "" })]
        }
        const editChoices: Choice<Act>[] = [
          generated<Extract<Act, { op: "edit-add" }>>("edit-add", g.object({
            op: "edit-add",
            entity: g.element(["automation", "send", "track"]),
            gainDb: g.int(-24, 0),
            pan: g.int(-1, 1),
            transpose: g.int(-12, 12),
            base: head,
            requestId: "",
          }), 3),
          generated<Extract<Act, { op: "edit-change" }>>("edit-change", g.object({
            op: "edit-change",
            target: g.element(["pad", "solo"]),
            gainDb: g.int(-24, 12),
            pan: g.int(-1, 1),
            base: head,
            requestId: "",
          }), 3),
        ]
        if (w.state.edits >= 2) {
          return [choice<Act>({ op: "thaw", track: "lead", base: head, requestId: "" })]
        }
        if (w.state.edits === 0) return editChoices
        return [
          choice<Act>({ op: "thaw", track: "lead", base: head, requestId: "" }, 2),
          ...editChoices,
        ]
      }
      if (opts.plugin) {
        const lead = score.tracks.find((t: any) => t.id === "lead")
        if (w.state.thawedAtStep >= 0 && !lead?.frozen) return []
        const op = lead?.frozen ? "thaw" : "freeze"
        return [choice<Act>({ op, track: "lead", base: head, requestId: "" })]
      }
      const out: Choice<Act>[] = []
      for (const track of ["lead", "solo"] as const) {
        const row = score.tracks.find((t: any) => t.id === track)
        if (!row) continue
        const op = row.frozen ? "thaw" : "freeze"
        out.push(choice<Act>({ op, track, base: head, requestId: "" }, 1))
      }
      return out
    },
    act(w, a) {
      const snap = w.snapshots.project as Snap
      if (w.state.initialLeadScore === null) {
        w.state.initialLeadScore = canon(snap.score)
        w.state.initialAutomation = (snap.score.automation ?? []).map((l: any) => l.id)
        w.state.initialSends = (snap.score.sends ?? []).map((s: any) => s.id)
      }
      const requestId = `req-${w.step}-${w.state.seq++}`
      if (a.op === "edit-add") {
        const id = `${a.entity}-${requestId}`
        if (a.entity === "track") w.state.addedTracks.push(id)
        w.hosts.project.send({ ...a, id, requestId })
        return
      }
      if (a.op === "thaw") {
        const frozen = snap.score.tracks.find((t: any) => t.id === a.track)?.frozen
        if (frozen) {
          w.state.preThaw = {
            automation: (snap.score.automation ?? []).map((l: any) => l.id),
            sends: (snap.score.sends ?? []).map((s: any) => s.id),
            bakedAutomation: (frozen.bakedAutomation ?? []).map((l: any) => l.id),
            incomingSends: (frozen.incomingSends ?? []).map((s: any) => s.id),
            sampler: frozen.sampler, pattern: frozen.pattern, asset: frozen.asset,
          }
        }
      }
      w.hosts.project.send({ ...a, requestId })
    },
    reply(w, sent, raw) {
      const r = raw as Reply
      if (!r.ok) {
        assert(/is not head/.test(r.error), "only-stale-contention-errors",
          `${sent.action.op} failed at step ${w.step}: ${r.error}`)
        return
      }
      if (sent.action.op === "thaw") w.state.thawedAtStep = w.step
      else if (sent.action.op === "edit-add") {
        w.state.edits++
      } else if (sent.action.op === "edit-change") {
        w.state.edits++
        w.state.changedTracks[sent.action.target] = { gainDb: sent.action.gainDb, pan: sent.action.pan }
      }
    },
    check(w) {
      const snap = w.snapshots.project as Snap
      const score = snap.score
      checkFrozenInvariants(snap)
      if (opts.orderModel) {
        if (w.state.thawedAtStep !== w.step) return
        assert((score.tracks as any[]).every((t) => !t.frozen), "thaw-clears-frozen-record", "track still frozen after thaw")
        const initial = JSON.parse(w.state.initialLeadScore!) as any
        const initialLead = initial.tracks.find((t: any) => t.id === "lead")
        const thawedLead = score.tracks.find((t: any) => t.id === "lead")
        expect(canon(thawedLead), "thaw-restores-frozen-track").toEqual(canon(initialLead))
        const initialChain = initial.chains.find((c: any) => c.id === "c-lead")
        expect(canon(score.chains.find((c: any) => c.id === "c-lead")), "thaw-restores-frozen-chain").toEqual(canon(initialChain))
        for (const id of ["a-fx", "a-send"]) {
          const initialLane = initial.automation.find((l: any) => l.id === id)
          expect(canon(score.automation.find((l: any) => l.id === id)), "thaw-restores-baked-automation").toEqual(canon(initialLane))
        }
        const initialSend = initial.sends.find((s: any) => s.id === "s1")
        expect(canon(score.sends.find((s: any) => s.id === "s1")), "thaw-restores-incoming-send").toEqual(canon(initialSend))
        for (const id of ["synth", "lim", "fx"]) {
          const initialDevice = initial.devices.find((d: any) => d.id === id)
          expect(canon(score.devices.find((d: any) => d.id === id)), "thaw-preserves-devices").toEqual(canon(initialDevice))
        }
        const pre = w.state.preThaw!
        assert(!(score.devices ?? []).some((d: any) => d.id === pre.sampler),
          "thaw-removes-sampler", `sampler ${pre.sampler} still present`)
        assert(!(score.patterns ?? []).some((p: any) => p.id === pre.pattern),
          "thaw-removes-frozen-pattern", `pattern ${pre.pattern} still present`)
        assert(!(score.assets ?? []).some((a: any) => a.hash === pre.asset),
          "thaw-removes-frozen-asset", `asset ${pre.asset} still present`)

        const finalAuto = (score.automation ?? []).map((l: any) => l.id) as string[]
        const expectedAutoSet = new Set([...pre.automation, ...pre.bakedAutomation])
        assert(finalAuto.length === new Set(finalAuto).size, "thaw-automation-no-duplicates",
          `automation ids ${finalAuto.join(",")}`)
        expect(new Set(finalAuto), "thaw-restores-automation-set").toEqual(expectedAutoSet)
        const origAuto = w.state.initialAutomation
        const origAutoSet = new Set(origAuto)
        expect(finalAuto.filter((id) => origAutoSet.has(id)), "thaw-preserves-automation-order")
          .toEqual(origAuto.filter((id) => expectedAutoSet.has(id)))
        const preAutoSet = new Set(pre.automation)
        const newAuto = pre.automation.filter((id) => !origAutoSet.has(id))
        const newAutoSet = new Set(newAuto)
        expect(finalAuto.filter((id) => newAutoSet.has(id)), "thaw-preserves-added-automation-order")
          .toEqual(newAuto.filter((id) => preAutoSet.has(id)))
        for (const id of origAuto) {
          const lane = score.automation.find((l: any) => l.id === id)
          if (lane) {
            expect(canon(lane), "thaw-restores-original-lanes")
              .toEqual(canon(initial.automation.find((l: any) => l.id === id)))
          }
        }

        const finalSends = (score.sends ?? []).map((s: any) => s.id) as string[]
        const expectedSendSet = new Set([...pre.sends, ...pre.incomingSends])
        assert(finalSends.length === new Set(finalSends).size, "thaw-sends-no-duplicates",
          `send ids ${finalSends.join(",")}`)
        expect(new Set(finalSends), "thaw-restores-send-set").toEqual(expectedSendSet)
        const origSends = w.state.initialSends
        const origSendSet = new Set(origSends)
        expect(finalSends.filter((id) => origSendSet.has(id)), "thaw-preserves-send-order")
          .toEqual(origSends.filter((id) => expectedSendSet.has(id)))
        const preSendSet = new Set(pre.sends)
        const newSends = pre.sends.filter((id) => !origSendSet.has(id))
        const newSendSet = new Set(newSends)
        expect(finalSends.filter((id) => newSendSet.has(id)), "thaw-preserves-added-send-order")
          .toEqual(newSends.filter((id) => preSendSet.has(id)))
        for (const id of origSends) {
          const send = score.sends.find((s: any) => s.id === id)
          if (send) {
            expect(canon(send), "thaw-restores-original-sends")
              .toEqual(canon(initial.sends.find((s: any) => s.id === id)))
          }
        }
        for (const id of w.state.addedTracks) {
          assert((score.tracks as any[]).some((t) => t.id === id), "edit-added-track-persisted",
            `added track ${id} missing after thaw`)
        }
        for (const [id, values] of Object.entries(w.state.changedTracks)) {
          const track = score.tracks.find((t: any) => t.id === id)
          assert(track && track.gainDb === values.gainDb && track.pan === values.pan,
            "edit-changed-track-persisted", `${id} expected ${JSON.stringify(values)} got ${JSON.stringify(track)}`)
        }
        return
      }
      if (opts.plugin) {
        if (w.state.thawedAtStep === w.step) {
          expect(canon(score), "thaw-restores-score").toEqual(w.state.initialLeadScore ?? "missing")
        }
        const lead = score.tracks.find((t: any) => t.id === "lead")
        if (lead?.frozen) {
          assert((lead.frozen.chain?.order ?? []).includes("plug"), "clap-fixture-in-frozen-chain",
            `frozen chain ${JSON.stringify(lead.frozen.chain)}`)
        }
        return
      }
      checkExactRestore(snap, w.state.initialLeadScore, w.state.thawedAtStep, w.step)
    },
  })
}

export default roundTrip("freeze-thaw-roundtrip", 2.5)
export const latency72 = roundTrip("freeze-thaw-latency-72", 1.5)
export const clapFixture = roundTrip("freeze-thaw-clap-latency", 2.5, { plugin: true })
export const editOrder = roundTrip("freeze-edit-preserves-order", 2.5, { orderModel: true })

// Gate 6 regression: freeze/thaw must not move the default bounce window
// (scoreEnd + tails) or the master audio. The synth rings with a 50 ms tail
// and the note end is off the frame grid, so both the baked tail and tick
// rounding would show as drift. Freezes the ducked CLAP track and its key
// track, then thaws both.
async function openDurationProject(lateSend: boolean) {
  const root = mkdtempSync(join(tmpdir(), "soundloop-freeze-duration-"))
  try {
    installPluginFixture(root)
    const sl = new Soundloop(root)
    const created = await sl.call("create", {}) as { session: string; revision: string }
    const synthParams = { waveform: "sine", attackS: 0, decayS: 0, sustain: 1, releaseS: 0.05 }
    await sl.call("edit", {
      session: created.session, base: created.revision, requestId: "init",
      remove: [{ kind: "track", id: "main" }],
      replace: [
        { kind: "pattern", id: "p", length: 64, notes: [{ id: "n", at: 0, duration: 63, pitch: 60, velocity: 100 }] },
        { kind: "pattern", id: "pp", length: 128, notes: [{ id: "m", at: lateSend ? 64 : 0, duration: 63, pitch: 55, velocity: 100 }] },
        ...(lateSend ? [{ kind: "send", id: "late", from: "pad", to: "lead", tap: "postFader", gainDb: -9 }] : []),
        { kind: "device", id: "synth", type: "stock.synth", params: synthParams },
        { kind: "device", id: "plug", type: "plugin", plugin: "clap:soundloop.testgain", params: {} },
        { kind: "device", id: "duck", type: "stock.compressor", key: { track: "pad", tap: "postInsert" },
          params: { thresholdDbfs: -36, ratio: 8, attackMs: 0 } },
        { kind: "device", id: "lim", type: "stock.limiter", params: { lookaheadMs: 2.5, inputGainDb: 0, ceilingDbtp: 0, releaseMs: 100 } },
        { kind: "device", id: "fx", type: "stock.gain", params: { trimDb: 0 } },
        { kind: "device", id: "pad-synth", type: "stock.synth", params: synthParams },
        { kind: "track", id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { kind: "track", id: "pad", name: "Pad", clips: [{ pattern: "pp", at: 0, repeats: 1, transpose: 12 }] },
        { kind: "chain", id: "c-lead", owner: "lead", order: ["synth", "plug", "duck", "lim", "fx"] },
        { kind: "chain", id: "c-pad", owner: "pad", order: ["pad-synth"] },
      ],
    })
    const base = { root, host: sl, session: created.session }
    const { untilFrame } = await sl.call("plan", { session: created.session }) as { untilFrame: number }
    return {
      ...base,
      initialLead: await renderLead(base),
      initialDefault: await renderDefault(base),
      initialUntil: untilFrame,
    }
  } catch (e) {
    rmSync(root, { recursive: true, force: true })
    throw e
  }
}

function durationHost(lateSend: boolean) {
  return host<App, Act, Reply, Snap>({
    open: () => openDurationProject(lateSend),
    async act(app, a) {
      try {
        const fa = a as Extract<Act, { op: "freeze" | "thaw" }>
        const result = await app.host.call(fa.op, {
          session: app.session, base: fa.base, requestId: fa.requestId, track: fa.track,
        })
        return { ok: true, action: a, result }
      } catch (e) {
        const err = e as { code?: string; message?: string }
        return { ok: false, action: a, error: String(err.message ?? e), code: err.code ?? null }
      }
    },
    async observe(app) {
      const { revision, score } = await app.host.call("read", { session: app.session }) as { revision: string; score: any }
      const { untilFrame } = await app.host.call("plan", { session: app.session }) as { untilFrame: number }
      const defaultMaxDiff = maxDiff(app.initialDefault, await renderDefault(app))
      return { head: revision, score, missingAssets: [], recallMaxDiff: null, until: untilFrame, defaultMaxDiff }
    },
    close(app) {
      rmSync(app.root, { recursive: true, force: true })
    },
  })
}

function durationRoundTrip(id: string, lateSend = false) {
  const project = durationHost(lateSend)
  return test<Act, undefined, { project: typeof project }>({
    id,
    maxSteps: 4,
    hosts: { project },
    choices(w): Choice<Act>[] {
      const head = w.snapshots.project.head
      const freezing = w.step <= 2
      return w.snapshots.project.score.tracks
        .filter((t: Track) => !t.frozen === freezing)
        .map((t: Track) => choice<Act>({ op: freezing ? "freeze" : "thaw", track: t.id as TrackId, base: head, requestId: "" }))
    },
    act(w, a) {
      w.hosts.project.send({ ...a, requestId: `req-${w.step}` })
    },
    reply(_w, _sent, reply) {
      const r = reply as Reply
      assert(r.ok, "duration-operation-succeeded", r.ok ? "" : r.error)
    },
    check(w) {
      const snap = w.snapshots.project as Snap
      expect(snap.until, "default-until-stable").toEqual(w.apps.project.initialUntil)
      if (snap.defaultMaxDiff !== null)
        assert(snap.defaultMaxDiff < 1e-6, "frozen-master-audio-identical",
          `max sample diff after freeze ${snap.defaultMaxDiff}`)
    },
  })
}

export const durationStable = durationRoundTrip("freeze-default-duration")
export const lateSendDuration = durationRoundTrip("freeze-late-send-duration", true)
