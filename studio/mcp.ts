// Standalone MCP JSON-RPC 2.0 stdio server. stdout carries protocol frames
// only — nothing is logged, stderr stays silent. dispatch() has no stdio of
// its own so tests can drive it directly; serve() wires it to stdin/stdout.

export interface McpTool { description: string; inputSchema: Record<string, unknown> }
export type ToolCall = (name: string, args: Record<string, unknown>) => Promise<unknown>

const PROTOCOL = "2025-06-18"
const SERVER = { name: "soundloop", version: "0.1.0" }

interface RpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

const ok = (id: string | number | null, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result })
const fail = (id: string | number | null, code: number, message: string): RpcResponse =>
  ({ jsonrpc: "2.0", id, error: { code, message } })

const text = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined ? "" : (JSON.stringify(v) ?? "")

// Handle one JSON-RPC line. Returns the response, or undefined for
// notifications and empty lines. Never throws.
export async function dispatch(
  line: string,
  tools: Record<string, McpTool>,
  call: ToolCall,
): Promise<object | undefined> {
  if (!line.trim()) return undefined
  let msg: unknown
  try { msg = JSON.parse(line) } catch { return fail(null, -32700, "Parse error") }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg))
    return fail(null, -32600, "Invalid Request")
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
  const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(id, -32600, "Invalid Request")
  if (!("id" in m)) return undefined
  switch (m.method) {
    case "initialize":
      return ok(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER })
    case "ping":
      return ok(id, {})
    case "tools/list":
      return ok(id, {
        tools: Object.entries(tools).map(([name, t]) => ({
          name, description: t.description, inputSchema: t.inputSchema,
        })),
      })
    case "tools/call": {
      const p = (m.params ?? {}) as { name?: unknown; arguments?: unknown }
      if (typeof p.name !== "string") return fail(id, -32602, "Invalid params: tool name required")
      if (p.arguments !== undefined && (typeof p.arguments !== "object" || p.arguments === null || Array.isArray(p.arguments)))
        return fail(id, -32602, "Invalid params: arguments must be an object")
      if (!Object.hasOwn(tools, p.name)) return fail(id, -32602, `Unknown tool: ${p.name}`)
      try {
        const result = await call(p.name, (p.arguments ?? {}) as Record<string, unknown>)
        return ok(id, { content: [{ type: "text", text: text(result) }] })
      } catch (e) {
        return ok(id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true })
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
): Promise<void> {
  // ponytail: sequential handling; fine for one piped client. Parallelise only
  // if a client pipelines requests.
  const handle = async (line: string) => {
    const r = await dispatch(line, tools, call)
    if (r !== undefined) process.stdout.write(JSON.stringify(r) + "\n")
  }
  const decoder = new TextDecoder()
  let buf = ""
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true })
    let nl
    while ((nl = buf.indexOf("\n")) >= 0) {
      await handle(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
    }
  }
  buf += decoder.decode()
  if (buf.trim()) await handle(buf)
}
