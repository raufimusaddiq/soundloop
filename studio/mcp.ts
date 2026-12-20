// Standalone MCP JSON-RPC 2.0 stdio server. stdout carries protocol frames
// only — nothing is logged, stderr stays silent. dispatch() has no stdio of
// its own so tests can drive it directly; serve() wires it to stdin/stdout.

import { publicError } from "./errors.ts"
import pkg from "../package.json"

export interface McpTool { description: string; inputSchema: Record<string, unknown> }
export type ToolCall = (name: string, args: Record<string, unknown>) => Promise<unknown>

/** CLI prints the artifact reference; audio-capable MCP clients also get the clip. */
export class AudioPreview {
  constructor(readonly metadata: Record<string, unknown>, readonly wav: Uint8Array) {}
  toJSON() { return this.metadata }
}

export class ImagePreview {
  constructor(readonly metadata: Record<string, unknown>, readonly png: Uint8Array) {}
  toJSON() { return this.metadata }
}

const PROTOCOL = "2025-06-18"
const MODERN_PROTOCOL = "2026-07-28"
const SERVER = { name: "soundloop", version: pkg.version }
const INSTRUCTIONS = "Start with guide and workflow. Design a brief-specific signature voice with dsl (adapt patches, not verbatim at defaults) or a plugin; compile-check dsl then probe. Use stock effects for the mix; preflight before bounce, review after bounce, deliver last."
export const MAX_LINE_BYTES = 8 * 1024 * 1024

interface RpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

const ok = (id: string | number | null, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result })
const fail = (id: string | number | null, code: number, message: string): RpcResponse =>
  ({ jsonrpc: "2.0", id, error: { code, message } })

const text = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined ? "" : (JSON.stringify(v) ?? "")

const isModern = (params: unknown): boolean =>
  (params as { _meta?: Record<string, unknown> } | undefined)?._meta
    ?.["io.modelcontextprotocol/protocolVersion"] === MODERN_PROTOCOL

