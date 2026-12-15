import { readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { importAsset } from "./library.ts"
import { monitor } from "./live.ts"
import { serve } from "./mcp.ts"
import { MUSIC_HELP } from "./music.ts"
import { importProject } from "./session.ts"

function usage(message: string): Error {
  return Object.assign(new Error(message), { code: "USAGE" })
}

async function main() {
  const [, , command = "describe", arg, path, end] = Bun.argv
  if (command === "describe") return { tools, music: MUSIC_HELP, local: [
    "new <score.js>", "unpack <bundle.json>", "import <session> <audio-file>",
    "monitor <session> <fromBar> <untilBar>", "scan-plugins <dir...>",
    "artifact-path <session> <artifact-id>", "mcp",
  ] }
  const root = resolve(process.env.SOUNDLOOP_HOME || ".soundloop")
  const registry = process.env.SOUNDLOOP_REGISTRY
  const host = new Soundloop(root, registry ? await Bun.file(registry).json() : {})
  if (command === "mcp") return serve(tools, host.call.bind(host), host.redact.bind(host))
  if (command === "scan-plugins") {
    const dirs = Bun.argv.slice(3)
    if (dirs.length === 0) throw usage("Usage: soundloop scan-plugins <dir...>")
    return host.scanPluginsLocal(dirs)
  }
  // Only the local CLI accepts paths. MCP clients work with session and asset IDs.
  if (command === "new") {
    if (!arg || arg === "-")
      throw usage("Usage: soundloop new <score.js> (pass a PsychoScript score file path; stdin is not read)")
    const file = Bun.file(arg)
    if (!(await file.exists()) || !(await file.stat()).isFile())
      throw usage(`Usage: soundloop new <score.js> (file not found: ${arg})`)
    const source = await file.text()
    if (!source.trim())
      throw usage(`Usage: soundloop new <score.js> (file is empty: ${arg})`)
    return host.call("create", { source })
  }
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
  if (command === "artifact-path") {
    if (!arg || !path || !/^[a-f0-9]{64}$/.test(path))
      throw usage("Usage: soundloop artifact-path <session> <artifact-id>")
    const dir = join(host.sessions.attach(arg).dir, "exports")
    const files = readdirSync(dir).filter((f) =>
      f.startsWith(`${path}.`) && /^[a-f0-9]{64}\.(wav|mid|svg|json)$/.test(f))
    if (files.length === 0) throw usage(`Usage: soundloop artifact-path <session> <artifact-id> (artifact not found: ${path})`)
    return join(dir, files[0]!)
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
