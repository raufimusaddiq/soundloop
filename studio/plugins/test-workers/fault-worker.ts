// studio/plugins/test-workers/fault-worker.ts — TEST-ONLY worker entry, passed
// through `PluginWorkerOptions.workerFile` by plugin-worker-liveness.property.test.ts.
// Never bundled (build:cli compiles only plugins/worker.ts). It injects faults into
// the *worker thread* (not the plugin child) so the main thread's failure detection
// can be exercised: mode comes from SOUNDLOOP_TEST_WORKER_FAULT.
//
//   uncaught     real worker; when armed, throws from a timer  -> real uncaughtException path
//   exit         real worker; when armed, process.exit(7)      -> real "exit" announcement path
//   slow-boot    real worker, but starts serving only after 800 ms
//   wedge        reports ready, then blocks its event loop (no heartbeat, never answers)
//   silent-exit  reports ready, then the module simply ends (thread exits, announces nothing)
//
// "Armed" = the test stores 1 in shared control word FAULT_ARM_WORD just before issuing
// a request; the 5 ms poll below only runs while the worker's event loop is turning,
// i.e. while a request is in flight, so the fault lands mid-request.
import { workerData } from "node:worker_threads"
import { C_HEARTBEAT, C_WORKER_STATE, CTRL_WORDS, WS_READY } from "../protocol.ts"

const FAULT_ARM_WORD = 23 // unused control word (CTRL_WORDS = 24)
const mode = process.env.SOUNDLOOP_TEST_WORKER_FAULT ?? ""
const ctrl = new Int32Array((workerData as { sab: SharedArrayBuffer }).sab, 0, CTRL_WORDS)
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
const reportReady = (): void => { Atomics.add(ctrl, C_HEARTBEAT, 1); Atomics.store(ctrl, C_WORKER_STATE, WS_READY) }

if (mode === "wedge") {
  reportReady()
  sleepSync(4000) // bounded so a failed test cannot leak a blocked thread past the run
} else if (mode === "silent-exit") {
  reportReady()
} else {
  if (mode === "slow-boot") sleepSync(800)
  if (mode === "uncaught" || mode === "exit") {
    setInterval(() => {
      if (Atomics.load(ctrl, FAULT_ARM_WORD) !== 1) return
      Atomics.store(ctrl, FAULT_ARM_WORD, 2)
      if (mode === "exit") process.exit(7)
      throw new Error("injected fault reading /private/dir/secret.txt")
    }, 5)
  }
  // Deliberately not awaited: an exception thrown while this module is still
  // "evaluating" (pending top-level await) bypasses process 'uncaughtException',
  // which is exactly the real-worker path under test.
  void import("../worker.ts")
}
// No exports on purpose: importing this module outside a worker would start the
// real worker loop on the main thread. The test hard-codes FAULT_ARM_WORD instead.
