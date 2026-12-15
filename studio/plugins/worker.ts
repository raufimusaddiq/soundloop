// studio/plugins/worker.ts — worker thread owning one clap-host child process.
// Serves synchronous requests from the main thread through a SharedArrayBuffer
// bridge (Atomics.wait/notify), so Device.process can stay synchronous.
import { workerData } from "node:worker_threads"
import { spawn, type ChildProcess } from "node:child_process"
import {
  C_REQ_LEN, C_RESP_LEN, C_STATUS,
  MAX_BLOCK_FRAMES, RESP_MAX, REQ_MAX,
  OFFSET_REQ, OFFSET_RESP, OFFSET_AUDIO,
} from "./protocol.ts"

interface WorkerData {
  sab: SharedArrayBuffer
  hostPath: string
  timeoutMs: number
}

const wd = workerData as WorkerData
const sab = wd.sab
const ctrl = new Int32Array(sab, 0, 16)
const req = new Uint8Array(sab, OFFSET_REQ, REQ_MAX)
const resp = new Uint8Array(sab, OFFSET_RESP, RESP_MAX)
// Layout matches Bridge.audioL / Bridge.audioR views (fixed channel stride).
const audioLBytes = new Uint8Array(sab, OFFSET_AUDIO, MAX_BLOCK_FRAMES * 4)
const audioRBytes = new Uint8Array(sab, OFFSET_AUDIO + MAX_BLOCK_FRAMES * 4, MAX_BLOCK_FRAMES * 4)

const dec = new TextDecoder()
const enc = new TextEncoder()

// Node child_process streams (event-driven Readable) are used instead of Bun's
// ReadableStream pipe: in a worker thread the latter can hang a read while the
// main thread is blocked in Atomics.wait.
class LineReader {
  private chunks: Uint8Array[] = []
  private len = 0
  private ended = false
  private waiters: (() => void)[] = []
  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (chunk: Uint8Array | string) => {
      const bytes = typeof chunk === "string" ? enc.encode(chunk) : new Uint8Array(chunk)
      this.chunks.push(bytes)
      this.len += bytes.length
      const wake = this.waiters.splice(0)
      for (const w of wake) w()
    })
    const end = () => {
      this.ended = true
      const wake = this.waiters.splice(0)
      for (const w of wake) w()
    }
    stream.on("end", end)
    stream.on("close", end)
    stream.on("error", end)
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
        return dec.decode(line)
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

let child: ChildProcess | null = null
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

function spawnHost(): void {
  childExitError = null
  let doneResolve: () => void = () => {}
  childExitDone = new Promise<void>((resolve) => { doneResolve = resolve })
  resolveChildExit = doneResolve
  try {
    const c = spawn(wd.hostPath, [], { stdio: ["pipe", "pipe", "pipe"] })
    child = c
    childExited = false
    childExitInfo = ""
    stderrTail = ""
    reader = new LineReader(c.stdout as NodeJS.ReadableStream)
    c.stderr?.on("data", (chunk: Uint8Array | string) => {
      stderrTail = (stderrTail + (typeof chunk === "string" ? chunk : dec.decode(chunk))).slice(-2048)
    })
    c.once("exit", (code, signal) => {
      childExited = true
      childExitInfo = `host exited code=${code ?? "null"}${signal ? ` signal=${signal}` : ""}`
      const err = new Error(`HOST_EXIT:${code ?? "null"}:${signal ?? ""}`)
      childExitError = err
      for (const notify of exitWaiters) notify(err)
      exitWaiters.clear()
      resolveChildExit?.()
      resolveChildExit = null
    })
    c.once("error", (err) => {
      childExited = true
      const wrapped = new Error(`SPAWN:${err.message}`)
      childExitError = wrapped
      for (const notify of exitWaiters) notify(wrapped)
      exitWaiters.clear()
      resolveChildExit?.()
      resolveChildExit = null
    })
  } catch (e) {
    child = null
    reader = null
    childExitError = null
    exitWaiters.clear()
    resolveChildExit?.()
    resolveChildExit = null
    dead = { code: "PLUGIN_CRASHED", message: `failed to spawn host: ${String(e)}` }
  }
}

function writeAll(data: Uint8Array): void {
  if (!child || !child.stdin) throw new Error("no child")
  child.stdin.write(data)
}

function killChildSync(): void {
  try {
    if (child && !childExited && child.exitCode == null && child.signalCode == null)
      child.kill("SIGKILL")
  } catch { /* already gone */ }
}

