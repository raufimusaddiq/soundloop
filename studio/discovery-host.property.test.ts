import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"

async function isolated(run: (host: Soundloop) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "sl-capabilities-"))
  try { await run(new Soundloop(root)) }
  finally { rmSync(root, { recursive: true, force: true }) }
}

exampleTest("cold MCP session discovers an orchestra and runs the suggested probe without plugins", () => isolated(async host => {
  const rpc = async (method: string, params: object) => {
    const reply = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      tools, host.call.bind(host)) as { result: { isError?: boolean; structuredContent: any; tools: { name: string, description: string }[] } }
    expect(reply.result.isError).not.toBe(true)
    return reply.result
  }
  const call = async (name: string, args: object = {}) =>
    (await rpc("tools/call", { name, arguments: args })).structuredContent
  const listing = await rpc("tools/list", {})
  expect(listing.tools.find(t => t.name === "capabilities")?.description).toContain("SFZ")
  const guide = await call("guide")
  expect(guide.topics.find((t: {topic: string}) => t.topic === "instruments").tools).toContain("capabilities")
  const first = await call("capabilities", { query: "orchestra" })
  expect(first.project).toBeNull()
  expect(first.plugins.scanned).toBe(false)
  expect(first.builtins.presets.map((p: { preset: string }) => p.preset)).toContain("stock.strings")
  expect(first.builtins.patches.map((p: { name: string }) => p.name)).toContain("bowed_string")
  const { session, revision } = await call("create")
  const found = await call("capabilities", { session, query: "violin" })
  expect(found.project.revision).toBe(revision)
  const result = await call("probe", found.probe)
  expect(result.levels.lufs.value).toBeGreaterThan(-60)
  expect((await call("read", { session })).revision).toBe(revision)
}))

exampleTest("agents can save an SFZ by reference, find and probe it without opening paths", () => isolated(async host => {
  const { session, revision } = await host.call("create", {}) as { session: string, revision: string }
  const args = { session, base: revision, requestId: "map", sfz: "<region> sample=gen/key_60_mid.wav pitch_keycenter=60" }
  await expect(host.call("sfz.import", { ...args, sfz: "<region> sample=../missing.wav" })).rejects.toThrow()
  expect(host.sessions.attach(session).head()).toBe(revision)
  const result = await host.call("sfz.import", args) as { asset: string, revision: string, device: object }
  expect(result.asset).toMatch(/^[a-f0-9]{64}$/)
  const found = await host.call("capabilities", { session }) as { project: { sfz: {id:string}[] } }
  expect(found.project.sfz.map(a => a.id)).toContain(result.asset)
  const probe = await host.call("probe", { session, chain: [result.device], textOnly: true }) as {metadata: {levels: {lufs: {value:number}}}}
  expect(probe.metadata.levels.lufs.value).toBeGreaterThan(-60)
  expect(await host.call("sfz.import", args)).toEqual(result)
  expect(host.sessions.attach(session).head()).toBe(result.revision)
}))

exampleTest("capabilities separates registry entries from installed and project-locked packs", async () => {
  const root = mkdtempSync(join(tmpdir(), "sl-catalog-"))
  try {
    const host = new Soundloop(root, { "orchestra-test": [{ kind: "instrument-pack", platform: "any", version: "1.0.0",
      license: "CC0-1.0", integrity: "sha256-" + "1".repeat(64), url: "https://example.invalid/bank", summary: "String section" }] })
    const { session } = await host.call("create", {}) as {session:string}
    const result = await host.call("capabilities", { session }) as {packs:{matchingVersions:number,installedCount:number},project:{locks:object[]}}
    expect(result.packs.matchingVersions).toBe(1)
    expect(result.packs.installedCount).toBe(0)
    expect(result.project.locks).toEqual([])
    expect(JSON.stringify(result)).not.toContain(root)
    expect(JSON.stringify(result)).not.toContain("example.invalid")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

exampleTest("mapping expansion is bounded before a project commit", () => isolated(async host => {
  const { session, revision } = await host.call("create", {}) as {session: string; revision: string}
  const sfz = "#define $FILE " + "a".repeat(4096) + "\n<region> sample=" + "$FILE".repeat(1025)
  await expect(host.call("sfz.import", { session, base: revision, requestId: "large", sfz })).rejects.toThrow(/expanded mapping/)
  expect(host.sessions.attach(session).head()).toBe(revision)
}))

exampleTest("no default genre: acoustic, synthesized, percussion and effect searches all lead to working probes", () =>
  isolated(async host => {
    const { session } = await host.call("create", {}) as { session: string }
    const all = await host.call("capabilities", { session })
    expect(all).not.toHaveProperty("probe")
    for (const query of ["piano", "drums", "bass", "guitar", "pad", "flute", "delay", "reverb", "compressor"]) {
      const report = await host.call("capabilities", { query, session }) as { probe?: Record<string, unknown> }
      expect(report.probe, query).toBeDefined()
      const result = await host.call("probe", report.probe!) as { metadata: { levels: { truePeakDbtp: { value: number } } } }
      expect(result.metadata.levels.truePeakDbtp.value, query).toBeGreaterThan(-80)
    }
  }))

exampleTest("dsl reports work budget and memory, and the schema example compiles", () => isolated(async host => {
  const example = (tools.dsl.inputSchema.examples as Array<{ source: string }>)[0]
  const result = await host.call("dsl", { source: example.source }) as {
    ok: boolean
    work: { perFrameOps: number; spawnOps: number; limit: number; usage: number; warning?: string }
    memoryBytes: number
  }
  expect(result.ok).toBe(true)
  expect(result.work.limit).toBe(50_000)
  expect(result.work.perFrameOps).toBeGreaterThan(0)
  expect(result.work.spawnOps).toBeGreaterThan(0)
  expect(result.work.usage).toBeCloseTo(result.work.perFrameOps / result.work.limit)
  expect(result.work.warning).toBeUndefined()
  expect(result.memoryBytes).toBeGreaterThan(0)
  const calls = (u: string) => Array.from({ length: 47 }, () => `h(${u})`).join("+")
  const heavy = `function h(x){for(let i=0;i<64;i++){x=x+1}return x}\nfunction process(l,r,p,s,d,ctx){return [${calls("l")},${calls("r")}]}`
  const near = await host.call("dsl", { source: heavy }) as typeof result
  expect(near.ok).toBe(true)
  expect(near.work.usage).toBeGreaterThanOrEqual(0.8)
  expect(near.work.usage).toBeLessThan(1)
  expect(near.work.warning).toContain("ops/sample limit")
}))
