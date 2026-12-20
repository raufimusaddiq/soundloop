// studio/plugins/worker.ts — worker thread owning one clap-host child process.
// Serves synchronous requests from the main thread through a SharedArrayBuffer
// bridge (Atomics.wait/notify), so Device.process can stay synchronous.
//
// The main thread is parked in Atomics.wait while a request is in flight, so
// Worker events ("exit", "error") cannot reach it. This thread therefore
// reports its own lifecycle in shared memory (C_WORKER_STATE / C_HEARTBEAT /
// C_EXIT_CODE) and wakes the main thread when it dies; see announceExit().
import { workerData } from "node:worker_threads"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { assertTrustedBinary } from "./scan.ts"
import {
  C_REQ_LEN, C_RESP_LEN, C_STATUS, C_SENT_AT, C_CHILD_PID, C_PHASE, C_PHASE_AT, C_PHASE_AT_BASE, C_SHM_ACTIVE,
  C_WORKER_STATE, C_HEARTBEAT, C_EXIT_CODE, WS_READY, WS_EXITED, WORKER_HEARTBEAT_MS,
  CTRL_WORDS, DEFAULT_STARTUP_TIMEOUT_MS,
  MAX_BLOCK_FRAMES, MAX_OUT_BUSES, PAIR_BYTES, RESP_MAX, REQ_MAX,
  OFFSET_REQ, OFFSET_RESP, OFFSET_AUDIO,
  SHM_BYTES, SHM_HEADER_BYTES, SHM_MAGIC, SHM_PAIR_BYTES, SHM_VERSION,
} from "./protocol.ts"

interface WorkerData {
  sab: SharedArrayBuffer
  hostPath: string
  timeoutMs: number
  startupTimeoutMs?: number
  trustedRoots?: string[]
  stateDir?: string
  /** Opt-in shared-memory audio transport (default off; pipe fallback always). */
  useShm?: boolean
}

const wd = workerData as WorkerData
const sab = wd.sab
const ctrl = new Int32Array(sab, 0, CTRL_WORDS)
const req = new Uint8Array(sab, OFFSET_REQ, REQ_MAX)
const resp = new Uint8Array(sab, OFFSET_RESP, RESP_MAX)
// Layout matches Bridge.pairs: stereo pair b = channels 2b (L) and 2b+1 (R).
const audioBytes = (b: number, ch: 0 | 1): Uint8Array => new Uint8Array(sab, OFFSET_AUDIO + (2 * b + ch) * PAIR_BYTES, PAIR_BYTES)

const dec = new TextDecoder()
const enc = new TextEncoder()

// Async line reader over Bun's ReadableStream pipe. A background pump keeps
// reading independent of the worker's outer Atomics.wait idle loop.
class LineReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private chunks: Uint8Array[] = []
  private len = 0
  private ended = false
  private waiters: (() => void)[] = []
  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader()
    void this.pump()
  }
  private end(): void {
    if (this.ended) return
    this.ended = true
    const wake = this.waiters.splice(0)
    for (const w of wake) w()
  }
  private async pump(): Promise<void> {
    try {
      for (;;) {
        const r = await this.reader.read()
        if (r.done || !r.value) break
        if (r.value.length === 0) continue
        this.chunks.push(r.value)
        this.len += r.value.length
        const wake = this.waiters.splice(0)
        for (const w of wake) w()
      }
    } catch { /* treated as EOF */ }
    this.end()
  }
  private async waitMore(): Promise<void> {
    if (this.ended) throw new Error("EOF")
    await new Promise<void>((resolve) => this.waiters.push(resolve))
  }
  private take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let off = 0
    while (off < n) {
      const c = this.chunks[0]
      const need = n - off
      if (c.length <= need) {
        out.set(c, off)
        off += c.length
        this.chunks.shift()
      } else {
        out.set(c.subarray(0, need), off)
        this.chunks[0] = c.subarray(need)
        off += need
      }
    }
    this.len -= n
    return out
  }
  private indexOfNewline(): number {
    let base = 0
    for (const c of this.chunks) {
      const i = c.indexOf(10)
      if (i >= 0) return base + i
      base += c.length
    }
    return -1
  }
  async readLine(limit = RESP_MAX): Promise<string> {
    for (;;) {
      const idx = this.indexOfNewline()
      if (idx >= 0) {
        if (idx > limit) throw new Error("line too long")
        const line = this.take(idx)
        this.take(1) // newline
        return dec.decode(line).replace(/\r$/, "")
      }
      if (this.len > limit) throw new Error("line too long")
      await this.waitMore()
    }
  }
  async readExact(n: number): Promise<Uint8Array> {
    while (this.len < n) await this.waitMore()
    return this.take(n)
  }
  async readU32(): Promise<number> {
    const b = await this.readExact(4)
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true)
  }
}

