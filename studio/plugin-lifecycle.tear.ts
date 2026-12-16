import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { buildPlugins, hasCxxCompiler, type TestPluginName } from "./plugins/build.ts"
import { createPluginDevice, type PluginDevice } from "./plugins/client.ts"

const BUILD_ROOT = tmpdir()
mkdirSync(BUILD_ROOT, { recursive: true })
const SCRATCH = mkdtempSync(join(BUILD_ROOT, "tear-plugin-lifecycle-"))
process.on("exit", () => rmSync(SCRATCH, { recursive: true, force: true }))
const BUILT = buildPlugins({ cacheDir: join(SCRATCH, "build") })
const BUILD_DIR = realpathSync(BUILT.dir)
const HOST_PATH = realpathSync(BUILT.host)
const FAULTS_ON = process.env.SOUNDLOOP_TEAR_PLUGIN_FAULTS === "1"
// VST3 fault steps are skipped only when there is no C++ compiler (CLAP-only build);
// a C++ build error with a compiler present must fail the fault suite, not shrink it.
if (FAULTS_ON && !BUILT.vst3 && hasCxxCompiler()) {
  throw new Error(`VST3 fault isolation cannot run: VST3 build ${BUILT.vst3Status}: ${BUILT.vst3Error ?? "no detail"}`)
}

type Fault = "crash" | "timeout"
type Format = "clap" | "vst3"
type Act =
  | { op: "process" }
  | { op: "param"; target: "known" | "unknown"; gain: number }
  | { op: "state" }
  | { op: "cycle" }
  | { op: "fault"; kind: Fault; format: Format }

interface Reply {
  op: Act["op"]
  ok: boolean
  code?: string
  message?: string
  disposed?: boolean
  gain?: number
  peak?: number
  savedLen?: number
  resumedGain?: number
  stateStable?: boolean
  oldDisposedError?: string
  healthyPeak?: number
  healthyGain?: number
}

interface App {
  effect: PluginDevice
}

/** testcrash.vst3 as an inventory-like entry; its class id is read from vst3-host's own `list` op. */
const vst3CrashEntry = () => {
  const v = BUILT.vst3
  if (!v) throw new Error("vst3 test plugins unavailable")
  const path = realpathSync(v.binaries.testcrash)
  const out = Bun.spawnSync([v.host], {
    stdin: Buffer.from([JSON.stringify({ op: "list", path }), '{"op":"quit"}', ""].join(String.fromCharCode(10))),
    stdout: "pipe",
  })
  const id = (JSON.parse(new TextDecoder().decode(out.stdout).split(String.fromCharCode(10))[0]!) as { plugins: { id: string }[] }).plugins[0]!.id
  return {
    id: `vst3:${id}`, format: "vst3", status: "ok" as const, path, name: "testcrash", vendor: "Soundloop",
    version: "1.0.0", kind: "effect" as const, headless: true,
  }
}

const entryFor = (name: TestPluginName, id: string) => {
  const path = realpathSync(BUILT.plugins[name])
  return {
    id,
    format: "clap",
    status: "ok" as const,
    path,
    name,
    vendor: "Soundloop",
    version: "1.0.0",
    kind: name === "testsynth" ? "instrument" as const : "effect" as const,
    headless: true,
    trustedRoots: [BUILD_DIR],
  }
}

function makeEffect(): PluginDevice {
  return createPluginDevice(entryFor("testgain", "clap:soundloop.testgain"), { "1": 6 }, 48000, {
    deviceId: "healthy-gain",
    hostPath: HOST_PATH,
    trustedRoots: [BUILD_DIR],
    timeoutMs: 2000,
    startupTimeoutMs: 10000,
  })
}

function processGain(dev: PluginDevice): { peak: number; gain: number } {
  const l1 = new Float32Array(64).fill(0.25)
  const r1 = new Float32Array(64).fill(0.25)
  dev.process(l1, r1, {})
  const l2 = new Float32Array(64).fill(0.25)
  const r2 = new Float32Array(64).fill(0.25)
  dev.process(l2, r2, {})
  let peak = 0
  for (let i = 0; i < l2.length; i++) peak = Math.max(peak, Math.abs(l2[i]!), Math.abs(r2[i]!))
  return { peak, gain: Number(dev.params["1"] ?? 0) }
}

