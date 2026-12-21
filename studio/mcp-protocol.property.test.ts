import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { AudioPreview, dispatch, type McpTool } from "./mcp.ts"

const tools: Record<string, McpTool> = {
  echo: { description: "echo", inputSchema: { type: "object" } },
}
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
}
const call = async (_name: string, args: Record<string, unknown>) => args
const modern = (method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } })
const legacy = (method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
const send = async (
  line: string,
  fn: (name: string, args: Record<string, unknown>) => Promise<unknown> = call,
  sanitize?: (s: string) => string,
) => await dispatch(line, tools, fn, sanitize) as { result?: any; error?: any }

exampleTest("server/discover advertises 2026-07-28 with pool metadata", async () => {
  const r = (await send(legacy("server/discover", { _meta: meta }))).result
  expect(r.supportedVersions).toContain("2026-07-28")
  expect(r.capabilities).toEqual({ tools: {} })
  expect(r.instructions).toContain("Start with guide")
  expect(r.ttlMs).toBe(0)
  expect(r.cacheScope).toBe("private")
  expect(r.resultType).toBe("complete")
  expect(r._meta["io.modelcontextprotocol/serverInfo"]).toEqual({ name: "soundloop", version: "0.1.0" })
  expect(r).not.toHaveProperty("protocolVersion")
})

exampleTest("modern ping and tools/list add modern-only fields without changing tools", async () => {
  expect((await send(modern("ping"))).result).toEqual({ resultType: "complete" })
  const old = (await send(legacy("tools/list"))).result
  const now = (await send(modern("tools/list"))).result
  expect(now.tools).toEqual(old.tools)
  expect(now.ttlMs).toBe(0)
  expect(now.cacheScope).toBe("private")
  expect(now.resultType).toBe("complete")
  expect(Object.keys(old)).toEqual(["tools"])
})

exampleTest("modern tools/call success and media results carry resultType and isError", async () => {
  const args = { a: 1 }
  const ok = (await send(modern("tools/call", { name: "echo", arguments: args }))).result
  expect(ok.content[0].text).toBe('{"a":1}')
  expect(ok.structuredContent).toEqual(args)
  expect(ok.isError).toBe(false)
  expect(ok.resultType).toBe("complete")

  const media = async (name: string, a: Record<string, unknown>) => name === "echo"
    ? new AudioPreview({ id: "a1" }, new Uint8Array([1, 2, 3])) : a
  const clip = (await send(modern("tools/call", { name: "echo", arguments: {} }), media)).result
  expect(clip.content[1]).toMatchObject({ type: "audio", mimeType: "audio/wav", data: "AQID" })
  expect(clip.resultType).toBe("complete")
})

exampleTest("modern tool errors keep plain message, recovery data and resultType; sanitizer scrubs", async () => {
  const boom = async () => { throw new Error("bad secret") }
  const r = (await send(modern("tools/call", { name: "echo", arguments: {} }), boom, (s) => s.replace("secret", "[redacted]"))).result
  expect(r.isError).toBe(true)
  expect(r.resultType).toBe("complete")
  expect(r.content[0].text).toBe("bad [redacted]")
  expect(r.structuredContent.error.message).toBe("bad [redacted]")
  expect(JSON.stringify(r)).not.toContain("secret")
})

exampleTest("legacy handshake and calls are unchanged", async () => {
  const init = (await send(legacy("initialize", { protocolVersion: "2025-06-18" }))).result
  expect(init).toEqual({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "soundloop", version: "0.1.0" },
    instructions: expect.stringContaining("Start with guide"),
  })
  expect((await send(legacy("ping"))).result).toEqual({})
  const listed = (await send(legacy("tools/list"))).result
  expect(Object.keys(listed)).toEqual(["tools"])
  const called = (await send(legacy("tools/call", { name: "echo", arguments: { b: 2 } }))).result
  expect(called.isError).toBeUndefined()
  expect(called.resultType).toBeUndefined()
  expect(called.cacheScope).toBeUndefined()
  const oldMeta = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } },
  })
  expect((await send(oldMeta)).result).not.toHaveProperty("resultType")
})

exampleTest("error codes and notifications match across eras", async () => {
  for (const line of [
    modern("bogus/method"),
    legacy("bogus/method"),
  ]) {
    const r = await send(line)
    expect(r.error).toEqual({ code: -32601, message: "Method not found: bogus/method" })
    expect(r.result).toBeUndefined()
  }
  const unknown = await send(modern("tools/call", { name: "nope", arguments: {} }))
  expect(unknown.error).toMatchObject({ code: -32602, message: "Unknown tool: nope" })
  expect(await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { _meta: meta } }), tools, call)).toBeUndefined()
  expect(await dispatch("", tools, call)).toBeUndefined()
  expect((await send("{")).error?.code).toBe(-32700)
})
