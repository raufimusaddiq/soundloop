import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { Jobs, type Artifact, type Handle, type JobStatus } from "./jobs.ts"

const KEYS = ["a", "b", "c"] as const
type Key = (typeof KEYS)[number]
type SubState = "pending" | "artifact" | "cancelled" | "failed"

type Act =
  | { op: "submit"; key: Key }
  | { op: "cancel"; sub: number }
  | { op: "resume"; id: string }
  | { op: "complete"; key: Key; ok: boolean }

type Reply =
  | { op: "submit"; sub: number; id: string; key: Key; state: SubState }
  | { op: "cancel"; sub: number; state: SubState }
  | { op: "resume"; id: string; sub?: number; jobId?: string; key?: Key; state?: SubState }
  | { op: "complete"; key: Key; ok: boolean; completed: boolean }

interface Sub {
  sub: number
  key: Key
  jobId: string
  state: SubState
  artifact?: { key: string; revision: string; frames: number; data: string }
  error?: string
}

interface PendingRun {
  key: Key
  resolve(): void
  reject(): void
}

interface Snapshot {
  jobs: { id: string; key: Key; status: JobStatus | undefined }[]
  subs: Sub[]
  pending: Key[]
  has: Record<string, boolean>
  cached: Record<string, { key: string; revision: string; frames: number; data: string } | null>
}

const revision = (key: Key) => `rev-${key}`
const frames = (key: Key) => key.charCodeAt(0) - 96
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const payload = (key: Key) => new TextEncoder().encode(`blob-${key}`)
const payloadText = (key: Key) => `blob-${key}`

function artifactOf(a: Artifact) {
  return { key: a.key, revision: a.revision, frames: a.frames, data: text(a.data) }
}

class JobsHarness {
  readonly jobs = new Jobs({ maxConcurrent: 1 })
  readonly subs = new Map<number, Sub>()
  readonly keysById = new Map<string, Key>()
  readonly pending: PendingRun[] = []
  private subSeq = 0
  private readonly handles = new Map<number, Handle>()

  private track(handle: Handle, key: Key): Sub {
    this.keysById.set(handle.id, key)
    const sub: Sub = { sub: ++this.subSeq, key, jobId: handle.id, state: "pending" }
    this.subs.set(sub.sub, sub)
    this.handles.set(sub.sub, handle)
    handle.done.then(
      artifact => {
        if (artifact === undefined) sub.state = "cancelled"
        else {
          sub.state = "artifact"
          sub.artifact = artifactOf(artifact)
        }
      },
      err => {
        sub.state = "failed"
        sub.error = String((err as Error | undefined)?.message ?? err)
      },
    )
    return sub
  }

  submit(key: Key): Reply {
    const handle = this.jobs.submit({
      key,
      revision: revision(key),
      frames: frames(key),
      run: () => new Promise<Uint8Array>((resolve, reject) => {
        this.pending.push({
          key,
          resolve: () => resolve(payload(key)),
          reject: () => reject(new Error(`run-failed-${key}`)),
        })
      }),
    })
    const sub = this.track(handle, key)
    return { op: "submit", sub: sub.sub, id: handle.id, key, state: sub.state }
  }

  cancel(subId: number): Reply {
    this.handles.get(subId)?.cancel()
    return { op: "cancel", sub: subId, state: this.subs.get(subId)!.state }
  }

  resume(id: string): Reply {
    const key = this.keysById.get(id)!
    const handle = this.jobs.resume(id)
    if (!handle) return { op: "resume", id }
    const sub = this.track(handle, key)
    return { op: "resume", id, sub: sub.sub, jobId: handle.id, key, state: sub.state }
  }

  complete(key: Key, ok: boolean): Reply {
    const i = this.pending.findIndex(p => p.key === key)
    if (i < 0) return { op: "complete", key, ok, completed: false }
    const [run] = this.pending.splice(i, 1)
    if (ok) run.resolve()
    else run.reject()
    return { op: "complete", key, ok, completed: true }
  }

  snapshot(): Snapshot {
    return {
      jobs: [...this.keysById].map(([id, key]) => ({ id, key, status: this.jobs.status(id) })),
      subs: [...this.subs.values()].map(s => ({ ...s, artifact: s.artifact && { ...s.artifact } })),
      pending: this.pending.map(p => p.key),
      has: Object.fromEntries(KEYS.map(k => [k, this.jobs.has(k)])),
      cached: Object.fromEntries(KEYS.map(k => {
        const a = this.jobs.get(k)
        return [k, a ? artifactOf(a) : null]
      })),
    }
  }
}

const jobs = host<JobsHarness, Act, Reply, Snapshot>({
  open: () => new JobsHarness(),
  act: async (app, action) => {
    let reply: Reply
    if (action.op === "submit") reply = app.submit(action.key)
    else if (action.op === "cancel") reply = app.cancel(action.sub)
    else if (action.op === "resume") reply = app.resume(action.id)
    else reply = app.complete(action.key, action.ok)
    await Promise.resolve()
    if (reply.op === "cancel") reply.state = app.subs.get(reply.sub)!.state
    else if (reply.op === "submit" || (reply.op === "resume" && reply.sub !== undefined))
      reply.state = app.subs.get(reply.sub!)!.state
    return reply
  },
  observe: app => app.snapshot(),
})

