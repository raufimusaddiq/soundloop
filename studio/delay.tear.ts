import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { createDevice, type Device } from "./devices.ts"
import type { Params } from "./types.ts"

const SR = 8000
const MAX_DELAY_MS = 80
const ECHO_WINDOW = 1280 // > max rounded delay in frames at SR (80 ms = 640 frames)

type Act =
  | { op: "impulse"; amp: number; channel: "L" | "R" | "both" }
  | { op: "time"; ms: number }
  | { op: "process"; frames: number; block: number; sweep: { fromMs: number; toMs: number } | null }

interface App {
  dev: Device
  energy: number
  nonFinite: number
  impulses: number
  framesSinceFirstImpulse: number
  timeMs: number
}

const delay = host<App, Act, null, { energy: number; nonFinite: number; impulses: number; framesSinceFirstImpulse: number; timeMs: number }>({
  open() {
    const dev = createDevice("stock.delay", {
      time: 40, feedback: 0.5, pingPong: false, hpHz: 20, lpHz: 20000, mix: 1,
    } satisfies Params, SR)
    return { dev, energy: 0, nonFinite: 0, impulses: 0, framesSinceFirstImpulse: 0, timeMs: 40 }
  },
  act(app, a) {
    if (a.op === "time") {
      app.dev.setParam("time", a.ms)
      app.timeMs = a.ms
      return null
    }
    if (a.op === "impulse") {
      const l = new Float32Array(1)
      const r = new Float32Array(1)
      if (a.channel !== "R") l[0] = a.amp
      if (a.channel !== "L") r[0] = a.amp
      app.dev.process(l, r, { bpm: 120 })
      app.energy += l[0]! * l[0]! + r[0]! * r[0]!
      if (!Number.isFinite(l[0]!) || !Number.isFinite(r[0]!)) app.nonFinite++
      app.impulses++
      return null
    }
    let pos = 0
    while (pos < a.frames) {
      const n = Math.min(a.block, a.frames - pos)
      if (a.sweep !== null) {
        const t = a.frames <= 1 ? 0 : pos / (a.frames - 1)
        app.dev.setParam("time", a.sweep.fromMs + (a.sweep.toMs - a.sweep.fromMs) * t)
        app.timeMs = a.sweep.toMs
      }
      const l = new Float32Array(n)
      const r = new Float32Array(n)
      app.dev.process(l, r, { bpm: 120 })
      for (let i = 0; i < n; i++) {
        const x = l[i]!
        const y = r[i]!
        if (!Number.isFinite(x) || !Number.isFinite(y)) app.nonFinite++
        app.energy += x * x + y * y
      }
      app.framesSinceFirstImpulse += app.impulses > 0 ? n : 0
      pos += n
    }
    return null
  },
  observe: (app) => ({
    energy: app.energy,
    nonFinite: app.nonFinite,
    impulses: app.impulses,
    framesSinceFirstImpulse: app.framesSinceFirstImpulse,
    timeMs: app.timeMs,
  }),
})

export default test<Act, undefined, { delay: typeof delay }>({
  id: "delay-history-survives-time-sweep",
  description: "stock.delay keeps echo history across time changes/sweeps and arbitrary block sizes",
  maxSteps: 8,
  hosts: { delay },
  choices(w): Choice<Act>[] {
    const now = w.snapshots.delay.timeMs
    return [
      generated<Act>("impulse", g.object({
        op: g.constant("impulse"),
        amp: g.element([0.25, 0.5, 1] as const),
        channel: g.element(["L", "R", "both"] as const),
      }), 2),
      generated<Act>("time", g.object({
        op: g.constant("time"),
        ms: g.int(Math.ceil(now), MAX_DELAY_MS),
      }), 1),
      generated<Act>("process", g.object({
        op: g.constant("process"),
        frames: g.int(256, 1536),
        block: g.element([1, 7, 64, 256, 512] as const),
        sweep: g.option(g.object({
          fromMs: g.constant(now),
          toMs: g.int(Math.ceil(now), MAX_DELAY_MS),
        })),
      }), 3),
    ]
  },
  act(w, a) { w.hosts.delay.send(a) },
  check(w) {
    const s = w.snapshots.delay
    assert(s.nonFinite === 0, "output-finite", `${s.nonFinite} non-finite delay output samples`)
    if (s.impulses > 0 && s.framesSinceFirstImpulse >= ECHO_WINDOW) {
      assert(s.energy > 1e-4, "echo-survives-time-change",
        `impulse output energy ${s.energy} after ${s.framesSinceFirstImpulse} frames`)
    }
  },
})



// Deterministic static contract: exact timing, feedback, pingpong, filters,
// mix, musical divisions and block subdivision invariance.
interface StaticAct { op: "run"; ms: number; bpm: number; block: number }
interface StaticMetrics {
  echoAt: number
  echoAmp: number
  secondRatio: number
  pingL: number
  pingR: number
  pingRFirst: number
  dry: number
  mixedDry: number
  mixedEcho: number
  filterRatio: number
  divisionAt: number
  tripletAt: number
  blockMaxDiff: number
  finite: boolean
}

