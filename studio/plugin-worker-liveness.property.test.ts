// studio/plugin-worker-liveness.property.test.ts — regression for PR #1 L1: the
// main thread parks in Atomics.wait while a plugin call is in flight, so Worker
// "exit"/"error" events can never reach it; a dead worker *thread* used to be
// noticed only at the request deadline (timeout + 2 s; 32 s for init/activate).
// These tests kill, wedge and starve the worker thread (not just the plugin child)
// through plugins/test-workers/fault-worker.ts and assert the call fails fast with
// the right code, the child is reaped, nothing hangs, and healthy-but-slow workers
// are not misdiagnosed. The first group needs no native build.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Worker } from "node:worker_threads"
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { PluginError, PluginWorker } from "./plugins/client.ts"
import { buildPlugins, hasPluginCompiler, type BuildResult } from "./plugins/build.ts"
import { C_CHILD_PID, C_HEARTBEAT, C_WORKER_STATE, WS_EXITED, WS_READY } from "./plugins/protocol.ts"

const SR = 48000
const FAULT_WORKER = fileURLToPath(new URL("./plugins/test-workers/fault-worker.ts", import.meta.url))
const FAULT_ARM_WORD = 23 // keep in sync with fault-worker.ts (which must not be imported here)
const NO_HOST = "/nonexistent-soundloop-host"
const ntest = hasPluginCompiler() ? exampleTest : exampleTest.skip

