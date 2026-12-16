import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { bounceDetailed, bouncePremaster, masterFinish } from "./bounce.ts"
import { dynamicsReport, withoutWindows } from "./dynamics.ts"
import { Soundloop } from "./host.ts"
import { tapMetrics } from "./perception.ts"
import type { Score } from "./types.ts"

// Cached mastering must be a pure optimisation: the cached finish predicts the
// authoritative bounce sample-for-sample (final transient inside the limiter
// lookahead, retained-window trim), and host master reports and commits only
// what a full bounce of the committed revision measures.

const SR = 48000

// A sustained saw, then a loud short transient in the last ticks so the
// limiter's lookahead window reaches past the delivered end.
function fixture(gainDb: number, lookaheadMs: number): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [
      { id: "a", at: 0, duration: 600, pitch: 48, velocity: 90 },
      { id: "z", at: 940, duration: 20, pitch: 76, velocity: 127 },
    ] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [
      { id: "syn", type: "stock.synth", params: { waveform: "saw", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 } },
      { id: "comp", type: "stock.compressor", params: { thresholdDbfs: -24, ratio: 4, attackMs: 1 } },
      { id: "lim", type: "stock.limiter", params: { inputGainDb: gainDb, ceilingDbtp: -1, lookaheadMs, releaseMs: 100 } },
    ],
    chains: [{ id: "c-t", owner: "t", order: ["syn"] }, { id: "mc", owner: "master", order: ["comp", "lim"] }],
  }
}

// ---- 1. cached finish == full bounce -----------------------------------------

type ParityAct = { gainDb: number; lookaheadMs: number; window: "default" | "cut" | "hf"; cutFrame: number }

// High-frequency sine through a sampler: short windows of it make the
// delivered window's zero-padded true peak exceed the ceiling, so bounceDetailed
// applies its retained-window trim (as in ceiling.tear.ts).
function hfFixture(gainDb: number, lookaheadMs: number): { score: Score; samples: Map<string, [Float32Array, Float32Array]> } {
  const frames = 4096
  const l = new Float32Array(frames), r = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    l[i] = 0.8 * Math.sin((2 * Math.PI * 12800 * i) / SR)
    r[i] = 0.8 * Math.sin((2 * Math.PI * 12800 * (i + 0.25)) / SR)
  }
  return {
    samples: new Map([["s", [l, r]]]),
    score: {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 127 }] }],
      tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [
        { id: "s", type: "stock.sampler", params: { rootPitch: 60, attackMs: 0, releaseMs: 0, gainDb: 0, velocityCurve: 1 } },
        { id: "lim", type: "stock.limiter", params: { inputGainDb: gainDb, ceilingDbtp: -1, lookaheadMs, releaseMs: 100 } },
      ],
      chains: [{ id: "tc", owner: "t", order: ["s"] }, { id: "mc", owner: "master", order: ["lim"] }],
    },
  }
}
interface ParityReply { maxDiff: number; tailDiff: number; latency: number; frames: number; trimGain: number; tailPeak: number }

const parityRig = host<null, ParityAct, ParityReply, null>({
  open: () => null,
  async act(_app, a) {
    const hf = a.window === "hf" ? hfFixture(a.gainDb, a.lookaheadMs) : undefined
    const score = hf?.score ?? fixture(a.gainDb, a.lookaheadMs)
    const opts = a.window === "default" ? {} : { untilFrame: a.cutFrame, ...(hf ? { samples: hf.samples } : {}) }
    const cap = (await bouncePremaster(score, opts))!
    const fin = masterFinish(cap.channels, SR, { gainDb: a.gainDb, ceilingDbtp: -1, lookaheadMs: a.lookaheadMs, releaseMs: 100, continuation: cap.continuation })
    const full = await bounceDetailed(score, opts)
    const n = full.channels[0].length
    let maxDiff = fin.channels[0].length === n ? 0 : Infinity
    let tailDiff = 0
    let tailPeak = 0
    for (let ch = 0; ch < 2 && maxDiff !== Infinity; ch++) for (let i = 0; i < n; i++) {
      const d = Math.abs(fin.channels[ch]![i]! - full.channels[ch]![i]!)
      if (d > maxDiff) maxDiff = d
      if (i >= n - fin.latencyFrames) {
        tailDiff = Math.max(tailDiff, d)
        tailPeak = Math.max(tailPeak, Math.abs(full.channels[ch]![i]!))
      }
    }
    return { maxDiff, tailDiff, latency: fin.latencyFrames, frames: n, trimGain: fin.trimGain, tailPeak }
  },
  observe: () => null,
})