type HostChild = Bun.Subprocess<"pipe", "pipe", "pipe">

let child: HostChild | null = null
let reader: LineReader | null = null
let stderrTail = ""
let dead: { code: string; message: string } | null = null
let childExited = false
let childExitInfo = ""
// One child-exit subscription per spawned child. Per-request waiters are
// registered in this set and removed when the request finishes, so long
// renders never accumulate handlers on the child exit promise.
let childExitError: Error | null = null
const exitWaiters = new Set<(err: Error) => void>()
let childExitDone: Promise<void> = Promise.resolve()
let resolveChildExit: (() => void) | null = null
let lastChildPid = 0

// ---- shared-memory audio transport (opt-in per host instance) --------------
// Bun.mmap is unavailable on Windows ("mmapFile is not supported on
// Windows"), so map via kernel32 CreateFileMapping/MapViewOfFile through
// bun:ffi (POSIX: libc mmap). Any failure leaves shm === null and every
// block rides the pipe exactly as before.
interface ShmHandle {
  view: Uint8Array
  path: string
  close: () => void
}
let shm: ShmHandle | null = null
let shmFailed = false
const kern32: any = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi")
    return dlopen("kernel32", {
      CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
      CreateFileMappingW: { args: ["ptr", "ptr", "u32", "u32", "u32", "ptr"], returns: "ptr" },
      MapViewOfFile: { args: ["ptr", "u32", "u32", "u32", "u64"], returns: "ptr" },
      UnmapViewOfFile: { args: ["ptr"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
    })
  } catch { return null }
})()

function widePath(s: string): Uint8Array {
  const b = new Uint16Array(s.length + 1)
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i)
  return new Uint8Array(b.buffer)
}

