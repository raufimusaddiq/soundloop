// studio/discovery-sfz.property.test.ts — local CLI SFZ import: asset rewriting,
// containment, bounded/validated bytes, built-in gen/ refs, and no MCP path tool.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeWav } from "./wav.ts"
import { Project } from "./project.ts"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { importSfz } from "./sfz-import.ts"
import { instrumentInputs } from "./library.ts"
import { loadInstrument, parseSfz } from "./sfz.ts"
import { FLAC_ST16 } from "./p1-sfz-packs.fixtures.ts"

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const MONO_WAV = encodeWav([Float32Array.from([0.2, -0.2, 0.1, -0.1])], 44100)
const FLAC = new Uint8Array(Buffer.from(FLAC_ST16, "base64"))
const EMPTY_SCORE = { version: 1 as const, bpm: 120, patterns: [], tracks: [{ id: "main", name: "Main", clips: [] }] }

async function withTemp<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "soundloop-sfz-import-"))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe("SFZ import asset mapping", () => {
  exampleTest("local CLI maps default_path, spaced names, FLAC and gen/ atomically", async () => {
    await withTemp(async (dir) => {
      const home = join(dir, "home")
      const bank = join(dir, "bank")
      mkdirSync(join(bank, "Samples"), { recursive: true })
      writeFileSync(join(bank, "Samples", "My Sample.wav"), MONO_WAV)
      writeFileSync(join(bank, "Samples", "bell.flac"), FLAC)
      const sfzPath = join(bank, "kit.sfz")
      writeFileSync(sfzPath, [
        "<control> default_path=Samples/",
        "<global> loop_mode=one_shot",
        "<group> lokey=36 hikey=60 pitch_keycenter=60",
        "<region> sample=My Sample.wav lovel=1 hivel=64",
        "<region> sample=bell.flac lovel=65 hivel=127 pan=-20",
        "<control> default_path=",
        "<region> sample=gen/key_60_soft.wav lokey=61 hikey=72",
      ].join("\n"))

      const sl = new Soundloop(home)
      const created = await sl.call("create", {}) as { session: string }
      const cli = join(import.meta.dir, "cli.ts")
      const proc = Bun.spawn([process.execPath, cli, "import", created.session, sfzPath], {
        env: { ...process.env, SOUNDLOOP_HOME: home },
        stdout: "pipe", stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      const result = JSON.parse(stdout) as { revision: string; asset: string; samples: { name: string; asset: string }[] }
      const wavHash = sha(MONO_WAV), flacHash = sha(FLAC)

      const project = Project.open(join(home, "sessions", created.session))
      const score = project.read()
      const sfzAsset = score.assets?.find(a => a.hash === result.asset)
      expect(sfzAsset?.meta?.role).toBe("sfz")
      expect(score.assets?.find(a => a.hash === wavHash)?.meta?.role).toBe("sample")
      expect(score.assets?.find(a => a.hash === flacHash)?.meta?.role).toBe("sample")
      expect(result.samples).toContainEqual({ name: "Samples/My Sample.wav", asset: wavHash })
      expect(result.samples).toContainEqual({ name: "Samples/bell.flac", asset: flacHash })
      expect(result.samples).toContainEqual({ name: "gen/key_60_soft.wav", asset: "gen/key_60_soft.wav" })

      const mapped = readFileSync(join(project.dir, "assets", result.asset), "utf8")
      expect(mapped).toContain(`sample=${wavHash}`)
      expect(mapped).toContain(`sample=${flacHash}`)
      expect(mapped).toContain("sample=gen/key_60_soft.wav")
      expect(mapped).not.toContain("My Sample")
      expect(mapped).not.toContain("Samples/")
      expect(mapped).not.toContain("bell.flac")
      const parsed = parseSfz(mapped)
      expect(parsed.regions.map(r => r.sample)).toEqual([wavHash, flacHash, "gen/key_60_soft.wav"])
      expect(parsed.regions[1]!.pan).toBe(-20)

      const rev = project.edit({
        base: project.head(), requestId: "add-ms",
        replace: [{ kind: "device", id: "ms", type: "stock.multisampler", asset: result.asset, params: {} }],
      })
      const inst = instrumentInputs(project, rev, 48000).get("ms")!
      expect(inst.regions).toHaveLength(3)
    })
  }, 30000)

  exampleTest("gen/-only SFZ imports without files and renders built-ins", async () => {
    await withTemp((dir) => {
      const p = Project.create(join(dir, "p"), EMPTY_SCORE)
      const sfzPath = join(dir, "gen.sfz")
      writeFileSync(sfzPath, "<region> sample=gen/key_60_soft.wav lokey=60 hikey=60")
      const res = importSfz(p, sfzPath, p.head(), "gen")
      expect(res.samples).toEqual([{ name: "gen/key_60_soft.wav", asset: "gen/key_60_soft.wav" }])
      const text = readFileSync(join(p.dir, "assets", res.asset), "utf8")
      expect(parseSfz(text).regions[0]!.sample).toBe("gen/key_60_soft.wav")
      expect(loadInstrument({ name: "gen", sfz: text }, 48000).regions).toHaveLength(1)
    })
  })

  exampleTest("rejects traversal, absolute paths, unsafe symlinks, include and bad bytes atomically", async () => {
    await withTemp((dir) => {
      const p = Project.create(join(dir, "p"), EMPTY_SCORE)
      const bank = join(dir, "bank")
      mkdirSync(bank)
      const outside = join(dir, "outside.wav")
      writeFileSync(outside, MONO_WAV)
      writeFileSync(join(bank, "good.wav"), MONO_WAV)
      writeFileSync(join(bank, "bad.wav"), new TextEncoder().encode("not a wave"))
      const outsideSfz = join(dir, "outside.sfz")
      writeFileSync(outsideSfz, `<region> sample=${outside}`)
      const trySymlink = (target: string, path: string): boolean => {
        try { symlinkSync(target, path); return true } catch (err) {
          if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return false
          throw err
        }
      }
      const canSymlinkSample = trySymlink(outside, join(bank, "link.wav"))
      const canSymlinkSfz = trySymlink(outsideSfz, join(bank, "link.sfz"))
      const head = p.head()
      const cases: [string, string | null][] = [
        ["traversal", "<region> sample=../outside.wav"],
        ["absolute", `<region> sample=${outside}`],
        ...(canSymlinkSample ? [["symlink", "<region> sample=link.wav"] as [string, string]] : []),
        ["include", "#include other.sfz\n<region> sample=good.wav"],
        ["bad bytes", "<region> sample=bad.wav"],
        ...(canSymlinkSfz ? [["symlinked SFZ", null] as [string, null]] : []),
      ]
      cases.forEach(([name, text], i) => {
        const sfzPath = name === "symlinked SFZ" ? join(bank, "link.sfz") : join(bank, `${i}-${name}.sfz`)
        if (text !== null) writeFileSync(sfzPath, text)
        expect(() => importSfz(p, sfzPath, head, `r-${i}`)).toThrow()
        expect(p.head()).toBe(head)
        expect(existsSync(join(p.dir, "assets")) ? readdirSync(join(p.dir, "assets")) : []).toEqual([])
      })
    })
  })

  exampleTest("bounded inputs reject oversized SFZ, sample, total, count and mapped output", async () => {
    await withTemp((dir) => {
      const p = Project.create(join(dir, "p"), EMPTY_SCORE)
      const bank = join(dir, "bank")
      mkdirSync(bank)
      writeFileSync(join(bank, "good.wav"), MONO_WAV)
      const sfzPath = join(bank, "bounded.sfz")
      writeFileSync(sfzPath, "<region> sample=good.wav")
      const head = p.head()
      const bad: Parameters<typeof importSfz>[4][] = [
        { maxSfzBytes: 5 },
        { maxSampleBytes: MONO_WAV.length - 1 },
        { maxTotalBytes: MONO_WAV.length - 1 },
        { maxSamples: 0 },
        { maxMappedBytes: 5 },
      ]
      bad.forEach((options, i) => {
        expect(() => importSfz(p, sfzPath, head, `b-${i}`, options)).toThrow()
        expect(p.head()).toBe(head)
        expect(existsSync(join(p.dir, "assets")) ? readdirSync(join(p.dir, "assets")) : []).toEqual([])
      })
    })
  })

  exampleTest("MCP tools expose no local import/path command", async () => {
    expect(Object.hasOwn(tools, "import")).toBe(false)
    const response = await dispatch(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), tools,
      async () => { throw Error("unused") },
    ) as { result: { tools: { name: string; inputSchema: unknown }[] } }
    const names = response.result.tools.map(t => t.name)
    expect(names).not.toContain("import")
    expect(names).toContain("sfz.import")
    expect(Object.keys(tools["sfz.import"].inputSchema.properties as object).sort()).toEqual(["base", "requestId", "session", "sfz"])
    const listed = response.result.tools.find(t => t.name === "asset.adopt")!
    expect(JSON.stringify(listed.inputSchema)).not.toMatch(/path|file/i)
  })
})
