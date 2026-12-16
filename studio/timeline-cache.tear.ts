// studio/timeline-cache.tear.ts — differential model for timeline edits against a warm
// StemCache: tempoMap (step and linear), meterMap (4/4, 3/4, 6/8) and note edits are
// interleaved with renders at a fixed end and at the default end. Every warm render must
// equal a cold render bit-for-bit, and the plan/window frames must equal the
// authoritative score.ts mapper (note ends, bar windows, next-bar tail origin).
import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { bounce, bouncePlan } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import { planBounce } from "./host.ts"
import { barStartTick, expandScore, scoreBarFrames, scoreBarStartAtOrAfter, scoreTickToFrame } from "./score.ts"
import type { Score, TempoPoint } from "./types.ts"

type Act =
  | { op: "render"; fixedEnd: boolean }
  | { op: "tempo"; bpm: number; to: number; atBeat: number; linear: boolean; clear: boolean }
  | { op: "meter"; meter: 0 | 1 | 2 }
  | { op: "note"; at: number; pitch: number }

interface Reply {
  op: Act["op"]
  mismatch?: string
  mapper?: string
  frames?: number
}
interface App { score: Score; cache: StemCache }

const SR = 48000
const FIXED_END = 30000 // a fixed end: frame count stays equal while timing moves the content
const METERS = [[4, 4], [3, 4], [6, 8]] as const

function baseScore(): Score {
  return {
    version: 1,
    bpm: 240,
    patterns: [{
      id: "p1", length: 1920,
      notes: [{ id: "n1", at: 0, duration: 240, pitch: 60, velocity: 100 }, { id: "n2", at: 960, duration: 240, pitch: 64, velocity: 90 }],
    }],
    tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p1", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [{ id: "g1", type: "stock.gain", params: { trimDb: -3 } }],
    chains: [{ id: "c1", owner: "lead", order: ["g1"] }],
  }
}

/** Authoritative mapper checks for one score; returns the first disagreement. */
function mapperDisagreement(score: Score, untilFrame?: number): string | undefined {
  const plan = bouncePlan(score, { sampleRate: SR, ...(untilFrame === undefined ? {} : { untilFrame }) })
  let endTick = 0
  for (const t of expandScore(score)) for (const n of t.notes) endTick = Math.max(endTick, n.at + n.duration)
  const scoreEnd = scoreTickToFrame(endTick, score, SR)
  if (plan.scoreEndFrame !== scoreEnd) return `scoreEndFrame ${plan.scoreEndFrame} != mapper ${scoreEnd}`
  // live.prepare / listening windows
  const w = scoreBarFrames(score, 1, 3, SR)
  const want = [scoreTickToFrame(barStartTick(1, score), score, SR), scoreTickToFrame(barStartTick(3, score), score, SR)]
  if (w.fromFrame !== want[0] || w.untilFrame !== want[1]) return `bar window ${w.fromFrame}..${w.untilFrame} != ${want}`
  // planBounce's tail origin is the first real bar start at/after the last note.
  const next = scoreBarStartAtOrAfter(plan.scoreEndFrame, score, SR)
  let bar = 1, brute = 0
  while ((brute = scoreTickToFrame(barStartTick(bar, score), score, SR)) < plan.scoreEndFrame) bar++
  if (next !== brute) return `next bar start ${next} != brute ${brute}`
  const { warning } = planBounce(score, { sampleRate: SR })
  const extra = bouncePlan(score, { sampleRate: SR }).untilFrame - brute
  const expected = extra > 0 ? `default tail extends the render ${(extra / SR).toFixed(3)}s beyond the last bar; pass maxSeconds or untilFrame to trim` : undefined
  if (warning !== expected) return `planBounce warning ${warning} != ${expected}`
  return undefined
}

const timeline = host<App, Act, Reply>({
  open: () => ({ score: baseScore(), cache: new StemCache(8 * 1024 * 1024) }),
  async act(app, a) {
    if (a.op === "render") {
      const score = app.score // immutable snapshot; concurrent edits replace app.score
      const opts = { sampleRate: SR, ...(a.fixedEnd ? { untilFrame: FIXED_END } : {}) }
      const warm = await bounce(score, { ...opts, cache: app.cache })
      const cold = await bounce(score, opts)
      let mismatch: string | undefined
      if (warm[0].length !== cold[0].length) mismatch = `length warm=${warm[0].length} cold=${cold[0].length}`
      for (let ch = 0; ch < 2 && !mismatch; ch++)
        for (let i = 0; i < warm[ch]!.length; i++)
          if (warm[ch]![i] !== cold[ch]![i]) { mismatch = `warm vs cold differ at ${ch ? "R" : "L"}[${i}]: ${warm[ch]![i]} vs ${cold[ch]![i]}`; break }
      return { op: "render", mismatch, mapper: mapperDisagreement(score, opts.untilFrame), frames: warm[0].length }
    }
    const next = structuredClone(app.score)
    if (a.op === "tempo") {
      if (a.clear) delete next.tempoMap
      else {
        const map: TempoPoint[] = [{ atTick: 0, bpm: a.bpm, ...(a.linear ? { curve: "linear" as const } : {}) }, { atTick: a.atBeat * 480, bpm: a.to }]
        next.tempoMap = map
      }
    } else if (a.op === "meter") {
      const [numerator, denominator] = METERS[a.meter]
      next.meterMap = [{ atTick: 0, numerator, denominator }]
    } else {
      const n = next.patterns[0]!.notes[1]!
      n.at = a.at
      n.pitch = a.pitch
    }
    app.score = next
    return { op: a.op }
  },
})

export default test<Act, undefined, { timeline: typeof timeline }>({
  id: "timeline-cache-warm-equals-cold",
  description: "Tempo/meter/note edits never let a warm stem cache replay stale timing; plan frames follow the mapper",
  maxSteps: 10,
  concurrency: 2,
  hosts: { timeline },
  choices(): Choice<Act>[] {
    return [
      generated<Extract<Act, { op: "render" }>>("render", g.object({ op: g.constant("render"), fixedEnd: g.bool() }), 4),
      generated<Extract<Act, { op: "tempo" }>>("tempo", g.object({
        op: g.constant("tempo"), bpm: g.int(120, 300), to: g.int(120, 300), atBeat: g.int(1, 6), linear: g.bool(), clear: g.bool(),
      })),
      generated<Extract<Act, { op: "meter" }>>("meter", g.object({ op: g.constant("meter"), meter: g.element([0, 1, 2] as const) })),
      choice<Act>({ op: "note", at: 480, pitch: 67 }),
      generated<Extract<Act, { op: "note" }>>("note", g.object({ op: g.constant("note"), at: g.int(240, 1680), pitch: g.int(55, 72) })),
    ]
  },
  act(w, a) {
    w.hosts.timeline.send(a)
  },
  reply(_w, sent, raw) {
    if (sent.action.op !== "render") return
    const r = raw as Reply
    assert(r.mismatch === undefined, "warm-matches-cold", r.mismatch ?? "")
    assert(r.mapper === undefined, "plan-matches-mapper", r.mapper ?? "")
    if (sent.action.fixedEnd) assert(r.frames === FIXED_END, "fixed-end-frames", `frames ${r.frames} != ${FIXED_END}`)
  },
})