// Handle one JSON-RPC line. Returns the response, or undefined for
// notifications and empty lines. Never throws.
export async function dispatch(
  line: string,
  tools: Record<string, McpTool>,
  call: ToolCall,
  sanitize?: (text: string) => string,
): Promise<object | undefined> {
  if (!line.trim()) return undefined
  if (Buffer.byteLength(line) > MAX_LINE_BYTES)
    return fail(null, -32600, `Request line exceeds ${MAX_LINE_BYTES} bytes`)
  let msg: unknown
  try { msg = JSON.parse(line) } catch { return fail(null, -32700, "Parse error") }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg))
    return fail(null, -32600, "Invalid Request")
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
  const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(id, -32600, "Invalid Request")
  if (!("id" in m)) return undefined
  switch (m.method) {
    case "server/discover":
      return ok(id, {
        supportedVersions: [MODERN_PROTOCOL, PROTOCOL],
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: 0,
        cacheScope: "private",
        resultType: "complete",
        _meta: { "io.modelcontextprotocol/serverInfo": SERVER },
      })
    case "initialize":
      return ok(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS })
    case "ping":
      return ok(id, isModern(m.params) ? { resultType: "complete" } : {})
    case "tools/list": {
      const listed = {
        tools: Object.entries(tools).map(([name, t]) => ({
          name, description: t.description, inputSchema: t.inputSchema,
        })),
      }
      return ok(id, isModern(m.params)
        ? { ...listed, ttlMs: 0, cacheScope: "private", resultType: "complete" }
        : listed)
    }
    case "tools/call": {
      const modern = isModern(m.params)
      const p = (m.params ?? {}) as { name?: unknown; arguments?: unknown }
      if (typeof p.name !== "string") return fail(id, -32602, "Invalid params: tool name required")
      if (p.arguments !== undefined && (typeof p.arguments !== "object" || p.arguments === null || Array.isArray(p.arguments)))
        return fail(id, -32602, "Invalid params: arguments must be an object")
      if (!Object.hasOwn(tools, p.name)) return fail(id, -32602, `Unknown tool: ${p.name}`)
      try {
        const args = (p.arguments ?? {}) as Record<string, unknown>
        const raw = await call(p.name, args)
        // Explicit MCP projection: sanitize every public string before it leaves
        // the server, including structuredContent and error text.
        // Soundloop.call already redacts the whole tree once (cached roots);
        // `sanitize` here covers direct dispatch() callers/tests with raw tools.
        const scrub = (v: unknown): unknown => {
          if (!sanitize) return v
          if (typeof v === "string") return sanitize(v)
          if (Array.isArray(v)) return v.map(scrub)
          if (v !== null && typeof v === "object") {
            const out: Record<string, unknown> = {}
            for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = scrub(x)
            return out
          }
          return v
        }
        const result = scrub(raw instanceof AudioPreview || raw instanceof ImagePreview ? raw.metadata : raw)
        const structured = result !== undefined
          ? (result !== null && typeof result === "object" && !Array.isArray(result)
            ? result : { result })
          : undefined
        return ok(id, {
          content: [{ type: "text", text: text(result) }, ...(args.textOnly === true ? [] : raw instanceof AudioPreview
            ? [{ type: "audio", mimeType: "audio/wav", data: Buffer.from(raw.wav).toString("base64") }]
            : raw instanceof ImagePreview
              ? [{ type: "image", mimeType: "image/png", data: Buffer.from(raw.png).toString("base64") }] : [])],
          ...(structured !== undefined ? { structuredContent: structured } : {}),
          ...(modern ? { isError: false, resultType: "complete" } : {}),
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        // First text item stays the plain message; structured recovery follows
        // as a second text item and as structuredContent.error, scrubbed the same way.
        const clean = (v: unknown): unknown => typeof v === "string" ? (sanitize ? sanitize(v) : v)
          : Array.isArray(v) ? v.map(clean)
          : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v
        const error = clean(publicError(e)) as Record<string, unknown>
        const extra = Object.keys(error).some(k => k !== "code" && k !== "message")
          || error.code !== "ERROR"
        return ok(id, {
          content: [{ type: "text", text: sanitize ? sanitize(message) : message },
            ...(extra ? [{ type: "text", text: JSON.stringify({ error }) }] : [])],
          structuredContent: { error },
          isError: true,
          ...(modern ? { resultType: "complete" } : {}),
        })
      }
    }
    default:
      return fail(id, -32601, `Method not found: ${m.method}`)
  }
}

// Run until stdin closes. Resolves on EOF.
export async function serve(
  tools: Record<string, McpTool>,
  call: ToolCall,
  sanitize?: (text: string) => string,
): Promise<void> {
  // ponytail: sequential handling; fine for one piped client. Parallelise only
  // if a client pipelines requests.
  const handle = async (line: string) => {
    const r = await dispatch(line, tools, call, sanitize)
    if (r !== undefined) process.stdout.write(JSON.stringify(r) + "\n")
  }
  const tooLarge = () => {
    process.stdout.write(JSON.stringify(fail(null, -32600, `Request line exceeds ${MAX_LINE_BYTES} bytes`)) + "\n")
  }
  const decoder = new TextDecoder()
  let buf = ""
  let overflow = false
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true })
    let nl
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (overflow) { overflow = false; tooLarge(); continue }
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { tooLarge(); continue }
      await handle(line)
    }
    // Discard the rest of an oversized line without buffering it until its newline.
    if (overflow) buf = ""
    else if (Buffer.byteLength(buf) > MAX_LINE_BYTES) { overflow = true; buf = "" }
  }
  buf += decoder.decode()
  if (overflow || Buffer.byteLength(buf) > MAX_LINE_BYTES) tooLarge()
  else if (buf.trim()) await handle(buf)
}
