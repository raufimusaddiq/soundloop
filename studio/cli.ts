import { join, resolve } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { importAsset } from "./library.ts"
import { monitor } from "./live.ts"
import { serve } from "./mcp.ts"
import { importProject } from "./session.ts"

async function main() {
  const [, , command = "describe", arg, path, end] = Bun.argv
  if (command === "describe") return { tools, local: [
    "new <score.js>", "unpack <bundle.json>", "import <session> <audio-file>",
    "monitor <session> <fromBar> <untilBar>", "mcp",
  ] }
  const root = resolve(process.env.SOUNDLOOP_HOME || ".soundloop")
  const registry = process.env.SOUNDLOOP_REGISTRY
  const host = new Soundloop(root, registry ? await Bun.file(registry).json() : {})
  if (command === "mcp") return serve(tools, host.call.bind(host))
  // Only the local CLI accepts paths. MCP clients work with session and asset IDs.
  if (command === "new") return host.call("create", { source: await Bun.file(arg).text() })
  if (command === "unpack") {
    const session = `s-${crypto.randomUUID()}`
    const p = importProject(await Bun.file(arg).text(), join(root, "sessions", session))
    return { session, revision: p.head() }
  }
  if (command === "import") {
    const p = host.sessions.attach(arg)
    const base = p.head()
    const bytes = await Bun.file(path).bytes()
    const revision = importAsset(p, bytes, {}, base, crypto.randomUUID())
    return { revision, audio: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
  }
  if (command === "monitor") {
    const controller = new AbortController()
    process.once("SIGINT", () => controller.abort())
    try {
      await monitor(host.sessions.attach(arg), {
        fromBar: Number(path), untilBar: Number(end), signal: controller.signal,
      })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    }
    return
  }
  return host.call(command, JSON.parse(arg ?? "{}"))
}

try {
  const result = await main()
  if (result !== undefined) console.log(JSON.stringify(result))
} catch (error) {
  const { code, message, head } = error as { code?: string; message: string; head?: string }
  console.error(JSON.stringify({ code: code ?? "ERROR", message, head }))
  process.exitCode = 1
}
