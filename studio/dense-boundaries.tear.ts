// studio/dense-boundaries.tear.ts — dense CLAP automation across the 1024-record
// request split: exact offsets and pending params at sub-block boundaries,
// rejection before dispatch (stream stays in sync), and the native pending
// note-off bound with drain and recovery.
import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createScoreDevice, type Device, type DeviceEvent } from "./devices.ts"
import { buildPlugins } from "./plugins/build.ts"
import { hashBinaryFile, type PluginRuntimeOptions } from "./plugins/resolve.ts"

let built: ReturnType<typeof buildPlugins> | undefined
function pluginOptions(): PluginRuntimeOptions {
  if (!built) {
    const cacheDir = mkdtempSync(join(tmpdir(), "soundloop-dense-"))
    process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }))
    built = buildPlugins({ cacheDir })
  }
  const entry = (id: string, name: string, kind: "instrument" | "effect", latency: number, path: string) => ({
    id, format: "clap" as const, status: "ok" as const, name, vendor: "Soundloop", version: "1",
    path, kind, headless: true, latency, features: [] as string[], binaryDigest: hashBinaryFile(path),
  })
  return {
    // SOUNDLOOP_CLAP_HOST reruns the same model against the ASan host build.
    hostPath: process.env.SOUNDLOOP_CLAP_HOST ?? built.host,
    inventory: {
      version: 1, updatedAt: "", blocklist: [], trustedRoots: [built.dir],
      plugins: [
        entry("clap:soundloop.testgain", "Test Gain", "effect", 64, built.plugins.testgain),
        entry("clap:soundloop.testsynth", "Test Synth", "instrument", 0, built.plugins.testsynth),
      ],
    },
  }
}

const pluginDevice = (id: string, plugin: string): Device =>
  createScoreDevice({ id, type: "plugin", plugin, params: {} }, 48000, pluginOptions())

const ramp = (n: number): Float32Array => Float32Array.from({ length: n }, (_, i) => (i - 128) / 128)
const codeOf = (err: unknown): string => (err as { code?: string }).code ?? String(err)

type Act =
  | { op: "split-gain-exact"; boundary: number }
  | { op: "reject-keeps-stream" }
  | { op: "note-off-overflow" }

interface Reply {
  split?: { blocks: number; diff: number; gain: number }
  ref?: { blocks: number }
  reject?: { code: string; frames: number; blocks: number; resumedFrames: number; resumedBlocks: number; gain: number; maxDev: number }
  overflow?: {
    nanCode: string; frames0: number; blocks0: number
    codes: string[]
    frames1: number; blocks1: number; frames2: number; blocks2: number
    recovery: string; peak: number; framesEnd: number; blocksEnd: number
  }
}

const dense = host<Record<string, never>, Act, Reply>({
  open: () => ({}),
  act(_app, a) {
    if (a.op === "split-gain-exact") {
      // 6 silent filler lanes (param 2 is state padding) x 256 offsets, one gain
      // event at `boundary`, one pending setParam: 1538 records force exactly one
      // split (frame 170). The split render must equal the single-call render
      // sample-for-sample, with the pending param flushed at the first sub-block.
      const render = (filler: boolean) => {
        const dev = pluginDevice(filler ? "fx-split" : "fx-ref", "clap:soundloop.testgain")
        try {
          const left = ramp(256)
          const right = ramp(256).reverse()
          const paramEvents: { offset: number; parameter: string; value: number }[] = [
            { offset: a.boundary, parameter: "1", value: 0 },
          ]
          if (filler)
            for (let lane = 0; lane < 6; lane++)
              for (let offset = 0; offset < 256; offset++)
                paramEvents.push({ offset, parameter: "2", value: 0 })
          dev.setParam("1", -6)
          dev.process(left, right, { paramEvents })
          return { left, right, blocks: dev.telemetry().blocks ?? -1, gain: Number(dev.params["1"]) }
        } finally { dev.dispose?.() }
      }
      const split = render(true)
      const ref = render(false)
      let diff = 0
      for (let i = 0; i < 256; i++)
        diff = Math.max(diff, Math.abs(split.left[i]! - ref.left[i]!), Math.abs(split.right[i]! - ref.right[i]!))
      return { split: { blocks: split.blocks, diff, gain: split.gain }, ref: { blocks: ref.blocks } }
    }
    if (a.op === "reject-keeps-stream") {
      const dev = pluginDevice("fx-reject", "clap:soundloop.testgain")
      try {
        dev.setParam("1", -6)
        let code = ""
        try {
          dev.process(ramp(256), ramp(256), {
            paramEvents: Array.from({ length: 1025 }, () => ({ offset: 0, parameter: "2", value: 0 })),
          })
        } catch (err) { code = codeOf(err) }
        const rejected = dev.telemetry()
        const input = ramp(256)
        const left = input.slice()
        dev.process(left, ramp(256))
        const resumed = dev.telemetry()
        const gain = 10 ** (-6 / 20)
        let maxDev = 0
        for (let i = 0; i < 256; i++)
          maxDev = Math.max(maxDev, Math.abs(left[i]! - (i < 64 ? 0 : input[i - 64]! * gain)))
        return {
          reject: {
            code, frames: rejected.frames ?? -1, blocks: rejected.blocks ?? -1,
            resumedFrames: resumed.frames ?? -1, resumedBlocks: resumed.blocks ?? -1,
            gain: Number(dev.params["1"]), maxDev,
          },
        }
      } finally { dev.dispose?.() }
    }
    const dev = pluginDevice("synth-dense", "clap:soundloop.testsynth")
    try {
      const L = ramp(256)
      const R = ramp(256).reverse()
      let nanCode = ""
      try { dev.process(L, R, { events: [{ offset: Number.NaN, pitch: 60, velocity: 100, durationFrames: 32 }] }) }
      catch (err) { nanCode = codeOf(err) }
      const t0 = dev.telemetry()
      // Notes with durationFrames 2000 never end inside their block: every note
      // queues a native pending note-off. 4 x 1024 = 4096 fills the pending
      // bound; the next note-off must be rejected, not dropped.
      const denseNotes = (): DeviceEvent[] => Array.from({ length: 1024 }, (_, i) => ({
        offset: (13 * i) % 256, pitch: 36 + i % 60, velocity: 100, durationFrames: 2000,
      }))
      const attempt = (events: DeviceEvent[]): string => {
        try { dev.process(L, R, { events }); return "" } catch (err) { return codeOf(err) }
      }
      const codes: string[] = []
      for (let b = 0; b < 4; b++) codes.push(attempt(denseNotes()))
      codes.push(attempt([{ offset: 0, pitch: 60, velocity: 100, durationFrames: 300 }]))
      const t1 = dev.telemetry()
      for (let b = 0; b < 8; b++) codes.push(attempt([])) // drain: schedule due offs, advance clock
      const t2 = dev.telemetry()
      const recovery = attempt([{ offset: 0, pitch: 60, velocity: 100, durationFrames: 2000 }])
      let peak = 0
      for (let i = 0; i < 256; i++) peak = Math.max(peak, Math.abs(L[i]!))
      const t3 = dev.telemetry()
      return {
        overflow: {
          nanCode, frames0: t0.frames ?? -1, blocks0: t0.blocks ?? -1, codes,
          frames1: t1.frames ?? -1, blocks1: t1.blocks ?? -1,
          frames2: t2.frames ?? -1, blocks2: t2.blocks ?? -1,
          recovery, peak, framesEnd: t3.frames ?? -1, blocksEnd: t3.blocks ?? -1,
        },
      }
    } finally { dev.dispose?.() }
  },
})

