import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import { readZip } from "./dawproject.ts"
import { importAsset } from "./library.ts"

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

async function sessionForTest(source?: string) {
  const root = mkdtempSync(join(tmpdir(), "sl-post-"))
  const host = new Soundloop(root)
  const { session, revision } = await host.call("create", { source: source ?? `return {
    version:1,bpm:120,sections:[{startBar:1,role:"hook"},{startBar:2,role:"break"}],
    tracks:[{id:"keys",name:"Keys",clips:[{pattern:"p",at:0,repeats:2,transpose:0}]}],
    patterns:[{id:"p",length:3840,notes:[{id:"n",at:240,duration:2400,pitch:60,velocity:90}]}],
    devices:[{id:"v",type:"dsl",source:"function voice(v,p,s,d){return 0.12*Math.sin(6.283185*v.freq*v.age)*v.gate}"}],
    chains:[{id:"c",owner:"keys",order:["v"]}]
  }` }) as { session: string; revision: string }
  const project = host.sessions.attach(session)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { session, ...args } } }), tools, host.call.bind(host)) as {
        result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> }
      }
    if (response.result.isError) throw Error(response.result.content[0].text)
    return response.result.structuredContent
  }
  return { root, host, session, call, project, revision, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const stemScore = `return {
  version:1,bpm:120,
  patterns:[
    {id:"pm",length:960,notes:[{id:"m",at:0,duration:480,pitch:60,velocity:100}]},
    {id:"pd",length:960,notes:[{id:"d",at:0,duration:480,pitch:67,velocity:100}]}
  ],
  tracks:[
    {id:"music",name:"Music",clips:[{pattern:"pm",at:0,repeats:2,transpose:0}]},
    {id:"dialogue",name:"Dialogue",clips:[{pattern:"pd",at:0,repeats:2,transpose:0}]}
  ]
}`

function zipJson(entries: ReturnType<typeof readZip>, name: string): unknown {
  const entry = entries.find((e) => e.name === name)
  if (!entry) throw Error(`missing zip entry ${name}`)
  return JSON.parse(new TextDecoder().decode(entry.data))
}

function assertSafeZipPaths(entries: ReturnType<typeof readZip>) {
  const seen = new Set<string>()
  for (const entry of entries) {
    expect(entry.name.length).toBeGreaterThan(0)
    expect(entry.name.includes("\\")).toBe(false)
    expect(entry.name.startsWith("/")).toBe(false)
    expect(/^[A-Za-z]:/.test(entry.name)).toBe(false)
    for (const part of entry.name.split("/")) expect(part && part !== "." && part !== "..").toBe(true)
    expect(seen.has(entry.name)).toBe(false)
    seen.add(entry.name)
  }
}

propTest("fresh-vs-cached-WAV-and-restored-take-through-MCP", { maxRuns: 3 }, property(
  gen.int({ min: 48001, max: 65000 }), async untilFrame => {
    const { call, project, revision, cleanup } = await sessionForTest()
    try {
      const first = await call("bounce", { untilFrame })
      expect(first.verification).toBeUndefined()
      const checked = await call("bounce", { untilFrame, verifyCache: true })
      expect(checked).toMatchObject({ job: first.job, id: first.id,
        verification: { identical: true, warmId: first.id, coldId: first.id } })
      const audio = first.id
      expect(await call("diagnose", { audio })).toMatchObject({ source: audio, report: expect.any(Object) })
      const bypass = await call("denoise", { audio, strength: 0 })
      expect(bypass.id).toBe(audio)
      const take = await call("denoise", { audio, strength: 0.4 })
      expect(take.source).toBe(audio)
      expect(take.id).not.toBe(audio)
      expect(project.head()).toBe(revision)
      const bytes = readFileSync(join(project.dir, take.name as string))
      expect(decodeWav(bytes).channels[0].length).toBe(untilFrame)
      const args = { audio: take.id, base: revision, requestId: "adopt-1" }
      const saved = await call("asset.adopt", args)
      expect(saved.asset).toBe(take.id)
      expect(await call("asset.adopt", args)).toEqual(saved)
      expect(project.read().assets?.map(a => a.hash)).toEqual([take.id as string])
      expect(readFileSync(join(project.dir, "assets", take.id as string)).equals(bytes)).toBe(true)
      expect(project.read().tracks).toEqual(project.read(revision).tracks)
      expect(await call("diagnose", { audio: take.id })).toMatchObject({ source: take.id, report: expect.any(Object) })
      await expect(call("asset.adopt", { audio: take.id, base: saved.revision, requestId: "adopt-2" }))
        .rejects.toThrow(/already in the library/)
    } finally { cleanup() }
  }))

test("baku ZIP carries aligned float stems, verified ops/cues and never reuses older paths", async () => {
  const { root, call, project, revision, cleanup } = await sessionForTest(stemScore)
  try {
    const args = { tracks: ["music", "dialogue"], roles: { dialogue: "dialogue" },
      fps: "24000/1001", startTimecode: "00:00:05:00", maxSeconds: 0.35 }
    const first = await call("baku", args)
    expect(first.next).toContain("--ops @ops.json")
    expect(first.frames).toBeGreaterThan(0)
    expect(first.sampleRate).toBe(48000)
    const firstStems = first.stems as { id: string; tap: string; role: string; source: string; filename: string;
      sha256: string; samples: number; pictureFrames: number; timecode: string; at: number }[]
    expect(firstStems.map(s => s.tap)).toEqual(["music", "dialogue"])
    expect(first.files).toEqual(firstStems.map(s => s.source))
    const firstZip = readZip(readFileSync(join(project.dir, first.name as string)))
    assertSafeZipPaths(firstZip)
    const ops = zipJson(firstZip, "ops.json") as { op: string; stem: Record<string, unknown> }[]
    const cues = zipJson(firstZip, "cues.json") as Record<string, unknown>
    expect(cues.stems).toEqual(firstStems)
    expect(cues.files).toEqual(first.files)
    expect(ops).toHaveLength(2)
    const expectedRoles: Record<string, string> = { music: "music", dialogue: "dialogue" }
    const bySource = new Map(firstZip.map(e => [e.name, e]))
    for (const op of ops) {
      expect(op.op).toBe("stem.set")
      const stem = op.stem
      expect(stem.media).toBeUndefined()
      expect(stem.source).toMatch(/^sl-\d+-[a-f0-9]{64}\.wav$/)
      expect(stem.samples).toBe(first.frames as number)
      expect(stem.source_in ?? 0).toBe(0)
      const entry = firstStems.find(s => s.source === stem.source)
      expect(entry).toBeDefined()
      expect(stem.at).toBe(entry!.at)
      expect(stem.at).toBeGreaterThan(0)
      const file = bySource.get(stem.source as string)
      expect(file).toBeDefined()
      expect(sha256(file!.data)).toBe(stem.sha256 as string)
      const wav = decodeWav(file!.data)
      expect(wav.sampleRate).toBe(48000)
      expect(wav.info!.format).toBe("float32")
      expect(wav.channels).toHaveLength(2)
      expect(wav.channels[0]!.length).toBe(first.frames as number)
      expect(wav.channels[0]!.some(x => x !== 0)).toBe(true)
      expect(entry!.filename).toBe(entry!.source)
      expect(entry!.sha256).toBe(stem.sha256 as string)
      expect(entry!.samples).toBe(first.frames as number)
      expect(entry!.id.length).toBeGreaterThan(0)
      expect(entry!.timecode).toMatch(/^\d{2}:\d{2}:\d{2}[:;]\d{2}$/)
      expect(entry!.pictureFrames).toBeGreaterThan(0)
    }
    const stemsBySource = new Map(firstStems.map(s => [s.source, s.tap]))
    for (const op of ops) {
      const tap = stemsBySource.get(op.stem.source as string)!
      expect(op.stem.role).toBe(expectedRoles[tap])
    }
    const firstDigests = new Map(firstZip.filter(e => e.name.endsWith(".wav")).map(e => [e.name, sha256(e.data)]))
    expect(firstDigests.size).toBe(2)

    const edited = await call("edit", { base: revision, requestId: "baku-rev2", replace: [
      { kind: "pattern", id: "pm", length: 960, notes: [{ id: "m", at: 0, duration: 240, pitch: 72, velocity: 100 }] },
    ] })
    const second = await call("baku", args)
    expect(second.revision).not.toBe(first.revision)
    const secondZip = readZip(readFileSync(join(project.dir, second.name as string)))
    assertSafeZipPaths(secondZip)
    const secondDigests = new Map(secondZip.filter(e => e.name.endsWith(".wav")).map(e => [e.name, sha256(e.data)]))
    expect(secondDigests.size).toBe(2)
    let changedPaths = 0
    for (const [name, hash] of secondDigests) {
      if (firstDigests.has(name)) expect(firstDigests.get(name)).toBe(hash)
      else changedPaths++
    }
    expect(changedPaths).toBeGreaterThan(0)
    for (const [name] of firstDigests) {
      if (!secondDigests.has(name)) changedPaths++
    }
    expect(changedPaths).toBeGreaterThan(0)
    expect(JSON.stringify(zipJson(secondZip, "cues.json"))).toContain("24000/1001")
    expect((zipJson(firstZip, "cues.json") as { startTimecode: string }).startTimecode).toBe("00:00:05:00")
    const firstCues = zipJson(firstZip, "cues.json") as { samples: number; stems: { timecode: string }[]; files: string[] }
    expect(firstCues.samples).toBe(first.frames as number)
    expect(firstCues.stems[0]!.timecode).toBe("00:00:05:00")
    expect(firstCues.files).toEqual(firstStems.map(s => s.source))

    const master = await call("baku", { maxSeconds: 0.25 })
    const masterStems = master.stems as { tap: string; source: string; filename: string; sha256: string; samples: number }[]
    expect(masterStems.map(s => s.tap)).toEqual(["master"])
    expect(masterStems[0]!.source).toMatch(/^sl-0-[a-f0-9]{64}\.wav$/)
    expect(master.files).toEqual([masterStems[0]!.source])
    const masterZip = readZip(readFileSync(join(project.dir, master.name as string)))
    assertSafeZipPaths(masterZip)
    const masterWav = masterZip.find(e => e.name === masterStems[0]!.source)!
    expect(sha256(masterWav.data)).toBe(masterStems[0]!.sha256)
    expect(decodeWav(masterWav.data).channels[0]!.length).toBe(master.frames as number)

    const revised = await call("edit", { base: edited.revision, requestId: "baku-unsafe", replace: [
      { kind: "track", id: "../evil", name: "Evil", clips: [{ pattern: "pm", at: 0, repeats: 1, transpose: 0 }] },
    ] })
    const unsafe = await call("baku", { tracks: ["../evil"], maxSeconds: 0.2 })
    expect(unsafe.revision).toBe(revised.revision)
    assertSafeZipPaths(readZip(readFileSync(join(project.dir, unsafe.name as string))))

    const session = project.dir.split("/").pop()!
    const cli = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "artifact-path", session, unsafe.id as string, "--raw"],
      cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root },
    })
    expect(cli.exitCode).toBe(0)
    expect(cli.stdout.toString().trim()).toBe(join(project.dir, unsafe.name as string))
  } finally { cleanup() }
}, 60000)

