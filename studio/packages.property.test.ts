// Pointer activation in the package cache (studio/packages.ts), on the real file system.
//
// Linux/macOS run every scenario twice: with the native symlink pointers, and with
// `pointers: "junction"`, which drives the Windows swap protocol (park old pointer, move new one
// in, retry, sweep) over plain symlinks. On a Windows runner the same scenarios run against real
// directory junctions, which is the only place junction/unlink/rmdir/rename semantics are
// really exercised; `removeLink` and the "real directory" cases are what would delete or
// corrupt the shared object store if a pointer were ever removed recursively.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { lstat, readdir, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { Packages, removeLink, type PointerStyle, type Registry } from "./packages.ts"

const here = import.meta.dir
const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex")
const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const STYLES: PointerStyle[] = process.platform === "win32" ? ["junction"] : ["symlink", "junction"]

const roots: string[] = []
const tmp = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), `soundloop-pkg-${name}-`))
  roots.push(d)
  return d
}
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }) })

const registry = (id: string, version: string, payload: Uint8Array): Registry => ({
  [id]: [{ version, integrity: `sha256-${sha(payload)}`, license: "MIT", platform: "any", url: "https://example.invalid/pkg.bin" }],
})
const lockOf = (id: string, version: string, payload: Uint8Array) => ({ id, version, hash: `sha256-${sha(payload)}` })
const staging = (cache: string): string[] => { try { return readdirSync(join(cache, ".staging")) } catch { return [] } }
const objects = (cache: string): string[] => readdirSync(join(cache, ".objects")).sort()
const objectBytes = (cache: string, payload: Uint8Array): string => readFileSync(join(cache, ".objects", sha(payload), "artifact"), "utf8")

describe("removeLink: removes the pointer, never what it points at", () => {
  exampleTest("a link to a populated directory is removed and the directory survives untouched", async () => {
    const root = tmp("rl")
    const target = join(root, "object")
    mkdirSync(join(target, "nested", "deeper"), { recursive: true })
    writeFileSync(join(target, "artifact"), "payload")
    writeFileSync(join(target, "nested", "deeper", "leaf.bin"), "leaf")
    const link = join(root, "ptr")
    await symlink(target, link, "junction")
    expect(readdirSync(link)).toContain("artifact")

    await removeLink(link)

    expect(existsSync(link)).toBe(false)
    expect(() => lstatSync(link)).toThrow()
    expect(readFileSync(join(target, "artifact"), "utf8")).toBe("payload")
    expect(readFileSync(join(target, "nested", "deeper", "leaf.bin"), "utf8")).toBe("leaf")
  })

  exampleTest("a missing path is not an error", async () => {
    await removeLink(join(tmp("rl-missing"), "nope"))
  })

  exampleTest("a real directory (even an empty one) or file is refused and left intact", async () => {
    const root = tmp("rl-real")
    const dir = join(root, "dir")
    mkdirSync(join(dir, "sub"), { recursive: true })
    writeFileSync(join(dir, "sub", "keep.txt"), "keep")
    await expect(removeLink(dir)).rejects.toThrow()
    expect(readFileSync(join(dir, "sub", "keep.txt"), "utf8")).toBe("keep")

    const empty = join(root, "empty")
    mkdirSync(empty)
    await expect(removeLink(empty)).rejects.toThrow()
    expect(existsSync(empty)).toBe(true)

    const file = join(root, "file")
    writeFileSync(file, "x")
    await expect(removeLink(file)).rejects.toThrow()
    expect(readFileSync(file, "utf8")).toBe("x")
  })
})