async function killAndReap(): Promise<void> {
  const c = child
  if (!c) return
  killChildSync()
  await childExitDone
  childExited = true
}

// Best effort if the worker itself is torn down while a child is alive.
process.on("exit", () => { killChildSync() })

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
  return text.replace(/\/[^\s:'",;)\]]+/g, "<path>")
}

async function shutdownChild(): Promise<void> {
  const c = child
  if (!c) return
  if (!childExited) {
    try { writeAll(enc.encode(JSON.stringify({ op: "quit" }) + "\n")) } catch { /* ignore */ }
    await withTimeout(childExitDone, 500).catch(() => {})
  }
  await killAndReap()
  childExitError = null
  exitWaiters.clear()
  child = null
  reader = null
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
  const early = deadResult()
  if (early) return early
  if (!child || !reader) { spawnHost() }
  const after = deadResult()
  if (after) return after
  const frames = op === "process" ? Number(reqObj.frames ?? 0) : 0
  if (op === "process" && (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES))
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: `invalid frames ${frames}` } }

  const run = async (): Promise<{ ok: boolean; json: unknown }> => {
    const line = enc.encode(reqText + "\n")
    writeAll(line)
    if (op === "process") {
      const len = frames * 8
      const hdr = new Uint8Array(4)
      new DataView(hdr.buffer).setUint32(0, len, true)
      writeAll(hdr)
      const chBytes = frames * 4
      writeAll(audioLBytes.subarray(0, chBytes))
      writeAll(audioRBytes.subarray(0, chBytes))
    }
    const respLine = await reader!.readLine(RESP_MAX)
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(respLine) as Record<string, unknown> } catch {
      throw new Error("PROTOCOL:invalid host response")
    }
    if (parsed.ok === true && op === "process") {
      const len = await reader!.readU32()
      if (len !== frames * 8) {
        throw new Error(`PROTOCOL:bad audio frame length ${len}`)
      }
      const chBytes = frames * 4
      const lBytes = await reader!.readExact(chBytes)
      const rBytes = await reader!.readExact(chBytes)
      audioLBytes.set(lBytes, 0)
      audioRBytes.set(rBytes, 0)
    }
    return { ok: parsed.ok === true, json: parsed }
  }

  const exitWait = waitForExit()
  try {
    if (!child) throw new Error("no child")
    // Race against this request's waiter; the child exit handler itself is
    // subscribed once in spawnHost.
    return await withTimeout(Promise.race([run(), exitWait.promise]), wd.timeoutMs)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === TIMEOUT_MARK) {
      killChildSync()
      await killAndReap()
      dead = { code: "PLUGIN_TIMEOUT", message: `plugin did not respond within ${wd.timeoutMs}ms` }
      return { ok: false, json: { ok: false, code: "PLUGIN_TIMEOUT", error: dead.message } }
    }
    await killAndReap()
    let detail = childExitInfo || "host pipe closed"
    if (msg.startsWith("HOST_EXIT:")) {
      const [, code, sig] = msg.split(":")
      detail = `host exited code=${code}${sig ? ` signal=${sig}` : ""}`
    } else if (msg.startsWith("PROTOCOL:")) {
      detail = msg.slice("PROTOCOL:".length)
    } else if (msg.startsWith("SPAWN:")) {
      detail = `failed to spawn host: ${msg.slice("SPAWN:".length)}`
    } else if (msg !== "EOF" && msg !== "no child") {
      detail = msg
    }
    if (stderrTail) detail += `: ${sanitizePaths(stderrTail.trim())}`
    dead = { code: "PLUGIN_CRASHED", message: detail }
    return { ok: false, json: { ok: false, code: "PLUGIN_CRASHED", error: detail } }
  } finally {
    exitWait.cancel()
  }
}

async function main(): Promise<void> {
  spawnHost()
  for (;;) {
    // Wait only on the observed status word; if it changed, loop and re-read.
    for (;;) {
      const s = Atomics.load(ctrl, C_STATUS)
      if (s === 1) break
      if (s === 0) { Atomics.wait(ctrl, C_STATUS, 0, 1000); continue }
      // Stale response status (2/3): wait for main to acknowledge with 0.
      Atomics.wait(ctrl, C_STATUS, s, 1000)
    }
    const res = await handleOnce()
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
    for (;;) {
      const s = Atomics.load(ctrl, C_STATUS)
      if (s !== 2 && s !== 3) break
      Atomics.wait(ctrl, C_STATUS, s, 1000)
    }
  }
}

void main()
