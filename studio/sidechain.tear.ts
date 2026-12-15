import { assert, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { bounce } from "./bounce.ts"
import type { Score } from "./types.ts"

// At this velocity the limiters only introduce latency. Moving either one
// must not change the aligned signal seen by the compressor.
function render(keyFrames: number, mainFrames: number, bypass = false) {
  const clips = [{ pattern: "pulse", at: 0, repeats: 1, transpose: 0 }]
  const score: Score = {
    version: 1, bpm: 120,
    patterns: [{ id: "pulse", length: 96, notes: [
      { id: "n", at: 0, pitch: 62, duration: 50, velocity: 80 },
    ] }],
    tracks: [{ id: "key", name: "Key", clips }, { id: "main", name: "Main", clips }],
    devices: [
      { id: "keyDelay", type: "stock.limiter", params: { lookaheadMs: keyFrames / 48 } },
      { id: "mainDelay", type: "stock.limiter", params: { lookaheadMs: mainFrames / 48 } },
      { id: "duck", type: "stock.compressor", key: { track: "key", tap: "postInsert" },
        params: { thresholdDbfs: -32, ratio: 8, attackMs: 0, mix: bypass ? 0 : 1 } },
    ],
    chains: [
      { id: "a", owner: "key", order: ["keyDelay"] },
      { id: "b", owner: "main", order: ["mainDelay", "duck"] },
    ],
  }
  return bounce(score, { tap: "main", untilFrame: 1536 })
}

type Act = { side: "key" | "main"; frames: number }
type Rig = { key: number; main: number; ref: Float32Array; dry: Float32Array }
const rig = host<Rig, Act, number, null>({
  async open() {
    return { key: 0, main: 0, ref: (await render(0, 0))[0], dry: (await render(0, 0, true))[0] }
  },
  async act(app, a) {
    app[a.side] = a.frames
    const [actual] = await render(app.key, app.main)
    assert(app.ref.some((x, i) => Math.abs(x - app.dry[i]) > 0.01), "key-reduces-gain")
    return actual.reduce((err, x, i) => Math.max(err, Math.abs(x - app.ref[i])), 0)
  },
  observe: () => null,
})

export default test<Act, undefined, { rig: typeof rig }>({
  id: "sidechain-alignment", maxSteps: 4, hosts: { rig },
  choices(): Choice<Act>[] {
    return (["key", "main"] as const).map(side =>
      generated<Act>(side, g.object({ side: g.constant(side), frames: g.int(0, 480) })))
  },
  act(w, a) { w.hosts.rig.send(a) },
  reply(_w, _sent, diff) {
    assert(Number(diff) < 1e-6, "compensated-ducking", `max PCM difference ${diff}`)
  },
})
