import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planBounce, Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { stemKeys } from "./cache.ts"
import { compileGraph } from "./mixer.ts"
import { readScore, script } from "./compose.ts"
import { encodeWav } from "./wav.ts"

test("a bass timing edit reuses kick audio but invalidates the main mix", async () => {
  const score = await readScore(await Bun.file(import.meta.dir + "/house.js").text())
  const keys = () => stemKeys(score, compileGraph(score), 48000, 1440000)
  const a = keys()
  score.patterns[1].notes[1].at += 240
  const b = keys()
  expect(b.get("kick")).toEqual(a.get("kick"))
  expect(b.get("bass")).not.toEqual(a.get("bass"))
  expect(b.get("master")).not.toEqual(a.get("master"))
})

test("MCP and the local host share committed revisions across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-host-"))
  try {
    const host = new Soundloop(root)
    const source = await Bun.file(import.meta.dir + "/drop.js").text()
    const { session, revision: base } = await host.call("create", { source }) as { session: string; revision: string }
    await host.call("snapshot", { session, name: "A" })
    const args = { session, base, requestId: "delay", source: `
      const p = score.patterns.find(p => p.id === "drop-bass")
      p.notes.find(n => n.id === "answer").at += 240
      return {replace: [{kind:"pattern", ...p}]}
    ` }
    const reply = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "script", arguments: args },
    }), tools, host.call.bind(host)) as { result: { content: {text:string}[]; isError?: boolean } }
    expect(reply.result.isError).toBeUndefined()
    const { revision } = JSON.parse(reply.result.content[0].text)
    expect(revision).not.toBe(base)
    const other = new Soundloop(root)
    expect(await other.call("script", args)).toEqual({ revision })
    const diff = await other.call("diff", { session, before: base, after: revision })
    expect(diff).toMatchObject({ changes: [{ path: "notes.answer.at", from: 1440, to: 1680 }] })
    await expect(other.call("edit", { session, base, requestId: "late", bpm: 129 })).rejects.toThrow("not head")
    await other.call("restore", { session, base: revision, requestId: "back", name: "A" })
    const p = host.sessions.attach(session)
    expect(p.read()).toEqual(p.read(base))
    expect(await host.call("plan", { session })).toMatchObject({ bpm: 128, tap: "master" })
    await expect(host.call("read", { session: "../../bad" })).rejects.toThrow()
    await expect(host.call("constructor", {})).rejects.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("schema op exposes score and script JSON Schema with unknown fields disallowed", async () => {
  const host = new Soundloop(mkdtempSync(join(tmpdir(), "soundloop-schema-")))
  const schema = await host.call("schema", {}) as any
  expect(schema.description).toContain("Unknown fields are rejected")
  expect(schema.score.properties).toHaveProperty("chains")
  expect(schema.score.properties.chains.items.properties.owner.description).toContain("master")
  expect(schema.score.properties.automation.items.properties.curve.enum).toEqual(["linear", "step", "exp", "log", "scurve", "hold"])
  expect(schema.score.properties.patterns.items.properties.notes.items.properties.pitch.maximum).toBe(127)
  expect(schema.score.additionalProperties).toBe(false)
  expect(schema.script.properties.replace.items.anyOf.map((x: any) => x.properties.kind.const))
    .toEqual(["pattern", "track", "device", "chain", "send", "return", "automation", "asset", "package"])
  expect(schema.script.properties.remove.items.properties.kind.enum).toContain("automation")
  expect(schema.script.properties.bpm.maximum).toBe(300)
})

test("device catalog lists stock types and unknown types error with UNKNOWN_DEVICE", async () => {
  const host = new Soundloop(mkdtempSync(join(tmpdir(), "soundloop-device-")))
  const catalog = await host.call("device", {}) as any[]
  const synth = catalog.find(d => d.type === "stock.synth")
  expect(synth).toMatchObject({ kind: "instrument" })
  expect(synth.params).toContain("waveform")
  expect(synth.summary.length).toBeGreaterThan(0)
  expect(catalog.map(d => d.type)).toContain("stock.delay")
  const one = await host.call("device", { type: "stock.delay" }) as any
  expect(one.params.some((p: any) => p.name === "time")).toBe(true)
  const err = await host.call("device", { type: "stock.nope" }).catch(e => e) as any
  expect(err.code).toBe("UNKNOWN_DEVICE")
  expect(err.message).toContain("stock.synth")
})

