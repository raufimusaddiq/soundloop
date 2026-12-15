import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { createDevice, type Device, type DeviceEvent } from "./devices.ts"
import type { Params } from "./types.ts"

const SR = 48000
const TOL = 1e-6

type Act =
  | { op: "hit"; pitch: number; velocity: number }
  | { op: "process"; frames: number; split: number }
  | { op: "setParam"; name: "noise" | "bodyDecayMs" | "toneHz"; value: number }

interface Rig {
  reference: Device
  chunked: Device
  frame: number
  pending: DeviceEvent[]
  maxDiff: number
  nonFinite: number
}

const initialParams: Params = { mode: "kick", noise: 0.5, bodyDecayMs: 40, toneHz: 900 }

function makeInput(start: number, n: number, shift: number): { l: Float32Array; r: Float32Array } {
  const l = new Float32Array(n)
  const r = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = start + i + shift
    l[i] = 0.2 * Math.sin(t * 0.031)
    r[i] = 0.15 * Math.cos(t * 0.023)
  }
  return { l, r }
}

const rig = host<Rig, Act, { frame: number }, { maxDiff: number; nonFinite: number; voicesMatch: boolean }>({
  open: () => ({
    reference: createDevice("stock.drum", initialParams, SR),
    chunked: createDevice("stock.drum", initialParams, SR),
    frame: 0,
    pending: [],
    maxDiff: 0,
    nonFinite: 0,
  }),
  act(app, a) {
    if (a.op === "hit") {
      app.pending.push({ offset: 0, pitch: a.pitch, velocity: a.velocity, durationFrames: 60 })
      return { frame: app.frame }
    }
    if (a.op === "setParam") {
      app.reference.setParam(a.name, a.value)
      app.chunked.setParam(a.name, a.value)
      return { frame: app.frame }
    }
    const one = makeInput(app.frame, a.frames, 0)
    const refL = one.l.slice()
    const refR = one.r.slice()
    const refEvents = app.pending.map((e) => ({ ...e }))
    app.reference.process(refL, refR, { bpm: 120, events: refEvents })

    const splitL = makeInput(app.frame, a.frames, 0).l
    const splitR = makeInput(app.frame, a.frames, 0).r
    let off = 0
    while (off < a.frames) {
      const size = Math.min(a.split, a.frames - off)
      const bl = splitL.slice(off, off + size)
      const br = splitR.slice(off, off + size)
      const subEvents = refEvents
        .filter((e) => e.offset >= off && e.offset < off + size)
        .map((e) => ({ ...e, offset: e.offset - off }))
      app.chunked.process(bl, br, { bpm: 120, events: subEvents })
      for (let i = 0; i < size; i++) {
        const yl = bl[i]!
        const yr = br[i]!
        if (!Number.isFinite(yl) || !Number.isFinite(yr)) app.nonFinite++
        const d = Math.max(Math.abs(refL[off + i]! - yl), Math.abs(refR[off + i]! - yr))
        if (d > app.maxDiff) app.maxDiff = d
      }
      off += size
    }
    for (let i = 0; i < a.frames; i++) {
      if (!Number.isFinite(refL[i]!) || !Number.isFinite(refR[i]!)) app.nonFinite++
    }
    app.pending = []
    app.frame += a.frames
    return { frame: app.frame }
  },
  observe(app) {
    const va = app.reference.telemetry().voices ?? -1
    const vb = app.chunked.telemetry().voices ?? -1
    return { maxDiff: app.maxDiff, nonFinite: app.nonFinite, voicesMatch: va === vb }
  },
})

export default test<Act, undefined, { rig: typeof rig }>({
  id: "stock-device-block-subdivision",
  maxSteps: 10,
  hosts: { rig },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "hit", pitch: 36, velocity: 110 }, 3),
      choice<Act>({ op: "hit", pitch: 48, velocity: 90 }, 2),
      choice<Act>({ op: "process", frames: 32, split: 1 }, 3),
      choice<Act>({ op: "process", frames: 32, split: 3 }, 2),
      choice<Act>({ op: "process", frames: 64, split: 7 }, 2),
      choice<Act>({ op: "process", frames: 16, split: 16 }, 1),
      choice<Act>({ op: "setParam", name: "noise", value: 0.25 }, 1),
      choice<Act>({ op: "setParam", name: "bodyDecayMs", value: 20 }, 1),
      choice<Act>({ op: "setParam", name: "toneHz", value: 1200 }, 1),
    ]
  },
  act(w, a) {
    w.hosts.rig.send(a)
  },
  check(w) {
    const s = w.snapshots.rig
    assert(s.nonFinite === 0, "output-finite", `${s.nonFinite} non-finite output samples`)
    assert(s.voicesMatch, "voices-match", "reference and subdivided devices hold different voice counts")
    assert(s.maxDiff <= TOL, "subdivision-audio-equal", `max sample difference ${s.maxDiff} exceeds ${TOL}`)
  },
})