function openShm(path: string): ShmHandle | null {
  if (process.platform === "win32") {
    if (!kern32) return null
    const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000
    // B5: spawnHost maps before stateDir exists (created lazily on first
    // saveState); CreateFileW then fails ERROR_PATH_NOT_FOUND. Ensure it.
    try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }) } catch { return null }
    const fh = kern32.symbols.CreateFileW(widePath(path), GENERIC_READ | GENERIC_WRITE, 7, null, 2, 0x80, null)
    // B5: bun:ffi returns handles as BigInt; INVALID_HANDLE_VALUE is -1u64.
    // The old `fh === -1 || fh === 0xffffffff` checks never matched, so a
    // failed CreateFileW fell through to an anonymous mapping that the host
    // could not attach — silent pipe fallback on every run.
    if (fh == null || BigInt(fh) === 0xffffffffffffffffn || BigInt(fh) === 0n) return null
    const map = kern32.symbols.CreateFileMappingW(fh, null, 0x04, 0, SHM_BYTES, null)
    if (!map || BigInt(map) === 0n) { try { kern32.symbols.CloseHandle(fh) } catch {} return null }
    // FILE_MAP_READ | FILE_MAP_WRITE = 0x0006 (0xF001E was FILE_MAP_ALL_ACCESS-ish garbage).
    const view = kern32.symbols.MapViewOfFile(map, 0x0006, 0, 0, BigInt(SHM_BYTES))
    if (!view || BigInt(view) === 0n) {
      try { kern32.symbols.CloseHandle(map); kern32.symbols.CloseHandle(fh) } catch {}
      return null
    }
    let ab: ArrayBuffer
    try {
      // bun:ffi toArrayBuffer accepts the native pointer number.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { toArrayBuffer } = require("bun:ffi") as typeof import("bun:ffi")
      ab = toArrayBuffer(view as never, 0, SHM_BYTES)
    } catch {
      // B5: close view/map/fh so a failed header write never leaks handles.
      try { kern32.symbols.UnmapViewOfFile(view) } catch {}
      try { kern32.symbols.CloseHandle(map) } catch {}
      try { kern32.symbols.CloseHandle(fh) } catch {}
      return null
    }
    const u = new Uint8Array(ab)
    const dv = new DataView(ab)
    dv.setUint32(0, SHM_MAGIC, true)
    dv.setUint32(4, SHM_VERSION, true)
    dv.setUint32(8, MAX_BLOCK_FRAMES, true)
    dv.setUint32(12, 10, true)
    return {
      view: u, path,
      close: () => {
        try { kern32.symbols.UnmapViewOfFile(view) } catch {}
        try { kern32.symbols.CloseHandle(map) } catch {}
        try { kern32.symbols.CloseHandle(fh) } catch {}
        try { rmSync(path, { force: true }) } catch {}
      },
    }
  }
  // POSIX: libc mmap over a temp file. B7: libc.so.6 does not exist on macOS
  // (libSystem.B.dylib) and O_CREAT differs (Linux 0x40, macOS 0x0200).
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dlopen, toArrayBuffer } = require("bun:ffi") as typeof import("bun:ffi")
    const libcPath = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6"
    const O_CREAT = process.platform === "darwin" ? 0x0200 : 0x40
    const libc = dlopen(libcPath, {
      open: { args: ["ptr", "i32", "i32"], returns: "i32" },
      ftruncate: { args: ["i32", "i64"], returns: "i32" },
      mmap: { args: ["ptr", "u64", "i32", "i32", "i32", "i64"], returns: "ptr" },
      munmap: { args: ["ptr", "u64"], returns: "i32" },
      close: { args: ["i32"], returns: "i32" },
    } as never)
    try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }) } catch { return null }
    const enc2 = new TextEncoder()
    const fd = (libc.symbols as any).open(enc2.encode(path + "\0"), 0x2 | O_CREAT, 0o600)
    if (fd < 0) return null
    if ((libc.symbols as any).ftruncate(fd, BigInt(SHM_BYTES)) !== 0) { (libc.symbols as any).close(fd); return null }
    const view = (libc.symbols as any).mmap(null, BigInt(SHM_BYTES), 3, 1, fd, 0n)
    // B7: MAP_FAILED is (void*)-1; bun:ffi returns it as BigInt 0xffff...ff.
    if (!view || BigInt(view) === 0xffffffffffffffffn || BigInt(view) === 0n) { (libc.symbols as any).close(fd); return null }
    const ab = toArrayBuffer(view as never, 0, SHM_BYTES)
    const dv = new DataView(ab)
    dv.setUint32(0, SHM_MAGIC, true); dv.setUint32(4, SHM_VERSION, true)
    dv.setUint32(8, MAX_BLOCK_FRAMES, true); dv.setUint32(12, 10, true)
    return {
      view: new Uint8Array(ab), path,
      close: () => {
        try { (libc.symbols as any).munmap(view, BigInt(SHM_BYTES)) } catch {}
        try { (libc.symbols as any).close(fd) } catch {}
        try { rmSync(path, { force: true }) } catch {}
      },
    }
  } catch { return null }
}

function closeShm(): void {
  Atomics.store(ctrl, C_SHM_ACTIVE, 0)
  if (shm) { try { shm.close() } catch {} shm = null }
}

function shmPair(pair: number, ch: 0 | 1): Uint8Array {
  const off = SHM_HEADER_BYTES + (pair * 2 + ch) * SHM_PAIR_BYTES
  return shm!.view.subarray(off, off + SHM_PAIR_BYTES)
}

function heartbeat(): void { Atomics.add(ctrl, C_HEARTBEAT, 1) }
// Progress marker for the main thread's stall detector: every phase change counts.
function setPhase(n: number): void { Atomics.store(ctrl, C_PHASE, n); Atomics.store(ctrl, C_PHASE_AT, Date.now() | 0); Atomics.store(ctrl, C_PHASE_AT_BASE + (n & 7), Date.now() | 0); heartbeat() }
function setChildPid(pid: number): void { lastChildPid = pid; Atomics.store(ctrl, C_CHILD_PID, pid) }

