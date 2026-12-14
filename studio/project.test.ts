import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lockError, Project, ProjectError, type Entity } from "./project.ts"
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

function fresh(): Project {
  return Project.create(join(mkdtempSync(join(tmpdir(), "soundloop-project-")), "song.soundloop"), score())
}
const delayed = (s: Score): Score => {
  const copy = structuredClone(s)
  copy.patterns[0].notes[1].at = 720
  return copy
}
const pattern = (s: Score): Entity => ({ kind: "pattern", ...s.patterns[0] })
const asset = (hash: string): Entity => ({ kind: "asset", id: "vox", hash })

test("create, head and read round-trip; reopen is durable", () => {
  const p = fresh()
  const head = p.head()
  expect(p.read()).toEqual(score())
  expect(p.read(head)).toEqual(score())
  const reopened = Project.open(p.dir)
  expect(reopened.head()).toBe(head)
  expect(reopened.read()).toEqual(score())
})

test("edit commits a revision, keeps the old branch, rejects stale base, no-op returns base", () => {
  const p = fresh()
  const a = p.head()
  const b = p.edit({ base: a, requestId: "drop-b-delay-01", replace: [pattern(delayed(score()))] })
  expect(b).not.toBe(a)
  expect(p.head()).toBe(b)
  expect(p.read(b).patterns[0].notes[1].at).toBe(720)
  expect(p.read(a).patterns[0].notes[1].at).toBe(480)
  expect(Project.open(p.dir).head()).toBe(b)
  const c = p.edit({ base: b, requestId: "noop-01", replace: [pattern(p.read(b))] })
  expect(c).toBe(b)
  expect(() => p.edit({ base: a, requestId: "stale-01", replace: [] })).toThrow(ProjectError)
  try {
    p.edit({ base: a, requestId: "stale-02", replace: [] })
  } catch (e) {
    expect((e as ProjectError).code).toBe("STALE_REVISION")
    expect((e as ProjectError).head).toBe(b)
  }
})

test("duplicate requestId replays the result; changed payload conflicts", () => {
  const p = fresh()
  const a = p.head()
  const b = p.edit({ base: a, requestId: "dup-01", replace: [pattern(delayed(score()))] })
  expect(p.edit({ base: a, requestId: "dup-01", replace: [pattern(delayed(score()))] })).toBe(b)
  expect(p.head()).toBe(b)
  try {
    p.edit({ base: a, requestId: "dup-01", replace: [] })
    expect.unreachable()
  } catch (e) {
    expect((e as ProjectError).code).toBe("CONFLICT")
  }
})

test("snapshot and restore keep both branches", () => {
  const p = fresh()
  const a = p.head()
  p.snapshot("A")
  const b = p.edit({ base: a, requestId: "delay-02", replace: [pattern(delayed(score()))] })
  p.snapshot("B")
  const restored = p.restore("A", b, "restore-01")
  expect(restored).not.toBe(a)
  expect(p.head()).toBe(restored)
  expect(p.read().patterns[0].notes[1].at).toBe(480)
  expect(p.read(a).patterns[0].notes[1].at).toBe(480)
  expect(p.read(b).patterns[0].notes[1].at).toBe(720)
  const forward = p.restore("B", restored, "restore-02")
  expect(p.head()).toBe(forward)
  expect(p.read().patterns[0].notes[1].at).toBe(720)
})

test("diff reports the delayed note by id", () => {
  const p = fresh()
  const a = p.head()
  const b = p.edit({ base: a, requestId: "delay-03", replace: [pattern(delayed(score()))] })
  const changes = p.diff(a, b)
  expect(changes).toContainEqual({
    kind: "pattern", id: "drop-bass", path: "notes.answer.at", op: "change", from: 480, to: 720,
  })
  expect(p.diff(b, a).some((c) => c.from === 720 && c.to === 480)).toBe(true)
})

test("bad edit is rejected and leaves the project untouched", () => {
  const p = fresh()
  const a = p.head()
  const bad = structuredClone(score())
  bad.patterns[0].notes[1].at = 4000
  expect(() => p.edit({ base: a, requestId: "bad-01", replace: [pattern(bad)] })).toThrow()
  expect(p.head()).toBe(a)
  expect(p.diff(a, a)).toEqual([])
})

test("edit adds, updates and deletes entities and edits bpm", () => {
  const p = fresh()
  const a = p.head()
  const b = p.edit({ base: a, requestId: "add-asset", replace: [asset("f".repeat(64))] })
  expect(p.read(b).assets).toEqual([{ id: "vox", hash: "f".repeat(64) }])
  expect(p.read(a).assets ?? []).toEqual([])
  const c = p.edit({ base: b, requestId: "update-asset", replace: [asset("e".repeat(64))] })
  expect(p.read(c).assets).toEqual([{ id: "vox", hash: "e".repeat(64) }])
  expect(p.read(b).assets?.[0].hash).toBe("f".repeat(64))
  const d = p.edit({ base: c, requestId: "bpm-140", bpm: 140 })
  expect(p.read(d).bpm).toBe(140)
  expect(p.read(d).assets).toEqual([{ id: "vox", hash: "e".repeat(64) }])
  expect(() => p.edit({ base: d, requestId: "bpm-bad", bpm: 0 })).toThrow()
  const e = p.edit({ base: d, requestId: "del-asset", remove: [{ kind: "asset", id: "vox" }] })
  expect(p.read(e).assets ?? []).toEqual([])
  expect(p.read(d).assets?.[0].hash).toBe("e".repeat(64))
  try {
    p.edit({ base: e, requestId: "del-missing", remove: [{ kind: "asset", id: "ghost" }] })
    expect.unreachable()
  } catch (err) {
    expect((err as ProjectError).code).toBe("NO_ENTITY")
  }
})

