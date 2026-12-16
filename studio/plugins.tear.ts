import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { hasPluginCompiler } from "./plugins/build.ts"

// Controlled scratch path with spaces; only an empty .clap fixture, no real plugin.
const SCRATCH = mkdtempSync(join(tmpdir(), "soundloop tear plugins-"))
const ROOT = join(SCRATCH, "Home Dir")
const PLUGIN_DIR = join(SCRATCH, "Studio Plugins")
const INVENTORY = join(ROOT, "plugins", "inventory.json")
const EMPTY_CLAP = join(PLUGIN_DIR, "empty.clap")
const RAW_REASON = `dlopen failed: ${EMPTY_CLAP}: file too short`
const DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
process.on("exit", () => rmSync(SCRATCH, { recursive: true, force: true }))

type Act = { op: "list" } | { op: "scan" } | { op: "engine" }

interface Reply {
  action: Act["op"]
  structured: unknown
  text: string
}

interface App {
  host: Soundloop
  previousPluginPath: string | undefined
}

const mcpHost = host<App, Act, Reply, null>({
  open() {
    for (const dir of [ROOT, PLUGIN_DIR, join(ROOT, "plugins")]) mkdirSync(dir, { recursive: true })
    writeFileSync(EMPTY_CLAP, "")
    writeFileSync(
      INVENTORY,
      JSON.stringify({
        version: 1,
        trustedRoots: [PLUGIN_DIR],
        updatedAt: "1970-01-01T00:00:00.000Z",
        plugins: [{
          id: "clap:bad.fixture",
          format: "clap",
          status: "unsupported",
          name: "Bad Fixture",
          vendor: "Fixture",
          version: "0",
          path: EMPTY_CLAP,
          kind: "unknown",
          headless: true,
          binaryDigest: DIGEST,
          reason: RAW_REASON,
        }],
        blocklist: [{ path: EMPTY_CLAP, format: "clap", binaryDigest: DIGEST, reason: RAW_REASON }],
      }),
    )
    const previousPluginPath = process.env.SOUNDLOOP_PLUGIN_PATH
    process.env.SOUNDLOOP_PLUGIN_PATH = PLUGIN_DIR
    return { host: new Soundloop(ROOT), previousPluginPath }
  },
  async act(app, action) {
    const name = action.op === "engine" ? "engine" : action.op === "scan" ? "plugins.scan" : "plugins.list"
    const line = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: {} },
    })
    const raw = await dispatch(line, tools, app.host.call.bind(app.host), app.host.redact.bind(app.host)) as {
      result?: { structuredContent?: unknown; content?: { text?: string }[] }
    }
    let structured = raw.result?.structuredContent
    if (structured && typeof structured === "object" && !Array.isArray(structured) && "updatedAt" in structured) {
      structured = { ...structured, updatedAt: "stable" }
    }
    const originalText = raw.result?.content?.[0]?.text ?? ""
    let text = originalText
    try {
      const parsed = JSON.parse(originalText) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "updatedAt" in parsed) {
        text = JSON.stringify({ ...parsed, updatedAt: "stable" })
      }
    } catch { /* non-JSON error text stays as sent */ }
    return { action: action.op, structured, text }
  },
  observe: () => null,
  close(app) {
    if (app.previousPluginPath === undefined) delete process.env.SOUNDLOOP_PLUGIN_PATH
    else process.env.SOUNDLOOP_PLUGIN_PATH = app.previousPluginPath
  },
})

export default test<Act, undefined, { mcp: typeof mcpHost }>({
  id: "plugins-mcp-projection",
  description: "MCP plugin scan/list records and engine capabilities stay structured and path-free",
  maxSteps: 4,
  hosts: { mcp: mcpHost },
  choices(w): Choice<Act>[] {
    const actions: Act[] = [{ op: "list" }, { op: "engine" }]
    if (hasPluginCompiler()) actions.unshift({ op: "scan" })
    if (w.step === 1) return [choice(actions[0])]
    return actions.map(a => choice(a))
  },
  act(w, a) {
    w.hosts.mcp.send(a)
  },
  reply(_w, sent, raw) {
    const { action, structured } = raw as Reply
    const all = JSON.stringify(raw)
    assert(!all.includes(SCRATCH) && !all.includes("Studio Plugins"), "mcp-no-scratch-path", "MCP response leaks the controlled scratch path")
    assert(!all.includes("dlopen failed") && !all.includes("file too short"), "mcp-no-loader-details", "MCP response leaks raw loader details")
    if (action === "engine") {
      const caps = structured as Record<string, unknown>
      assert(
        caps !== null && typeof caps === "object" &&
          typeof caps.apply === "boolean" && typeof caps.scan === "boolean" && typeof caps.app === "boolean",
        "engine-capability-booleans",
        `engine response is not explicit capability booleans: ${JSON.stringify(caps)}`,
      )
      assert(
        Object.keys(caps).sort().join(",") === "app,apply,scan",
        "engine-capability-keys-safe",
        `engine response has unexpected fields: ${Object.keys(caps).join(",")}`,
      )
    } else {
      const page = structured as { plugins?: Record<string, unknown>[]; blocklist?: Record<string, unknown>[] }
      const records = [...(page.plugins ?? []), ...(page.blocklist ?? [])]
      if (action === "scan") assert(page.blocklist?.length === 1, "invalid-plugin-reported", "scan missed empty binary")
      for (const record of records) {
        if ("reason" in record) {
          const reason = record.reason as Record<string, unknown> | null
          assert(
            reason !== null && typeof reason === "object" && typeof reason.code === "string" && typeof reason.message === "string",
            "plugin-reason-structured",
            `${action} record reason is not {code,message}: ${JSON.stringify(record.reason)}`,
          )
        }
      }
    }
  },
})
