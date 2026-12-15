import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import { decodeWav } from "./wav.ts"

type TrackId = "lead" | "solo"
type Act = { op: "freeze" | "thaw"; track: TrackId; base: string; requestId: string }
type Reply =
  | { ok: true; action: Act; result: unknown }
  | { ok: false; action: Act; error: string; code: string | null }
interface Snap { head: string; score: any; missingAssets: string[]; recallMaxDiff: number | null }
interface App {
  root: string; host: Soundloop; session: string
  initialLead: [Float32Array, Float32Array]
}
interface State { seq: number; initial: string | null; thawedAtStep: number }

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
    session: app.session, tap: "lead", format: "float32", maxSeconds: 0.0006,
  }) as { id: string }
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

function roundTrip(id: string, lookaheadMs: number) {
  const project = host<App, Act, Reply, Snap>({
    async open() {
      const root = mkdtempSync(join(tmpdir(), "soundloop-freeze-tear-"))
      try {
        const sl = new Soundloop(root)
        const created = await sl.call("create", {}) as { session: string; revision: string }
        const pattern = {
          kind: "pattern", id: "p", length: 4,
          notes: [{ id: "n1", at: 0, duration: 2, pitch: 60, velocity: 100 }],
        }
        const synth = (id: string) => ({
          kind: "device", id, type: "stock.synth",
          params: { waveform: "sine", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 },
        })
        await sl.call("edit", {
          session: created.session, base: created.revision, requestId: "init",
          remove: [{ kind: "track", id: "main" }],
          replace: [
            pattern,
            synth("synth"),
            { kind: "device", id: "lim", type: "stock.limiter", params: { lookaheadMs, inputGainDb: 0, ceilingDbtp: 0, releaseMs: 100 } },
            { kind: "device", id: "fx", type: "stock.gain", params: { trimDb: 0 } },
            synth("pad-synth"),
            { kind: "track", id: "lead", name: "Lead", gainDb: -3, pan: 0.25, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
            { kind: "track", id: "pad", name: "Pad", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 12 }] },
            { kind: "track", id: "solo", name: "Solo", clips: [] },
            { kind: "chain", id: "c-lead", owner: "lead", order: ["synth", "lim", "fx"] },
            { kind: "chain", id: "c-pad", owner: "pad", order: ["pad-synth"] },
            { kind: "send", id: "s1", from: "pad", to: "lead", tap: "postInsert", gainDb: -6 },
            { kind: "send", id: "s0", from: "pad", to: "premaster", tap: "postFader", gainDb: -12 },
            { kind: "automation", id: "a-fx", device: "fx", parameter: "trimDb", unit: "dB", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 2, value: -6 }] },
            { kind: "automation", id: "a-send", target: { kind: "send", id: "s1", parameter: "gainDb" }, unit: "dB", curve: "step", points: [{ tick: 0, value: -6 }] },
            { kind: "automation", id: "a-lead", target: { kind: "track", id: "lead", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: -3 }, { tick: 1, value: -12 }] },
          ],
        })
        const base = { root, host: sl, session: created.session }
        return { ...base, initialLead: await renderLead(base) }
      } catch (e) {
        rmSync(root, { recursive: true, force: true })
        throw e
      }
    },
    async act(app, a) {
      try {
        const result = await app.host.call(a.op, { session: app.session, base: a.base, requestId: a.requestId, track: a.track })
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
      const recallMaxDiff = lead?.frozen ? maxDiff(app.initialLead, await renderLead(app)) : null
      return { head: revision, score, missingAssets, recallMaxDiff }
    },
    close(app) {
      rmSync(app.root, { recursive: true, force: true })
    },
  })

  return test<Act, State, { project: typeof project }>({
    id,
    maxSteps: 10,
    concurrency: 2,
    hosts: { project },
    state: () => ({ seq: 0, initial: null, thawedAtStep: -1 }),
    choices(w): Choice<Act>[] {
      const score = w.snapshots.project.score
      const out: Choice<Act>[] = []
      for (const track of ["lead", "solo"] as const) {
        const row = score.tracks.find((t: any) => t.id === track)
        if (!row) continue
        const op = row.frozen ? "thaw" : "freeze"
        out.push(choice<Act>({ op, track, base: w.snapshots.project.head, requestId: "" }, 1))
      }
      return out
    },
    act(w, a) {
      if (w.state.initial === null) w.state.initial = canon(w.snapshots.project.score)
      const requestId = `req-${w.step}-${w.state.seq++}`
      w.hosts.project.send({ ...a, requestId })
    },
    reply(w, sent, reply) {
      const r = reply as Reply
      if (!r.ok) {
        assert(/is not head/.test(r.error), "only-stale-contention-errors",
          `${sent.action.op} failed at step ${w.step}: ${r.error}`)
        return
      }
      if (sent.action.op === "thaw") w.state.thawedAtStep = w.step
    },
    check(w) {
      const snap = w.snapshots.project as Snap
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
      if (w.state.thawedAtStep === w.step && (score.tracks as any[]).every((t) => !t.frozen)) {
        expect(canon(score), "thaw-restores-score").toEqual(w.state.initial ?? "missing")
      }
    },
  })
}

export default roundTrip("freeze-thaw-roundtrip", 2.5)
export const latency72 = roundTrip("freeze-thaw-latency-72", 1.5)