test("music helpers pass options through script and scale accepts MIDI numbers", async () => {
  const result = await script(`return {
    n: music.note("D3", {duration: 480, velocity: 90}),
    c: music.chord("Cmaj7", {duration: 1920, voicing: "drop2"}),
    s: music.scale(53, "minor").slice(0, 2),
    w: music.swing([{id:"a", at:0, duration:240, pitch:60, velocity:100},
                    {id:"b", at:480, duration:240, pitch:62, velocity:100}])
  }`) as any
  expect(result.n).toMatchObject({ pitch: 50, duration: 480, velocity: 90 })
  expect(result.c.map((n: any) => n.pitch)).toEqual([55, 60, 64, 71])
  expect(result.c.every((n: any) => n.duration === 1920)).toBe(true)
  expect(result.s.map((n: any) => n.pitch)).toEqual([53, 55])
  expect(result.w.map((n: any) => n.at)).toEqual([0, 640])
})

test("inspect and compare cache results in memory and on disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-cache-"))
  try {
    const host = new Soundloop(root)
    const source = `return {version:1,bpm:120,tracks:[{id:"main",name:"Main",clips:[]}],patterns:[]}`
    const { session } = await host.call("create", { source }) as { session: string }
    const bytes = encodeWav([Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 10) * 0.1)], 48000, "float32")
    const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    const exports = join(root, "sessions", session, "exports")
    mkdirSync(exports, { recursive: true })
    writeFileSync(join(exports, `${id}.wav`), bytes)
    const report = await host.call("inspect", { session, audio: id })
    expect(existsSync(join(exports, `${id}.inspect.json`))).toBe(true)
    unlinkSync(join(exports, `${id}.wav`)) // disk cache serves without re-reading WAV
    const other = new Soundloop(root)
    expect(await other.call("inspect", { session, audio: id })).toEqual(report)
    writeFileSync(join(exports, `${id}.wav`), bytes)
    const fp = await host.call("fingerprint", { session, audio: id }) as any
    expect(existsSync(join(exports, `${id}.fingerprint.json`))).toBe(true)
    expect(Array.isArray(fp.bars)).toBe(true)
    expect(Array.isArray(fp.sections)).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("failed exports remove temp files and return structured IO error with path", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-publish-"))
  try {
    const host = new Soundloop(root)
    const source = `return {version:1,bpm:120,tracks:[{id:"main",name:"Main",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],patterns:[{id:"p",length:960,notes:[{id:"n",at:0,duration:480,pitch:60,velocity:100}]}]}`
    const { session } = await host.call("create", { source }) as { session: string }
    const first = await host.call("midi", { session }) as { id: string }
    const exports = join(root, "sessions", session, "exports")
    const target = join(exports, `${first.id}.mid`)
    unlinkSync(target)
    mkdirSync(target) // rename file onto a directory fails
    const err = await host.call("midi", { session }).catch(e => e) as any
    expect(err.code).toBe("IO")
    expect(err.path).toBeUndefined()
    expect(err.message).not.toContain(root)
    expect(err.message).not.toContain(target)
    expect(readdirSync(exports).some(f => f.endsWith(".tmp"))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("bounce maxSeconds caps length and reports durationMs/tailFrames/warning", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-bounce-"))
  try {
    const host = new Soundloop(root)
    const source = `return {version:1,bpm:120,
      patterns:[{id:"p",length:960,notes:[{id:"n",at:0,duration:480,pitch:60,velocity:100}]}],
      tracks:[{id:"main",name:"Main",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"syn",type:"stock.synth",params:{releaseS:8}}],
      chains:[{id:"c",owner:"main",order:["syn"]}]}`
    const { session } = await host.call("create", { source }) as { session: string }
    const score = await readScore(source)
    expect(planBounce(score, {}).warning).toContain("beyond the last bar")
    expect(planBounce(score, {}, 0.2).warning).toBeUndefined()
    const out = await host.call("bounce", { session, maxSeconds: 0.2 }) as any
    expect(out.frames).toBe(9600)
    expect(out.durationMs).toBe(200)
    expect(out.tailFrames).toBeGreaterThan(9600)
    expect(out.warning).toBeUndefined()
    expect(out.name).toBe(`exports/${out.id}.wav`)
    expect(existsSync(join(root, "sessions", session, out.name))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("verify input schema lists all limit keys", () => {
  const limits = (tools.verify.inputSchema as any).properties.limits
  expect(Object.keys(limits.properties).sort()).toEqual([
    "lufsTolerance", "maxDurationMs", "maxLufs", "maxSamplePeakDbfs",
    "maxTailMs", "maxTruePeakDbtp", "minDurationMs", "minLufs",
  ].sort())
  expect(tools.verify.description).toContain("maxSamplePeakDbfs")
})
