import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { createDslDevice, type DslDevice } from "./device.ts"

const SR = 48000
const HEAVY = `
const polyphony = 1
const delays = { long: 90000 }
function voice(v, p, s, d) {
  writeDelay(d.long, 0)
  return 0
}
`
const LIBRARY = readFileSync(join(import.meta.dir, "patches", "ks_pluck.js"), "utf8")

type Target = "heavy" | "library"
type Act = { op: "process"; target: Target; frames: number; events: number }
type Reply = { ok: boolean; code?: string; error?: string }

interface App {
  devices: Record<Target, DslDevice>
}

const app = host<App, Act, Reply, { calls: number }>({
  open() {
    return {
      devices: {
        heavy: createDslDevice({ source: HEAVY, id: "heavy" }, SR),
        library: createDslDevice({ source: LIBRARY, id: "library" }, SR),
      },
    }
  },
  act(a, action) {
    const left = new Float32Array(action.frames)
    const right = new Float32Array(action.frames)
    const events = Array.from({ length: action.events }, (_, i) => ({
      offset: i % action.frames,
      pitch: 60,
      velocity: 100,
      durationFrames: action.frames,
    }))
    try {
      a.devices[action.target].process(left, right, { events })
      return { ok: true }
    } catch (err) {
      return { ok: false, code: (err as { code?: string }).code, error: String((err as Error)?.message ?? err) }
    }
  },
  observe(a) {
    return { calls: a.devices.heavy.telemetry().calls ?? 0 }
  },
})

export default test<Act, undefined, { app: typeof app }>({
  id: "dsp-work-gate",
  maxSteps: 4,
  hosts: { app },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "process", target: "heavy", frames: 16, events: 16 }, 8),
      choice<Act>({ op: "process", target: "heavy", frames: 16, events: 0 }, 1),
      choice<Act>({ op: "process", target: "heavy", frames: 1024, events: 16 }, 1),
      choice<Act>({ op: "process", target: "library", frames: 7, events: 1 }, 2),
    ]
  },
  act(w, action) {
    w.hosts.app.send(action)
  },
  reply(_w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    if (a.target === "heavy" && a.frames === 16 && a.events === 16) {
      assert(!r.ok && r.code === "DSP_WORK_LIMIT", "reject-over-budget-short-chunk",
        `expected a work-budget rejection, got ${r.error ?? "success"}`)
    } else if (a.target === "heavy" && a.frames === 16 && a.events === 0) {
      assert(r.ok, "allow-short-final-block", `heavy short block failed: ${r.error}`)
    } else if (a.target === "heavy" && a.frames === 1024 && a.events === 16) {
      assert(r.ok, "allow-full-block", `heavy 1024-frame block failed: ${r.error}`)
    } else {
      assert(r.ok, "allow-library-short-block", `library short block failed: ${r.error}`)
    }
  },
})