export default test<Act, undefined, { jobs: typeof jobs }>({
  id: "jobs",
  maxSteps: 10,
  concurrency: 2,
  hosts: { jobs },
  choices(w): Choice<Act>[] {
    const s = w.snapshots.jobs
    const out: Choice<Act>[] = []
    for (const key of KEYS) out.push(choice<Act>({ op: "submit", key }, 2))
    for (const key of s.pending)
      out.push(choice<Act>({ op: "complete", key, ok: true }, 4), choice<Act>({ op: "complete", key, ok: false }, 1))
    for (const sub of s.subs)
      if (sub.state === "pending") out.push(choice<Act>({ op: "cancel", sub: sub.sub }, 2))
    for (const job of s.jobs)
      if (job.status === "cancelled" || job.status === "failed")
        out.push(choice<Act>({ op: "resume", id: job.id }, 2))
    return out
  },
  act(w, action) {
    w.hosts.jobs.send(action)
  },
  reply(_w, sent, raw) {
    const action = sent.action
    const reply = raw as Reply
    if (action.op === "cancel") {
      assert(reply.op === "cancel" && reply.sub === action.sub && reply.state === "cancelled",
        "cancel-resolves-undefined", `cancel ${action.sub} settled as ${reply.op === "cancel" ? reply.state : reply.op}`)
    }
    if (action.op === "submit") {
      assert(reply.op === "submit" && reply.key === action.key && reply.id.length > 0 && reply.sub > 0,
        "submit-reply", `submit ${action.key} replied ${JSON.stringify(reply)}`)
    }
  },
  check(w) {
    const s = w.snapshots.jobs
    for (const sub of s.subs) {
      if (sub.state !== "artifact") continue
      const a = sub.artifact
      assert(a !== undefined && a.key === sub.key && a.revision === revision(sub.key)
        && a.frames === frames(sub.key) && a.data === payloadText(sub.key),
        "artifact-content", `sub ${sub.sub} key ${sub.key}: ${JSON.stringify(sub)}`)
    }
    for (const key of KEYS) {
      const jobsFor = s.jobs.filter(j => j.key === key)
      const live = jobsFor.filter(j => j.status === "queued" || j.status === "running")
      assert(live.length <= 1, "one-live-per-key", `${key} has live jobs ${JSON.stringify(live)}`)
      if (s.has[key]) assert(live.length === 0, "no-live-when-cached", `${key} cached with live ${JSON.stringify(live)}`)
      const done = jobsFor.some(j => j.status === "done")
      assert(s.has[key] === done, "cache-matches-done", `${key}: has=${s.has[key]} done=${done}`)
      const cached = s.cached[key]
      if (s.has[key]) {
        assert(cached !== null && cached.key === key && cached.revision === revision(key)
          && cached.frames === frames(key) && cached.data === payloadText(key),
          "cache-data", `${key} cached ${JSON.stringify(cached)}`)
      }
      const pendingSubs = s.subs.filter(x => x.key === key && x.state === "pending")
      if (pendingSubs.length > 1)
        assert(pendingSubs.every(x => x.jobId === pendingSubs[0].jobId),
          "dedup-pending-same-job", `${key} pending subs ${JSON.stringify(pendingSubs)}`)
    }
    for (const job of s.jobs) {
      assert(job.status !== undefined, "status-retained", `job ${job.id}`)
      const subs = s.subs.filter(x => x.jobId === job.id)
      const pendingSubs = subs.filter(x => x.state === "pending")
      const artifacts = subs.filter(x => x.state === "artifact")
      if (job.status === "queued")
        assert(pendingSubs.length > 0, "queued-has-pending-sub", `job ${job.id}`)
      if (job.status === "done" || job.status === "failed" || job.status === "cancelled")
        assert(pendingSubs.length === 0, "terminal-no-pending-sub", `job ${job.id} ${job.status} subs ${JSON.stringify(subs)}`)
      if (job.status === "failed" || job.status === "cancelled")
        assert(artifacts.length === 0, "terminal-no-artifact", `job ${job.id} ${job.status} subs ${JSON.stringify(subs)}`)
    }
    for (const sub of s.subs) {
      if (sub.state !== "pending") continue
      const job = s.jobs.find(j => j.id === sub.jobId)
      assert(job !== undefined && (job.status === "queued" || job.status === "running"),
        "pending-sub-live", `sub ${sub.sub} job ${JSON.stringify(job)}`)
    }
    const running = s.jobs.filter(j => j.status === "running")
    assert(running.length === s.pending.length && running.length <= 1,
      "running-matches-pending-run", `running=${JSON.stringify(running.map(j => j.id))} pending=${JSON.stringify(s.pending)}`)
    for (const job of running)
      assert(s.pending.includes(job.key), "running-matches-pending-run", `job ${job.id} key ${job.key} pending ${JSON.stringify(s.pending)}`)
  },
})