/** Observed child process evidence for crash/timeout diagnostics. */
function childEvidence(): string {
  if (childExited || child?.exitCode != null || child?.signalCode != null) {
    const code = child?.exitCode != null ? String(child.exitCode) : "null"
    const sig = child?.signalCode ? String(child.signalCode) : ""
    return childExitInfo || `child exited code=${code}${sig ? ` signal=${sig}` : ""}`
  }
  if (child?.pid) return `child still alive (pid ${child.pid})`
  return lastChildPid ? `child pid=${lastChildPid} not observed running` : "child not started"
}

let stderrDone: Promise<void> = Promise.resolve()

function pumpStderr(c: HostChild): void {
  stderrDone = (async () => {
    try {
      const r = c.stderr.getReader()
      const d = new TextDecoder()
      for (;;) {
        const part = await r.read()
        if (part.done || !part.value) break
        stderrTail = (stderrTail + d.decode(part.value, { stream: true })).slice(-2048)
      }
    } catch { /* ignore stderr read errors */ }
  })()
}

function handleChildExit(c: HostChild, code: number | null, signal: string | number | null): void {
  childExited = true
  const sig = signal === null || signal === undefined ? "" : String(signal)
  childExitInfo = `host exited code=${sig ? "null" : code ?? "null"}${sig ? ` signal=${sig}` : ""}`
  if (lastChildPid === c.pid) Atomics.store(ctrl, C_CHILD_PID, 0)
  const err = new Error(`HOST_EXIT:${sig ? "null" : code ?? "null"}:${sig}`)
  childExitError = err
  for (const notify of exitWaiters) notify(err)
  exitWaiters.clear()
  resolveChildExit?.()
  resolveChildExit = null
}

function spawnHost(): void {
  childExitError = null
  let doneResolve: () => void = () => {}
  childExitDone = new Promise<void>((resolve) => { doneResolve = resolve })
  resolveChildExit = doneResolve
  setPhase(1)
  closeShm()
  try {
    // The host only reads/writes large state files inside this private dir.
    const env = wd.stateDir ? { ...process.env, SOUNDLOOP_STATE_DIR: wd.stateDir } : process.env
    const c = Bun.spawn([wd.hostPath], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env }) as HostChild
    child = c
    childExited = false
    childExitInfo = ""
    stderrTail = ""
    if (c.pid) setChildPid(c.pid)
    reader = new LineReader(c.stdout)
    pumpStderr(c)
    c.exited.then((code) => handleChildExit(c, code, c.signalCode ?? null))
      .catch(() => handleChildExit(c, null, null))
    setPhase(0)
    // Opt-in SHM negotiation: create mapping, ask host to attach. Any failure
    // is silent — audio keeps riding the pipe (older binaries included).
    if (wd.useShm && !shmFailed) {
      try {
        const dir = wd.stateDir ?? tmpdir()
        const p = join(dir, `shm-${process.pid}-${c.pid ?? 0}-${Math.random().toString(36).slice(2, 10)}.bin`)
        const h = openShm(p)
        if (h) {
          shm = h
          void attachShm()
        }
      } catch { shmFailed = true; closeShm() }
    }
  } catch (e) {
    child = null
    reader = null
    childExitError = null
    exitWaiters.clear()
    resolveChildExit?.()
    resolveChildExit = null
    dead = {
      code: "PLUGIN_CRASHED",
      message: `failed to spawn host: ${String(e)} (phase=spawn; child not started; bridge status=1; elapsedMs=0)`,
    }
  }
}

async function writeAll(data: Uint8Array): Promise<void> {
  if (!child || !child.stdin) throw new Error("no child")
  const w = child.stdin.write(data)
  if (w && typeof (w as Promise<number>).then === "function") await (w as unknown as Promise<number>)
}

async function flushChild(): Promise<void> {
  if (!child || !child.stdin) throw new Error("no child")
  const f = child.stdin.flush()
  if (f && typeof (f as Promise<number>).then === "function") await (f as unknown as Promise<number>)
}

