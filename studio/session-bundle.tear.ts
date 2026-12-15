import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import { exportProject, importProject } from "./session.ts"
import { encodeWav } from "./wav.ts"
import type { Score } from "./types.ts"

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
const SCRATCH_ROOT = tmpdir()
mkdirSync(SCRATCH_ROOT, { recursive: true })

type Act =
  | { op: "edit"; bpm: number; requestId: string }
  | { op: "snapshot"; name: string }
  | { op: "recall"; target: string }
  | { op: "tamper"; target: string }

interface Reply {
  op: Act["op"]
  ok: boolean
  error?: string
  headBefore?: string
  headAfter?: string
  revision?: string
  snapshotRevision?: string
  sameHead?: boolean
  sameSnapshots?: boolean
  sameBundle?: boolean
  sameScore?: boolean
  assetPresent?: boolean
  restoreOk?: boolean
  assetHash?: string
  corruptRejected?: boolean
  corruptLeftNoDir?: boolean
  nonEmptyRejected?: boolean
  nonEmptyPreserved?: boolean
  stageLeftovers?: number
}

interface App {
  root: string
  loop: Soundloop
  session: string
  assetHash: string
  assetBytes: Uint8Array
  seq: number
}

const model = host<App, Act, Reply, { head: string; bpm: number; snapshots: string[]; assets: number }>({
  async open() {
    const root = mkdtempSync(join(SCRATCH_ROOT, "tear-session-bundle-"))
    try {
      const loop = new Soundloop(root)
      const created = await loop.call("create", {}) as { session: string; revision: string }
      const p = loop.sessions.attach(created.session)
      const base = p.head()
      await loop.call("edit", {
        session: created.session, base, requestId: "seed-score",
        replace: [
          {
            kind: "pattern", id: "p1", length: 1920,
            notes: [{ id: "n1", at: 0, duration: 960, pitch: 60, velocity: 100 }],
          },
          {
            kind: "track", id: "lead", name: "Lead", clips: [{ pattern: "p1", at: 0, repeats: 2, transpose: 0 }],
          },
        ],
      })
      const assetBytes = encodeWav([new Float32Array([0.1, -0.1, 0.2, -0.2])], 48000, "float32")
      const assetHash = sha256(assetBytes)
      mkdirSync(join(p.dir, "assets"), { recursive: true })
      writeFileSync(join(p.dir, "assets", assetHash), assetBytes)
      await loop.call("edit", {
        session: created.session, base: loop.sessions.attach(created.session).head(),
        requestId: "seed-asset",
        replace: [{ kind: "asset", id: assetHash, hash: assetHash, meta: { source: "fixture" } }],
      })
      return { root, loop, session: created.session, assetHash, assetBytes, seq: 0 }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },

  async act(app, action) {
    try {
      const p = app.loop.sessions.attach(app.session)
      const headBefore = p.head()
      if (action.op === "edit") {
        const res = await app.loop.call("edit", {
          session: app.session, base: headBefore, requestId: action.requestId, bpm: action.bpm,
        }) as { revision: string }
        return { op: action.op, ok: true, headBefore, revision: res.revision, headAfter: p.head() }
      }
      if (action.op === "snapshot") {
        const res = await app.loop.call("snapshot", {
          session: app.session, name: action.name,
        }) as { revision: string }
        return {
          op: action.op, ok: true, headBefore, snapshotRevision: res.revision, headAfter: p.head(),
        }
      }
      if (action.op === "recall") {
        const packed = await app.loop.call("pack", { session: app.session }) as { id: string; name: string }
        const sourceDir = join(app.root, "sessions", app.session)
        const bundleText = readFileSync(join(sourceDir, packed.name), "utf8")
        const bundle = JSON.parse(bundleText) as {
          head: string
          snapshots: Record<string, string>
          revisions: Record<string, string>
          objects: Record<string, string>
          blobs: Record<string, string>
          assets: Record<string, string>
        }
        const target = join(app.root, "imports", `${action.target}-${app.seq++}`)
        mkdirSync(join(app.root, "imports"), { recursive: true })
        const recalled = importProject(bundleText, target)
        const recalledHead = recalled.head()
        const srcManifest = JSON.parse(readFileSync(join(sourceDir, "project.json"), "utf8")) as {
          snapshots: Record<string, string>
        }
        const dstManifest = JSON.parse(readFileSync(join(target, "project.json"), "utf8")) as {
          snapshots: Record<string, string>
        }
        const entries = (o: Record<string, string>) => Object.entries(o).sort(([a], [b]) => a.localeCompare(b))
        const sameSnapshots = JSON.stringify(entries(srcManifest.snapshots)) === JSON.stringify(entries(dstManifest.snapshots))
        const sameBundle = exportProject(recalled) === bundleText
        const sameScore = JSON.stringify(recalled.read()) === JSON.stringify(p.read())
        const assetPath = join(target, "assets", app.assetHash)
        const assetPresent = existsSync(assetPath) && readFileSync(assetPath).equals(Buffer.from(app.assetBytes))
        let restoreOk = true
        const firstSnapshot = entries(dstManifest.snapshots)[0]
        if (firstSnapshot) {
          const [name, expectedRevision] = firstSnapshot
          const restored = recalled.restore(name, recalled.head(), "restore-after-import")
          restoreOk = JSON.stringify(recalled.read(restored)) === JSON.stringify(recalled.read(expectedRevision))
        }
        const stageLeftovers = readdirSync(join(app.root, "imports")).filter((f) => f.includes(".import-")).length
        return {
          op: action.op, ok: true,
          sameHead: recalledHead === bundle.head && bundle.head === p.head(),
          sameSnapshots, sameBundle, sameScore, assetPresent, restoreOk,
          assetHash: app.assetHash, stageLeftovers,
        }
      }
      // tamper
      const packed = await app.loop.call("pack", { session: app.session }) as { name: string }
      const sourceDir = join(app.root, "sessions", app.session)
      const bundleText = readFileSync(join(sourceDir, packed.name), "utf8")
      const baseTarget = join(app.root, "imports", `${action.target}-${app.seq++}`)
      mkdirSync(join(app.root, "imports"), { recursive: true })
      const corrupt = JSON.parse(bundleText) as { revisions: Record<string, string> }
      const firstRev = Object.keys(corrupt.revisions).sort()[0]!
      corrupt.revisions[firstRev] = corrupt.revisions[firstRev] + " "
      let corruptRejected = false
      try {
        importProject(JSON.stringify(corrupt), baseTarget)
      } catch {
        corruptRejected = true
      }
      const corruptLeftNoDir = !existsSync(baseTarget) && !existsSync(`${baseTarget}.import-` + "")
      // Also test a non-empty destination is never overwritten.
      const nonEmptyDir = join(baseTarget, "existing")
      mkdirSync(nonEmptyDir, { recursive: true })
      const marker = join(nonEmptyDir, "keep.txt")
      writeFileSync(marker, "keep")
      let nonEmptyRejected = false
      try {
        importProject(bundleText, nonEmptyDir)
      } catch {
        nonEmptyRejected = true
      }
      const nonEmptyPreserved = readFileSync(marker, "utf8") === "keep"
      const stageLeftovers = readdirSync(join(app.root, "imports")).filter((f) => f.includes(".import-")).length
      return {
        op: action.op, ok: true, corruptRejected, corruptLeftNoDir,
        nonEmptyRejected, nonEmptyPreserved, stageLeftovers,
      }
    } catch (e) {
      return { op: action.op, ok: false, error: String((e as Error).message ?? e) }
    }
  },

  observe(app) {
    const p = app.loop.sessions.attach(app.session)
    const manifest = JSON.parse(readFileSync(join(p.dir, "project.json"), "utf8")) as {
      head: string
      snapshots: Record<string, string>
    }
    const score = p.read()
    return {
      head: p.head(),
      bpm: score.bpm,
      snapshots: Object.keys(manifest.snapshots).sort(),
      assets: score.assets?.length ?? 0,
    }
  },

  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export default test<Act, { edits: number }, { model: typeof model }>({
  id: "session-pack-unpack-recall",
  description: "Pack/unpack preserves revisions, snapshots, assets and rejects tampered/non-empty imports atomically",
  maxSteps: 4,
  hosts: { model },
  state: () => ({ edits: 0 }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.model
    const requestId = `e${w.step}-${w.state.edits}`
    return [
      choice<Act>({ op: "edit", bpm: snap.bpm === 120 ? 128 : 120, requestId }, 2),
      choice<Act>({ op: "snapshot", name: "A" }, 2),
      choice<Act>({ op: "snapshot", name: "__proto__" }, 2),
      choice<Act>({ op: "recall", target: `recall-${w.step}` }, 3),
      choice<Act>({ op: "tamper", target: `tamper-${w.step}` }, 2),
    ]
  },
  act(w, action) {
    if (action.op === "edit") w.state.edits += 1
    w.hosts.model.send(action)
  },
  reply(w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    assert(r.ok, "action-ok", `${a.op} failed: ${r.error}`)
    if (a.op === "edit") {
      assert(r.revision === r.headAfter, "edit-sets-head", `revision=${r.revision} head=${r.headAfter}`)
      assert(r.headAfter !== r.headBefore, "edit-commits-new-revision", "edit did not advance head")
      return
    }
    if (a.op === "snapshot") {
      assert(r.snapshotRevision === r.headBefore, "snapshot-points-at-head",
        `snapshot=${r.snapshotRevision} headBefore=${r.headBefore}`)
      assert(r.headAfter === r.headBefore, "snapshot-keeps-head", "snapshot moved head")
      return
    }
    if (a.op === "recall") {
      assert(r.sameHead === true, "recall-head-equal", "recalled head differs from source head")
      assert(r.sameSnapshots === true, "recall-snapshots-equal", "recalled snapshot map differs")
      assert(r.sameBundle === true, "recall-bundle-identical", "re-export of recalled project differs")
      assert(r.sameScore === true, "recall-head-score-equal", "recalled head score differs")
      assert(r.assetPresent === true, "recall-asset-bytes-present", `asset ${r.assetHash} missing/altered after unpack`)
      assert(r.restoreOk === true, "recall-snapshot-restores", "restoring a snapshot in recalled project failed")
      assert(r.stageLeftovers === 0, "recall-no-stage-leftovers", `${r.stageLeftovers} stage directories left`)
      return
    }
    assert(r.corruptRejected === true, "tampered-bundle-rejected", "corrupt revision bundle was accepted")
    assert(r.corruptLeftNoDir === true, "tampered-bundle-no-target", "failed import left a target directory")
    assert(r.nonEmptyRejected === true, "nonempty-target-rejected", "import overwrote non-empty directory")
    assert(r.nonEmptyPreserved === true, "nonempty-target-preserved", "existing destination content changed")
    assert(r.stageLeftovers === 0, "tamper-no-stage-leftovers", `${r.stageLeftovers} stage directories left`)
    const snap = w.snapshots.model
    assert(snap.head !== undefined && snap.assets >= 1, "observed-asset-indexed", "asset missing from observed score")
  },
})