test("empty edit is a no-op that still records the request", () => {
  const p = fresh()
  const a = p.head()
  expect(p.edit({ base: a, requestId: "noop-empty" })).toBe(a)
  expect(p.head()).toBe(a)
  expect(p.edit({ base: a, requestId: "noop-empty" })).toBe(a)
})

test("bad kinds and bad ids are rejected", () => {
  const p = fresh()
  const a = p.head()
  try {
    p.edit({ base: a, requestId: "kind-bad", replace: [{ kind: "widget", id: "x" } as unknown as Entity] })
    expect.unreachable()
  } catch (err) {
    expect((err as ProjectError).code).toBe("BAD_KIND")
  }
  expect(() =>
    p.edit({ base: a, requestId: "id-blank", replace: [{ kind: "asset", id: "  ", hash: "h" }] }),
  ).toThrow(ProjectError)
  expect(() =>
    p.edit({ base: a, requestId: "id-missing", replace: [{ kind: "asset", hash: "h" } as unknown as Entity] }),
  ).toThrow(ProjectError)
  expect(p.head()).toBe(a)
})

test("prototype keys are ordinary keys", () => {
  const p = fresh()
  const a = p.head()
  expect(p.edit({ base: a, requestId: "constructor", replace: [] })).toBe(a)
  expect(p.edit({ base: a, requestId: "constructor", replace: [] })).toBe(a)
  p.snapshot("__proto__")
  expect(p.restore("__proto__", a, "restore-proto")).toBe(a)
})

test("revision ids guard paths and digests are checked on read", () => {
  const p = fresh()
  const head = p.head()
  expect(() => p.read("../evil")).toThrow(ProjectError)
  const revFile = join(p.dir, "revisions", `${head}.json`)
  const rev = JSON.parse(readFileSync(revFile, "utf8")) as { parent: null; score: string }
  const objFile = join(p.dir, "objects", rev.score)
  const goodObj = readFileSync(objFile, "utf8")
  writeFileSync(objFile, `${goodObj} `)
  expect(() => p.read()).toThrow(/digest/)
  writeFileSync(objFile, goodObj)
  const goodRev = readFileSync(revFile, "utf8")
  writeFileSync(revFile, `${goodRev.trimEnd()}\n`)
  expect(() => p.read(head)).toThrow(/digest/)
})
test("edit rejects overlapping notes at commit", () => {
  const p = fresh()
  const a = p.head()
  const next = score()
  next.tracks[0].clips.push({ pattern: "drop-bass", at: 100, repeats: 1, transpose: 0 })
  expect(() => p.edit({ base: a, requestId: "overlap-01", replace: [{ kind: "track", ...next.tracks[0] }] }))
    .toThrow('Overlapping pitch 41 on track "bass" at tick 100: pattern "drop-bass" note "root" and pattern "drop-bass" note "root"')
  expect(p.head()).toBe(a)
})

const old = () => new Date(Date.now() - 3600_000)

test("reclaims an empty stale lock", () => {
  const p = fresh()
  const lock = join(p.dir, ".lock")
  writeFileSync(lock, "")
  utimesSync(lock, old(), old())
  const b = p.edit({ base: p.head(), requestId: "stale-empty", replace: [pattern(delayed(score()))] })
  expect(p.head()).toBe(b)
  expect(existsSync(lock)).toBe(false)
})

test("a live lock still blocks", () => {
  const p = fresh()
  const lock = join(p.dir, ".lock")
  writeFileSync(lock, `${process.pid}-${Date.now()}-1`)
  utimesSync(lock, old(), old())
  try {
    try {
      p.edit({ base: p.head(), requestId: "live", replace: [] })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectError)
      expect((e as ProjectError).code).toBe("LOCKED")
    }
  } finally { unlinkSync(lock) }
})

test("non-EEXIST lock failures map to DISK_FULL or IO, never LOCKED", () => {
  expect(lockError("/p", Object.assign(new Error("no space left"), { code: "ENOSPC" })).code).toBe("DISK_FULL")
  expect(lockError("/p", Object.assign(new Error("disk quota"), { code: "EDQUOT" })).code).toBe("DISK_FULL")
  const io = lockError("/p", Object.assign(new Error("permission denied"), { code: "EACCES" }))
  expect(io.code).toBe("IO")
  expect(io.message).toContain("permission denied")
  if (process.getuid?.() === 0) return // root ignores directory permissions
  const p = fresh()
  chmodSync(p.dir, 0o555)
  try {
    try {
      p.edit({ base: p.head(), requestId: "io", replace: [] })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectError)
      expect((e as ProjectError).code).toBe("IO")
      expect((e as ProjectError).message).toContain("EACCES")
      expect((e as ProjectError).message).not.toContain("locked")
    }
  } finally { chmodSync(p.dir, 0o755) }
})