let shmAttachDone: Promise<void> | null = null
function attachShm(): Promise<void> {
  if (shmAttachDone) return shmAttachDone
  shmAttachDone = (async () => {
    try {
      if (!child || !shm) return
      // B6: host containment accepts only a basename inside its state dir.
      await writeAll(enc.encode(JSON.stringify({ op: "shm_attach", path: basename(shm.path) }) + "\n"))
      await flushChild()
      const line = await reader!.readLine(RESP_MAX)
      const parsed = JSON.parse(line) as { ok?: unknown }
      if (parsed.ok !== true) { shmFailed = true; closeShm() }
      else Atomics.store(ctrl, C_SHM_ACTIVE, 1) // B5: host truly attached the mapping
    } catch { shmFailed = true; closeShm() }
  })()
  return shmAttachDone
}

function killChildSync(): void {
  try {
    if (child && !childExited && child.exitCode == null && child.signalCode == null) child.kill()
  } catch { /* already gone */ }
}

async function killAndReap(): Promise<void> {
  const c = child
  if (!c) return
  killChildSync()
  try { await withTimeout(childExitDone, 1000) } catch { /* killed but not reaped in time */ }
  childExited = true
}

// Best effort if the worker itself is torn down while a child is alive.
function removeStateDir(): void {
  if (wd.stateDir) try { rmSync(wd.stateDir, { recursive: true, force: true }) } catch { /* best effort */ }
}
// Why this thread is dying, for the exit announcement (sanitized, bounded).
let fatalNote = ""
function noteFatal(what: string, e: unknown): void {
  const text = e instanceof Error ? e.message : String(e)
  fatalNote = `${what}: ${sanitizePaths(text).slice(0, 300)}`
}

/**
 * Publish "this worker thread is gone" in shared memory and wake the main
 * thread. Runs from process "exit" (process.exit, uncaught exception, natural
 * end), the only synchronous hook a dying worker thread gets. Order matters:
 * state first, then the request failure, then notify, so a main thread woken
 * by the status change always already sees WS_EXITED.
 *
 * If a request is in flight (status 1) it is failed right here with a real
 * PLUGIN_CRASHED response instead of being left to ride out its deadline. A
 * response that was already posted (status 2/3) is never overwritten.
 *
 * Limit: `worker.terminate()` (and a hard kill of the whole process) skips
 * process "exit" handlers, so a silently terminated worker announces nothing;
 * the main thread covers that with the heartbeat stall check in client.ts.
 */
function announceExit(code: number): void {
  try {
    Atomics.store(ctrl, C_EXIT_CODE, code | 0)
    Atomics.store(ctrl, C_WORKER_STATE, WS_EXITED)
    if (Atomics.load(ctrl, C_STATUS) === 1) {
      const reason = fatalNote || `worker thread ended (exit code ${code})`
      const detail = `plugin worker thread exited: ${reason} (phase=worker-exit; workerPhase=${Atomics.load(ctrl, C_PHASE)}; exitCode=${code})`
      const bytes = enc.encode(JSON.stringify({ ok: false, code: "PLUGIN_CRASHED", error: detail }))
      if (bytes.length <= RESP_MAX) {
        // Request and response share one region; the request is dead by now.
        resp.set(bytes, 0)
        Atomics.store(ctrl, C_RESP_LEN, bytes.length)
        Atomics.compareExchange(ctrl, C_STATUS, 1, 3)
      }
    }
    Atomics.notify(ctrl, C_STATUS, 1)
  } catch { /* nothing left to do on the way out */ }
}

process.on("exit", (code) => { announceExit(code); killChildSync(); closeShm(); removeStateDir() })
process.on("uncaughtException", (e) => { noteFatal("uncaught exception", e); killChildSync(); closeShm(); removeStateDir(); process.exit(1) })
process.on("unhandledRejection", () => { /* reported through request paths */ })

const TIMEOUT_MARK = "__TIMEOUT__"

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { reject(new Error(TIMEOUT_MARK)) }, ms)
    p.then(
      (v) => { clearTimeout(t); resolve(v) },
      (e) => { clearTimeout(t); reject(e) },
    )
  })
}

function deadResult(): { ok: boolean; json: unknown } | null {
  if (!dead) return null
  return { ok: false, json: { ok: false, code: dead.code, error: dead.message } }
}