const SSR = 8000
const staticHost = host<Record<string, never>, StaticAct, StaticMetrics>({
  open: () => ({}),
  act(_app, { ms, bpm, block }) {
    const run = (params: Params, frames: number, l0 = 1, r0 = l0): [Float32Array, Float32Array] => {
      const dev = createDevice("stock.delay", params, SSR)
      const l = new Float32Array(frames)
      const r = new Float32Array(frames)
      l[0] = l0; r[0] = r0
      dev.process(l, r, { bpm })
      return [l, r]
    }
    const firstAt = (buf: Float32Array): number => {
      for (let i = 1; i < buf.length; i++) if (Math.abs(buf[i]!) > 1e-7) return i
      return -1
    }
    const base: Params = { time: ms, feedback: 0, pingPong: false, hpHz: 20, lpHz: 20000, mix: 1 }
    const plain = run(base, 1200)
    const echoAt = firstAt(plain[0])
    const echoAmp = plain[0][echoAt] ?? 0

    const fb = run({ ...base, time: 20, feedback: 0.5 }, 800)
    const first = fb[0][160] ?? 0
    const second = fb[0][320] ?? 0
    const secondRatio = Math.abs(first) > 1e-9 ? Math.abs(second / first) : 0

    const ping = run({ ...base, time: 20, feedback: 0.5, pingPong: true }, 800, 1, 0)
    const pingL = ping[0][160] ?? 0
    const pingRFirst = ping[1][160] ?? 0
    const pingR = ping[1][320] ?? 0

    const dry = run({ ...base, mix: 0 }, 64)
    const mixed = run({ ...base, mix: 0.5 }, 1200)

    const filtered = run({ ...base, time: 10, lpHz: 500 }, 400)
    const flat = run({ ...base, time: 10, lpHz: 20000 }, 400)
    const filterRatio = Math.abs(flat[0][80] ?? 0) > 1e-9
      ? Math.abs(filtered[0][80] ?? 0) / Math.abs(flat[0][80]!)
      : 1

    const division = run({ ...base, time: "1/8" }, 2500)
    const triplet = run({ ...base, time: "1/8t" }, 2000)
    const divisionAt = firstAt(division[0])
    const tripletAt = firstAt(triplet[0])

    const blockParams: Params = { ...base, feedback: 0.4, pingPong: true }
    const whole = run(blockParams, 2000, 1, 0)
    const dev = createDevice("stock.delay", blockParams, SSR)
    const l = new Float32Array(2000)
    const r = new Float32Array(2000)
    l[0] = 1
    let off = 0
    const sizes = [1, block, 64, 256, 512]
    let si = 0
    while (off < 2000) {
      const n = Math.min(sizes[si++ % sizes.length]!, 2000 - off)
      dev.process(l.subarray(off, off + n), r.subarray(off, off + n), { bpm })
      off += n
    }
    let blockMaxDiff = 0
    for (let i = 0; i < 2000; i++) {
      blockMaxDiff = Math.max(blockMaxDiff, Math.abs(l[i]! - whole[0][i]!), Math.abs(r[i]! - whole[1][i]!))
    }
    const finite = [plain, fb, ping, dry, mixed, filtered, flat, division, triplet]
      .every(([pl, pr]) => pl.every(Number.isFinite) && pr.every(Number.isFinite))
      && l.every(Number.isFinite) && r.every(Number.isFinite)
    return {
      echoAt, echoAmp, secondRatio,
      pingL, pingR, pingRFirst,
      dry: dry[0][0] ?? 0,
      mixedDry: mixed[0][0] ?? 0,
      mixedEcho: mixed[0][echoAt] ?? 0,
      filterRatio, divisionAt, tripletAt, blockMaxDiff, finite,
    }
  },
})

export const staticContract = test<StaticAct, undefined, { staticDelay: typeof staticHost }>({
  id: "delay-static-contract",
  description: "stock.delay static timing, feedback, pingpong, filters, mix, divisions and block invariance",
  maxSteps: 1,
  hosts: { staticDelay: staticHost },
  choices: () => [generated<StaticAct>("delay", g.object({
    op: g.constant("run"), ms: g.int(2, 90), bpm: g.int(100, 220), block: g.int(1, 512),
  }))],
  act(w, a) { w.hosts.staticDelay.send(a) },
  reply(_w, { action }, raw) {
    const m = raw as StaticMetrics
    const eighth = SSR * 30 / action.bpm
    assert(m.finite, "static-output-finite", "non-finite static output")
    assert(m.echoAt === action.ms * SSR / 1000, "static-echo-timing", `echo at ${m.echoAt} for ${action.ms} ms`)
    assert(Math.abs(m.echoAmp) > 0.5, "static-echo-level", `echo amplitude ${m.echoAmp}`)
    assert(m.secondRatio > 0.25 && m.secondRatio < 0.8, "feedback-decay",
      `second/first echo ratio ${m.secondRatio}`)
    assert(Math.abs(m.pingL - m.echoAmp / 2) < 1e-5 && Math.abs(m.pingRFirst) < 1e-3 && Math.abs(m.pingR) > 0.1,
      "pingpong-channel-swap", `L@d=${m.pingL} R@d=${m.pingRFirst} R@2d=${m.pingR}`)
    assert(Math.abs(m.dry - 1) < 1e-9, "mix-zero-dry-only", `dry out ${m.dry}`)
    assert(Math.abs(m.mixedDry - 0.5) < 1e-6 && Math.abs(m.mixedEcho) > 0.4,
      "mix-half", `dry ${m.mixedDry} echo ${m.mixedEcho}`)
    assert(m.filterRatio < 0.5 && m.filterRatio >= 0, "lp-filter-tone", `filter ratio ${m.filterRatio}`)
    assert(m.divisionAt === Math.round(eighth), "division-eighth", `1/8 echo at ${m.divisionAt}, expected ${eighth}`)
    assert(m.tripletAt === Math.round(eighth * 2 / 3), "division-triplet", `1/8t echo at ${m.tripletAt}`)
    assert(m.blockMaxDiff <= 1e-6, "block-subdivision-invariant", `max diff ${m.blockMaxDiff}`)
  },
})