export const cachedFinishParity = test<ParityAct, undefined, { rig: typeof parityRig }>({
  id: "master-cache-finish-parity",
  maxSteps: 3,
  hosts: { rig: parityRig },
  choices(): Choice<ParityAct>[] {
    const params = {
      gainDb: g.int(0, 18),
      lookaheadMs: g.element([0, 1, 4, 10]),
    }
    return [
      generated<ParityAct>("default-window", g.object({ ...params, window: g.constant("default" as const), cutFrame: g.constant(0) })),
      // Cuts through the sustained note: the limiter reads past the window and
      // the delivered window may need the retained-ceiling trim.
      generated<ParityAct>("cut-window", g.object({ ...params, window: g.constant("cut" as const), cutFrame: g.int(4800, 14000) })),
      generated<ParityAct>("hf-window", g.object({ gainDb: g.int(0, 8), lookaheadMs: g.element([1, 4, 10]),
        window: g.constant("hf" as const), cutFrame: g.int(128, 768) })),
      // Known to need the retained-window trim (ceiling.tear.ts pins it too).
      choice<ParityAct>({ gainDb: 6, lookaheadMs: 4, window: "hf", cutFrame: 755 }, 1),
    ]
  },
  act(w, a) { w.hosts.rig.send(a) },
  reply(_w, sent, raw) {
    const r = raw as ParityReply
    const a = sent.action as ParityAct
    if (a.window === "hf" && a.gainDb === 6 && a.lookaheadMs === 4 && a.cutFrame === 755)
      assert(r.trimGain < 1, "fixture-exercises-trim", `trim ${r.trimGain}`)
    assert(r.maxDiff <= 1e-6, "cached-finish-matches-bounce", `max |cached - bounce| ${r.maxDiff} over ${r.frames} frames (trim ${r.trimGain})`)
    assert(r.tailDiff <= 1e-6, "cached-finish-keeps-flush-tail",
      `last ${r.latency} frames differ by ${r.tailDiff} (bounce peak there ${r.tailPeak})`)
  },
})

// ---- 2. host master commits exactly what it reports ------------------------

type MasterAct = { lane: "none" | "releaseMs" | "inputGainDb"; targetLufs: number }
interface MasterApp { root: string; host: Soundloop; session: string; seq: number }
interface MasterReply {
  act: MasterAct
  error?: string
  result?: any
  headBefore: string
  headAfter: string
  // authoritative bounce of the head after the call (only when committed)
  bounced?: { lufs: number | null; truePeakDbtp: number | null; limiter: any; compressor: any; dynamics: unknown }
}

function laneEntity(lane: MasterAct["lane"]): unknown[] {
  if (lane === "releaseMs")
    return [{ kind: "automation", id: "a-lim", device: "lim", parameter: "releaseMs", unit: "ms", curve: "linear",
      points: [{ tick: 0, value: 20 }, { tick: 960, value: 600 }] }]
  if (lane === "inputGainDb")
    return [{ kind: "automation", id: "a-lim", device: "lim", parameter: "inputGainDb", unit: "dB", curve: "step",
      points: [{ tick: 0, value: 0 }, { tick: 480, value: -10 }] }]
  return []
}