function sanitizePaths(text: string): string {
  return text
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s'"`,;)\]]+/g, "<path>")
    .replace(/\/[^\s:'",;)\]]+/g, "<path>")
}

async function shutdownChild(): Promise<void> {
  const c = child
  if (!c) { closeShm(); return }
  if (!childExited) {
    try {
      await writeAll(enc.encode(JSON.stringify({ op: "quit" }) + "\n"))
      await flushChild()
    } catch { /* ignore */ }
    await withTimeout(childExitDone, 500).catch(() => {})
  }
  await killAndReap()
  // Minor #3: close the mapping only AFTER the child is reaped — on Windows
  // the host still holds the file open, so an earlier close/rmSync leaks the
  // shm-*.bin file.
  closeShm()
  Atomics.store(ctrl, C_CHILD_PID, 0)
  childExitError = null
  exitWaiters.clear()
  child = null
  reader = null
  removeStateDir()
}

function waitForExit(): { promise: Promise<never>; cancel: () => void } {
  if (childExitError) {
    const err = childExitError
    return { promise: Promise.reject(err), cancel: () => {} }
  }
  let rejectFn: (err: Error) => void = () => {}
  const promise = new Promise<never>((_, reject) => { rejectFn = reject })
  const notify = (err: Error) => { exitWaiters.delete(notify); rejectFn(err) }
  exitWaiters.add(notify)
  return { promise, cancel: () => { exitWaiters.delete(notify) } }
}

async function handleOnce(): Promise<{ ok: boolean; json: unknown }> {
  const reqLen = Atomics.load(ctrl, C_REQ_LEN)
  const reqText = dec.decode(req.subarray(0, reqLen))
  let reqObj: Record<string, unknown>
  try { reqObj = JSON.parse(reqText) as Record<string, unknown> } catch {
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: "bad request JSON" } }
  }
  const op = String(reqObj.op ?? "")
  if (op === "quit") {
    await shutdownChild()
    return { ok: true, json: { ok: true } }
  }
  if (op === "init") {
    const pluginPath = reqObj.path
    if (typeof pluginPath !== "string" || pluginPath.length === 0)
      return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: "missing path" } }
    try {
      const roots = wd.trustedRoots !== undefined ? wd.trustedRoots : [dirname(pluginPath)]
      assertTrustedBinary(pluginPath, roots)
    } catch (e) {
      const code = e && typeof e === "object" && "code" in e ? String((e as { code?: unknown }).code) : "PLUGIN_UNTRUSTED"
      const message = e instanceof Error ? e.message : String(e)
      return { ok: false, json: { ok: false, code, error: message } }
    }
  }
  const early = deadResult()
  if (early) return early
  if (!child || !reader) spawnHost()
  const after = deadResult()
  if (after) return after
  const frames = op === "process" ? Number(reqObj.frames ?? 0) : 0
  if (op === "process" && (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES))
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: `invalid frames ${frames}` } }
  // Audio buses: input = main (+ sidechain when "sc"), output = first `outBuses` buses.
  const inBuses = reqObj.sc ? 2 : 1
  const outBuses = op === "process" ? Number(reqObj.outBuses ?? 1) : 1
  if (op === "process" && (!Number.isInteger(outBuses) || outBuses < 1 || outBuses > MAX_OUT_BUSES))
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: `invalid outBuses ${outBuses}` } }

  setPhase(3)
  const reqStartMs = Date.now()
  const sentLo = Atomics.load(ctrl, C_SENT_AT) >>> 0
  const sinceSend = sentLo === 0 ? 0 : (((reqStartMs >>> 0) - sentLo) >>> 0)
  // State/preset ops can move up to 64 MiB through a temp file: startup-sized budget.
  const baseTimeout = (op === "init" || op === "activate" || op === "save_state" || op === "load_state" || op === "load_preset")
    ? (wd.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS)
    : wd.timeoutMs
  const requestTimeoutMs = Math.max(1, baseTimeout - Math.min(sinceSend, baseTimeout - 1))
  let phase = "write"
  let writeMs = 0
  let waitStart = reqStartMs

  const useShmBlock = op === "process" && !!shm && !shmFailed
  const run = async (): Promise<{ ok: boolean; json: unknown }> => {
    const writeStart = Date.now()
    if (op === "process" && useShmBlock) {
      // Copy audio into the mapping, send ONLY the JSON control line.
      const chBytes = frames * 4
      for (let b = 0; b < inBuses; b++) {
        shmPair(b, 0).set(audioBytes(b, 0).subarray(0, chBytes), 0)
        shmPair(b, 1).set(audioBytes(b, 1).subarray(0, chBytes), 0)
      }
      const obj = JSON.parse(reqText) as Record<string, unknown>
      obj.op = "process_shm"
      await writeAll(enc.encode(JSON.stringify(obj) + "\n"))
    } else if (op === "process") {
      // Coalesce JSON line + length header + audio into one write.
      const line = enc.encode(reqText + "\n")
      const chBytes = frames * 4
      const frame = new Uint8Array(line.length + 4 + chBytes * 2 * inBuses)
      new DataView(frame.buffer).setUint32(line.length, chBytes * 2 * inBuses, true)
      frame.set(line, 0)
      for (let b = 0; b < inBuses; b++) {
        frame.set(audioBytes(b, 0).subarray(0, chBytes), line.length + 4 + chBytes * 2 * b)
        frame.set(audioBytes(b, 1).subarray(0, chBytes), line.length + 4 + chBytes * (2 * b + 1))
      }
      await writeAll(frame)
    } else {
      await writeAll(enc.encode(reqText + "\n"))
    }
    await flushChild()
    writeMs = Date.now() - writeStart
    phase = "await-host"
    setPhase(4)
    waitStart = Date.now()
    const respLine = await reader!.readLine(RESP_MAX)
    phase = "parse-response"
    setPhase(5)
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(respLine) as Record<string, unknown> } catch {
      throw new Error("PROTOCOL:invalid host response")
    }
    if (parsed.ok === true && op === "process" && useShmBlock) {
      const chBytes = frames * 4
      for (let b = 0; b < outBuses; b++) {
        audioBytes(b, 0).set(shmPair(b, 0).subarray(0, chBytes), 0)
        audioBytes(b, 1).set(shmPair(b, 1).subarray(0, chBytes), 0)
      }
    } else if (parsed.ok === true && op === "process") {
      const len = await reader!.readU32()
      if (len !== frames * 8 * outBuses) {
        throw new Error(`PROTOCOL:bad audio frame length ${len}`)
      }
      const chBytes = frames * 4
      for (let b = 0; b < outBuses; b++) {
        audioBytes(b, 0).set(await reader!.readExact(chBytes), 0)
        audioBytes(b, 1).set(await reader!.readExact(chBytes), 0)
      }
    }
    return { ok: parsed.ok === true, json: parsed }
  }

  const exitWait = waitForExit()
  try {
    if (!child) throw new Error("no child")
    return await withTimeout(Promise.race([run(), exitWait.promise]), requestTimeoutMs)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const nowMs = Date.now()
    const totalMs = Math.max(0, nowMs - reqStartMs)
    const waitMs = phase === "await-host" ? Math.max(0, nowMs - waitStart) : 0
    const observedBefore = childEvidence()
    if (msg === TIMEOUT_MARK) {
      killChildSync()
      await killAndReap()
      closeShm() // minor #3: reap first, then unmap/unlink (Windows)
      removeStateDir()
      const detail = `plugin did not respond within ${requestTimeoutMs}ms (phase=${phase}; ${observedBefore}, killed; bridge status=1; elapsedMs=${totalMs}; phase writeMs=${writeMs}; phase awaitMs=${waitMs})`
      dead = { code: "PLUGIN_TIMEOUT", message: detail }
      return { ok: false, json: { ok: false, code: "PLUGIN_TIMEOUT", error: detail } }
    }
    // If a pipe error raced ahead of the child's exit event, give the exit
    // event a brief moment so crashes are backed by observed code/signal.
    if (!childExited && child?.exitCode == null && child?.signalCode == null) {
      await withTimeout(childExitDone, 250).catch(() => {})
    }
    const exited = childExited || child?.exitCode != null || child?.signalCode != null
    const evidence = childEvidence()
    if (!exited) killChildSync()
    await killAndReap()
    closeShm() // minor #3: child reaped; safe to unmap + unlink shm file
    removeStateDir()
    let detail: string
    if (msg.startsWith("HOST_EXIT:")) {
      const [, code, sig] = msg.split(":")
      detail = `host exited code=${code}${sig ? ` signal=${sig}` : ""}`
    } else if (msg.startsWith("PROTOCOL:")) {
      detail = msg.slice("PROTOCOL:".length)
    } else if (msg.startsWith("SPAWN:")) {
      detail = `failed to spawn host: ${msg.slice("SPAWN:".length)}`
    } else if (msg === "EOF" || msg === "no child") {
      detail = exited ? evidence : "host pipe closed while child still alive"
    } else {
      detail = msg
    }
    await withTimeout(stderrDone, 100).catch(() => {})
    if (stderrTail) detail += `: ${sanitizePaths(stderrTail.trim())}`
    const code = exited || msg.startsWith("SPAWN:") || msg.startsWith("HOST_EXIT:") ? "PLUGIN_CRASHED" : "PLUGIN_PROTOCOL_ERROR"
    const finalDetail = `${detail} (phase=${phase}; ${exited ? evidence : `${evidence}, killed`}; bridge status=1; elapsedMs=${totalMs}; phase writeMs=${writeMs}; phase awaitMs=${waitMs})`
    dead = { code, message: finalDetail }
    return { ok: false, json: { ok: false, code, error: finalDetail } }
  } finally {
    exitWait.cancel()
  }
}

