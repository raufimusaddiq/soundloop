import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Entity } from "./project.ts"
import { exportProject, importProject, SessionError, Sessions } from "./session.ts"
import type { Score } from "./types.ts"

const score = (): Score => ({
  version: 1,
  bpm: 128,
  patterns: [
    {
      id: "drop-bass",
      length: 3840,
      notes: [
        { id: "root", at: 0, duration: 240, pitch: 41, velocity: 100 },
        { id: "answer", at: 480, duration: 240, pitch: 48, velocity: 100 },
      ],
    },
  ],
  tracks: [{ id: "bass", name: "Bass", clips: [{ pattern: "drop-bass", at: 0, repeats: 4, transpose: 0 }] }],
})
const delayed = (s: Score): Score => {
  const copy = structuredClone(s)
  copy.patterns[0].notes[1].at = 720
  return copy
}
const pattern = (s: Score): Entity => ({ kind: "pattern", ...s.patterns[0] })
const asset = (id: string, hash: string): Entity => ({ kind: "asset", id, hash })
const root = () => mkdtempSync(join(tmpdir(), "soundloop-sessions-"))
const sha = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex")
const code = (e: unknown): string => (e as SessionError).code
const grab = (fn: () => unknown): unknown => {
  try { fn(); return undefined } catch (e) { return e }
}

test("create returns an id; list enumerates; attach round-trips", () => {
  const s = new Sessions(root())
  const id = s.create(score())
  expect(id).toMatch(/^s-[0-9a-f]{12}$/)
  expect(s.list()).toEqual([id])
  const p = s.attach(id)
  expect(p.read()).toEqual(score())
  expect(s.list()).toEqual([id])
})

test("checkpoint, close and reattach keep committed history", () => {
  const dir = root()
  const s = new Sessions(dir)
  const id = s.create(score())
  const p = s.attach(id)
  expect(s.attach(id)).toBe(p) // warm reattach is the same instance
  const a = p.head()
  expect(s.checkpoint(id, "A")).toBe(a)
  const b = p.edit({ base: a, requestId: "delay-01", replace: [pattern(delayed(score()))] })
  s.close(id)
  const fresh = new Sessions(dir) // a new manager over the same root: durable
  const q = fresh.attach(id)
  expect(q.head()).toBe(b)
  expect(q.read(b).patterns[0].notes[1].at).toBe(720)
  expect(q.read(a).patterns[0].notes[1].at).toBe(480)
  expect(fresh.list()).toEqual([id])
  s.close(id) // idempotent once the directory exists
})

test("attach rejects arbitrary paths and unknown ids", () => {
  const s = new Sessions(root())
  for (const bad of ["../escape", "a/b", "", ".", "-x"])
    expect(() => s.attach(bad)).toThrow(SessionError)
  expect(code(grab(() => s.attach("../escape")))).toBe("BAD_ID")
  expect(code(grab(() => s.attach("nope")))).toBe("UNKNOWN_SESSION")
  expect(() => s.close("nope")).toThrow(SessionError)
})

test("symlinked session directories are rejected and never listed", () => {
  const dir = root()
  const s = new Sessions(dir)
  const id = s.create(score())
  symlinkSync(join(dir, id), join(dir, "sneaky"))
  expect(s.list()).toEqual([id])
  expect(code(grab(() => s.attach("sneaky")))).toBe("SYMLINK")
})

test("bundle carries reachable revisions and asset bytes; import verifies hashes", () => {
  const dir = root()
  const s = new Sessions(dir)
  const id = s.create(score())
  const p = s.attach(id)
  const a = p.head()
  p.snapshot("A")
  const b = p.edit({ base: a, requestId: "delay-01", replace: [pattern(delayed(score()))] })
  const bytes = new Uint8Array([1, 2, 3, 250])
  const hash = sha(bytes)
  mkdirSync(join(p.dir, "assets"), { recursive: true })
  writeFileSync(join(p.dir, "assets", hash), bytes)
  const c = p.edit({ base: b, requestId: "asset-01", replace: [asset("vox", hash)] })
  const d = p.edit({ base: c, requestId: "asset-02", replace: [asset("ghost", sha("ghost"))] })

  const text = exportProject(p)
  const bundle = JSON.parse(text) as { revisions: Record<string, string>; assets: Record<string, string> }
  expect(Object.keys(bundle.revisions).sort()).toEqual([a, b, c, d].sort())
  expect(bundle.assets[hash]).toBeTruthy()
  expect(sha("ghost") in bundle.assets).toBe(false) // missing asset stays a hash reference

  const q = importProject(text, join(dir, "copy.soundloop"))
  expect(q.head()).toBe(d)
  expect(q.read(a)).toEqual(p.read(a))
  expect(q.read()).toEqual(p.read())
  expect(q.diff(a, d)).toEqual(p.diff(a, d))
  const assetFile = join(q.dir, "assets", hash)
  expect(existsSync(assetFile)).toBe(true)
  expect(Buffer.from(readFileSync(assetFile)).equals(Buffer.from(bytes))).toBe(true)
  expect(() => importProject(text, q.dir)).toThrow() // refuses to overwrite
})

