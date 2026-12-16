// Render-input parity: every render consumer resolves the same project-backed inputs
// (here a custom asset-backed convolver IR), and freeze bakes the track exactly once:
// expressive controller lanes (cc1/cc11/cc64/pitchBend) are rendered into the asset,
// removed while frozen and restored on thaw; fader/pan stay live; nonconstant tempo
// never truncates the frozen audio.
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { frozenPatternTicks, Soundloop } from "./host.ts"
import { prepare } from "./live.ts"
import { scoreTickToFrame } from "./score.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import type { Score } from "./types.ts"

const SR = 48000
const CONSUMERS = ["bounce", "freeze", "contribution", "audibility", "timbre", "masking", "phase", "mix", "live", "liveHost", "dawproject", "probe"] as const
type Consumer = typeof CONSUMERS[number]
type Tempo = "constant" | "ramp" | "step"
type Act =
  | { op: "consumer"; name: Consumer }
  | { op: "freeze"; tempo: Tempo; cc11: number; pitchBend: number; ir: boolean }
  | { op: "ticks"; tempo: Tempo; frames: number }

interface Reply {
  op: Act["op"]
  error?: string
  // freeze
  preLen?: number; frozenLen?: number; thawLen?: number
  frozenDiff?: number; thawDiff?: number; prePeak?: number; frozenPeak?: number
  lanesWhileFrozen?: string[]; lanesBefore?: string; lanesAfter?: string
  gainWhileFrozen?: number; panWhileFrozen?: number
  // ticks
  ticks?: number; coveredFrames?: number; prevFrames?: number; frames?: number
}

function tempoMap(tempo: Tempo): Score["tempoMap"] {
  if (tempo === "ramp") return [{ atTick: 0, bpm: 60, curve: "linear" }, { atTick: 3840, bpm: 200 }]
  if (tempo === "step") return [{ atTick: 0, bpm: 70 }, { atTick: 1920, bpm: 180 }]
  return undefined
}

/** Deterministic decaying stereo IR (0.05 s): distinct channels so a missing/default IR is audible in the diff. */
function irWav(): Uint8Array {
  const n = 2400, l = new Float32Array(n), r = new Float32Array(n)
  let seed = 0x1234567
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const env = Math.exp(-i / 500)
    l[i] = env * (seed / 2 ** 32 - 0.5)
    r[i] = env * (((seed >>> 7) & 0xffff) / 65536 - 0.5)
  }
  l[0] = 0.8; r[3] = 0.6
  return encodeWav([l, r], SR, "float32")
}

function makeSession(sl: Soundloop, opts: { tempo: Tempo; cc11: number; pitchBend: number; ir: boolean }) {
  const bytes = irWav()
  const hash = createHash("sha256").update(bytes).digest("hex")
  const synth = (id: string) => ({ id, type: "stock.synth", params: { waveform: "saw", attackS: 0.005, decayS: 0.05, sustain: 0.7, releaseS: 0.05 } })
  const tm = tempoMap(opts.tempo)
  const score: Score = {
    version: 1, bpm: 90, ...(tm ? { tempoMap: tm } : {}),
    patterns: [
      { id: "p", length: 1920, notes: [{ id: "n1", at: 0, duration: 1680, pitch: 60, velocity: 100 }] },
      { id: "q", length: 1920, notes: [{ id: "n2", at: 0, duration: 1440, pitch: 48, velocity: 90 }] },
    ],
    tracks: [
      { id: "lead", name: "Lead", gainDb: -4, pan: 0.3, clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] },
      { id: "bass", name: "Bass", clips: [{ pattern: "q", at: 0, repeats: 2, transpose: 0 }] },
    ],
    devices: [synth("syn"), synth("bsyn"), { id: "cv", type: "stock.convolver", asset: hash, params: { mix: 0.5, preDelayMs: 0 } }],
    chains: [{ id: "lc", owner: "lead", order: opts.ir ? ["syn", "cv"] : ["syn"] }, { id: "bc", owner: "bass", order: ["bsyn"] }],
    automation: [
      { id: "ex", target: { kind: "track", id: "lead", parameter: "cc11" }, unit: "cc", curve: "step", points: [{ tick: 0, value: opts.cc11 }] },
      { id: "mod", target: { kind: "track", id: "lead", parameter: "cc1" }, unit: "cc", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 1920, value: 127 }] },
      { id: "pb", target: { kind: "track", id: "lead", parameter: "pitchBend" }, unit: "semitones", curve: "step", points: [{ tick: 0, value: opts.pitchBend }] },
      { id: "fade", target: { kind: "track", id: "lead", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 3840, value: -6 }] },
    ],
    assets: [{ id: hash, hash, meta: { source: "fixture", role: "ir" } }],
  } as Score
  const session = sl.sessions.create(score)
  const project = sl.sessions.attach(session)
  mkdirSync(join(project.dir, "assets"), { recursive: true })
  writeFileSync(join(project.dir, "assets", hash), bytes)
  return { session, project, hash }
}

