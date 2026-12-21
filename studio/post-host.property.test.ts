import { mkdirSync, writeFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import { readZip } from "./dawproject.ts"
import { importAsset } from "./library.ts"

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

function wavId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw Error(`Expected a 64-character WAV id, got ${JSON.stringify(value)}`)
  return value
}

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
      const audio = wavId(first.id)
      const diagnosis = await call("diagnose", { audio }) as {
        source: string; report: { evidence: unknown[]; thresholds: Record<string, unknown>
          welch: { psdDbfs?: number[]; windowSize: number; hopSize: number; segments: number; binHz: number; psdFloorDbfs: number; method: string } }
      }
      expect(diagnosis.source).toBe(audio)
      expect(diagnosis.report.evidence.length).toBeGreaterThan(0)
      expect(Object.keys(diagnosis.report.thresholds).length).toBeGreaterThan(0)
      expect(diagnosis.report.welch.windowSize).toBeGreaterThan(0)
      expect(diagnosis.report.welch.hopSize).toBeGreaterThan(0)
      expect(diagnosis.report.welch.segments).toBeGreaterThan(0)
      expect(diagnosis.report.welch.method).toContain("Welch")
      expect(diagnosis.report.welch.psdDbfs).toBeUndefined()
      const spectrum = await call("diagnose", { audio, includeSpectrum: true }) as
        { report: { welch: { windowSize: number; psdDbfs: number[] } } }
      expect(spectrum.report.welch.psdDbfs).toHaveLength(spectrum.report.welch.windowSize / 2 + 1)
      const bypass = await call("denoise", { audio, strength: 0 })
      expect(bypass.id).toBe(audio)
      const take = await call("denoise", { audio, strength: 0.4 }) as {
        source: string; id: string; name: string
        report: { welch: { psdDbfs?: number[] }; processing: { bypassed: boolean; rmsBeforeDbfs: number | null; rmsAfterDbfs: number | null } }
      }
      expect(take.source).toBe(audio)
      expect(take.id).not.toBe(audio)
      expect(take.report.welch.psdDbfs).toBeUndefined()
      expect(take.report.processing.bypassed).toBe(false)
      expect(take.report.processing.rmsBeforeDbfs).not.toBeNull()
      const takeSpectrum = await call("denoise", { audio, strength: 0.4, includeSpectrum: true }) as
        { id: string; report: { welch: { windowSize: number; psdDbfs: number[] } } }
      expect(takeSpectrum.id).toBe(take.id)
      expect(takeSpectrum.report.welch.psdDbfs).toHaveLength(takeSpectrum.report.welch.windowSize / 2 + 1)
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
      await expect(call("diagnose", { audio, includeSpectrum: "yes" })).rejects.toThrow()
      await expect(call("asset.adopt", { audio: take.id, base: saved.revision, requestId: "adopt-2" }))
        .rejects.toThrow(/already in the library/)
    } finally { cleanup() }
  }))