test("bundle import rejects corruption, dangling head and traversal keys", () => {
  const dir = root()
  const s = new Sessions(dir)
  const id = s.create(score())
  const p = s.attach(id)
  p.edit({ base: p.head(), requestId: "delay-01", replace: [pattern(delayed(score()))] })
  const text = exportProject(p)

  const corrupt = JSON.parse(text) as { objects: Record<string, string> }
  const objectKey = Object.keys(corrupt.objects)[0]!
  const mutated = corrupt.objects[objectKey]!.replace('"bpm":128', '"bpm":129')
  corrupt.objects[objectKey] = mutated
  expect(() => importProject(JSON.stringify(corrupt), join(dir, "bad-hash"))).toThrow()

  const dangling = JSON.parse(text) as { head: string }
  dangling.head = "f".repeat(64)
  expect(() => importProject(JSON.stringify(dangling), join(dir, "bad-head"))).toThrow()

  const traversal = JSON.parse(text) as { objects: Record<string, string> }
  traversal.objects["../escape"] = "{}"
  expect(() => importProject(JSON.stringify(traversal), join(dir, "bad-key"))).toThrow()

  expect(() => importProject(JSON.stringify({ format: 2 }), dir)).toThrow()
})

test("import refuses non-empty targets without destroying them; staging leaves no half project", () => {
  const dir = root()
  const s = new Sessions(dir)
  const p = s.attach(s.create(score()))
  const text = exportProject(p)

  const target = join(dir, "target")
  mkdirSync(target)
  writeFileSync(join(target, "keep.txt"), "mine")
  expect(() => importProject(text, target)).toThrow(/not empty/)
  expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("mine") // nothing destroyed

  const empty = join(dir, "empty")
  mkdirSync(empty)
  const q = importProject(text, empty) // an existing empty target is accepted
  expect(q.head()).toBe(p.head())

  const failed = join(dir, "failed")
  const bad = JSON.parse(text) as { objects: Record<string, string> }
  bad.objects[Object.keys(bad.objects)[0]!] = "{}"
  expect(() => importProject(JSON.stringify(bad), failed)).toThrow(/does not match its content/)
  expect(existsSync(failed)).toBe(false) // failed import leaves no half project
})

test("bundle import preserves own __proto__ snapshot keys", () => {
  const dir = root()
  const s = new Sessions(dir)
  const p = s.attach(s.create(score()))
  const head = p.head()
  const bundle = JSON.parse(exportProject(p)) as { snapshots: Record<string, string> }
  Object.defineProperty(bundle.snapshots, "__proto__",
    { value: head, enumerable: true, writable: true, configurable: true })
  const q = importProject(JSON.stringify(bundle), join(dir, "proto"))
  const m = JSON.parse(readFileSync(join(q.dir, "project.json"), "utf8")) as { snapshots: Record<string, string> }
  expect(Object.hasOwn(m.snapshots, "__proto__")).toBe(true)
  expect(m.snapshots["__proto__"]).toBe(head)
})

test("import rejects a bundled score failing notation/mix validation", () => {
  const dir = root()
  const s = new Sessions(dir)
  const p = s.attach(s.create(score()))
  const bundle = JSON.parse(exportProject(p)) as { objects: Record<string, string> }
  const objectKey = Object.keys(bundle.objects)[0]!
  const mutated = bundle.objects[objectKey]!.replace('"bpm":128', '"bpm":0')
  const recText = JSON.stringify({ parent: null, score: sha(mutated) })
  const revId = sha(recText)
  const rebuilt = {
    format: 1, head: revId, snapshots: {},
    revisions: { [revId]: recText }, objects: { [sha(mutated)]: mutated }, assets: {},
  }
  expect(() => importProject(JSON.stringify(rebuilt), join(dir, "bad-score"))).toThrow(/bpm/)
})