test("artifact-path resolves compressed and handoff extensions only for safe IDs", async () => {
  const { root, session, project, cleanup } = await sessionForTest()
  try {
    const cases = [["a".repeat(64), "m4a"], ["b".repeat(64), "mp3"], ["c".repeat(64), "zip"]] as const
    for (const [id, ext] of cases) await Bun.write(join(project.dir, "exports", `${id}.${ext}`), `dummy-${ext}`)
    const run = (artifact: string) => Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "artifact-path", session, artifact, "--raw"],
      cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root },
    })
    for (const [id, ext] of cases) {
      const ok = run(id)
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout.toString().trim()).toBe(join(project.dir, "exports", `${id}.${ext}`))
    }
    expect(run("../" + cases[0][0]).exitCode).not.toBe(0)
    expect(run("d".repeat(64)).exitCode).not.toBe(0)
  } finally { cleanup() }
})

const ffmpeg = process.env.SOUNDLOOP_FFMPEG || Bun.which("ffmpeg")
const encodeTest = ffmpeg ? test : test.skip

encodeTest("encode publishes verified m4a/mp3 artifacts with source IDs and resolvable paths", async () => {
  const { root, session, call, project, cleanup } = await sessionForTest()
  try {
    const { id: audio } = await call("bounce", { untilFrame: 12000 })
    for (const [format, ext] of [["aac", "m4a"], ["mp3", "mp3"]] as const) {
      const result = await call("encode", { audio, format, ceilingDbtp: -1.5 })
      expect(result.source).toBe(audio)
      expect(result.id).toMatch(/^[a-f0-9]{64}$/)
      expect(result.name).toBe(`exports/${result.id}.${ext}`)
      expect(typeof result.size).toBe("number")
      expect(result.size as number).toBeGreaterThan(0)
      expect(typeof result.report).toBe("object")
      const file = join(project.dir, result.name as string)
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file).length).toBe(result.size as number)
      const cli = Bun.spawnSync({
        cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "artifact-path", session, result.id as string, "--raw"],
        cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root },
      })
      expect(cli.exitCode).toBe(0)
      expect(cli.stdout.toString().trim()).toBe(file)
    }
  } finally { cleanup() }
}, 60000)

