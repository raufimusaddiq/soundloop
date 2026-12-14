// studio/plugins/worker.ts — worker thread owning one clap-host child process.
// Serves synchronous requests from the main thread through a SharedArrayBuffer
// bridge (Atomics.wait/notify), so Device.process can stay synchronous.
import { workerData } from "node:worker_threads"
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

class LineReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private chunks: Uint8Array[] = []
  private len = 0
  constructor(stream: ReadableStream<Uint8Array>) { this.reader = stream.getReader() }
  private async fill(): Promise<void> {
    const r = await this.reader.read()
    if (r.done || !r.value) throw new Error("EOF")
    this.chunks.push(r.value)
    this.len += r.value.length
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
        const line = this.take(idx)
        this.take(1) // newline
        return dec.decode(line)
      }
      if (this.len > limit) throw new Error("line too long")
      await this.fill()
    }
  }
  async readExact(n: number): Promise<Uint8Array> {
    while (this.len < n) await this.fill()
    return this.take(n)
  }
  async readU32(): Promise<number> {
    const b = await this.readExact(4)
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true)
  }
}

let child: ReturnType<typeof Bun.spawn> | null = null
let reader: LineReader | null = null
let stderrTail = ""
let dead: { code: string; message: string } | null = null
let childExited = false
let childExitInfo = ""

async function drainStderr(stream: ReadableStream<Uint8Array> | undefined): Promise<void> {
  if (!stream) return
  const r = stream.getReader()
  const d = new TextDecoder()
  for (;;) {
    const res = await r.read()
    if (res.done) break
    stderrTail = (stderrTail + d.decode(res.value)).slice(-2048)
  }
}

function spawnHost(): void {
  try {
    child = Bun.spawn([wd.hostPath], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  } catch (e) {
    dead = { code: "PLUGIN_CRASHED", message: `failed to spawn host: ${String(e)}` }
    return
  }
  reader = new LineReader(child.stdout as ReadableStream<Uint8Array>)
  void drainStderr(child.stderr as ReadableStream<Uint8Array>).catch(() => {})
  void child.exited.then((code) => {
    childExited = true
    const sig = child?.signalCode
    childExitInfo = `host exited code=${code}${sig ? ` signal=${sig}` : ""}`
  }).catch(() => { childExited = true })
}

function writeAll(data: Uint8Array): void {
  if (!child || !child.stdin) throw new Error("no child")
  const sink = child.stdin as unknown as { write(b: Uint8Array): number; flush?(): number | void }
  sink.write(data)
  if (sink.flush) sink.flush()
}

function killChild(): void {
  try {
    if (child && !childExited) child.kill("SIGKILL")
  } catch { /* already gone */ }
}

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

async function handleOnce(): Promise<{ ok: boolean; json: unknown }> {
  const early = deadResult()
  if (early) return early
  if (!child || !reader) { spawnHost() }
  const after = deadResult()
  if (after) return after
  const reqLen = Atomics.load(ctrl, C_REQ_LEN)
  const reqText = dec.decode(req.subarray(0, reqLen))
  let reqObj: Record<string, unknown>
  try { reqObj = JSON.parse(reqText) as Record<string, unknown> } catch {
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: "bad request JSON" } }
  }
  const op = String(reqObj.op ?? "")
  const frames = op === "process" ? Number(reqObj.frames ?? 0) : 0
  if (op === "process" && (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES))
    return { ok: false, json: { ok: false, code: "BAD_REQUEST", error: `invalid frames ${frames}` } }

  if (op === "quit") {
    // Graceful shutdown: deliver quit to the CLAP host, then reap the child
    // before replying so terminating this worker cannot leave a zombie.
    try {
      if (child && !childExited) {
        writeAll(enc.encode(reqText + "\n"))
        const exit = child.exited
        await withTimeout(exit, 500).catch(async () => {
          killChild()
          await exit.catch(() => {})
        })
      }
    } catch { killChild() }
    return { ok: true, json: { ok: true } }
  }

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
      return { ok: false, json: { ok: false, code: "PLUGIN_CRASHED", error: "invalid host response" } }
    }
    if (parsed.ok === true && op === "process") {
      const len = await reader!.readU32()
      if (len !== frames * 8) {
        return { ok: false, json: { ok: false, code: "PLUGIN_CRASHED", error: `bad audio frame length ${len}` } }
      }
      const chBytes = frames * 4
      const lBytes = await reader!.readExact(chBytes)
      const rBytes = await reader!.readExact(chBytes)
      audioLBytes.set(lBytes, 0)
      audioRBytes.set(rBytes, 0)
    }
    return { ok: parsed.ok === true, json: parsed }
  }

  try {
    if (!child) throw new Error("no child")
    const c = child
    // Bun worker-thread stdout streams do not emit EOF when the child dies;
    // race reads against child.exited so a crash is reported immediately.
    const exitP = c.exited.then((code) => {
      throw new Error(`HOST_EXIT:${code}:${c.signalCode ?? ""}`)
    })
    return await withTimeout(Promise.race([run(), exitP]), wd.timeoutMs)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === TIMEOUT_MARK) {
      killChild()
      dead = { code: "PLUGIN_TIMEOUT", message: `plugin did not respond within ${wd.timeoutMs}ms` }
      return { ok: false, json: { ok: false, code: "PLUGIN_TIMEOUT", error: dead.message } }
    }
    let detail = childExitInfo || "host pipe closed"
    if (msg.startsWith("HOST_EXIT:")) {
      const [, code, sig] = msg.split(":")
      detail = `host exited code=${code}${sig ? ` signal=${sig}` : ""}`
    }
    if (stderrTail) detail += `: ${stderrTail.trim()}`
    dead = { code: "PLUGIN_CRASHED", message: detail }
    return { ok: false, json: { ok: false, code: "PLUGIN_CRASHED", error: detail } }
  }
}

async function main(): Promise<void> {
  spawnHost()
  for (;;) {
    while (Atomics.load(ctrl, C_STATUS) === 0) {
      Atomics.wait(ctrl, C_STATUS, 0, 1000)
    }
    if (Atomics.load(ctrl, C_STATUS) !== 1) continue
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
    while (Atomics.load(ctrl, C_STATUS) === 2 || Atomics.load(ctrl, C_STATUS) === 3) {
      const s = Atomics.load(ctrl, C_STATUS)
      Atomics.wait(ctrl, C_STATUS, s, 1000)
    }
  }
}

void main()