async function renderTap(sl: Soundloop, root: string, session: string, tap: string): Promise<[Float32Array, Float32Array]> {
  const out = await sl.call("bounce", { session, tap, format: "float32" }) as { id: string }
  const wav = decodeWav(readFileSync(join(root, "sessions", session, "exports", `${out.id}.wav`)))
  return [wav.channels[0]!, wav.channels[1] ?? wav.channels[0]!]
}

function maxDiff(a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]): number {
  if (a[0].length !== b[0].length) return Infinity
  let d = 0
  for (let c = 0; c < 2; c++) for (let i = 0; i < a[c].length; i++) d = Math.max(d, Math.abs(a[c][i]! - b[c][i]!))
  return d
}
const peak = (a: [Float32Array, Float32Array]) => { let p = 0; for (const ch of a) for (const x of ch) p = Math.max(p, Math.abs(x)); return p }
const controllerLanes = (s: Score) => (s.automation ?? []).filter((l) => l.target?.kind === "track" && l.target.id === "lead" && l.target.parameter !== "gainDb" && l.target.parameter !== "pan").map((l) => l.id)

async function runConsumer(sl: Soundloop, root: string, name: Consumer): Promise<void> {
  const { session, project, hash } = makeSession(sl, { tempo: "constant", cc11: 127, pitchBend: 0, ir: true })
  const head = project.head()
  switch (name) {
    case "bounce": await renderTap(sl, root, session, "lead"); return
    case "freeze": await sl.call("freeze", { session, track: "lead", base: head, requestId: "f" }); return
    case "contribution": case "audibility": await sl.call(name, { session, fromBar: 1, untilBar: 2, effect: "cv" }); return
    case "timbre": await sl.call("timbre", { session, tracks: ["lead"] }); return
    case "masking": await sl.call("masking", { session, fromBar: 1, untilBar: 2, tracks: ["lead", "bass"] }); return
    case "phase": await sl.call("phase", { session, a: "lead", b: "bass", bar: 1 }); return
    case "mix": await sl.call("mix", { session }); return
    case "dawproject": await sl.call("dawproject", { session, includeStems: true }); return
    case "probe": await sl.call("probe", { session, chain: [{ id: "pcv", type: "stock.convolver", asset: hash, params: { mix: 1, preDelayMs: 0 } }] }); return
    case "live": await prepare(project, head, 1, 2, new AbortController().signal); return
    case "liveHost": await prepare(project, head, 1, 2, new AbortController().signal, undefined, (p, r, rate) => sl.renderInputs(p, r, rate)); return
  }
}

async function runFreeze(sl: Soundloop, root: string, a: Extract<Act, { op: "freeze" }>): Promise<Reply> {
  const { session, project } = makeSession(sl, a)
  const before = project.read(project.head())
  const pre = await renderTap(sl, root, session, "lead")
  const frozen = await sl.call("freeze", { session, track: "lead", base: project.head(), requestId: "f" }) as { revision: string }
  const fs = project.read(frozen.revision)
  try {
    await sl.call("edit", { session, base: frozen.revision, requestId: "retime", tempoMap: [{ atTick: 0, bpm: 230 }] })
    throw Error("tempo change accepted on frozen audio")
  } catch (e) {
    if ((e as { code?: string }).code !== "FROZEN_TIMELINE" || project.head() !== frozen.revision) throw e
  }
  const lead = fs.tracks.find((t) => t.id === "lead")!
  const post = await renderTap(sl, root, session, "lead")
  const thawed = await sl.call("thaw", { session, track: "lead", base: project.head(), requestId: "t" }) as { revision: string }
  const after = project.read(thawed.revision)
  const back = await renderTap(sl, root, session, "lead")
  return {
    op: "freeze", preLen: pre[0].length, frozenLen: post[0].length, thawLen: back[0].length,
    frozenDiff: maxDiff(pre, post), thawDiff: maxDiff(pre, back), prePeak: peak(pre), frozenPeak: peak(post),
    lanesWhileFrozen: controllerLanes(fs), lanesBefore: JSON.stringify(before.automation), lanesAfter: JSON.stringify(after.automation),
    gainWhileFrozen: lead.gainDb, panWhileFrozen: lead.pan,
  }
}

