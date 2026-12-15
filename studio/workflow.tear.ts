import { assert, g, generated, host, test } from "@anomaly/tear/mbt"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"

type Rig = { root: string; session: string; audio?: string }
type Act = { op: "prepare"; pitch: number } | { op: "review" } | { op: "verify"; strict: boolean }
  | { op: "change"; score: boolean }
type Reply = { ready: boolean; missing: string[]; next: string; blocks: string[]; receipt: boolean }

// Each action reopens the session like an independent CLI invocation.
const production = host<Rig, Act, Reply, null>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-workflow-"))
    const { session } = await new Soundloop(root).call("create", {}) as { session: string }
    return { root, session }
  },
  async act(app, a) {
    const sl = new Soundloop(app.root)
    const session = app.session
    const base = sl.sessions.attach(session).head()
    if (a.op === "prepare") {
      await sl.call("edit", { session, base, requestId: "notes", replace: [
        { kind: "track", id: "main", name: "Right only", pan: 1,
          clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 1 }] },
        { kind: "pattern", id: "p", length: 960,
          notes: [{ id: "n", at: 0, pitch: a.pitch, velocity: 80, duration: 480 }] },
      ] })
      await sl.call("preflight", { session })
      app.audio = (await sl.call("bounce", { session }) as { id: string }).id
    } else if (a.op === "review") {
      const rpc = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "review", arguments: { session, audio: app.audio,
          source: "return {pass:false, bins:review.sheet.spectrogram.timeline.length}" } } }), tools, sl.call.bind(sl)) as {
          result: { content: { type: string; data: string }[]; structuredContent: {
            assessment: { pass: boolean; bins: number }
            sheet: { waveform: { peaks: number[] }; png: { id: string } }
          } }
        }
      const image = rpc.result.content.find(c => c.type === "image")
      assert(!!image, "review-sends-image")
      const bytes = Buffer.from(image!.data, "base64")
      const { sheet } = rpc.result.structuredContent
      const { assessment } = rpc.result.structuredContent
      assert(assessment.pass === false && assessment.bins > 0, "text-evidence-reaches-advisory-rubric")
      assert(bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a", "inline-png")
      assert(new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === sheet.png.id, "same-image-as-cli")
      assert(sheet.waveform.peaks.some(x => x > 0.05) && sheet.waveform.peaks.length <= 64, "right-channel-envelope")
    } else if (a.op === "verify") {
      await sl.call("verify", { session, audio: app.audio, limits: { maxTruePeakDbtp: a.strict ? -100 : 0 } })
    } else if (a.score) {
      await sl.call("edit", { session, base, requestId: "new-score", bpm: 110 })
    } else {
      app.audio = (await sl.call("bounce", { session, format: "pcm24" }) as { id: string }).id
    }
    const r = await new Soundloop(app.root).call("deliver", { session, audio: app.audio }) as {
      ready: boolean; missing: string[]; next: string; blockers: string[]; artifact?: { id: string }
    }
    return { ready: r.ready, missing: r.missing, next: r.next, blocks: r.blockers, receipt: r.artifact?.id === app.audio }
  },
  observe: () => null,
  close: app => rmSync(app.root, { recursive: true, force: true }),
})

export default test<Act, undefined, { production: typeof production }>({
  id: "delivery-follows-revision-and-wave", hosts: { production }, maxSteps: 4,
  choices(w) {
    if (w.step === 1) return [generated<Act>("prepare", g.object({ op: g.constant("prepare"), pitch: g.int(38, 76) }))]
    if (w.step === 2) return [generated<Act>("review", g.object({ op: g.constant("review") }))]
    if (w.step === 3) return [generated<Act>("verify", g.object({ op: g.constant("verify"), strict: g.bool() }))]
    return [generated<Act>("change", g.object({ op: g.constant("change"), score: g.bool() }))]
  },
  act(w, a) { w.hosts.production.send(a) },
  reply(_w, { action }, raw) {
    const r = raw as Reply
    const approved = action.op === "verify" && !action.strict
    assert(r.ready === approved && r.receipt === approved, "no-premature-receipt", JSON.stringify(r))
    if (action.op === "prepare") assert(r.next === "review", "review-before-delivery")
    if (action.op === "review") assert(r.next === "verify", "verify-after-review")
    if (action.op === "verify" && action.strict) assert(r.blocks.length > 0, "failed-peak-is-blocking")
    if (action.op === "change") assert(r.next === (action.score ? "preflight" : "review"), "stale-evidence-not-reused")
  },
})