let dir = ""
let built: BuildResult | undefined
function build(): BuildResult {
  if (!built) {
    dir = mkdtempSync(join(tmpdir(), "soundloop-liveness-"))
    built = buildPlugins({ cacheDir: join(dir, "build") })
  }
  return built
}
afterAll(() => { if (dir) try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (pred()) return true; await sleep(20) }
  return pred()
}
/** Gone or an unreaped zombie (a SIGKILLed child of a dead worker thread may stay a zombie). */
function gone(pid: number): boolean {
  try { process.kill(pid, 0) } catch { return true }
  if (process.platform === "darwin") {
    // macOS has no /proc. A zombie still answers kill(pid, 0).
    const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="])
    return ps.exitCode === 0 && /^[ZX]/.test(ps.stdout.toString().trim())
  }
  try { return /^\d+ \(.*\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8")) } catch { return false }
}
/** Run `fn` with the fault mode visible to workers created inside it. */
async function withFault<T>(mode: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.SOUNDLOOP_TEST_WORKER_FAULT
  process.env.SOUNDLOOP_TEST_WORKER_FAULT = mode
  try { return await fn() } finally {
    if (prev === undefined) delete process.env.SOUNDLOOP_TEST_WORKER_FAULT
    else process.env.SOUNDLOOP_TEST_WORKER_FAULT = prev
  }
}
/** The call must throw a PluginError; returns it with how long the (blocking) call took. */
function thrown(fn: () => unknown): { err: PluginError; ms: number } {
  const t0 = performance.now()
  try { fn() } catch (e) { return { err: e as PluginError, ms: performance.now() - t0 } }
  throw new Error("expected the call to throw a PluginError, but it returned")
}
const block = () => ({ l: new Float32Array(64), r: new Float32Array(64) })

describe("worker-thread death is detected while the main thread is parked in Atomics.wait (no native build)", () => {
  exampleTest("a worker entry that never loads fails at the boot deadline, not after the 30 s startup budget", () => {
    const w = new PluginWorker({
      workerFile: join(tmpdir(), "soundloop-no-such-worker.ts"), hostPath: NO_HOST,
      workerBootMs: 300, startupTimeoutMs: 30000, deviceId: "dev-missing", pluginId: "p",
    })
    try {
      const { err, ms } = thrown(() => w.open(FAULT_WORKER, "x"))
      expect(err.code).toBe("PLUGIN_CRASHED")
      expect(err.message).toContain("did not start within 300ms")
      expect(err.message).toContain("dev-missing")
      expect(ms).toBeGreaterThanOrEqual(250)
      expect(ms).toBeLessThan(3000) // before the fix: ~32 s, then PLUGIN_TIMEOUT
      // the worker is retired: later calls refuse at once instead of waiting again
      const again = thrown(() => w.params())
      expect(again.err.code).toBe("PLUGIN_CRASHED")
      expect(again.err.message).toContain("unavailable")
      expect(again.ms).toBeLessThan(100)
    } finally {
      const t0 = performance.now()
      w.dispose() // no 1.5 s quit handshake against a thread that never started
      expect(performance.now() - t0).toBeLessThan(500)
    }
  }, 20000)

  exampleTest("boot deadline is measured from construction: a slow start inside the window is tolerated, one outside it is not", async () => {
    await withFault("slow-boot", () => {
      // inside: the worker starts after ~800 ms and answers (with its own spawn failure, since there is no host)
      const ok = new PluginWorker({ workerFile: FAULT_WORKER, hostPath: NO_HOST, workerBootMs: 10000, startupTimeoutMs: 30000 })
      try {
        const { err, ms } = thrown(() => ok.open(FAULT_WORKER, "x"))
        expect(err.message).toContain("failed to spawn host") // came from the worker, so it booted
        expect(err.message).not.toContain("did not start")
        expect(ms).toBeGreaterThanOrEqual(600)
      } finally { ok.dispose() }
      // outside: the same worker with a 200 ms window is declared dead at 200 ms
      const late = new PluginWorker({ workerFile: FAULT_WORKER, hostPath: NO_HOST, workerBootMs: 200, startupTimeoutMs: 30000 })
      try {
        const { err, ms } = thrown(() => late.open(FAULT_WORKER, "x"))
        expect(err.code).toBe("PLUGIN_CRASHED")
        expect(err.message).toContain("did not start within 200ms")
        expect(ms).toBeLessThan(2500)
      } finally { late.dispose() }
    })
  }, 30000)

  for (const mode of ["wedge", "silent-exit"] as const) {
    exampleTest(`a worker that goes silent (${mode}) is declared unresponsive by the heartbeat, not at the 32 s deadline`, async () => {
      await withFault(mode, () => {
        // wedge: event loop blocked. silent-exit: thread ends without any announcement,
        // and its "exit" event cannot be delivered while this thread is blocked.
        const w = new PluginWorker({ workerFile: FAULT_WORKER, hostPath: NO_HOST, workerStallMs: 400, startupTimeoutMs: 30000, deviceId: "dev-silent" })
        try {
          const { err, ms } = thrown(() => w.open(FAULT_WORKER, "x"))
          expect(err.code).toBe("PLUGIN_TIMEOUT")
          expect(err.message).toContain("unresponsive")
          expect(err.message).toContain("dev-silent")
          expect(ms).toBeGreaterThanOrEqual(350)
          expect(ms).toBeLessThan(3000)
          const again = thrown(() => w.params())
          expect(again.err.message).toContain("unavailable")
          expect(again.ms).toBeLessThan(100)
        } finally {
          const t0 = performance.now()
          w.dispose()
          expect(performance.now() - t0).toBeLessThan(500)
        }
      })
    }, 20000)
  }

  exampleTest("a worker whose exit event was already delivered is refused before anything is sent", async () => {
    const w = new PluginWorker({ hostPath: NO_HOST, startupTimeoutMs: 30000 })
    try {
      expect(await waitFor(() => Atomics.load(w.bridge.ctrl, C_WORKER_STATE) === WS_READY, 5000)).toBe(true)
      await (w as unknown as { worker: Worker }).worker.terminate() // delivers 'exit' on this (now idle) loop
      const { err, ms } = thrown(() => w.params())
      expect(err.code).toBe("PLUGIN_CRASHED")
      expect(err.message).toContain("worker exited")
      expect(ms).toBeLessThan(100)
    } finally { w.dispose() }
  })
})

describe("worker-thread faults while a real plugin request is in flight", () => {
  /** Open the crash test plugin with its hang param set, so the next process() never answers by itself. */
  function openHanging(w: PluginWorker, b: BuildResult): number {
    w.open(b.plugins.crash, "soundloop.crash")
    w.activate(SR, 256)
    w.setParam(2, 1) // param 2 = hang
    const pid = Atomics.load(w.bridge.ctrl, C_CHILD_PID)
    expect(pid).toBeGreaterThan(0)
    return pid
  }

  ntest("an uncaught exception in the worker thread fails the in-flight call in milliseconds and reaps the child", async () => {
    const b = build()
    await withFault("uncaught", async () => {
      // 20 s budget: before the fix the call sat in Atomics.wait for timeout + 2 s = 22 s and then misreported PLUGIN_TIMEOUT
      const w = new PluginWorker({ hostPath: b.host, workerFile: FAULT_WORKER, timeoutMs: 20000, startupTimeoutMs: 20000, deviceId: "fault-dev", pluginId: "soundloop.crash" })
      try {
        const pid = openHanging(w, b)
        Atomics.store(w.bridge.ctrl, FAULT_ARM_WORD, 1)
        const { l, r } = block()
        const { err, ms } = thrown(() => w.process(l, r, 64, [], []))
        expect(err.code).toBe("PLUGIN_CRASHED")
        expect(ms).toBeLessThan(3000)
        expect(err.message).toContain("fault-dev")
        // Under `bun test` the thread dies without running its uncaughtException handler, so only the
        // generic exit announcement is guaranteed here; the recorded reason is covered by the probe test below.
        expect(err.message).toContain("plugin worker thread exited")
        expect(err.message).not.toContain("/private/dir")
        expect(Atomics.load(w.bridge.ctrl, C_WORKER_STATE)).toBe(WS_EXITED)
        expect(Atomics.load(w.bridge.ctrl, C_CHILD_PID)).toBe(0) // killed once; pid word cleared, never signalled twice
        expect(await waitFor(() => gone(pid), 3000)).toBe(true)
        // retired: no further request is sent to the dead thread, and dispose has nothing to wait for
        const again = thrown(() => w.process(l, r, 64, [], []))
        expect(again.err.code).toBe("PLUGIN_CRASHED")
        expect(again.err.message).toContain("unavailable")
        expect(again.ms).toBeLessThan(100)
      } finally {
        const t0 = performance.now()
        w.dispose()
        expect(performance.now() - t0).toBeLessThan(500)
      }
    })
  }, 30000)

  ntest("in a plain Bun process the uncaughtException handler records a path-redacted reason in the failed request", () => {
    const b = build()
    const probe = fileURLToPath(new URL("./plugins/test-workers/probe-uncaught.ts", import.meta.url))
    const run = Bun.spawnSync([process.execPath, probe, b.host, b.plugins.crash], { stdout: "pipe", stderr: "pipe", timeout: 60000 })
    const line = new TextDecoder().decode(run.stdout).trim().split("\n").pop() ?? ""
    expect(line, `probe failed: ${new TextDecoder().decode(run.stderr)}`).toStartWith("{")
    const out = JSON.parse(line) as { threw: boolean; code?: string; message?: string; ms?: number; state?: number }
    expect(out.threw).toBe(true)
    expect(out.code).toBe("PLUGIN_CRASHED")
    expect(out.ms!).toBeLessThan(3000)
    expect(out.state).toBe(WS_EXITED)
    expect(out.message).toContain("uncaught exception: injected fault reading <path>") // reason carried, path redacted
    expect(out.message).toContain("exitCode=1")
    expect(out.message).not.toContain("/private/dir")
  }, 90000)

  ntest("process.exit in the worker thread reports its exit code and reaps the child", async () => {
    const b = build()
    await withFault("exit", async () => {
      const w = new PluginWorker({ hostPath: b.host, workerFile: FAULT_WORKER, timeoutMs: 20000, startupTimeoutMs: 20000 })
      try {
        const pid = openHanging(w, b)
        Atomics.store(w.bridge.ctrl, FAULT_ARM_WORD, 1)
        const { l, r } = block()
        const { err, ms } = thrown(() => w.process(l, r, 64, [], []))
        expect(err.code).toBe("PLUGIN_CRASHED")
        expect(ms).toBeLessThan(3000)
        expect(err.message).toContain("worker thread ended (exit code 7)")
        expect(err.message).toContain("exitCode=7")
        expect(await waitFor(() => gone(pid), 3000)).toBe(true)
      } finally { w.dispose() }
    })
  }, 30000)

  ntest("a slow but live worker is not mistaken for a dead one: a hung plugin is still the worker's own PLUGIN_TIMEOUT", () => {
    const b = build()
    // stall limit (900 ms) is far below the 2 s request budget: only the worker's heartbeat keeps this call alive
    const w = new PluginWorker({ hostPath: b.host, timeoutMs: 2000, startupTimeoutMs: 20000, workerStallMs: 900 })
    try {
      const pid = openHanging(w, b)
      const beat0 = Atomics.load(w.bridge.ctrl, C_HEARTBEAT)
      const { l, r } = block()
      const { err, ms } = thrown(() => w.process(l, r, 64, [], []))
      expect(err.code).toBe("PLUGIN_TIMEOUT")
      expect(err.message).toContain("did not respond within") // the worker's verdict ...
      expect(err.message).not.toContain("unresponsive") // ... not the main thread's stall verdict
      expect(ms).toBeGreaterThanOrEqual(1800)
      expect(ms).toBeLessThan(3900)
      expect(Atomics.load(w.bridge.ctrl, C_HEARTBEAT) - beat0).toBeGreaterThan(5) // ticked through the whole wait
      expect(gone(pid) || Atomics.load(w.bridge.ctrl, C_CHILD_PID) === 0).toBe(true)
    } finally { w.dispose() }
  }, 30000)

  ntest("a plugin child crash is still reported by the worker as PLUGIN_CRASHED, and a healthy sibling is unaffected", () => {
    const b = build()
    const crash = new PluginWorker({ hostPath: b.host, timeoutMs: 5000, startupTimeoutMs: 20000, deviceId: "crasher" })
    const healthy = new PluginWorker({ hostPath: b.host, timeoutMs: 5000, startupTimeoutMs: 20000, deviceId: "healthy" })
    try {
      healthy.open(b.plugins.testgain, "soundloop.testgain")
      healthy.activate(SR, 256)
      crash.open(b.plugins.crash, "soundloop.crash")
      crash.activate(SR, 256)
      crash.setParam(1, 1) // param 1 = SIGSEGV in process()
      const { l, r } = block()
      const { err, ms } = thrown(() => crash.process(l, r, 64, [], []))
      expect(err.code).toBe("PLUGIN_CRASHED")
      expect(err.message).toContain("crasher")
      expect(ms).toBeLessThan(5000)
      const hl = new Float32Array(64).fill(0.25), hr = new Float32Array(64).fill(0.25)
      healthy.process(hl, hr, 64, [], [])
      expect(Number.isFinite(hl[63]!)).toBe(true)
    } finally { crash.dispose(); healthy.dispose() }
  }, 30000)

  ntest("normal operation keeps the worker READY with a live heartbeat and disposes promptly", () => {
    const b = build()
    const w = new PluginWorker({ hostPath: b.host, timeoutMs: 2000, startupTimeoutMs: 20000 })
    try {
      w.open(b.plugins.testgain, "soundloop.testgain")
      w.activate(SR, 256)
      const beat = Atomics.load(w.bridge.ctrl, C_HEARTBEAT)
      const l = new Float32Array(64).fill(0.25), r = new Float32Array(64).fill(0.25)
      for (let i = 0; i < 50; i++) w.process(l, r, 64, [], [])
      expect(Atomics.load(w.bridge.ctrl, C_WORKER_STATE)).toBe(WS_READY)
      expect(Atomics.load(w.bridge.ctrl, C_HEARTBEAT)).toBeGreaterThan(beat) // every request marks progress
    } finally {
      const t0 = performance.now()
      w.dispose()
      expect(performance.now() - t0).toBeLessThan(1500)
    }
  }, 30000)
})
