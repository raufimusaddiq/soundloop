import { readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { importAsset } from "./library.ts"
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

function usage(message: string): Error {
  return Object.assign(new Error(message), { code: "USAGE" })
}

const local = [
  "guide [topic]",
  "new <score.js|->", "unpack <bundle.json>", "import <session> <audio-file>",
  "monitor <session> <fromBar> <untilBar>", "scan-plugins <dir...>",
  "artifact-path <session> <artifact-id> [--raw]", "mcp",
  "sheet <json> [--stdout]", "review <json> [--stdout]",
  "probe <json> [--play|--stdout]", "contribution <json> [--play|--stdout]",
  "inspect-file <file.wav>", "verify-file <file.wav> <limits-json>",
  "compare-files <a.wav> <b.wav>", "reference-file <mix.wav> <reference.wav> [--summary]",
  "vocal-file <vocal.wav> [bed.wav]", "audition <json> [--play|--stdout]",
]
const help = `soundloop <command> [JSON | @file.json | - | --file file.json | --stdin]
Use soundloop help <command> for a schema; describe lists all schemas.
Start with guide for production decisions. Use guide synthesis, guide layering or guide evaluation.
Instrument design: lab → dsl → probe. Check layering with layers and A/B the mix with contribution.
Production: new → ${stages.map(s => s.tool).join(" → ")}. Run status to resume.
new always starts a separate session. Use script or edit to revise an existing one.
Review includes sheet (waveform + spectrogram). Use --stdout for PNG.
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

async function jsonInput(arg?: string, file?: string) {
  if (arg === undefined) return {}
  if (arg === "--file" && !file) throw usage("Expected --file <request.json>")
  const text = arg === "-" || arg === "--stdin" ? await inputText("-")
    : arg === "--file" ? await inputText(file!) : arg.startsWith("@") ? await inputText(arg.slice(1)) : arg
  if (!text.trim()) throw usage("Empty JSON request")
  return JSON.parse(text)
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
  if (["help", "--help", "-h"].includes(command) || arg === "--help") {
    const name = arg === "--help" ? command : arg
    if (!name) { console.log(help); return }
    if (Object.hasOwn(tools, name)) return tools[name]
    const usageLine = local.find(s => s.split(" ")[0] === name)
    if (!usageLine) throw usage(`Unknown command ${name}. Run soundloop help`)
    console.log(`soundloop ${usageLine}`)
    return
  }
  if (command === "guide" && arg && /^[a-z]+$/i.test(arg)) return guide(arg)
  if (command === "describe") return { guide: guide(), workflow: stages, tools, music: MUSIC_HELP, local }
  // File analysis is local-only and deliberately doesn't open a project.
  if (command === "inspect-file" || command === "verify-file" || command === "compare-files") {
    if (!arg || (command !== "inspect-file" && !path))
      throw usage(`Usage: soundloop ${local.find(s => s.startsWith(command))}`)
    const { channels, sampleRate } = await externalWav(arg)
    if (command === "inspect-file") return inspect(channels, { sampleRate })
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
    if (!arg) throw usage("Usage: soundloop new <score.js|->")
    const file = Bun.file(arg)
    if (arg !== "-" && (!(await file.exists()) || !(await file.stat()).isFile()))
      throw usage(`Usage: soundloop new <score.js> (file not found: ${arg})`)
    const source = await inputText(arg)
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
    if (!arg || !path || !/^[a-f0-9]{64}$/.test(path) || (end && end !== "--raw"))
      throw usage("Usage: soundloop artifact-path <session> <artifact-id> [--raw]")
    const dir = join(host.sessions.attach(arg).dir, "exports")
    const files = readdirSync(dir).filter((f) =>
      f.startsWith(`${path}.`) && /^[a-f0-9]{64}\.(wav|mid|svg|png|json|dawproject)$/.test(f))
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
      })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    }
    return
  }
  const args = await jsonInput(arg, path)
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
  const { code, message, head } = error as { code?: string; message: string; head?: string }
  console.error(JSON.stringify({ code: code ?? "ERROR", message, head }))
  process.exitCode = 1
}