for (const style of STYLES) {
  describe(`pointer activation (${style})`, () => {
    const mk = (cache: string, id: string, version: string, payload: Uint8Array, extra: Partial<ConstructorParameters<typeof Packages>[0]> = {}) => {
      const stats = { fetches: 0 }
      const pkgs = new Packages({
        cacheDir: cache, registry: registry(id, version, payload), pointers: style,
        fetch: async () => { stats.fetches++; return payload }, ...extra,
      })
      return { pkgs, stats }
    }
    const V1 = enc("artifact-one"), V2 = enc("artifact-two")

    exampleTest("re-pointing swaps the version, keeps every object, and leaves no staging debris", async () => {
      const cache = tmp("repoint")
      // `sibling@1.0.0` shares V1's object with `pack@1.0.0`: deleting it through the old pointer would break both.
      await mk(cache, "sibling", "1.0.0", V1).pkgs.install("sibling")
      await mk(cache, "pack", "1.0.0", V1).pkgs.install("pack")
      const next = mk(cache, "pack", "1.0.0", V2)
      const done = await next.pkgs.install("pack", "1.0.0")
      expect(done.fromCache).toBe(false)

      expect(readFileSync(join(done.dir, "artifact"), "utf8")).toBe("artifact-two")
      expect(objects(cache)).toEqual([sha(V1), sha(V2)].sort())
      expect(objectBytes(cache, V1)).toBe("artifact-one")
      expect(objectBytes(cache, V2)).toBe("artifact-two")
      const reader = mk(cache, "pack", "1.0.0", V2).pkgs
      expect(reader.read(lockOf("pack", "1.0.0", V2))).toEqual(V2)
      expect(() => reader.read(lockOf("pack", "1.0.0", V1))).toThrow(/pinned digest/)
      expect(mk(cache, "sibling", "1.0.0", V1).pkgs.read(lockOf("sibling", "1.0.0", V1))).toEqual(V1)
      expect((await reader.installed()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { ...lockOf("pack", "1.0.0", V2) }, { ...lockOf("sibling", "1.0.0", V1) },
      ])
      expect(staging(cache)).toEqual([])
    })

    exampleTest("activating a digest that is already active never swaps (no gap), even when installs race", async () => {
      const cache = tmp("same")
      let gaps = 0
      const { pkgs } = mk(cache, "pack", "1.0.0", V1, { onRetargetGap: () => { gaps++ } })
      const results = await Promise.all(Array.from({ length: 8 }, () => pkgs.install("pack", "1.0.0")))
      for (const r of results) expect(readFileSync(join(r.dir, "artifact"), "utf8")).toBe("artifact-one")
      expect((await pkgs.install("pack", "1.0.0")).fromCache).toBe(true)
      expect(gaps).toBe(0)
      expect(staging(cache)).toEqual([])
      expect(objects(cache)).toEqual([sha(V1)])
    })

    exampleTest("installers with different pinned digests racing for one id@version all settle on a whole pointer", async () => {
      const cache = tmp("race")
      await mk(cache, "pack", "1.0.0", V1).pkgs.install("pack")
      const a = mk(cache, "pack", "1.0.0", V1).pkgs
      const b = mk(cache, "pack", "1.0.0", V2).pkgs
      for (let round = 0; round < 10; round++) {
        const out = await Promise.all([a.install("pack", "1.0.0"), b.install("pack", "1.0.0"), a.install("pack", "1.0.0"), b.install("pack", "1.0.0")])
        expect(out.length).toBe(4)
        const now = (await b.installed())
        expect(now.length).toBe(1) // a pointer always exists afterwards
        expect([sha(V1), sha(V2)]).toContain(now[0]!.hash.slice(7))
      }
      expect(staging(cache)).toEqual([])
      expect(objectBytes(cache, V1)).toBe("artifact-one")
      expect(objectBytes(cache, V2)).toBe("artifact-two")
    })

    exampleTest("a real directory at the pointer path is never replaced or deleted", async () => {
      const cache = tmp("legacy")
      const legacy = join(cache, "pack", "1.0.0")
      mkdirSync(join(legacy, "inner"), { recursive: true })
      writeFileSync(join(legacy, "artifact"), "legacy bytes")
      writeFileSync(join(legacy, "inner", "extra"), "extra")
      await expect(mk(cache, "pack", "1.0.0", V1).pkgs.install("pack")).rejects.toThrow()
      expect(readFileSync(join(legacy, "artifact"), "utf8")).toBe("legacy bytes")
      expect(readFileSync(join(legacy, "inner", "extra"), "utf8")).toBe("extra")
      expect(lstatSync(legacy).isDirectory()).toBe(true)
      expect(staging(cache)).toEqual([])
      expect(objectBytes(cache, V1)).toBe("artifact-one") // the verified object itself is stored; only activation is refused
    })
  })
}

describe("pointer kind per platform", () => {
  exampleTest("default pointers are junctions on Windows (absolute) and relative symlinks elsewhere", async () => {
    const cache = tmp("default")
    const payload = enc("kind-check")
    const pkgs = new Packages({ cacheDir: cache, registry: registry("kind", "1.0.0", payload), fetch: async () => payload })
    await pkgs.install("kind")
    const target = readlinkSync(join(cache, "kind", "1.0.0"))
    if (process.platform === "win32") {
      expect(isAbsolute(target)).toBe(true)
      expect(target.replace(/[\\/]+$/, "").endsWith(sha(payload))).toBe(true)
    } else {
      expect(target).toBe(join("..", ".objects", sha(payload)))
    }
    expect(readFileSync(join(cache, "kind", "1.0.0", "artifact"))).toEqual(Buffer.from(payload))
  })

  exampleTest("rejects unknown pointer styles", () => {
    expect(() => new Packages({ cacheDir: tmp("style"), registry: {}, pointers: "hardlink" as PointerStyle })).toThrow(/pointer style/)
  })
})

