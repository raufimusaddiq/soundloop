import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { stemKeys } from "./cache.ts"
import { compileGraph } from "./mixer.ts"
import { readScore } from "./compose.ts"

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
