import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { importAsset } from "./library.ts"
import { dispatch } from "./mcp.ts"
import { decodeWav, encodeWav } from "./wav.ts"

type Act = { op: "review" } | { op: "vary"; semitones: number } | { op: "audition" }
  | { op: "route"; gainDb: number; cycle: boolean } | { op: "intent"; intent: string }
type Rig = { root: string; host: Soundloop; session: string; audio: string; request: number }
type Reply = { expected?: boolean; repeated?: boolean; clipOk?: boolean; noRender?: boolean; atomic?: boolean
  intentOk?: boolean; detail?: string }

const project = host<Rig, Act, Reply, string>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-listening-"))
    const host = new Soundloop(root)
    const { session, revision } = await host.call("create", {
      source: `return {version:1,bpm:240,patterns:[{id:"p",length:3840,
        notes:[{id:"n",pitch:48,velocity:100,at:0,duration:360}]}],
        tracks:[{id:"a",name:"A",clips:[0,3840].map(at=>({at,repeats:1,transpose:0,pattern:"p"}))}]}`,
    }) as { session: string; revision: string }
    const mono = Float32Array.from({ length: 16000 }, (_, i) => i < 8000 ? 0.125 : 0.25)
    const bytes = encodeWav([mono, mono], 8000)
    importAsset(host.sessions.attach(session), bytes, {}, revision, "wav")
    return { root, host, session, audio: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), request: 0 }
  },
  async act(app, a) {
    const { host, session, audio } = app
    const p = host.sessions.attach(session)
    const base = p.head()
    if (a.op === "route") {
      const track = p.read().tracks[0]
      const bus = { kind: "bus", id: "group", output: a.cycle ? "group" : "premaster", gainDb: a.gainDb }
      await host.call("snapshot", { session, name: "before" })
      const args = { session, base, requestId: `route-${++app.request}` }
      try {
        const replace = [{ kind: "track", ...track, output: "group" }, bus]
        if (track.output) await host.call("script", { ...args, source: `return ${JSON.stringify({ replace })}` })
        else await host.call("edit", { ...args, replace })
      } catch (error) {
        if (!a.cycle || !String(error).includes("routing cycle")) throw error
        return { atomic: p.head() === base }
      }
      const prior = await host.call("read", { session, snapshot: "before" }) as { revision: string }
      return { atomic: !a.cycle && prior.revision === base && p.read().tracks[0].output === "group"
        && p.read().buses?.[0].gainDb === a.gainDb }
    }
    if (a.op === "intent") {
      // Bar 2 of the fixture WAV is 6.02 dB louder than bar 1 and the WAV is not rewritten.
      const before = p.head()
      const r = await host.call("impact", { session, audio, bar: 2, intent: a.intent }) as {
        intent: string; warnings: string[]; rules: { rule: string; status: string; threshold: number | null; condition?: string }[] }
      const expectWarn: Record<string, string | null> = { lift: null, contrast: null, breakdown: "impact.reductionExpected",
        reduction: "impact.reductionExpected", sustain: "impact.sustainExpected", release: "impact.releaseExpected" }
      const want = expectWarn[a.intent]
      const warned = r.rules.filter(e => e.status === "warn").map(e => e.rule)
      const ok = (want === null ? warned.length === 0 && r.warnings.length === 0 : warned.includes(want) && r.warnings.length === warned.length)
        && r.rules.every(e => Number.isFinite(e.threshold) || (e.threshold === null && e.condition === "no measurable signal")) && p.head() === before
      return { intentOk: ok, detail: JSON.stringify({ intent: a.intent, warned, warnings: r.warnings }) }
    }
    if (a.op === "vary") {
      const t = p.read().tracks[0]
      t.clips[1].transpose = a.semitones
      p.edit({ base, requestId: `vary-${++app.request}`, replace: [{ kind: "track", ...t }] })
      return {}
    }
    if (a.op === "review") {
      const exports = join(p.dir, "exports")
      const before = existsSync(exports)
      const r = await host.call("preflight", { session, fromBar: 2, untilBar: 3, againstBar: 1,
        source: `score.bpm=30;return review.arrangement.tracks[0].change==="repeated"` }) as { assessment: boolean }
      return { repeated: r.assessment, expected: p.read().tracks[0].clips[1].transpose === 0,
        noRender: p.head() === base && p.read().bpm === 240 && existsSync(exports) === before }
    }
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "audition", arguments: { session, audio, fromBar: 2, untilBar: 3, profile: "mono" },
      },
    }), tools, host.call.bind(host), host.redact.bind(host)) as {
      result: { content: { type: string; data: string; mimeType: string }[]; structuredContent: { id: string } }
    }
    const item = response.result.content.find(c => c.type === "audio")
    if (!item) return { clipOk: false }
    const bytes = Buffer.from(item.data, "base64")
    const wav = decodeWav(bytes)
    return { clipOk: item.mimeType === "audio/wav" && wav.channels.length === 1 &&
      wav.channels[0].length === 8000 && wav.channels[0].every(v => v === 0.25) &&
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === response.result.structuredContent.id }
  },
  observe: app => app.host.sessions.attach(app.session).head(),
  close: app => rmSync(app.root, { recursive: true, force: true }),
})

export default test<Act, undefined, { project: typeof project }>({
  id: "score-first-and-audition", hosts: { project }, maxSteps: 6,
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "review" }, 2),
      generated<Act>("vary", g.object({ op: g.constant("vary"), semitones: g.int(-2, 2) })),
      generated<Act>("route", g.object({ op: g.constant("route"), gainDb: g.int(-12, 0), cycle: g.bool() })),
      choice<Act>({ op: "audition" }),
      generated<Act>("intent", g.object({ op: g.constant("intent"),
        intent: g.element(["lift", "contrast", "reduction", "breakdown", "sustain", "release"]) })),
    ]
  },
  act(w, a) { w.hosts.project.send(a) },
  reply(_w, { action }, raw) {
    const r = raw as Reply
    if (action.op === "review") {
      assert(r.noRender === true, "preflight-read-only")
      assert(r.expected === r.repeated, "expanded-notes-match-intent")
    }
    if (action.op === "audition") assert(r.clipOk === true, "mcp-audio-matches-selected-bar")
    if (action.op === "route") assert(r.atomic === true, "bus-edit-and-snapshot-atomic")
    if (action.op === "intent") assert(r.intentOk === true, "intent-selects-rules-without-editing", r.detail)
  },
})