function errorInfo(e: unknown): { code?: string; message: string } {
  const x = e as { code?: string; message?: string }
  return { code: x?.code, message: String(x?.message ?? e) }
}

const app = host<App, Act, Reply, { disposed: boolean; gain: number }>({
  open() {
    return { effect: makeEffect() }
  },
  act(a, action) {
    try {
      if (action.op === "process") {
        const { peak, gain } = processGain(a.effect)
        return { op: action.op, ok: true, peak, gain }
      }
      if (action.op === "param") {
        if (action.target === "unknown") {
          try {
            a.effect.setParam("999", 1)
            return { op: action.op, ok: true, message: "unknown param accepted" }
          } catch (e) {
            return { op: action.op, ok: false, ...errorInfo(e) }
          }
        }
        a.effect.setParam("1", action.gain)
        const { peak, gain } = processGain(a.effect)
        return { op: action.op, ok: true, peak, gain }
      }
      if (action.op === "state") {
        a.effect.setParam("1", -6)
        const saved = a.effect.saveState()
        a.effect.setParam("1", 12)
        a.effect.loadState(saved)
        const resumedGain = Number(a.effect.params["1"])
        const again = a.effect.saveState()
        return {
          op: action.op, ok: true, savedLen: saved.length,
          resumedGain, stateStable: again === saved,
        }
      }
      if (action.op === "cycle") {
        a.effect.dispose()
        let oldDisposedError = ""
        try {
          const l = new Float32Array(16)
          const r = new Float32Array(16)
          a.effect.process(l, r, {})
        } catch (e) {
          oldDisposedError = errorInfo(e).code ?? "NO_CODE"
        }
        a.effect = makeEffect()
        const { peak, gain } = processGain(a.effect)
        return { op: action.op, ok: true, disposed: true, oldDisposedError, peak, gain }
      }
      // Native fault isolation. Kept opt-in so the default model suite does not
      // spawn 100 crashing/hanging children; run with
      // SOUNDLOOP_TEAR_PLUGIN_FAULTS=1 ... --runs 1.
      const kind = action.kind
      const deviceId = action.format === "vst3" ? `fault-vst3-${kind}` : `fault-${kind}`
      let code = "NO_ERROR"
      let message = "fault did not trigger"
      const l = new Float32Array(32)
      const r = new Float32Array(32)
      const dev = createPluginDevice(
        action.format === "vst3" ? vst3CrashEntry() : entryFor("crash", "clap:soundloop.crash"),
        kind === "crash" ? { "1": 1 } : { "2": 1 },
        48000,
        {
          deviceId,
          hostPath: HOST_PATH,
          trustedRoots: [BUILD_DIR],
          timeoutMs: kind === "crash" ? 2500 : 150,
          startupTimeoutMs: 10000,
        },
      )
      try {
        dev.process(l, r, {})
      } catch (e) {
        const info = errorInfo(e)
        code = info.code ?? "NO_CODE"
        message = info.message
      } finally {
        dev.dispose()
      }
      const healthy = processGain(a.effect)
      return {
        op: action.op, ok: false, code, message,
        healthyPeak: healthy.peak, healthyGain: healthy.gain,
      }
    } catch (e) {
      return { op: action.op, ok: false, ...errorInfo(e) }
    }
  },
  observe(a) {
    return { disposed: a.effect.disposed, gain: Number(a.effect.params["1"] ?? 0) }
  },
  close(a) {
    try { a.effect.dispose() } catch { /* already disposed */ }
  },
})

