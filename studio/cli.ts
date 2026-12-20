import { listSoundFont, importSoundFont } from "./soundfont-import.ts"
import { readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { importAsset } from "./library.ts"
import { importSfz } from "./sfz-import.ts"
import { nativePlayFile } from "./audio/monitor.ts"
import { monitor } from "./live.ts"
import { AudioPreview, ImagePreview, serve } from "./mcp.ts"
import { stages } from "./workflow.ts"
import { MUSIC_HELP } from "./music.ts"
import { guide } from "./guide.ts"
import { importProject } from "./session.ts"
import { decodeWav } from "./wav.ts"
import { diff, inspect, verify } from "./perception.ts"
import { compareReference } from "./reference.ts"
import { analyzeVocal } from "./vocal.ts"
import { closest, publicError } from "./errors.ts"
import pkg from "../package.json"

function usage(message: string): Error {
  return Object.assign(new Error(message), { code: "USAGE" })
}

const local = [
  "soundfont-list <bank.sf2|bank.sf3>",
  "soundfont-import <session> <bank.sf2|bank.sf3> <bank> <program>",
  "guide [topic]",
  "new <score.js|@score.js|--file score.js|-|--stdin>", "unpack <bundle.json>", "import <session> <audio-file|file.sfz>",
  "monitor <session> <fromBar> <untilBar>", "scan-plugins <dir...>",
  "artifact-path <session> <artifact-id> [--raw]", "mcp",
  "sheet <json> [--stdout]", "review <json> [--stdout]",
  "probe <json> [--play|--stdout]", "contribution <json> [--play|--stdout]",
  "inspect-file <file.wav>", "verify-file <file.wav> <limits-json>",
  "compare-files <a.wav> <b.wav>", "reference-file <mix.wav> <reference.wav> [--summary]",
  "vocal-file <vocal.wav> [bed.wav]", "audition <json> [--play|--stdout]",
  "version [--json]",
]
// CLI-only conveniences. MCP clients always send JSON arguments and never paths.
/** Tools that accept one bare word instead of JSON, e.g. device stock.eq. */
const BARE: Record<string, string> = {
  capabilities: "query",
  device: "type", patch: "name", patches: "query", packages: "query", "plugins.describe": "id", "preset.list": "query",
  guide: "topic", rules: "tool",
}
/** Tools whose request is PsychoScript source: raw source, a file or JSON {source}. */
const SOURCE = new Set(["dsl", "create"])
function bareField(command: string) {
  if (Object.hasOwn(BARE, command)) return BARE[command]
  if (!Object.hasOwn(tools, command)) return
  const required = tools[command].inputSchema.required as string[]
  return required.length === 1 && required[0] === "session" && !tools[command].inputSchema.allOf ? "session" : undefined
}

const help = `soundloop <command> [JSON | @file.json | --file file.json | - | --stdin | bare-word]
All session tools take the same request forms: inline JSON, @file, --file file, - or --stdin.
dsl and new also take raw PsychoScript (inline, file, @file, --file, stdin). One-word forms:
device stock.eq, patch <name>, patches <query>, and session-only tools such as status <session>.
Use soundloop help <command> for a schema; describe lists all schemas.
Start with guide for production decisions. Use guide synthesis, guide layering or guide evaluation.
Instrument design: capabilities → guide instruments / guide design → dsl / device / patches → probe. Check layering with layers and A/B the mix with contribution.
Production: new → ${stages.map(s => s.tool).join(" → ")}. Run status to resume.
new always starts a separate session. Use script or edit to revise an existing one.
Review includes sheet (waveform + spectrogram). Use --stdout for PNG.
Version: soundloop --version, soundloop -V or soundloop version prints ${pkg.version} (add --json for JSON).
Local commands:
  ${local.join("\n  ")}
Session tools:
  ${Object.keys(tools).join(", ")}`

async function inputText(file: string) {
  const input = file === "-" ? Bun.stdin : Bun.file(file)
  const max = 8 * 1024 * 1024
  if (file !== "-" && input.size > max) throw usage("Input exceeds 8 MiB")
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of input.stream()) {
    size += chunk.byteLength
    if (size > max) throw usage("Input exceeds 8 MiB")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function isFile(path: string) {
  try { return (await Bun.file(path).stat()).isFile() } catch { return false }
}

/** Read the request text and say where it came from. */
async function requestText(arg: string, file?: string): Promise<{ text: string; from: "inline" | "file" | "stdin" }> {
  if (arg === "--file") {
    if (!file) throw usage("Expected --file <request.json>")
    if (!(await isFile(file))) throw usageWith(`File not found: ${file}`, { entity: { kind: "file", id: file } })
    return { text: await inputText(file), from: "file" }
  }
  if (arg === "-" || arg === "--stdin") return { text: await inputText("-"), from: "stdin" }
  if (arg.startsWith("@")) {
    if (!(await isFile(arg.slice(1)))) throw usageWith(`File not found: ${arg.slice(1)}`, { entity: { kind: "file", id: arg.slice(1) } })
    return { text: await inputText(arg.slice(1)), from: "file" }
  }
  return { text: arg, from: "inline" }
}

function usageWith(message: string, details: Record<string, unknown>) {
  return Object.assign(usage(message), { details })
}

function parseJson(text: string, command: string) {
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw SyntaxError("expected a JSON object")
    return value
  } catch (error) {
    const field = bareField(command)
    throw Object.assign(new Error(`Invalid JSON request for ${command}: ${(error as Error).message}`), {
      code: "BAD_JSON",
      details: { expected: "JSON object", actual: text.length > 80 ? `${text.slice(0, 77)}...` : text,
        suggestions: [
          `Quote the request: soundloop ${command} '{"key":"value"}', or use @request.json, --file request.json or --stdin.`,
          ...(field ? [`${command} also accepts one bare ${field}: soundloop ${command} <${field}>.`] : []),
          ...(SOURCE.has(command) ? [`${command} also accepts raw PsychoScript inline, from a file, @file, --file or stdin.`] : []),
        ] },
    })
  }
}

/** Request object for a command. Accepts JSON, sources and bare words (CLI only). */
async function jsonInput(arg?: string, file?: string, command = "") {
  if (arg === undefined) return {}
  // dsl patch.js: a plain path is read only for source commands.
  const plainPath = SOURCE.has(command) && !arg.startsWith("@") && !arg.startsWith("{") && !["-", "--stdin", "--file"].includes(arg)
    && !arg.includes("\n") && await isFile(arg)
  const { text, from } = plainPath ? { text: await inputText(arg), from: "file" as const } : await requestText(arg, file)
  if (!text.trim()) throw usage("Empty JSON request")
  const trimmed = text.trim()
  if (trimmed.startsWith("{")) {
    // A JSON object, or PsychoScript that happens to start with a brace.
    try { return parseJson(trimmed, command) } catch (error) { if (!SOURCE.has(command)) throw error }
  }
  if (SOURCE.has(command)) return { source: text }
  if (from === "inline" && (command === "capabilities" || command === "patches") &&
      /^[\p{L}\p{N}][\p{L}\p{N} ._+&,’'-]*$/u.test(trimmed)) return { query: trimmed }
  const field = bareField(command)
  if (field && from === "inline" && /^[^\s{}\[\]"]+$/.test(trimmed)) return { [field]: trimmed }
  return parseJson(trimmed, command)
}

async function externalWav(path: string) {
  const file = Bun.file(path)
  if (file.size > 128 * 1024 ** 2) throw Error("Analyze a shorter range (128 MiB limit)")
  return decodeWav(await file.bytes())
}

async function play(path: string) {
  if (await nativePlayFile(path)) return
  const players = [["afplay"], ["aplay", "-q"], ["pw-play"], ["paplay"], ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error"]]
  const player = players.find(([bin]) => Bun.which(bin))
  if (player) {
    const proc = Bun.spawn([...player, path], { stdout: "ignore", stderr: "inherit" })
    if (await proc.exited !== 0) throw Error(`${player[0]} playback failed`)
    return
  }
  if (process.platform === "win32") {
    const ps = Bun.which("powershell") ?? Bun.which("pwsh")
    if (ps) {
      // Built-in Windows fallback via WPF MediaPlayer (supports 16/24-bit PCM WAV).
      const script = [
        "Add-Type -AssemblyName PresentationCore",
        "$p = New-Object System.Windows.Media.MediaPlayer",
        "$p.Open([Uri]::new((Resolve-Path -LiteralPath $env:SOUNDLOOP_PLAY_WAV).Path))",
        "for ($i = 0; $i -lt 100 -and -not $p.NaturalDuration.HasTimeSpan; $i++) { Start-Sleep -Milliseconds 20 }",
        "$ms = if ($p.NaturalDuration.HasTimeSpan) { [int][Math]::Ceiling($p.NaturalDuration.TimeSpan.TotalMilliseconds) } else { 0 }",
        "$p.Play()",
        "if ($ms -gt 0) { Start-Sleep -Milliseconds ($ms + 100) }",
        "$p.Close()",
      ].join("; ")
      const proc = Bun.spawn([ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
        stdout: "ignore", stderr: "inherit", env: { ...process.env, SOUNDLOOP_PLAY_WAV: path },
      })
      if (await proc.exited !== 0) throw Error("Windows audio playback failed")
      return
    }
  }
  throw usage("No audio player found. Install ffplay or use audition <json> --stdout to pipe WAV data to a player.")
}

async function main() {
  const [, , command = "describe", arg, path, end] = Bun.argv
  if (command === "--version" || command === "-V" || command === "version") {
    if (arg === "--help") { console.log("soundloop version [--json]"); return }
    if (arg === "--json" && !path) return { name: "soundloop", version: pkg.version }
    if (arg !== undefined) throw usage("Usage: soundloop version [--json]")
    console.log(`soundloop ${pkg.version}`)
    return
  }
  if (["help", "--help", "-h"].includes(command) || arg === "--help") {
    const name = arg === "--help" ? command : arg
    if (!name) { console.log(help); return }
    if (Object.hasOwn(tools, name)) return tools[name]
    const usageLine = local.find(s => s.split(" ")[0] === name)
    if (!usageLine) throw usage(`Unknown command ${name}. Run soundloop help`)
    console.log(`soundloop ${usageLine}`)
    return
  }
  if (command === "describe") return { guide: guide(), workflow: stages, tools, music: MUSIC_HELP, local }
  // File analysis is local-only and deliberately doesn't open a project.
  if (command === "inspect-file" || command === "verify-file" || command === "compare-files") {
    if (!arg || (command !== "inspect-file" && !path))
      throw usage(`Usage: soundloop ${local.find(s => s.startsWith(command))}`)
    const { channels, sampleRate, info } = await externalWav(arg)
    if (command === "inspect-file") return { file: info, ...inspect(channels, { sampleRate }) }
    if (command === "verify-file") return verify(channels, await jsonInput(path, end), { sampleRate })
    const other = await externalWav(path)
    if (other.sampleRate !== sampleRate) throw Error("Comparison requires matching sample rates")
    return diff(channels, other.channels, { sampleRate, match: "integrated-loudness" })
  }
  if (command === "reference-file" || command === "vocal-file") {
    if (!arg || (command === "reference-file" && !path))
      throw usage(`Usage: soundloop ${local.find(s => s.startsWith(command))}`)
    const a = await externalWav(arg), b = path && path !== "--summary" ? await externalWav(path) : undefined
    if (b && b.sampleRate !== a.sampleRate) throw Error("Sample rates must match")
    if (command === "vocal-file") return analyzeVocal(a.channels, b?.channels, a.sampleRate)
    return compareReference(a.channels, b!.channels, { sampleRate: a.sampleRate, summaryOnly: end === "--summary" })
  }
  const root = resolve(process.env.SOUNDLOOP_HOME || ".soundloop")
  const registry = process.env.SOUNDLOOP_REGISTRY
  const host = new Soundloop(root, registry ? await Bun.file(registry).json() : {})
  if (command === "mcp") return serve(tools, host.call.bind(host))
  if (command === "scan-plugins") {
    const dirs = Bun.argv.slice(3)
    if (dirs.length === 0) throw usage("Usage: soundloop scan-plugins <dir...>")
    return host.scanPluginsLocal(dirs)
  }
  // Only the local CLI accepts paths. MCP clients work with session and asset IDs.
  if (command === "new") {
    if (!arg || (arg === "--file" ? end : path)) throw usage(`Usage: soundloop ${local.find(s => s.startsWith("new "))}`)
    const args = await jsonInput(arg, path, "create")
    if (typeof args.source !== "string" || !args.source.trim()) throw usage("new requires PsychoScript source; use create for an empty session")
    return host.call("create", args)
  }
  if (command === "unpack") {
    const session = `s-${crypto.randomUUID()}`
    const p = importProject(await Bun.file(arg).text(), join(root, "sessions", session))
    return { session, revision: p.head() }
  }
  if (command === "soundfont-list") {
    if (!arg || path !== undefined) throw usage("Usage: soundloop soundfont-list <bank.sf2|bank.sf3>")
    return listSoundFont(arg)
  }
  if (command === "soundfont-import") {
    const program = Bun.argv[6]
    if (!arg || !path || !/^\d+$/.test(end ?? "") || !/^\d+$/.test(program ?? "") || Bun.argv.length !== 7)
      throw usage("Usage: soundloop soundfont-import <session> <bank.sf2|bank.sf3> <bank> <program>")
    return importSoundFont(host.sessions.attach(arg), path, Number(end), Number(program))
  }
  if (command === "import") {
    if (/\.sf[23]$/i.test(path ?? ""))
      throw usage("Use soundfont-list <file> and soundfont-import <session> <file> <bank> <program> for SoundFonts")
    if (!arg || !path) throw usage("Usage: soundloop import <session> <audio-file|file.sfz>")
    const p = host.sessions.attach(arg)
    const base = p.head()
    if (/\.sfz$/i.test(path)) return importSfz(p, path, base, crypto.randomUUID())
    const bytes = await Bun.file(path).bytes()
    const revision = importAsset(p, bytes, {}, base, crypto.randomUUID())
    return { revision, audio: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
  }
  if (command === "artifact-path") {
    if (!arg || !path || !/^[a-f0-9]{64}$/.test(path) || (end && end !== "--raw"))
      throw usage("Usage: soundloop artifact-path <session> <artifact-id> [--raw]")
    const dir = join(host.sessions.attach(arg).dir, "exports")
    const files = readdirSync(dir).filter((f) =>
      f.startsWith(`${path}.`) && /^[a-f0-9]{64}\.(wav|mid|svg|png|json|dawproject|m4a|mp3|zip)$/.test(f))
    if (files.length === 0) throw usage(`Usage: soundloop artifact-path <session> <artifact-id> (artifact not found: ${path})`)
    const file = join(dir, files[0]!)
    if (end === "--raw") { console.log(file); return }
    return file
  }
  if (command === "monitor") {
    const controller = new AbortController()
    process.once("SIGINT", () => controller.abort())
    try {
      await monitor(host.sessions.attach(arg), {
        fromBar: Number(path), untilBar: Number(end), signal: controller.signal,
        inputs: (project, revision, rate) => host.renderInputs(project, revision, rate),
      })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    }
    return
  }
  if (!Object.hasOwn(tools, command)) {
    const known = [...Object.keys(tools), ...local.map(l => l.split(" ")[0]!)]
    const hint = closest(command, known)
    throw Object.assign(usage(`Unknown command ${command}. Run soundloop help`), {
      details: { entity: { kind: "command", id: command }, suggestions: [hint ? `Did you mean ${hint}?` : "Run soundloop help."] } })
  }
  const args = await jsonInput(arg, path, command)
  const mode = arg === "--file" ? end : path
  if (mode && !(["audition", "probe", "contribution"].includes(command) && ["--play", "--stdout"].includes(mode))
    && !(["sheet", "review"].includes(command) && mode === "--stdout"))
    throw usage(`Unexpected argument ${mode}`)
  const result = await host.call(command, args)
  if (result instanceof ImagePreview && mode === "--stdout") {
    await Bun.write(Bun.stdout, result.png)
    return
  }
  if (result instanceof AudioPreview && mode) {
    if (mode === "--stdout") { await Bun.write(Bun.stdout, result.wav); return }
    await play(join(host.sessions.attach(args.session).dir, String(result.metadata.name)))
  }
  return result
}

try {
  const result = await main()
  if (result !== undefined) console.log(JSON.stringify(result))
} catch (error) {
  // Same projection as MCP: code, message, head plus recovery details.
  console.error(JSON.stringify(publicError(error)))
  process.exitCode = 1
}