exampleTest("film ZIP carries aligned float stems, verified cues and never reuses older paths", async () => {
  const { root, call, project, revision, cleanup } = await sessionForTest(stemScore)
  try {
    const args = { tracks: ["music", "dialogue"], roles: { dialogue: "dialogue" },
      fps: "24000/1001", startTimecode: "00:00:05:00", maxSeconds: 0.35 }
    const first = await call("film", args)
    expect(first.next).toContain("cues.json")
    expect(first.frames).toBeGreaterThan(0)
    expect(first.sampleRate).toBe(48000)
    const firstStems = first.stems as { id: string; tap: string; role: string; source: string; filename: string;
      sha256: string; samples: number; pictureFrames: number; timecode: string; at: number }[]
    expect(firstStems.map(s => s.tap)).toEqual(["music", "dialogue"])
    expect(firstStems.map(s => s.role)).toEqual(["music", "dialogue"])
    expect(firstStems[0]!.at).toBe(240240)
    expect(first.files).toEqual(firstStems.map(s => s.filename))
    const firstZip = readZip(readFileSync(join(project.dir, first.name as string)))
    assertSafeZipPaths(firstZip)
    expect(firstZip.map(e => e.name).sort()).toEqual([...firstStems.map(s => s.filename), "cues.json"].sort())
    const cues = zipJson(firstZip, "cues.json") as Record<string, unknown>
    expect(cues.stems).toEqual(firstStems)
    expect(cues.files).toEqual(first.files)
    const byName = new Map(firstZip.map(e => [e.name, e]))
    for (const entry of firstStems) {
      expect(entry.filename).toMatch(/^sl-\d+-[a-f0-9]{64}\.wav$/)
      expect(entry.filename).toContain(entry.sha256)
      expect(entry.source).toBe(entry.filename)
      expect(entry.samples).toBe(first.frames as number)
      expect(entry.at).toBeGreaterThan(0)
      expect(entry.id.length).toBeGreaterThan(0)
      expect(entry.timecode).toMatch(/^\d{2}:\d{2}:\d{2}[:;]\d{2}$/)
      expect(entry.pictureFrames).toBeGreaterThan(0)
      const file = byName.get(entry.filename)
      expect(file).toBeDefined()
      expect(sha256(file!.data)).toBe(entry.sha256)
      const wav = decodeWav(file!.data)
      expect(wav.sampleRate).toBe(48000)
      expect(wav.info!.format).toBe("float32")
      expect(wav.channels).toHaveLength(2)
      expect(wav.channels[0]!.length).toBe(first.frames as number)
      expect(wav.channels[0]!.some(x => x !== 0)).toBe(true)
    }
    const firstDigests = new Map(firstZip.filter(e => e.name.endsWith(".wav")).map(e => [e.name, sha256(e.data)]))
    expect(firstDigests.size).toBe(2)

    const edited = await call("edit", { base: revision, requestId: "film-rev2", replace: [
      { kind: "pattern", id: "pm", length: 960, notes: [{ id: "m", at: 0, duration: 240, pitch: 72, velocity: 100 }] },
    ] })
    const second = await call("film", args)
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
    expect(firstCues.files).toEqual(firstStems.map(s => s.filename))

    const master = await call("film", { maxSeconds: 0.25 })
    const masterStems = master.stems as { tap: string; source: string; filename: string; sha256: string; samples: number }[]
    expect(masterStems.map(s => s.tap)).toEqual(["master"])
    expect(masterStems[0]!.filename).toMatch(/^sl-0-[a-f0-9]{64}\.wav$/)
    expect(masterStems[0]!.source).toBe(masterStems[0]!.filename)
    expect(master.files).toEqual([masterStems[0]!.filename])
    const masterZip = readZip(readFileSync(join(project.dir, master.name as string)))
    assertSafeZipPaths(masterZip)
    expect(masterZip.map(e => e.name).sort()).toEqual([masterStems[0]!.filename, "cues.json"].sort())
    const masterWav = masterZip.find(e => e.name === masterStems[0]!.filename)!
    expect(sha256(masterWav.data)).toBe(masterStems[0]!.sha256)
    expect(decodeWav(masterWav.data).channels[0]!.length).toBe(master.frames as number)

    const revised = await call("edit", { base: edited.revision, requestId: "film-unsafe", replace: [
      { kind: "track", id: "../evil", name: "Evil", clips: [{ pattern: "pm", at: 0, repeats: 1, transpose: 0 }] },
    ] })
    const unsafe = await call("film", { tracks: ["../evil"], maxSeconds: 0.2 })
    expect(unsafe.revision).toBe(revised.revision)
    assertSafeZipPaths(readZip(readFileSync(join(project.dir, unsafe.name as string))))

    const session = basename(project.dir)
    const cli = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "artifact-path", session, unsafe.id as string, "--raw"],
      cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root },
    })
    expect(cli.exitCode).toBe(0)
    expect(cli.stdout.toString().trim()).toBe(join(project.dir, unsafe.name as string))
  } finally { cleanup() }
}, 60000)

