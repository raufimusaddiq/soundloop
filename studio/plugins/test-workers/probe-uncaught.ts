// studio/plugins/test-workers/probe-uncaught.ts — TEST-ONLY driver, run with plain
// `bun` (not under `bun test`) by plugin-worker-liveness.property.test.ts.
// Under `bun test`, an uncaught exception in a worker thread bypasses the worker's
// process.on("uncaughtException") handler (the thread just dies), so the handler that
// records the failure reason can only be exercised in a normal Bun process.
// usage: bun probe-uncaught.ts <clap-host> <crash.clap>; prints one JSON line.
import { fileURLToPath } from "node:url"
import { PluginWorker } from "../client.ts"
import { C_CHILD_PID, C_WORKER_STATE } from "../protocol.ts"

const [hostPath, pluginPath] = process.argv.slice(2)
if (!hostPath || !pluginPath) throw new Error("usage: probe-uncaught.ts <clap-host> <crash.clap>")
process.env.SOUNDLOOP_TEST_WORKER_FAULT = "uncaught"
const w = new PluginWorker({
  hostPath, timeoutMs: 20000, startupTimeoutMs: 20000, deviceId: "probe-dev", pluginId: "soundloop.crash",
  workerFile: fileURLToPath(new URL("./fault-worker.ts", import.meta.url)),
})
let out: Record<string, unknown>
try {
  w.open(pluginPath, "soundloop.crash")
  w.activate(48000, 256)
  w.setParam(2, 1) // hang: the process request cannot finish on its own
  const pid = Atomics.load(w.bridge.ctrl, C_CHILD_PID)
  Atomics.store(w.bridge.ctrl, 23, 1) // arm the fault (FAULT_ARM_WORD in fault-worker.ts)
  const t0 = performance.now()
  try {
    w.process(new Float32Array(64), new Float32Array(64), 64, [], [])
    out = { threw: false }
  } catch (e) {
    const err = e as { code?: string; message?: string }
    out = { threw: true, code: err.code, message: err.message, ms: performance.now() - t0, pid, state: Atomics.load(w.bridge.ctrl, C_WORKER_STATE) }
  }
} finally { w.dispose() }
console.log(JSON.stringify(out))
process.exit(0)
