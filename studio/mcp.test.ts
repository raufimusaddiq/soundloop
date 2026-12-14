import { expect, test } from "bun:test"
import { dispatch, MAX_LINE_BYTES, type McpTool } from "./mcp.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tools: Record<string, McpTool> = {
  greet: { description: "greet someone", inputSchema: { type: "object", properties: { who: { type: "string" } } } },
  echo: { description: "echo args", inputSchema: { type: "object" } },
  boom: { description: "always throws", inputSchema: {} },
}
const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  if (name === "greet") return `hello ${args.who}`
  if (name === "boom") throw new Error("kaboom")
  return { echoed: args }
}

const send = (line: object | string): Promise<object | undefined> =>
  dispatch(typeof line === "string" ? line : JSON.stringify(line), tools, call)

interface Res { jsonrpc: string; id: unknown; result?: any; error?: { code: number; message: string } }
const res = (r: object | undefined): Res => (r ?? {}) as Res

test("initialize answers with protocol version and server info", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } }))
  expect(r.jsonrpc).toBe("2.0")
  expect(r.id).toBe(1)
  expect(r.result.protocolVersion).toBe("2025-06-18")
  expect(r.result.capabilities).toEqual({ tools: {} })
  expect(r.result.serverInfo.name).toBe("soundloop")
})

test("ping answers empty result", async () => {
  expect(res(await send({ jsonrpc: "2.0", id: 7, method: "ping" })).result).toEqual({})
})

test("tools/list exposes name, description and inputSchema", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 2, method: "tools/list" }))
  expect(r.result.tools).toEqual([
    { name: "greet", description: "greet someone", inputSchema: tools.greet.inputSchema },
    { name: "echo", description: "echo args", inputSchema: tools.echo.inputSchema },
    { name: "boom", description: "always throws", inputSchema: {} },
  ])
})

test("tools/call returns string results as content text", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "greet", arguments: { who: "ada" } } }))
  expect(r.result.content).toEqual([{ type: "text", text: "hello ada" }])
})

test("tools/call serialises non-string results and forwards arguments", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { n: 2 } } }))
  expect(r.result.content).toEqual([{ type: "text", text: '{"echoed":{"n":2}}' }])
})

test("tools/call defaults arguments to {}", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "echo" } }))
  expect(r.result.content).toEqual([{ type: "text", text: '{"echoed":{}}' }])
})

test("tools/call failures surface as isError, not protocol errors", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "boom" } }))
  expect(r.result.isError).toBe(true)
  expect(r.result.content).toEqual([{ type: "text", text: "kaboom" }])
})

test("tools/call rejects missing name, bad arguments and unknown tool", async () => {
  expect(res(await send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: {} })).error?.code).toBe(-32602)
  expect(res(await send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "echo", arguments: 5 } })).error?.code).toBe(-32602)
  expect(res(await send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "nope" } })).error).toEqual({ code: -32602, message: "Unknown tool: nope" })
})

test("unknown request method is -32601", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: 11, method: "resources/list" }))
  expect(r.id).toBe(11)
  expect(r.error).toEqual({ code: -32601, message: "Method not found: resources/list" })
})

test("invalid JSON is -32700 with null id", async () => {
  const r = res(await send("{oops"))
  expect(r.id).toBeNull()
  expect(r.error?.code).toBe(-32700)
})

test("non-object JSON is -32600; missing method is -32600", async () => {
  expect(res(await send("[1,2]")).error?.code).toBe(-32600)
  expect(res(await send({ jsonrpc: "2.0", id: 12 })).error?.code).toBe(-32600)
})

test("notifications get no response, unknown ones ignored", async () => {
  expect(await send({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined()
  expect(await send({ jsonrpc: "2.0", method: "whatever" })).toBeUndefined()
})

test("empty lines produce no response", async () => {
  expect(await send("")).toBeUndefined()
  expect(await send("   ")).toBeUndefined()
})

test("string ids round-trip", async () => {
  const r = res(await send({ jsonrpc: "2.0", id: "req-42", method: "ping" }))
  expect(r.id).toBe("req-42")
})
test("tools/call includes structuredContent matching object results", async () => {
  const obj = res(await send({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "echo", arguments: { n: 2 } } }))
  expect(obj.result.structuredContent).toEqual({ echoed: { n: 2 } })
  const str = res(await send({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "greet", arguments: { who: "ada" } } }))
  expect(str.result.structuredContent).toEqual({ result: "hello ada" })
})

test("oversized request lines are rejected with -32600", async () => {
  expect(res(await send("x".repeat(MAX_LINE_BYTES + 1))).error?.code).toBe(-32600)
})

test("serve rejects an oversized stdin line and keeps handling later requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-mcp-"))
  try {
    const proc = Bun.spawn(["bun", "studio/cli.ts", "mcp"], {
      cwd: join(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, SOUNDLOOP_HOME: root },
    })
    const sink = proc.stdin as unknown as { write(s: string): unknown; end(): unknown }
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    sink.write("y".repeat(MAX_LINE_BYTES + 16) + "\n" + ping + "\n")
    await sink.end()
    const out = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    const lines = out.trim().split("\n").map(l => JSON.parse(l))
    expect(lines[0].error?.code).toBe(-32600)
    expect(lines[1]).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