export default test<Act, undefined, { app: typeof app }>({
  id: "plugin-lifecycle-isolation",
  description: "Real CLAP device process/param/state/dispose lifecycle and opt-in crash/timeout isolation for CLAP and VST3",
  maxSteps: FAULTS_ON ? 5 : 4,
  hosts: { app },
  choices(w): Choice<Act>[] {
    if (FAULTS_ON) {
      if (w.step === 1) return [choice<Act>({ op: "fault", kind: "crash", format: "clap" })]
      if (w.step === 2) return [choice<Act>({ op: "fault", kind: "timeout", format: "clap" })]
      if (w.step === 3 && BUILT.vst3) return [choice<Act>({ op: "fault", kind: "crash", format: "vst3" })]
      if (w.step === 4 && BUILT.vst3) return [choice<Act>({ op: "fault", kind: "timeout", format: "vst3" })]
      if (w.step === (BUILT.vst3 ? 5 : 3)) return [choice<Act>({ op: "process" })]
      return []
    }
    return [
      choice<Act>({ op: "process" }, 3),
      choice<Act>({ op: "param", target: "known", gain: -12 }, 2),
      choice<Act>({ op: "param", target: "known", gain: 0 }, 2),
      choice<Act>({ op: "param", target: "unknown", gain: 0 }, 2),
      choice<Act>({ op: "state" }, 2),
      choice<Act>({ op: "cycle" }, 2),
    ]
  },
  act(w, action) {
    w.hosts.app.send(action)
  },
  reply(w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    if (a.op === "process") {
      assert(r.ok, "process-ok", `process failed: ${r.code} ${r.message}`)
      const expected = 0.25 * 10 ** ((r.gain ?? 0) / 20)
      assert(r.peak !== undefined && Math.abs(r.peak - expected) < 1e-4, "process-gain-accurate",
        `peak=${r.peak} expected=${expected} gain=${r.gain}`)
      return
    }
    if (a.op === "param") {
      if (a.target === "unknown") {
        assert(!r.ok && r.code === "NOT_FOUND", "unknown-param-rejected",
          `unknown param: ok=${r.ok} code=${r.code} msg=${r.message}`)
        return
      }
      assert(r.ok, "known-param-ok", `setParam failed: ${r.code} ${r.message}`)
      assert(r.gain === a.gain, "known-param-value", `gain=${r.gain} expected=${a.gain}`)
      const expected = 0.25 * 10 ** (a.gain / 20)
      assert(r.peak !== undefined && Math.abs(r.peak - expected) < 1e-4, "param-affects-audio",
        `peak=${r.peak} expected=${expected}`)
      return
    }
    if (a.op === "state") {
      assert(r.ok, "state-ok", `state roundtrip failed: ${r.code} ${r.message}`)
      assert((r.savedLen ?? 0) > 0, "state-nonempty", `savedLen=${r.savedLen}`)
      assert(r.resumedGain === -6, "state-restores-param", `resumedGain=${r.resumedGain}`)
      assert(r.stateStable === true, "state-roundtrip-stable", "saved state changed after loadState")
      return
    }
    if (a.op === "cycle") {
      assert(r.ok, "cycle-ok", `cycle failed: ${r.code} ${r.message}`)
      assert(r.oldDisposedError === "PLUGIN_CRASHED", "disposed-device-rejects",
        `old disposed call code=${r.oldDisposedError}`)
      const expected = 0.25 * 10 ** ((r.gain ?? 0) / 20)
      assert(r.peak !== undefined && Math.abs(r.peak - expected) < 1e-4, "reopened-device-works",
        `peak=${r.peak} expected=${expected}`)
      return
    }
    // fault
    const expectedCode = a.kind === "crash" ? "PLUGIN_CRASHED" : "PLUGIN_TIMEOUT"
    assert(r.code === expectedCode, `fault-${a.kind}-code`,
      `expected ${expectedCode}, got ${r.code}: ${r.message}`)
    const faultDevice = a.format === "vst3" ? `fault-vst3-${a.kind}` : `fault-${a.kind}`
    assert(r.message?.includes(faultDevice) === true, `fault-${a.kind}-names-device`,
      `fault message lacks device id: ${r.message}`)
    assert(/phase=/.test(r.message ?? ""), `fault-${a.kind}-evidence`, `fault message lacks observed evidence: ${r.message}`)
    const expectedPeak = 0.25 * 10 ** ((r.healthyGain ?? 0) / 20)
    assert(r.healthyPeak !== undefined && Math.abs(r.healthyPeak - expectedPeak) < 1e-4,
      `fault-${a.kind}-isolated`, `healthy plugin affected: peak=${r.healthyPeak} expected=${expectedPeak}`)
    const s = w.snapshots.app
    assert(s.disposed === false, "healthy-still-open", "healthy device marked disposed after isolated fault")
  },
})