test("invalid delivery requests fail before publishing files or moving head", async () => {
  const { call, project, revision, cleanup } = await sessionForTest()
  try {
    const { id: audio } = await call("bounce", { untilFrame: 48000 })
    const files = () => readdirSync(join(project.dir, "exports")).sort()
    const before = files()
    await expect(call("encode", { audio, format: "unknown", ceilingDbtp: -1 })).rejects.toThrow()
    await expect(call("denoise", { audio, strength: 2 })).rejects.toThrow()
    await expect(call("asset.adopt", { audio: "../no", base: revision, requestId: "no" })).rejects.toThrow()
    await expect(call("asset.adopt", { audio: "b".repeat(64), base: revision, requestId: "no" })).rejects.toThrow()
    await expect(call("baku", { tracks: ["missing"], maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("baku", { tracks: ["keys", "keys"], maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("baku", { roles: { keys: "music" }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("baku", { roles: { master: "bogus" }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("bounce", { untilFrame: 48000, verifyCache: "yes" })).rejects.toThrow()
    expect(files()).toEqual(before)
    expect(project.head()).toBe(revision)

    const bytes = encodeWav([new Float32Array(64).fill(0.1)], 48000, "float32")
    const head = importAsset(project, bytes, {}, project.head(), "foreign-asset")
    await expect(call("asset.adopt", { audio: sha256(bytes), base: head, requestId: "adopt-foreign" })).rejects.toThrow()
  } finally { cleanup() }
})