async function main(): Promise<void> {
  // Event-loop heartbeat for the main thread's stall detector. It only ticks
  // while this thread is awaiting I/O (the idle Atomics.wait below blocks the
  // loop, but nothing is waiting on us then). unref: never keeps the worker alive.
  const hb: unknown = setInterval(heartbeat, WORKER_HEARTBEAT_MS)
  ;(hb as { unref?: () => void }).unref?.()
  heartbeat()
  Atomics.store(ctrl, C_WORKER_STATE, WS_READY)
  spawnHost()
  if (shmAttachDone) await shmAttachDone
  for (;;) {
    // Wait only on the observed status word; if it changed, loop and re-read.
    for (;;) {
      const s = Atomics.load(ctrl, C_STATUS)
      if (s === 1) break
      if (s === 0) { Atomics.wait(ctrl, C_STATUS, 0, 1000); continue }
      // Stale response status (2/3): wait for main to acknowledge with 0.
      Atomics.wait(ctrl, C_STATUS, s, 1000)
    }
    setPhase(2)
    const reqLen = Atomics.load(ctrl, C_REQ_LEN)
    const isQuit = dec.decode(req.subarray(0, reqLen)).includes('"quit"')
    let res: { ok: boolean; json: unknown }
    try {
      res = await handleOnce()
    } catch (e) {
      // Unforeseen worker bug: the child's protocol state is unknown, so retire
      // it and fail this and later requests with PLUGIN_CRASHED. Never let the
      // serving loop die with a request in flight and the main thread waiting.
      killChildSync()
      await killAndReap().catch(() => {})
      closeShm(); removeStateDir() // minor #3: reap first, then unmap/unlink
      const text = e instanceof Error ? e.message : String(e)
      const message = `plugin worker internal error: ${sanitizePaths(text).slice(0, 300)} (phase=worker-internal; bridge status=1)`
      dead = { code: "PLUGIN_CRASHED", message }
      res = { ok: false, json: { ok: false, code: "PLUGIN_CRASHED", error: message } }
    }
    setPhase(6)
    const text = JSON.stringify(res.json)
    const bytes = enc.encode(text)
    if (bytes.length > RESP_MAX) {
      const err = enc.encode(JSON.stringify({ ok: false, code: "BAD_REQUEST", error: "response too large" }))
      resp.set(err, 0)
      Atomics.store(ctrl, C_RESP_LEN, err.length)
      Atomics.store(ctrl, C_STATUS, 3)
    } else {
      resp.set(bytes, 0)
      Atomics.store(ctrl, C_RESP_LEN, bytes.length)
      Atomics.store(ctrl, C_STATUS, res.ok ? 2 : 3)
    }
    Atomics.notify(ctrl, C_STATUS, 1)
    // Exit cleanly on quit instead of looping back into Atomics.wait.
    if (isQuit) return
    for (;;) {
      const s = Atomics.load(ctrl, C_STATUS)
      if (s !== 2 && s !== 3) break
      Atomics.wait(ctrl, C_STATUS, s, 1000)
    }
  }
}

// A rejection out of the serving loop must end the thread (announcing the exit
// to the waiting main thread), not leave a live but deaf worker behind.
main().catch((e) => { noteFatal("worker loop failed", e); process.exit(1) })