exampleTest("film ZIP is self-contained and accepts arbitrary role labels", async () => {
  const { call, project, revision, cleanup } = await sessionForTest(stemScore)
  try {
    const args = { tracks: ["music", "dialogue"], roles: { music: "score", dialogue: "voiceover" },
      fps: "24000/1001", startTimecode: "00:00:05:00", maxSeconds: 0.35 }
    const result = await call("film", args)
    expect(result.revision).toBe(revision)
    expect(result.next).toContain("cues.json")
    expect(result.frames).toBeGreaterThan(0)
    expect(result.sampleRate).toBe(48000)
    const stems = result.stems as { id: string; tap: string; role: string; source: string; filename: string;
      sha256: string; samples: number; pictureFrames: number; timecode: string; at: number }[]
    expect(stems.map(s => s.tap)).toEqual(["music", "dialogue"])
    expect(stems.map(s => s.role)).toEqual(["score", "voiceover"])
    expect(stems[0]!.at).toBe(240240)
    expect(result.files).toEqual(stems.map(s => s.filename))
    const zip = readZip(readFileSync(join(project.dir, result.name as string)))
    assertSafeZipPaths(zip)
    expect(zip.map(e => e.name).sort()).toEqual([...stems.map(s => s.filename), "cues.json"].sort())
    const cues = zipJson(zip, "cues.json") as {
      schema: string; fps: string; startTimecode: string; samples: number; frames: number
      files: string[]; stems: typeof stems; cues: { startBar: number; sample: number }[]
      markers: { startBar: number; sample: number }[]
    }
    expect(cues.schema).toBe("soundloop.film/1")
    expect(cues.fps).toBe("24000/1001")
    expect(cues.startTimecode).toBe("00:00:05:00")
    expect(cues.samples).toBe(result.frames as number)
    expect(cues.files).toEqual(result.files as string[])
    expect(cues.stems).toEqual(stems)
    expect(cues.cues).toEqual(cues.markers)
    const byName = new Map(zip.map(e => [e.name, e]))
    for (const stem of stems) {
      expect(stem.filename).toMatch(/^sl-\d+-[a-f0-9]{64}\.wav$/)
      expect(stem.source).toBe(stem.filename)
      const file = byName.get(stem.filename)
      expect(file).toBeDefined()
      expect(sha256(file!.data)).toBe(stem.sha256)
      const wav = decodeWav(file!.data)
      expect(wav.sampleRate).toBe(48000)
      expect(wav.info!.format).toBe("float32")
      expect(wav.channels).toHaveLength(2)
      expect(wav.channels[0]!.length).toBe(result.frames as number)
      expect(stem.samples).toBe(result.frames as number)
    }
    const master = await call("film", { roles: { master: "score" }, maxSeconds: 0.2 })
    const masterStems = master.stems as typeof stems
    expect(masterStems).toHaveLength(1)
    expect(masterStems[0]!.tap).toBe("master")
    expect(masterStems[0]!.role).toBe("score")
    const lateFilm = await call("film", { startTimecode: "05:00:00:00", maxSeconds: 0.1 })
    expect(lateFilm.frames).toBeGreaterThan(0)
    await expect(call("film", { roles: { master: "" }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { roles: { master: "   " }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { roles: { nope: "music" }, maxSeconds: 0.2 })).rejects.toThrow()
  } finally { cleanup() }
}, 60000)

exampleTest("film cue sheet uses absolute 24/1 placement and emits nonempty section cues", async () => {
  const source = `return {
    version:1,bpm:300,
    sections:[{startBar:1,role:"intro",name:"Open"},{startBar:2,role:"hook"}],
    patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:3840,pitch:60,velocity:90}]}],
    tracks:[{id:"music",name:"Music",clips:[{pattern:"p",at:0,repeats:2,transpose:0}]}]
  }`
  const { call, project, cleanup } = await sessionForTest(source)
  try {
    const result = await call("film", { fps: "24/1", startTimecode: "00:00:05:00", maxSeconds: 1 })
    expect(result.frames).toBe(48000)
    const zip = readZip(readFileSync(join(project.dir, result.name as string)))
    assertSafeZipPaths(zip)
    const cues = zipJson(zip, "cues.json") as {
      fps: string; startTimecode: string; endTimecode: string; frames: number; samples: number
      stems: { at: number; timecode: string; samples: number }[]
      cues: { startBar: number; sample: number; frame: number; timecode: string }[]
      markers: { startBar: number; sample: number; frame: number; timecode: string }[]
    }
    expect(cues.fps).toBe("24/1")
    expect(cues.startTimecode).toBe("00:00:05:00")
    expect(cues.endTimecode).toBe("00:00:06:00")
    expect(cues.samples).toBe(48000)
    expect(cues.stems[0]).toMatchObject({ at: 240000, samples: 48000, timecode: "00:00:05:00" })
    expect(cues.cues.length).toBeGreaterThanOrEqual(2)
    expect(cues.cues).toEqual(cues.markers)
    expect(cues.cues[0]).toMatchObject({ startBar: 1, sample: 240000, frame: 120, timecode: "00:00:05:00" })
    expect(cues.cues[1]).toMatchObject({ startBar: 2, sample: 278400, frame: 139, timecode: "00:00:05:19" })
  } finally { cleanup() }
}, 60000)

exampleTest("artifact-path resolves compressed and handoff extensions only for safe IDs", async () => {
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
const encodeTest = ffmpeg ? exampleTest : exampleTest.skip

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
      const report = result.report as {
        passed: boolean; attempts: number; lufsToleranceLu: number
        timing: { ok: boolean; maxPaddingFrames: number }
      }
      expect(report.passed).toBe(true)
      expect(report.attempts).toBeGreaterThanOrEqual(1)
      expect(report.attempts).toBeLessThanOrEqual(4)
      expect(report.lufsToleranceLu).toBe(0.5)
      expect(report.timing.ok).toBe(true)
      expect(report.timing.maxPaddingFrames).toBe(ext === "m4a" ? 2048 : 2304)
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

exampleTest("host block cache reuses prefixes, restores state after late edit and stays out of verifyCache cold", async () => {
  const { host, call, project, revision, cleanup } = await sessionForTest(`return {
    version:1,bpm:120,patterns:[],tracks:[{id:"main",name:"Main",clips:[]}]
  }`)
  try {
    const n = 60000
    const left = new Float32Array(n), right = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const env = 0.04 + 0.4 * (0.5 + 0.5 * Math.sin(i / 2100)) ** 2
      left[i] = env * (Math.sin(i * 0.061) + 0.35 * Math.sin(i * 0.47))
      right[i] = env * (Math.cos(i * 0.053) + 0.35 * Math.sin(i * 0.39))
    }
    const wav = encodeWav([left, right], 48000, "float32")
    const asset = sha256(wav)
    const withAsset = importAsset(project, wav, {}, revision, "block-asset")
    const c1 = { id: "c1", asset, anchor: { frame: 0 }, sourceStartFrame: 0, sourceEndFrame: 40000 }
    const t2 = (gainDb: number) => ({ id: "c2", asset, anchor: { frame: 49200 }, sourceStartFrame: 0, sourceEndFrame: 10000, gainDb })
    const track = (gainDb: number) => ({ kind: "track" as const, id: "a", name: "A", clips: [], audioClips: [c1, t2(gainDb)] })
    const setup = await call("edit", {
      base: withAsset, requestId: "block-setup", remove: [{ kind: "track", id: "main" }],
      replace: [
        { kind: "device", id: "g", type: "stock.gain", params: { trimDb: 1, width: 1.2 } },
        { kind: "chain", id: "ch", owner: "a", order: ["g"] },
        track(0),
      ],
    })

    const first = await call("bounce", { untilFrame: 50000 })
    const firstStats = first.blockCache as Record<string, number | string>
    expect(firstStats).toMatchObject({ lifetime: "host", budget: 16 * 1024 * 1024,
      blockHits: 0, blockMisses: 3, stateRestores: 0, stateFallbacks: 0, unsupported: 0 })
    expect(firstStats.residentBytes as number).toBeGreaterThan(0)
    expect(firstStats.cachedBlocks).toBe(3)
    expect(firstStats.cachedStates).toBe(3)

    const late = await call("edit", { base: setup.revision, requestId: "block-late", replace: [track(-3)] })
    const warm = await call("bounce", { untilFrame: 50000 })
    expect(warm.id).not.toBe(first.id)
    const warmStats = warm.blockCache as Record<string, number | string>
    expect(warmStats).toMatchObject({ blockHits: 2, blockMisses: 4, stateRestores: 1,
      stateFallbacks: 0, unsupported: 0, hitFrames: 2 * 24576 })

    const verifiedEdit = await call("edit", { base: late.revision, requestId: "block-late-2", replace: [track(-6)] })
    expect(verifiedEdit.revision).toBe(project.head())
    const before = (await host.call("lab", {}) as { blockCache: Record<string, number> }).blockCache
    const checked = await call("bounce", { untilFrame: 50000, verifyCache: true })
    expect(checked.verification).toMatchObject({ identical: true,
      warmId: checked.id, coldId: checked.id })
    const after = (await host.call("lab", {}) as { blockCache: Record<string, number> }).blockCache
    expect(after.blockHits! - before.blockHits!).toBe(2)
    expect(after.blockMisses! - before.blockMisses!).toBe(1)
    expect(after.stateRestores! - before.stateRestores!).toBe(1)
    expect(after.stateFallbacks! - before.stateFallbacks!).toBe(0)
    expect(after.unsupported! - before.unsupported!).toBe(0)
    expect(after.hitFrames! - before.hitFrames!).toBe(2 * 24576)
    expect(checked.blockCache).toEqual(after)
  } finally { cleanup() }
}, 60000)

exampleTest("invalid delivery requests fail before publishing files or moving head", async () => {
  const { call, project, revision, cleanup } = await sessionForTest()
  try {
    const { id: audio } = await call("bounce", { untilFrame: 48000 })
    const files = () => readdirSync(join(project.dir, "exports")).sort()
    const before = files()
    await expect(call("encode", { audio, format: "unknown", ceilingDbtp: -1 })).rejects.toThrow()
    await expect(call("denoise", { audio, strength: 2 })).rejects.toThrow()
    await expect(call("asset.adopt", { audio: "../no", base: revision, requestId: "no" })).rejects.toThrow()
    await expect(call("asset.adopt", { audio: "b".repeat(64), base: revision, requestId: "no" })).rejects.toThrow()
    await expect(call("film", { tracks: ["missing"], maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { tracks: ["keys", "keys"], maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { roles: { keys: "music" }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { roles: { master: "" }, maxSeconds: 0.2 })).rejects.toThrow()
    await expect(call("film", { fps: "24/1", startTimecode: "00:00:05;00", maxSeconds: 0.2 })).rejects.toThrow(/drop-frame/)
    await expect(call("bounce", { untilFrame: 48000, verifyCache: "yes" })).rejects.toThrow()
    expect(files()).toEqual(before)
    expect(project.head()).toBe(revision)

    const bytes = encodeWav([new Float32Array(64).fill(0.1)], 48000, "float32")
    const head = importAsset(project, bytes, {}, project.head(), "foreign-asset")
    await expect(call("asset.adopt", { audio: sha256(bytes), base: head, requestId: "adopt-foreign" })).rejects.toThrow()
  } finally { cleanup() }
})

exampleTest("mix, master, translation and review expose tone checks through MCP", async () => {
  const { call, revision, cleanup } = await sessionForTest(`return {
    version:1,bpm:120,tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
    patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:3500,pitch:84,velocity:100}]}],
    devices:[{id:"v",type:"dsl",source:"function voice(v,p,s,d){return 0.3*Math.sin(6.283185*v.freq*v.age)*v.gate}"}],
    chains:[{id:"c",owner:"lead",order:["v"]}]
  }`)
  try {
    expect(await call("mix")).not.toHaveProperty("monoTones")
    const mix = await call("mix", { monoTones: true })
    expect(mix).toMatchObject({ monoTones: { sampleRate: 48000 }, nodes: [{ id: "lead", monoTones: { sampleRate: 48000 } }] })
    const master = await call("master", { base: revision, requestId: "test-tones", targetLufs: -18 })
    expect(master).toMatchObject({ committed: true, mastering: { monoTones: {
      premaster: { sampleRate: 48000 }, master: { sampleRate: 48000 },
    } } })
    await call("preflight")
    const { id: audio } = await call("bounce")
    const basic = await call("translation", { audio })
    expect(basic.profiles).toContainEqual(expect.objectContaining({ name: "mono", monoTones: expect.any(Object) }))
    const detailed = await call("translation", { audio, detailed: true })
    expect(detailed.profiles).toContainEqual(expect.objectContaining({ name: "phone", truePeakDbtp: expect.any(Number) }))
    const review = await call("review", { audio, detailed: true, textOnly: true })
    expect(review.translation).toMatchObject({ profiles: detailed.profiles })
  } finally {
    cleanup()
  }
})

exampleTest("host plan and default bounce retain the final tap of a long custom impulse", async () => {
  const root = mkdtempSync(join(tmpdir(), "sl-custom-ir-"))
  try {
    const sl = new Soundloop(root)
    const sr = 48000
    const ir = new Float32Array(sr * 6)
    ir[ir.length - 1] = 1
    const bytes = encodeWav([ir], sr)
    const hash = sha256(bytes)
    const session = sl.sessions.create({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 240, notes: [{ id: "n", at: 0, duration: 120, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "t", name: "Test", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      assets: [{ id: hash, hash, meta: { role: "ir" } }],
      devices: [
        { id: "click", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age<0.001?0.3*v.gate:0}" },
        { id: "ir", type: "stock.convolver", asset: hash, params: { mix: 1, preDelayMs: 0 } },
      ],
      chains: [{ id: "chain", owner: "t", order: ["click", "ir"] }],
    })
    const dir = sl.sessions.attach(session).dir
    mkdirSync(join(dir, "assets"), { recursive: true })
    writeFileSync(join(dir, "assets", hash), bytes)
    const plan = await sl.call("plan", { session }) as { frames: number, tailFrames: number }
    expect(plan.tailFrames).toBe(ir.length)
    const graph = await sl.call("graph", { session }) as { nodes: { id: string, tailMs: number }[] }
    expect(graph.nodes.find(n => n.id === "t")!.tailMs).toBeCloseTo(plan.tailFrames * 1000 / sr, 6)
    const result = await sl.call("bounce", { session }) as { frames: number, id: string }
    expect(result.frames).toBe(plan.frames)
    const audio = decodeWav(readFileSync(join(dir, "exports", result.id + ".wav")))
    // The latency-compensated tail ends with the IR's final tap (no extra PART padding).
    expect(Math.max(...audio.channels[0].subarray(ir.length - 16, ir.length + 16).map(Math.abs))).toBeGreaterThan(.01)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
