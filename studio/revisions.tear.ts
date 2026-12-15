import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Project, ProjectError } from "./project.ts"
import type { Score } from "./types.ts"

type CommitAction =
  | { op: "edit"; base: string; requestId: string; bpm: number; stale: boolean }
  | { op: "restore"; name: string; base: string; requestId: string; stale: boolean }
type HostAct = CommitAction | { op: "snapshot"; name: string }
type Act = HostAct | { op: "retry"; target: CommitAction }
type Reply =
  | { ok: true; revision: string; bpm: number }
  | { ok: false; code: string; head: string | null }

interface App { dir: string; project: Project }
interface Snap {
  head: string
  bpm: number
  snapshots: [string, string][]
  requests: [string, string][]
}

interface Seen { requestId: string; payload: string; revision: string }
interface KnownSnap { name: string; revision: string; bpm: number }
interface State {
  expectedHead: string
  oldHead: string
  last: CommitAction | null
  seen: Seen[]
  knownSnapshots: KnownSnap[]
}

const initialScore = (): Score => ({
  version: 1,
  bpm: 120,
  patterns: [{ id: "p1", length: 960, notes: [{ id: "n1", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "t1", name: "Track", clips: [{ pattern: "p1", at: 0, repeats: 1, transpose: 0 }] }],
})

const projectHost = host<App, HostAct, Reply, Snap>({
  open() {
    mkdirSync("/tmp/opencode", { recursive: true })
    const dir = mkdtempSync(join("/tmp/opencode", "tear-revisions-"))
    const project = Project.create(dir, initialScore())
    return { dir, project }
  },
  act(app, action) {
    const fail = (e: unknown): Reply => {
      if (e instanceof ProjectError) return { ok: false, code: e.code, head: e.head ?? null }
      throw e
    }
    try {
      if (action.op === "edit") {
        const revision = app.project.edit({ base: action.base, requestId: action.requestId, bpm: action.bpm })
        return { ok: true, revision, bpm: app.project.read(revision).bpm }
      }
      if (action.op === "snapshot") {
        const revision = app.project.snapshot(action.name)
        return { ok: true, revision, bpm: app.project.read(revision).bpm }
      }
      const revision = app.project.restore(action.name, action.base, action.requestId)
      return { ok: true, revision, bpm: app.project.read(revision).bpm }
    } catch (e) {
      return fail(e)
    }
  },
  observe(app) {
    const m = JSON.parse(readFileSync(join(app.dir, "project.json"), "utf8")) as {
      head: string
      snapshots: Record<string, string>
      requests: Record<string, { hash: string; revision: string }>
    }
    return {
      head: m.head,
      bpm: app.project.read(m.head).bpm,
      snapshots: Object.keys(m.snapshots).sort().map((k) => [k, m.snapshots[k]!] as [string, string]),
      requests: Object.keys(m.requests).sort().map((k) => [k, m.requests[k]!.revision] as [string, string]),
    }
  },
  close(app) {
    rmSync(app.dir, { recursive: true, force: true })
  },
})

const payloadKey = (a: CommitAction): string =>
  JSON.stringify(a.op === "edit" ? ["edit", a.base, a.bpm] : ["restore", a.base, a.name])

export default test<Act, State, { project: typeof projectHost }>({
  id: "project-revisions",
  maxSteps: 10,
  concurrency: 2,
  hosts: { project: projectHost },
  state: () => ({ expectedHead: "", oldHead: "", last: null, seen: [], knownSnapshots: [] }),

  choices(w): Choice<Act>[] {
    const head = w.snapshots.project.head
    const out: Choice<Act>[] = [
      choice<Act>({ op: "edit", base: head, requestId: `e${w.step}-0`, bpm: 90, stale: false }, 2),
      choice<Act>({ op: "edit", base: head, requestId: `e${w.step}-1`, bpm: 120, stale: false }, 2),
    ]
    if (w.state.oldHead) {
      const base = w.state.oldHead
      out.push(choice<Act>(
        { op: "edit", base, requestId: `s${w.step}-0`, bpm: 60, stale: base !== head }, 2,
      ))
    }
    out.push(
      choice<Act>({ op: "snapshot", name: "a" }),
      choice<Act>({ op: "snapshot", name: "__proto__" }),
      choice<Act>({ op: "restore", name: "a", base: head, requestId: `ra${w.step}-0`, stale: false }, 2),
      choice<Act>({ op: "restore", name: "__proto__", base: head, requestId: `rp${w.step}-0`, stale: false }),
    )
    if (w.state.last) out.push(choice<Act>({ op: "retry", target: w.state.last }, 2))
    return out
  },

  act(w, action) {
    if (!w.state.expectedHead) w.state.expectedHead = w.snapshots.project.head
    if (action.op === "retry") {
      const target = { ...action.target, stale: action.target.base !== w.snapshots.project.head }
      w.hosts.project.send(target)
      return
    }
    if (action.op === "edit" || action.op === "restore") {
      w.state.last = { ...action }
    }
    w.hosts.project.send(action)
  },

  reply(w, sent, raw) {
    const action = sent.action
    const reply = raw as Reply
    if (action.op === "snapshot") {
      assert(reply.ok, "snapshot-succeeds", `snapshot ${action.name} failed: ${reply.ok ? "" : reply.code}`)
      if (!reply.ok) return
      const entry = { name: action.name, revision: reply.revision, bpm: reply.bpm }
      const at = w.state.knownSnapshots.findIndex((s) => s.name === action.name)
      if (at >= 0) w.state.knownSnapshots[at] = entry
      else w.state.knownSnapshots.push(entry)
      return
    }

    const payload = payloadKey(action)
    const seen = w.state.seen.find((s) => s.requestId === action.requestId)
    if (seen) {
      if (seen.payload === payload) {
        assert(reply.ok, "request-idempotent", `retry ${action.requestId} failed: ${reply.ok ? "" : reply.code}`)
        if (reply.ok) {
          assert(reply.revision === seen.revision, "request-idempotent",
            `retry ${action.requestId} returned ${reply.revision}, first returned ${seen.revision}`)
        }
      } else {
        assert(!reply.ok && reply.code === "CONFLICT", "request-conflict",
          `reused requestId ${action.requestId} with different payload gave ${reply.ok ? reply.revision : reply.code}`)
      }
      return
    }

    if (reply.ok) {
      assert(!action.stale, "stale-base-rejected",
        `stale base ${action.base} accepted at request ${action.requestId}`)
      w.state.seen.push({ requestId: action.requestId, payload, revision: reply.revision })
      w.state.oldHead = w.state.expectedHead
      w.state.expectedHead = reply.revision
      if (action.op === "restore") {
        const snap = w.state.knownSnapshots.find((s) => s.name === action.name)
        assert(snap !== undefined, "restore-known-snapshot",
          `restore ${action.name} succeeded without a snapshot`)
        if (snap) {
          assert(reply.bpm === snap.bpm, "restore-restores-snapshot",
            `restore ${action.name} gave bpm ${reply.bpm}, snapshot had ${snap.bpm}`)
        }
      }
    } else {
      if (action.stale) {
        assert(reply.code === "STALE_REVISION", "stale-base-rejected",
          `stale base ${action.base} gave ${reply.code} instead of STALE_REVISION`)
      }
      if (action.op === "restore" && reply.code === "UNKNOWN_SNAPSHOT") {
        const snap = w.state.knownSnapshots.find((s) => s.name === action.name)
        assert(snap === undefined, "unknown-snapshot-rejected",
          `restore ${action.name} said UNKNOWN_SNAPSHOT but snapshot exists`)
      }
    }
  },

  check(w) {
    const snap = w.snapshots.project
    if (w.state.expectedHead) {
      expect(snap.head, "head-matches-commits").toEqual(w.state.expectedHead)
    }
    expect(snap.snapshots.length, "snapshots-match-writes").toEqual(w.state.knownSnapshots.length)
    for (const known of w.state.knownSnapshots) {
      const got = snap.snapshots.find(([name]) => name === known.name)?.[1]
      expect(got, "snapshots-match-writes").toEqual(known.revision)
    }
    expect(snap.requests.length, "manifest-requests-match").toEqual(w.state.seen.length)
    for (const [id, revision] of snap.requests) {
      const seen = w.state.seen.find((s) => s.requestId === id)
      assert(seen !== undefined, "manifest-requests-match", `manifest recorded failed request ${id}`)
      if (seen) expect(revision, "manifest-requests-match").toEqual(seen.revision)
    }
  },
})