// The Windows swap protocol only (parked pointers are ignored by symlink pointers, which never have a gap).
describe("junction re-point: readers, crashes and recovery", () => {
  const V1 = enc("artifact-one"), V2 = enc("artifact-two")
  const mk = (cache: string, payload: Uint8Array, extra: Partial<ConstructorParameters<typeof Packages>[0]> = {}) => {
    const stats = { fetches: 0 }
    const pkgs = new Packages({
      cacheDir: cache, registry: registry("pack", "1.0.0", payload), pointers: "junction",
      fetch: async () => { stats.fetches++; return payload }, ...extra,
    })
    return { pkgs, stats }
  }
  const ptr = (cache: string): string => join(cache, "pack", "1.0.0")
  const parked = (cache: string): string[] => staging(cache).filter(n => n.startsWith("old-"))

  exampleTest("a failed second step restores the previous pointer and cleans up; one transient failure is retried", async () => {
    const cache = tmp("rollback")
    await mk(cache, V1).pkgs.install("pack")

    let fail = 1
    const flaky = mk(cache, V2, { onRetargetGap: () => { if (fail-- > 0) throw Error("injected: rename failed") } })
    expect(readFileSync(join((await flaky.pkgs.install("pack")).dir, "artifact"), "utf8")).toBe("artifact-two")
    expect(staging(cache)).toEqual([])

    // Back to V1, but now every attempt fails: the active version must stay V2 and stay readable.
    let attempts = 0
    const broken = mk(cache, V1, { onRetargetGap: () => { attempts++; throw Error("injected: always fails") } })
    await expect(broken.pkgs.install("pack")).rejects.toThrow(/injected: always fails/)
    expect(attempts).toBeGreaterThan(1)
    expect(broken.pkgs.read(lockOf("pack", "1.0.0", V2))).toEqual(V2)
    expect(await broken.pkgs.installed()).toEqual([lockOf("pack", "1.0.0", V2)])
    expect(staging(cache)).toEqual([])
    expect(objects(cache)).toEqual([sha(V1), sha(V2)].sort())
  }, 20_000)

  exampleTest("async readers wait out the gap instead of reporting the package missing", async () => {
    const cache = tmp("gap-async")
    await mk(cache, V1).pkgs.install("pack")

    let entered!: () => void
    const inGap = new Promise<void>(r => { entered = r })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const swapper = mk(cache, V2, { onRetargetGap: async () => { entered(); await gate } })
    const swapping = swapper.pkgs.install("pack")
    await inGap

    // Documented semantics: in the gap the pointer does not exist and the old one is parked.
    await expect(lstat(ptr(cache))).rejects.toMatchObject({ code: "ENOENT" })
    expect(parked(cache).length).toBe(1)

    const reader = mk(cache, V2)
    // The same event loop must still be able to read pinned bytes while this
    // install is suspended. Waiting for the installer here would deadlock.
    expect(reader.pkgs.read(lockOf("pack", "1.0.0", V1))).toEqual(V1)
    expect(reader.pkgs.read(lockOf("pack", "1.0.0", V2))).toEqual(V2)
    let listed = false, probed = false
    const list = reader.pkgs.installed().then(r => { listed = true; return r })
    const probe = reader.pkgs.install("pack").then(r => { probed = true; return r })
    await sleep(150)
    expect(listed).toBe(false) // both are waiting for the swap, not racing past it
    expect(probed).toBe(false)

    release()
    await swapping
    expect(await list).toEqual([lockOf("pack", "1.0.0", V2)])
    const hit = await probe
    expect(hit.fromCache).toBe(true) // saw the finished pointer; did not fetch or swap again
    expect(reader.stats.fetches).toBe(0)
    expect(staging(cache)).toEqual([])
  })

  exampleTest("sync read() in another process blocks through the gap and returns the new bytes", async () => {
    const cache = tmp("gap-sync")
    await mk(cache, V1).pkgs.install("pack")
    const script = join(tmp("gap-sync-script"), "swap.ts")
    writeFileSync(script, `
      const [, , mod, cache, version, text] = process.argv
      const { Packages } = await import(mod)
      const payload = new TextEncoder().encode(text)
      const hex = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
      const pkgs = new Packages({
        cacheDir: cache, pointers: "junction", fetch: async () => payload,
        registry: { pack: [{ version, integrity: "sha256-" + hex, license: "MIT", platform: "any", url: "https://example.invalid/p" }] },
        onRetargetGap: async () => { console.log("gap"); await new Promise(r => setTimeout(r, 600)) },
      })
      await pkgs.install("pack", version)
      console.log("done")
    `)
    const child = Bun.spawn([process.execPath, script, pathToFileURL(join(here, "packages.ts")).href, cache, "1.0.0", "artifact-two"], { stdout: "pipe", stderr: "pipe" })
    try {
      // Wait for the child to report that it is inside the gap.
      const reader = child.stdout.getReader()
      let seen = ""
      const deadline = Date.now() + 20_000
      while (!seen.includes("gap") && Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done) break
        seen += new TextDecoder().decode(value)
      }
      expect(seen).toContain("gap")
      expect(() => lstatSync(ptr(cache))).toThrow() // really in the gap
      expect(parked(cache).length).toBe(1)

      const started = Date.now()
      const bytes = mk(cache, V2).pkgs.read(lockOf("pack", "1.0.0", V2))
      const waited = Date.now() - started
      expect(new TextDecoder().decode(bytes)).toBe("artifact-two")
      expect(waited).toBeGreaterThan(50) // it did wait for the other process's swap
      expect(await child.exited).toBe(0)
    } finally {
      child.kill()
    }
    expect(staging(cache)).toEqual([])
  }, 60_000)

  // A hard crash cannot be injected into the swap itself, so build the state it leaves behind:
  // old pointer parked in .staging, no pointer at <id>/<version>, no cleanup.
  const crashInGap = async (cache: string, ageMs: number): Promise<void> => {
    const { rename } = await import("node:fs/promises")
    await mk(cache, V1).pkgs.install("pack")
    await rename(ptr(cache), join(cache, ".staging", `old-${Date.now() - ageMs}-${randomUUID()}`))
  }

  exampleTest("after a crash in the gap: reads fail boundedly, install() rebuilds the pointer without downloading", async () => {
    const cache = tmp("crash-fresh")
    await crashInGap(cache, 0)
    const pkgs = mk(cache, V1)

    const started = Date.now()
    expect(() => pkgs.pkgs.read(lockOf("pack", "1.0.0", V1))).toThrow(/not installed/)
    expect(Date.now() - started).toBeLessThan(5000) // waited for a swap that never finishes, then gave up
    expect(await pkgs.pkgs.installed()).toEqual([])

    const healed = await pkgs.pkgs.install("pack")
    expect(pkgs.stats.fetches).toBe(0) // object was still in the store
    expect(readFileSync(join(healed.dir, "artifact"), "utf8")).toBe("artifact-one")
    expect(pkgs.pkgs.read(lockOf("pack", "1.0.0", V1))).toEqual(V1)
    expect(objectBytes(cache, V1)).toBe("artifact-one")
  }, 20_000)

  exampleTest("a stale parked pointer is ignored by readers and swept by the next activation", async () => {
    const cache = tmp("crash-stale")
    await crashInGap(cache, 60_000)
    const pkgs = mk(cache, V1)

    const started = Date.now()
    expect(() => pkgs.pkgs.read(lockOf("pack", "1.0.0", V1))).toThrow(/not installed/)
    expect(await pkgs.pkgs.installed()).toEqual([])
    expect(Date.now() - started).toBeLessThan(500) // no swap can be in flight: no waiting
    expect(parked(cache).length).toBe(1)

    await pkgs.pkgs.install("pack")
    expect(parked(cache)).toEqual([]) // swept: only a link, the object was never touched
    expect(objectBytes(cache, V1)).toBe("artifact-one")
    expect(pkgs.pkgs.read(lockOf("pack", "1.0.0", V1))).toEqual(V1)
  })

  exampleTest("a live swap's parked pointer is not swept by an unrelated activation", async () => {
    const cache = tmp("crash-live")
    await mk(cache, V1).pkgs.install("pack")
    let sweepProbe: Promise<unknown> | undefined
    // While `pack` is mid-swap, another package activates (and runs its own sweep).
    const other = enc("other-bytes")
    const swapper = mk(cache, V2, {
      onRetargetGap: async () => {
        const o = new Packages({ cacheDir: cache, registry: registry("other", "1.0.0", other), pointers: "junction", fetch: async () => other })
        sweepProbe = o.install("other")
        await sweepProbe
        expect(parked(cache).length).toBe(1)
      },
    })
    await swapper.pkgs.install("pack")
    await sweepProbe
    expect(readFileSync(join(ptr(cache), "artifact"), "utf8")).toBe("artifact-two")
    expect(staging(cache)).toEqual([])
  })
})

describe("package cache listing", () => {
  exampleTest("directories under dot-names and pointers into the store are the only things listed", async () => {
    const cache = tmp("list")
    const payload = enc("listed")
    const pkgs = new Packages({ cacheDir: cache, registry: registry("listed", "1.2.3", payload), fetch: async () => payload })
    await pkgs.install("listed")
    mkdirSync(join(cache, "legacy", "9.9.9"), { recursive: true }) // legacy real directory: not an installed package
    expect(await pkgs.installed()).toEqual([lockOf("listed", "1.2.3", payload)])
    expect((await readdir(join(cache, ".objects"))).sort()).toEqual([sha(payload)])
  })
})
