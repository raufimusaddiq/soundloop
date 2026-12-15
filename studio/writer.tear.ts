import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { SCORE_SCHEMA } from "./host.ts"
import { Project, ProjectError } from "./project.ts"

const { minimum, maximum } = SCORE_SCHEMA.properties.bpm
type Action = { op: "lock"; owner: "live" | "abandoned" } | { op: "write"; bpm: number }
type Reply = { prior: string; after: string; bpm: number; lock?: string; error?: string }
type App = { project: Project; lock: string; writes: number }

const writer = host<App, Action, Reply, null>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "soundloop-writer-"))
    const project = Project.create(root, {
      version: 1, bpm: 120, patterns: [], tracks: [{ id: "t", name: "Track", clips: [] }],
    })
    return { project, lock: join(root, ".lock"), writes: 0 }
  },
  act(app, a) {
    const { project, lock } = app
    const prior = project.head()
    let error: string | undefined
    const owner = () => existsSync(lock) ? readFileSync(lock, "utf8") : undefined
    const priorLock = owner()
    if (a.op === "lock") {
      writeFileSync(lock, a.owner === "live" ? `${process.pid}-1-1` : "")
      utimesSync(lock, 1, 1)
    } else {
      try {
        project.edit({ base: prior, requestId: `write-${++app.writes}`, bpm: a.bpm })
      } catch (e) {
        error = e instanceof ProjectError ? e.code : "INVALID"
      }
    }
    const reopened = Project.open(project.dir)
    return {
      prior, after: reopened.head(), bpm: reopened.read().bpm, error,
      lock: priorLock ? (owner() === priorLock ? "protected" : "lost") : owner() === undefined ? undefined : "held",
    }
  },
  observe: () => null,
  close: ({ project }) => rmSync(project.dir, { recursive: true, force: true }),
})

export default test<Action, undefined, { writer: typeof writer }>({
  id: "writer-lock-and-tempo", maxSteps: 10, concurrency: 2, hosts: { writer },
  choices(): Choice<Action>[] {
    return [
      choice<Action>({ op: "lock", owner: "live" }),
      choice<Action>({ op: "lock", owner: "abandoned" }, 2),
      ...[minimum - 1, minimum, maximum, maximum + 1].map(bpm => choice<Action>({ op: "write", bpm })),
    ]
  },
  act(w, a) { w.hosts.writer.send(a) },
  reply(_w, { action }, raw) {
    if (action.op !== "write") return
    const r = raw as Reply
    assert(r.lock !== "lost", "live-lock-preserved")
    if (r.lock === "protected") {
      expect(r.error, "writer-excluded").toEqual("LOCKED")
    } else {
      assert(!r.lock, "abandoned-lock-reclaimed")
      if (action.bpm >= minimum && action.bpm <= maximum) {
        assert(!r.error, "schema-boundary-accepted", r.error)
        expect(r.bpm, "tempo-persisted").toEqual(action.bpm)
        return
      }
      assert(!!r.error, "outside-schema-rejected")
    }
    expect(r.after, "rejection-is-atomic").toEqual(r.prior)
  },
})
