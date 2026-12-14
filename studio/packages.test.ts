import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Packages } from "./packages.ts"
import type { Registry } from "./packages.ts"
import type { Score } from "./types.ts"

const sha = (s: string): string => createHash("sha256").update(s).digest("hex")
const dig = (s: string): string => `sha256-${sha(s)}`

const tempDirs: string[] = []
async function freshCache(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "soundloop-pkg-"))
  tempDirs.push(d)
  return d
}

const ART_A = new TextEncoder().encode("synth-payload-a")
const ART_B = new TextEncoder().encode("synth-payload-b")

function synthRegistry(integrityA = dig("synth-payload-a"), platform = "linux", license = "MIT"): Registry {
  return {
    "house-synth": [
      { version: "1.0.0", integrity: integrityA, license, platform, url: "https://reg.example/synth-1.0.0.tar", summary: "poly synth" },
      { version: "1.1.0", integrity: dig("synth-payload-b"), license, platform, url: "https://reg.example/synth-1.1.0.tar", summary: "poly synth v2" },
    ],
  }
}

function mocks(files: Record<string, Uint8Array>): { fetch: (url: string) => Promise<Uint8Array>; calls: () => number } {
  let n = 0
  return {
    calls: () => n,
    fetch: async (url: string) => {
      n++
      const b = files[url]
      if (!b) throw Error(`404 ${url}`)
      return b
    },
  }
}

afterAll(async () => { await Promise.all(tempDirs.map(d => rm(d, { recursive: true, force: true }))) })

