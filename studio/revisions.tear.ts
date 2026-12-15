import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Project, ProjectError } from "./project.ts"

type Write = { base: string; requestId: string } & (
  | { op: "edit"; bpm: number }
  | { op: "restore"; name: string }
)
type Action = Write | { op: "snapshot"; name: string }
type Result = { revision: string; bpm: number } | { error: string }
type Reply = { head: string; after: string; saved?: number; prior?: string; result: Result }

const project = host<Project, Action, Reply, { head: string }>({
  open() {
    return Project.create(mkdtempSync(join(tmpdir(), "tear-revisions-")), {
      version: 1, bpm: 120, patterns: [], tracks: [{ id: "t", name: "Track", clips: [] }],
    })
  },
  act(p, a) {
    // Observe at the actual call boundary, not in assumed reply order within a round.
    const head = p.head()
    const manifest = JSON.parse(readFileSync(join(p.dir, "project.json"), "utf8"))
    const snap = a.op === "restore" ? manifest.snapshots[a.name] : undefined
    const saved = typeof snap === "string" ? p.read(snap).bpm : undefined
    const prior = a.op === "snapshot" ? undefined : manifest.requests[a.requestId]?.revision
    let result: Result
    try {
      const revision = a.op === "snapshot" ? p.snapshot(a.name)
        : a.op === "restore" ? p.restore(a.name, a.base, a.requestId)
        : p.edit({ base: a.base, requestId: a.requestId, bpm: a.bpm })
      result = { revision, bpm: p.read(revision).bpm }
    } catch (e) {
      if (!(e instanceof ProjectError)) throw e
      result = { error: e.code }
    }
    return { head, after: p.head(), saved, prior, result }
  },
  observe: p => ({ head: p.head() }),
  close: p => rmSync(p.dir, { recursive: true, force: true }),
})

// Keep just the last request so we can retry it or reuse its base.
export default test<Action, { last?: Write }, { project: typeof project }>({
  id: "project-revisions", maxSteps: 10, concurrency: 2,
  hosts: { project }, state: () => ({}),
  choices(w): Choice<Action>[] {
    const base = w.snapshots.project.head
    const last = w.state.last
    const out = [
      choice<Action>({ op: "edit", base, requestId: `e${w.step}`, bpm: 90 }),
      choice<Action>({ op: "edit", base, requestId: `f${w.step}`, bpm: 120 }),
    ]
    for (const name of ["a", "__proto__"]) {
      out.push(choice<Action>({ op: "snapshot", name }),
        choice<Action>({ op: "restore", base, requestId: `r${w.step}-${name}`, name }))
    }
    if (last) out.push(choice<Action>(last),
      choice<Action>({ op: "edit", base: last.base, requestId: `stale${w.step}`, bpm: 60 }))
    return out
  },
  act(w, a) {
    if (a.op !== "snapshot") w.state.last = a
    w.hosts.project.send(a)
  },
  reply(_w, sent, raw) {
    const a = sent.action
    const { head, after, saved, prior, result } = raw as Reply
    const revision = "revision" in result ? result.revision : undefined
    if (a.op === "snapshot") {
      expect(revision, "snapshot-current-head").toEqual(head)
    } else if (prior) {
      expect(revision, "request-idempotent").toEqual(prior)
    } else if (a.base !== head) {
      expect(result, "stale-base-rejected").toEqual({ error: "STALE_REVISION" })
    } else if (a.op === "restore" && saved === undefined) {
      expect(result, "unknown-snapshot-rejected").toEqual({ error: "UNKNOWN_SNAPSHOT" })
    } else {
      expect(result, "write-persisted").toEqual({ revision: after, bpm: a.op === "edit" ? a.bpm : saved! })
      return
    }
    expect(after, "head-unchanged").toEqual(head)
  },
})
