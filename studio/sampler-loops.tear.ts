import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { createDevice } from "./devices.ts"
import type { Device } from "./devices.ts"
import type { Params } from "./types.ts"

const SR = 1000 // 1 ms = 1 frame keeps the fixture short and exact
const SAMPLE = new Float32Array(Array.from({ length: 10 }, (_, i) => 0.1 * (i + 1)))

type Act =
  | { op: "forward" }
  | { op: "reverse" }
  | { op: "attack" }
  | { op: "chunked" }

interface Reply {
  op: Act["op"]
  output?: number[]
  chunked?: number[]
  reference?: number[]
  nonFinite?: number
  error?: string
}

function render(params: Params, frames: number, durationFrames: number, chunks?: number[]): Float32Array {
  const dev: Device = createDevice("stock.sampler", params, SR)
  const out = new Float32Array(frames)
  let pos = 0
  let first = true
  const sizes = chunks ?? [frames]
  for (const size of sizes) {
    if (pos + size > frames) throw Error("chunk sizes exceed frames")
    const left = new Float32Array(size)
    const right = new Float32Array(size)
    dev.process(left, right, {
      sample: [SAMPLE, SAMPLE],
      events: first ? [{ offset: 0, pitch: 60, velocity: 127, durationFrames }] : [],
    })
    first = false
    out.set(left, pos)
    pos += size
  }
  return out
}

const app = host<Record<string, never>, Act, Reply, Record<string, never>>({
  open: () => ({}),
  act(_app, action) {
    try {
      if (action.op === "forward") {
        const left = render(
          { loop: true, loopStartMs: 2, startMs: 0, endMs: 10, releaseMs: 0 },
          12, 12,
        )
        return { op: action.op, output: [...left], nonFinite: [...left].filter((x) => !Number.isFinite(x)).length }
      }
      if (action.op === "reverse") {
        const left = render(
          { loop: true, loopStartMs: 2, startMs: 0, endMs: 10, releaseMs: 0, reverse: true },
          14, 14,
        )
        return { op: action.op, output: [...left], nonFinite: [...left].filter((x) => !Number.isFinite(x)).length }
      }
      if (action.op === "attack") {
        const left = render(
          { loop: true, loopStartMs: 2, startMs: 0, endMs: 10, releaseMs: 0, attackMs: 4 },
          12, 12,
        )
        return { op: action.op, output: [...left], nonFinite: [...left].filter((x) => !Number.isFinite(x)).length }
      }
      const params = { loop: true, loopStartMs: 2, startMs: 0, endMs: 10, releaseMs: 0 }
      const reference = render(params, 12, 12)
      const chunked = render(params, 12, 12, [1, 3, 7, 1])
      return {
        op: action.op, reference: [...reference], chunked: [...chunked],
        nonFinite: [...chunked].filter((x) => !Number.isFinite(x)).length,
      }
    } catch (e) {
      return { op: action.op, error: String((e as Error).message ?? e) }
    }
  },
  observe: () => ({}),
})

function maxDiff(actual: number[] | undefined, expected: number[]): number {
  if (!actual || actual.length !== expected.length) return Infinity
  let m = 0
  for (let i = 0; i < expected.length; i++) m = Math.max(m, Math.abs(actual[i]! - expected[i]!))
  return m
}

const expectedForward = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 0.3, 0.4]
const expectedReverse = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 1, 0.9, 0.8, 0.7]
const expectedAttack = [0, 0.05, 0.15, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 0.3, 0.4]

export default test<Act, undefined, { app: typeof app }>({
  id: "sampler-loop-semantics",
  maxSteps: 4,
  hosts: { app },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "forward" }, 2),
      choice<Act>({ op: "reverse" }, 2),
      choice<Act>({ op: "attack" }, 2),
      choice<Act>({ op: "chunked" }, 2),
    ]
  },
  act(w, action) {
    w.hosts.app.send(action)
  },
  reply(_w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    assert(!r.error, `${a.op}-no-error`, r.error ?? "")
    assert(r.nonFinite === 0, `${a.op}-finite`, `${r.nonFinite} non-finite samples`)
    if (a.op === "forward") {
      assert(maxDiff(r.output, expectedForward) <= 1e-6, "forward-loop-sequence",
        `output=${JSON.stringify(r.output)}`)
      assert(
        Math.abs((r.output?.[10] ?? NaN) - 0.3) < 1e-6 && Math.abs((r.output?.[11] ?? NaN) - 0.4) < 1e-6,
        "forward-loop-wraps-to-loop-start",
        `wrapped samples=${r.output?.slice(10)}`,
      )
      return
    }
    if (a.op === "reverse") {
      assert(maxDiff(r.output, expectedReverse) <= 1e-6, "reverse-loop-sequence",
        `output=${JSON.stringify(r.output)}`)
      assert(
        Math.abs((r.output?.[10] ?? NaN) - 1) < 1e-6 && Math.abs((r.output?.[13] ?? NaN) - 0.7) < 1e-6,
        "reverse-loop-wraps-backwards",
        `wrapped samples=${r.output?.slice(10)}`,
      )
      return
    }
    if (a.op === "attack") {
      assert(maxDiff(r.output, expectedAttack) <= 1e-6, "attack-loop-sequence",
        `output=${JSON.stringify(r.output)}`)
      const ramp = [0, 0.05, 0.15, 0.3]
      assert(
        ramp.every((v, i) => Math.abs((r.output?.[i] ?? NaN) - v) < 1e-6),
        "attack-loop-ramps-before-loop", `attack samples=${r.output?.slice(0, 6)}`,
      )
      assert(
        Math.abs((r.output?.[10] ?? NaN) - 0.3) < 1e-6 && Math.abs((r.output?.[11] ?? NaN) - 0.4) < 1e-6,
        "attack-loop-not-retriggered-on-wrap",
        `wrapped samples=${r.output?.slice(10)}`,
      )
      return
    }
    // chunked
    assert(r.error === undefined, "chunked-no-error", r.error ?? "")
    assert(r.chunked?.length === 12, "chunked-loop-length", `length=${r.chunked?.length}`)
    assert(maxDiff(r.chunked, r.reference ?? []) <= 1e-6, "chunked-loop-block-invariant",
      `chunked=${JSON.stringify(r.chunked)} reference=${JSON.stringify(r.reference)}`)
    assert(maxDiff(r.chunked, expectedForward) <= 1e-6, "chunked-loop-sequence",
      `chunked=${JSON.stringify(r.chunked)}`)
  },
})