export default test<Act, undefined, { dense: typeof dense }>({
  id: "clap-dense-boundaries", maxSteps: 1, hosts: { dense },
  choices(): Choice<Act>[] {
    return [
      generated<Act>("boundary", g.object({ op: g.constant("split-gain-exact"), boundary: g.int(0, 255) })),
      choice<Act>({ op: "reject-keeps-stream" }),
      choice<Act>({ op: "note-off-overflow" }),
    ]
  },
  act(w, a) { w.hosts.dense.send(a) },
  reply(_w, _sent, raw) {
    const r = raw as Reply
    if (r.split && r.ref) {
      assert(r.split.blocks === 2, "split-uses-exactly-two-blocks", `blocks ${r.split.blocks}`)
      assert(r.ref.blocks === 1, "reference-uses-one-block", `blocks ${r.ref.blocks}`)
      assert(r.split.diff === 0, "split-matches-single-call-sample-exact", `diff ${r.split.diff}`)
      assert(r.split.gain === 0, "device-mirrors-final-gain-event", `gain ${r.split.gain}`)
    }
    if (r.reject) {
      assert(r.reject.code === "PLUGIN_EVENT_LIMIT", "oversize-request-rejected", r.reject.code)
      assert(r.reject.frames === 0 && r.reject.blocks === 0, "rejected-before-dispatch",
        `${r.reject.frames}f ${r.reject.blocks}b`)
      assert(r.reject.resumedFrames === 256 && r.reject.resumedBlocks === 1, "stream-resumes-in-sync",
        `${r.reject.resumedFrames}f ${r.reject.resumedBlocks}b`)
      assert(r.reject.gain === -6, "pending-survives-rejection", `gain ${r.reject.gain}`)
      assert(r.reject.maxDev < 1e-6, "pending-gain-trajectory-exact", `dev ${r.reject.maxDev}`)
    }
    if (r.overflow) {
      assert(r.overflow.nanCode === "BAD_REQUEST", "nan-note-offset-rejected", r.overflow.nanCode)
      assert(r.overflow.frames0 === 0 && r.overflow.blocks0 === 0, "nan-reject-dispatches-nothing",
        `${r.overflow.frames0}f ${r.overflow.blocks0}b`)
      const bad = r.overflow.codes.filter((c) => c !== "")
      assert(bad.length === 1 && bad[0] === "PLUGIN_EVENT_LIMIT", "native-note-off-bound-rejects-not-drops",
        r.overflow.codes.join(","))
      assert(r.overflow.frames1 === 1024 && r.overflow.blocks1 === 4, "dense-blocks-accounted",
        `${r.overflow.frames1}f ${r.overflow.blocks1}b`)
      assert(r.overflow.frames2 === 3072 && r.overflow.blocks2 === 12, "drain-blocks-accounted",
        `${r.overflow.frames2}f ${r.overflow.blocks2}b`)
      assert(r.overflow.recovery === "", "recovery-processes-after-limit", r.overflow.recovery)
      assert(r.overflow.peak > 0.001, "recovery-note-sounds", `peak ${r.overflow.peak}`)
      assert(r.overflow.framesEnd === 3328 && r.overflow.blocksEnd === 13, "final-accounting-exact",
        `${r.overflow.framesEnd}f ${r.overflow.blocksEnd}b`)
    }
  },
})