const masterRig = host<MasterApp, MasterAct, MasterReply, null>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-master-cache-"))
    try {
      const sl = new Soundloop(root)
      const created = await sl.call("create", {}) as { session: string; revision: string }
      return { root, host: sl, session: created.session, seq: 0 }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },
  async act(app, a) {
    const project = app.host.sessions.attach(app.session)
    const fx = fixture(0, 4)
    const seq = app.seq++
    const current = project.read(project.head())
    const lanes = laneEntity(a.lane) as { id: string }[]
    const setup = await app.host.call("edit", {
      session: app.session, base: project.head(), requestId: `setup-${seq}`,
      remove: [
        ...current.tracks.filter((t) => t.id !== "t").map((t) => ({ kind: "track", id: t.id })),
        ...(current.automation ?? []).filter((l) => !lanes.some((x) => x.id === l.id)).map((l) => ({ kind: "automation", id: l.id })),
      ],
      replace: [
        ...fx.patterns.map((p) => ({ kind: "pattern", ...p })),
        ...fx.devices!.map((d) => ({ kind: "device", ...d })),
        ...fx.tracks.map((t) => ({ kind: "track", ...t })),
        ...fx.chains!.map((c) => ({ kind: "chain", ...c })),
        ...lanes,
      ],
    }) as { revision: string }
    const headBefore = setup.revision
    let result: any
    try {
      result = await app.host.call("master", {
        session: app.session, base: headBefore, requestId: `m-${seq}`,
        targetLufs: a.targetLufs, ceilingDbtp: -1, maxIterations: 4,
      })
    } catch (e) {
      return { act: a, error: String((e as Error).message ?? e), headBefore, headAfter: project.head() }
    }
    const headAfter = project.head()
    if (!result?.committed) return { act: a, result, headBefore, headAfter }
    const score = project.read(headAfter)
    const rendered = await bounceDetailed(score, {}, ["premaster"])
    const m = tapMetrics(rendered.channels, rendered.plan.sampleRate)
    const lim = rendered.telemetry[result.limiter.id]
    const masterIds = new Set(score.chains!.find((c) => c.owner === "master")!.order)
    const dynamics = dynamicsReport(Object.entries(rendered.telemetry).filter(([id]) => masterIds.has(id))
      .map(([id, tel]) => ({ id, node: "master", type: tel.type, windows: tel.windows })), { focus: masterIds })
    return {
      act: a, result, headBefore, headAfter,
      bounced: { lufs: m.lufs.value ?? null, truePeakDbtp: m.truePeakDbtp.value ?? null,
        limiter: lim ? withoutWindows(lim) : null, compressor: rendered.telemetry.comp ?? null, dynamics },
    }
  },
  observe: () => null,
  close(app) { rmSync(app.root, { recursive: true, force: true }) },
})

export const masterCommitsAuthoritative = test<MasterAct, undefined, { rig: typeof masterRig }>({
  id: "master-cache-commits-authoritative",
  maxSteps: 2,
  hosts: { rig: masterRig },
  choices(): Choice<MasterAct>[] {
    return [
      choice<MasterAct>({ lane: "none", targetLufs: -12 }, 2),
      choice<MasterAct>({ lane: "releaseMs", targetLufs: -12 }, 1),
      choice<MasterAct>({ lane: "inputGainDb", targetLufs: -12 }, 1),
    ]
  },
  act(w, a) { w.hosts.rig.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as MasterReply
    assert(r.error === undefined, "master-no-throw", r.error ?? "")
    const res = r.result
    if (!res) return
    assert(res.search?.cached === (r.act.lane === "none"), "master-cache-only-when-supported",
      `lane ${r.act.lane}: search ${JSON.stringify(res.search).slice(0, 200)}`)
    if (!res.committed) {
      assert(r.headAfter === r.headBefore, "master-noncompliant-no-commit", `head moved ${r.headBefore} -> ${r.headAfter}`)
      assert(res.code === "MASTER_NOT_COMPLIANT", "master-noncompliant-code", `code ${res.code}`)
      return
    }
    const b = r.bounced!
    assert(b.lufs !== null && Math.abs(b.lufs - r.act.targetLufs) <= 0.3, "committed-bounce-compliant-lufs",
      `reported ${res.lufs}, committed bounce ${b.lufs}`)
    assert(b.truePeakDbtp !== null && b.truePeakDbtp <= -1 + 1e-9, "committed-bounce-under-ceiling", `tp ${b.truePeakDbtp}`)
    assert(res.lufs === b.lufs && res.truePeakDbtp === b.truePeakDbtp, "reported-meters-match-bounce",
      `reported ${res.lufs}/${res.truePeakDbtp}, bounce ${b.lufs}/${b.truePeakDbtp}`)
    assert(JSON.stringify(res.gainReduction.telemetry) === JSON.stringify(b.limiter), "limiter-telemetry-matches-bounce",
      `reported ${JSON.stringify(res.gainReduction.telemetry)} bounce ${JSON.stringify(b.limiter)}`)
    assert(res.gainReduction.activeShare === b.limiter?.activeShare, "active-share-matches-bounce",
      `reported ${res.gainReduction.activeShare}, bounce ${b.limiter?.activeShare}`)
    assert(JSON.stringify(res.gainReduction.dynamics ?? null) === JSON.stringify(b.dynamics ?? null), "window-dynamics-match-bounce",
      "per-window dynamics differ from the committed bounce")
    const comp = (res.mastering?.evidence ?? []).find((e: any) => e.device === "comp" && e.rule === "master.sustainedCompression")
    assert(b.compressor !== null && comp !== undefined && comp.status !== "unknown", "compressor-telemetry-known",
      `compressor evidence ${JSON.stringify(comp)}`)
  },
})