interface App { root: string; sl: Soundloop }
const app = host<App, Act, Reply, Record<string, never>>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "tear-render-inputs-"))
    return { root, sl: new Soundloop(root) }
  },
  async act(w, action) {
    try {
      if (action.op === "consumer") { await runConsumer(w.sl, w.root, action.name); return { op: "consumer" } }
      if (action.op === "freeze") return await runFreeze(w.sl, w.root, action)
      const s = { bpm: 90, tempoMap: tempoMap(action.tempo) }
      const ticks = frozenPatternTicks(action.frames, s, SR)
      return { op: "ticks", ticks, frames: action.frames, coveredFrames: scoreTickToFrame(ticks, s, SR), prevFrames: ticks > 1 ? scoreTickToFrame(ticks - 1, s, SR) : -1 }
    } catch (e) {
      return { op: action.op, error: e instanceof Error ? e.message : String(e) }
    }
  },
  observe: () => ({}),
  close(w) { rmSync(w.root, { recursive: true, force: true }) },
})

export default test<Act, undefined, { app: typeof app }>({
  id: "render-input-parity",
  maxSteps: 3,
  hosts: { app },
  choices(): Choice<Act>[] {
    return [
      ...CONSUMERS.map((name) => choice<Act>({ op: "consumer", name }, 1)),
      ...(["constant", "ramp", "step"] as const).flatMap((tempo) => [0, 64, 127].flatMap((cc11) => [true, false].map((ir) =>
        choice<Act>({ op: "freeze", tempo, cc11, pitchBend: cc11 === 64 ? 2 : 0, ir }, 1)))),
      ...(["constant", "ramp", "step"] as const).flatMap((tempo) => [1, 47, 48000, 250_001, 1_000_003].map((frames) =>
        choice<Act>({ op: "ticks", tempo, frames }, 1))),
    ]
  },
  act(w, action) { w.hosts.app.send(action) },
  reply(_w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    if (a.op === "consumer") {
      assert(!r.error, `consumer-${a.name}-resolves-asset-inputs`, r.error ?? "")
      return
    }
    if (a.op === "ticks") {
      assert(!r.error, "frozen-ticks-no-error", r.error ?? "")
      assert((r.coveredFrames ?? -1) >= a.frames, "frozen-ticks-cover-capture", `ticks=${r.ticks} covers ${r.coveredFrames} < ${a.frames}`)
      assert((r.prevFrames ?? Infinity) < a.frames, "frozen-ticks-minimal", `ticks-1 already covers ${r.prevFrames} >= ${a.frames}`)
      return
    }
    assert(!r.error, "freeze-roundtrip-no-error", r.error ?? "")
    assert(r.preLen === r.frozenLen && r.preLen === r.thawLen, "freeze-window-survives-tempo", `pre=${r.preLen} frozen=${r.frozenLen} thaw=${r.thawLen}`)
    assert((r.frozenDiff ?? Infinity) <= 1e-4, "freeze-parity-frozen-equals-live", `maxDiff=${r.frozenDiff} prePeak=${r.prePeak} frozenPeak=${r.frozenPeak}`)
    assert((r.thawDiff ?? Infinity) <= 1e-6, "thaw-parity", `maxDiff=${r.thawDiff}`)
    if (a.cc11 === 0) assert((r.frozenPeak ?? Infinity) <= 1e-4, "freeze-silent-cc11-stays-silent", `frozenPeak=${r.frozenPeak}`)
    else assert((r.prePeak ?? 0) > 1e-3, "fixture-audible", `prePeak=${r.prePeak}`)
    assert((r.lanesWhileFrozen ?? ["?"]).length === 0, "controller-lanes-removed-while-frozen", JSON.stringify(r.lanesWhileFrozen))
    assert(r.lanesBefore === r.lanesAfter, "thaw-restores-lanes-and-order", `${r.lanesBefore} vs ${r.lanesAfter}`)
    assert(r.gainWhileFrozen === -4 && r.panWhileFrozen === 0.3, "fader-pan-stay-live", `gain=${r.gainWhileFrozen} pan=${r.panWhileFrozen}`)
  },
})
