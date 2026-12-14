import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bounce, bouncePlan } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import { readScore, script } from "./compose.ts"
import { detectTools } from "./engine.ts"
import { Jobs, invalidate } from "./jobs.ts"
import { library, samplerInputs } from "./library.ts"
import type { McpTool } from "./mcp.ts"
import { encodeMidi } from "./midi.ts"
import { compileGraph, describe } from "./mixer.ts"
import { Packages, type Registry } from "./packages.ts"
import * as perception from "./perception.ts"
import { canonical, type EditInput, type Project } from "./project.ts"
import { Sessions, exportProject } from "./session.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import { contactSheet } from "./visual.ts"

type Args = Record<string, unknown>
type Schema = Record<string, string>
const session = { session: "string" }
const revision = { ...session, "revision?": "string" }
const range = { ...revision, "tap?": "string", "fromFrame?": "integer", "untilFrame?": "integer" }
const input = { ...session, audio: "string" }
const change = { ...session, base: "string", requestId: "string" }

function tool(description: string, fields: Schema = {}): McpTool {
  const properties = Object.fromEntries(Object.entries(fields).map(([k, type]) =>
    [k.replace(/\?$/, ""), type === "array" ? { type, items: { type: "object" } } : { type }]))
  const required = Object.keys(fields).filter(k => !k.endsWith("?"))
  return { description, inputSchema: { type: "object", properties, required, additionalProperties: false } }
}

export const tools: Record<string, McpTool> = {
  create: tool("Create a session from PsychoScript returning a score, or start empty", { "source?": "string" }),
  list: tool("List persisted session IDs"),
  close: tool("Release a warm session without deleting its revisions", session),
  read: tool("Attach and inspect a score at a revision", revision),
  edit: tool("Apply entity replacements/removals and tempo in one commit", {
    ...change, "replace?": "array", "remove?": "array", "bpm?": "integer",
  }),
  script: tool("PsychoScript receives score and music; return {replace, remove, bpm} to commit", { ...change, source: "string" }),
  snapshot: tool("Name the current revision", { ...session, name: "string" }),
  restore: tool("Restore a named snapshot", { ...change, name: "string" }),
  diff: tool("Compare revisions and list affected mixer nodes", { ...session, before: "string", after: "string" }),
  graph: tool("Inspect signal paths and latency", revision),
  device: tool("Describe stock device parameters", { type: "string" }),
  engine: tool("Check for installed UAPMD executables without launching them"),
  plan: tool("Calculate timing and routing without rendering", range),
  midi: tool("Export a type-1 MIDI artifact", revision),
  pack: tool("Export project history and assets", session),
  samples: tool("Search imported samples by metadata", { ...revision, "query?": "object" }),
  packages: tool("Search host registry", { "query?": "string" }),
  install: tool("Install a pinned artifact from the host registry", { id: "string", version: "string" }),
  ensure: tool("Install locked project packages", revision),
  bounce: tool("Render a revision and tap to WAV. Default float32; optionally pcm24", { ...range, "format?": "string" }),
  inspect: tool("Analyze WAV artifact or asset by SHA-256", input),
  sheet: tool("Save a waveform, spectrum, stereo and energy SVG for a WAV ID", input),
  fingerprint: tool("Analyze sections of WAV by SHA-256", input),
  verify: tool("Check WAV duration and level limits", { ...input, limits: "object" }),
  compare: tool("Compare two WAV IDs at matched loudness", { ...input, other: "string", "alignMs?": "number" }),
}

function check(name: string, args: Args) {
  if (!Object.hasOwn(tools, name)) throw Error(`Unknown command ${name}`)
  if (!args || typeof args !== "object" || Array.isArray(args)) throw Error("Expected a JSON object")
  const schema = tools[name].inputSchema
  const properties = schema.properties as Record<string, { type: string }>
  for (const key of schema.required as string[])
    if (!Object.hasOwn(args, key)) throw Error(`Missing ${key}`)
  for (const [k, v] of Object.entries(args)) {
    const t = properties[k]?.type
    if (!Object.hasOwn(properties, k) || !(t === "integer" ? Number.isSafeInteger(v)
      : t === "array" ? Array.isArray(v) : v !== null && !Array.isArray(v) && typeof v === t))
      throw Error(`Invalid argument ${k}`)
  }
}