describe("Packages", () => {
  test("search and list over host registry", () => {
    const p = new Packages({ cacheDir: "/tmp/unused", registry: { ...synthRegistry(), "drum-kit": [{ version: "2.0.0", integrity: dig("drums"), license: "ISC", platform: "any", url: "https://reg.example/drums.tar" }] } })
    expect(p.list().map(e => e.id)).toEqual(["drum-kit", "house-synth"])
    expect(p.search("synth").map(e => e.id)).toEqual(["house-synth"])
    expect(p.search("poly").map(e => e.id)).toEqual(["house-synth"])
    expect(p.search("nothing")).toEqual([])
    expect(p.search("  ")).toHaveLength(2)
  })

  test("install verifies digest and activates atomically", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    const hit = await p.install("house-synth", "1.0.0")
    expect(hit.hash).toBe(dig("synth-payload-a"))
    expect(hit.fromCache).toBe(false)
    expect(new TextDecoder().decode(await readFile(join(hit.dir, "artifact")))).toBe("synth-payload-a")
    expect(await p.installed()).toEqual([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }])
    const lock: Score["packages"] = await p.installed() // lock entries feed the project
    expect(lock).toHaveLength(1)
    expect(m.calls()).toBe(1)
  })

  test("cached install re-fetches nothing; offline reuse works", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    await p.install("house-synth", "1.0.0")
    const hit = await p.install("house-synth", "1.0.0")
    expect(hit.fromCache).toBe(true)
    expect(m.calls()).toBe(1)
    // second manager, same cache, offline: still installs from cache
    const off = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", offline: true })
    expect((await off.install("house-synth", "1.0.0")).fromCache).toBe(true)
    // offline cache miss reports missing instead of fetching
    expect(await off.ensure([{ id: "house-synth", version: "1.1.0" }])).toEqual({
      ok: false, missing: [{ id: "house-synth", version: "1.1.0" }],
    })
    expect(m.calls()).toBe(1)
  })

  test("digest mismatch rejects before activation", async () => {
    const cache = await freshCache()
    const p = new Packages({
      cacheDir: cache, platform: "linux",
      registry: synthRegistry(),
      fetch: async () => new TextEncoder().encode("tampered"),
    })
    await expect(p.install("house-synth", "1.0.0")).rejects.toThrow("digest mismatch")
    expect(await p.installed()).toEqual([])
  })

  test("failed update keeps the working version", async () => {
    const cache = await freshCache()
    const good = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: good.fetch })
    await p.install("house-synth", "1.0.0")
    const bad = new Packages({
      cacheDir: cache, platform: "linux", registry: synthRegistry(),
      fetch: async () => new TextEncoder().encode("tampered"),
    })
    await expect(bad.install("house-synth", "1.1.0")).rejects.toThrow("digest mismatch")
    expect(await p.installed()).toEqual([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }])
  })

  test("default version resolves to latest platform-compatible build", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.1.0.tar": ART_B })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    const hit = await p.install("house-synth")
    expect(hit.version).toBe("1.1.0")
  })

  test("rejects platform mismatch, bad license, bad URL, path tricks", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/any.tar": ART_A })
    const base = { cacheDir: cache, platform: "linux" as const, fetch: m.fetch }
    const mac = new Packages({ ...base, registry: { x: [{ version: "1.0.0", integrity: dig("a"), license: "MIT", platform: "macos", url: "https://reg.example/any.tar" }] } })
    await expect(mac.install("x")).rejects.toThrow("no linux build")
    const gpl = new Packages({ ...base, registry: { x: [{ version: "1.0.0", integrity: dig("a"), license: "GPL-3.0", platform: "any", url: "https://reg.example/any.tar" }] } })
    await expect(gpl.install("x")).rejects.toThrow("non-permissive license")
    const http = new Packages({ ...base, registry: { x: [{ version: "1.0.0", integrity: dig("a"), license: "MIT", platform: "any", url: "http://reg.example/any.tar" }] } })
    await expect(http.install("x")).rejects.toThrow("non-https")
    for (const bad of ["../etc", "a/b", ".hidden", "up/row", ""]) {
      await expect(p_install(cache, m, bad)).rejects.toThrow("unsafe package ID")
    }
    await expect(p_install(cache, m, "house-synth", "../x")).rejects.toThrow("unknown version")
    await expect(p_install(cache, m, "house-synth", "9.9.9")).rejects.toThrow("unknown version")
    const trickVer = new Packages({ ...base, registry: { x: [{ version: "1.0/2", integrity: dig("a"), license: "MIT", platform: "any", url: "https://reg.example/any.tar" }] } })
    await expect(trickVer.install("x")).rejects.toThrow("unsafe version string")
  })

  test("ensure reports missing ids/versions without changing the project", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A, "https://reg.example/synth-1.1.0.tar": ART_B })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    const wants = [
      { id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") },
      { id: "house-synth", version: "1.1.0" },
      { id: "drum-kit", version: "2.0.0" },
    ]
    const r = await p.ensure(wants)
    expect(r.ok).toBe(false)
    expect(r.missing).toEqual([{ id: "drum-kit", version: "2.0.0" }])
    expect((await p.installed()).map(e => `${e.id}@${e.version}`).sort()).toEqual(["house-synth@1.0.0", "house-synth@1.1.0"])
    // republished digest: lock pins old hash, registry serves new one -> missing
    const repub = new Packages({ cacheDir: cache, platform: "linux", registry: synthRegistry(dig("tampered")), fetch: m.fetch })
    expect(await repub.ensure([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }]))
      .toEqual({ ok: false, missing: [{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }] })
    // exact lock match: ok, no fetch
    const calls = m.calls()
    expect((await p.ensure(wants.slice(0, 1))).ok).toBe(true)
    expect(m.calls()).toBe(calls)
  })

  test("ensure validates the pinned hash before installing anything", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    await p.install("house-synth", "1.0.0")
    const calls = m.calls()
    // republished: same version, new digest -> the lock pin is no longer satisfiable
    const repub = new Packages({ cacheDir: cache, platform: "linux", registry: synthRegistry(dig("tampered")), fetch: m.fetch })
    expect(await repub.ensure([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }]))
      .toEqual({ ok: false, missing: [{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }] })
    expect(m.calls()).toBe(calls) // pin rejected before any download
    expect(await p.installed()).toEqual([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }]) // cache untouched
  })

  test("replacement swaps the pointer; old content stays immutable", async () => {
    const cache = await freshCache()
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: mocks({ "https://reg.example/synth-1.0.0.tar": ART_A }).fetch })
    const first = await p.install("house-synth", "1.0.0")
    const reg: Registry = { "house-synth": [{ version: "1.0.0", integrity: dig("synth-payload-b"), license: "MIT", platform: "linux", url: "https://reg.example/synth-1.0.0.tar" }] }
    const p2 = new Packages({ cacheDir: cache, registry: reg, platform: "linux", fetch: mocks({ "https://reg.example/synth-1.0.0.tar": ART_B }).fetch })
    const second = await p2.install("house-synth", "1.0.0")
    expect(second.dir).toBe(first.dir)
    expect(second.hash).toBe(dig("synth-payload-b"))
    expect(new TextDecoder().decode(await readFile(join(second.dir, "artifact")))).toBe("synth-payload-b")
    expect(new TextDecoder().decode(await readFile(join(cache, ".objects", sha("synth-payload-a"), "artifact")))).toBe("synth-payload-a")
    expect(await p2.installed()).toEqual([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-b") }])
  })

  test("identical content across versions activates without refetch", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const reg: Registry = {
      "house-synth": [
        { version: "1.0.0", integrity: dig("synth-payload-a"), license: "MIT", platform: "linux", url: "https://reg.example/synth-1.0.0.tar" },
        { version: "2.0.0", integrity: dig("synth-payload-a"), license: "MIT", platform: "linux", url: "https://reg.example/synth-2.0.0.tar" },
      ],
    }
    const p = new Packages({ cacheDir: cache, registry: reg, platform: "linux", fetch: m.fetch })
    await p.install("house-synth", "1.0.0")
    const second = await p.install("house-synth", "2.0.0")
    expect(m.calls()).toBe(1)
    expect(second.fromCache).toBe(true)
    expect(new TextDecoder().decode(await readFile(join(second.dir, "artifact")))).toBe("synth-payload-a")
    expect(await readdir(join(cache, ".objects"))).toHaveLength(1)
  })

  test("concurrent same-version installs share staging safely", async () => {
    const cache = await freshCache()
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const a = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    const b = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    const [r1, r2] = await Promise.all([a.install("house-synth", "1.0.0"), b.install("house-synth", "1.0.0")])
    expect(r1.dir).toBe(r2.dir)
    expect(r1.hash).toBe(dig("synth-payload-a"))
    expect(r2.hash).toBe(dig("synth-payload-a"))
    expect(new TextDecoder().decode(await readFile(join(r1.dir, "artifact")))).toBe("synth-payload-a")
    expect(await a.installed()).toEqual([{ id: "house-synth", version: "1.0.0", hash: dig("synth-payload-a") }])
    expect(await readdir(join(cache, ".objects"))).toHaveLength(1)
    expect(await readdir(join(cache, ".staging"))).toEqual([]) // every stage and temp link was consumed
  })

  test("registry prototype keys are not packages", async () => {
    const p = new Packages({ cacheDir: await freshCache(), registry: synthRegistry(), platform: "linux" })
    await expect(p.install("constructor", "1")).rejects.toThrow("no linux build for constructor")
    expect(await p.ensure([{ id: "constructor", version: "1" }])).toEqual({
      ok: false, missing: [{ id: "constructor", version: "1" }],
    })
  })

  test("activation refuses to delete an existing directory", async () => {
    const cache = await freshCache()
    const dir = join(cache, "house-synth", "1.0.0")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "artifact"), new TextEncoder().encode("legacy-junk"))
    const m = mocks({ "https://reg.example/synth-1.0.0.tar": ART_A })
    const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", fetch: m.fetch })
    await expect(p.install("house-synth", "1.0.0")).rejects.toThrow()
    expect((await lstat(dir)).isDirectory()).toBe(true)
    expect(await readFile(join(dir, "artifact"), "utf8")).toBe("legacy-junk")
  })

  test("default fetch forbids redirects and bounds the download", async () => {
    const cache = await freshCache()
    const real = globalThis.fetch
    let seenInit: RequestInit | undefined
    try {
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        seenInit = init
        return new Response(ART_A)
      }) as unknown as typeof globalThis.fetch
      const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux" })
      const hit = await p.install("house-synth", "1.0.0")
      expect(hit.hash).toBe(dig("synth-payload-a"))
      expect(seenInit?.redirect).toBe("error")
    } finally { globalThis.fetch = real }
  })

  test("default fetch rejects oversized artifacts", async () => {
    const cache = await freshCache()
    const real = globalThis.fetch
    const CHUNK = 24 * 1024 * 1024
    try {
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        pull: (c) => { c.enqueue(new Uint8Array(CHUNK)) },
      }))) as unknown as typeof globalThis.fetch
      const p = new Packages({ cacheDir: cache, registry: synthRegistry(), platform: "linux", maxBytes: 3 * CHUNK })
      await expect(p.install("house-synth", "1.0.0")).rejects.toThrow("too large")
    } finally { globalThis.fetch = real }
  })
})

async function p_install(cache: string, m: { fetch: (url: string) => Promise<Uint8Array> }, id: string, version?: string) {
  const p = new Packages({ cacheDir: cache, platform: "linux", registry: synthRegistry(), fetch: m.fetch })
  return p.install(id, version)
}