const digest = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
function publish(p: Project, bytes: Uint8Array, extension: string) {
  const id = digest(bytes)
  const dir = join(p.dir, "exports")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.${extension}`)
  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  writeFileSync(tmp, bytes, { flag: "wx" })
  renameSync(tmp, path)
  return { id, path }
}

async function audio(p: Project, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Expected audio digest")
  const wav = Bun.file(join(p.dir, "exports", `${id}.wav`))
  const file = await wav.exists() ? wav : Bun.file(join(p.dir, "assets", id))
  if (file.size > 128 * 1024 ** 2) throw Error("Analyze a shorter range (128 MiB limit)")
  const bytes = await file.bytes()
  if (digest(bytes) !== id) throw Error("Audio digest mismatch")
  return decodeWav(bytes)
}

export class Soundloop {
  readonly sessions: Sessions
  readonly packages: Packages
  readonly jobs = new Jobs({ maxConcurrent: 1, maxBytes: 64 * 1024 ** 2 })
  private readonly stems = new StemCache()

  constructor(root: string, registry: Registry = {}) {
    this.sessions = new Sessions(join(root, "sessions"))
    this.packages = new Packages({ cacheDir: join(root, "packages"), registry })
  }

  async call(name: string, a: Args): Promise<unknown> {
    check(name, a)
    const id = a.session as string
    switch (name) {
      case "create": {
        const score = a.source === undefined
          ? { version: 1 as const, bpm: 128, tracks: [{ id: "main", name: "Main", clips: [] }], patterns: [] }
          : await readScore(a.source as string)
        const session = this.sessions.create(score)
        return { session, revision: this.sessions.attach(session).head() }
      }
      case "list": return this.sessions.list()
      case "close": this.sessions.close(id); return { closed: id }
      case "device": return describe(a.type as string) ?? null
      case "engine": return detectTools()
      case "packages": return this.packages.search((a.query as string) ?? "")
      case "install": return this.packages.install(a.id as string, a.version as string)
    }
    const p = this.sessions.attach(id)
    const revision = (a.revision as string) ?? p.head()
    const base = a.base as string
    const requestId = a.requestId as string
    switch (name) {
      case "snapshot": return { revision: p.snapshot(a.name as string) }
      case "restore": return { revision: p.restore(a.name as string, base, requestId) }
      case "edit":
      case "script": {
        const op = name === "script" ? await script(a.source as string, p.read(base)) : a
        if (!op || typeof op !== "object" || Array.isArray(op)) throw Error("Expected edit object")
        const edit = { ...op, session: id, base, requestId }
        check("edit", edit)
        return { revision: p.edit(edit as EditInput) }
      }
      case "diff": {
        const before = a.before as string, after = a.after as string
        return { changes: p.diff(before, after), affected: [...invalidate(p.read(before), p.read(after))] }
      }
      case "pack": return publish(p, Buffer.from(exportProject(p)), "json")
      case "samples": return library(p, revision).filter(a.query ?? {})
      case "inspect": case "fingerprint": case "compare": case "verify": case "sheet": {
        const { channels, sampleRate } = await audio(p, a.audio as string)
        if (name === "sheet") {
          const [left, right] = channels
          if (!left.length) throw Error("Empty audio")
          const min: number[] = [], max: number[] = []
          const scope = { left: [] as number[], right: [] as number[] }
          const stride = Math.ceil(left.length / 640)
          for (let i = 0; i < left.length; i += stride) {
            let lo = Infinity, hi = -Infinity
            for (let k = i; k < Math.min(left.length, i + stride); k++) {
              lo = Math.min(lo, left[k])
              hi = Math.max(hi, left[k])
            }
            min.push(lo)
            max.push(hi)
            if (right) { scope.left.push(left[i]); scope.right.push(right[i]) }
          }
          const svg = contactSheet({
            range: { from: 0, to: left.length }, waveform: { min, max },
            scope: right ? scope : undefined,
            spectrogram: { columns: perception.spectrumColumns(channels) },
            sections: perception.fingerprint(channels, { sampleRate }).map((s, i) => ({
              label: `S${i + 1}`, start: s.fromMs * sampleRate / 1000,
              end: s.toMs * sampleRate / 1000, energy: s.energyShare,
            })),
          })
          return publish(p, Buffer.from(svg), "svg")
        }
        if (name === "compare") {
          const other = await audio(p, a.other as string)
          if (sampleRate !== other.sampleRate) throw Error("Comparison requires matching sample rates")
          return perception.diff(channels, other.channels, { sampleRate, match: "integrated-loudness", alignMs: a.alignMs as number })
        }
        if (name === "verify") return perception.verify(channels, a.limits as perception.Limits, { sampleRate })
        return perception[name](channels, { sampleRate })
      }
    }
    const score = p.read(revision)
    if (name === "ensure") return this.packages.ensure(score.packages ?? [])
    if (name === "read") return { revision, score }
    if (name === "graph") return compileGraph(score)
    if (name === "midi") return { revision, ...publish(p, encodeMidi(score), "mid") }
    const options = { tap: a.tap as string, fromFrame: a.fromFrame as number, untilFrame: a.untilFrame as number }
    const plan = bouncePlan(score, options)
    if (name === "plan") return { revision, ...plan }
    if (name !== "bounce") throw Error(`Unknown command ${name}`)
    const format = a.format ?? "float32"
    if (format !== "pcm24" && format !== "float32") throw Error("Expected pcm24 or float32")
    const key = digest(canonical({ id, score, options, format }))
    const job = this.jobs.submit({ key, revision, frames: plan.frames, run: async () => {
      const samples = samplerInputs(p, revision, plan.sampleRate)
      const channels = await bounce(score, { ...options, samples, cache: this.stems })
      return encodeWav(channels, plan.sampleRate, format)
    } })
    const artifact = await job.done
    if (!artifact) throw Error("Cancelled")
    return { revision, job: job.id, frames: plan.frames, ...publish(p, artifact.data, "wav") }
  }
}
