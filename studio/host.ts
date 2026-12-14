import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bounce, bouncePlan, type BounceOptions } from "./bounce.ts"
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

// ---- JSON Schema for the score and script return value ---------------------
// Derived from score.ts / mixer.ts / project.ts validation. additionalProperties
// is false everywhere: unknown fields are rejected (the validator workstream
// enforces this; schema documents it now).

const MAX_TICK = 0x0fffffff
const idString = { type: "string", minLength: 1, description: "non-empty unique id" }
const nodeId = { type: "string", description: "track or return id, or \"premaster\" or \"master\"" }
const noteSchema = {
  type: "object", additionalProperties: false, required: ["id", "at", "duration", "pitch", "velocity"],
  properties: {
    id: idString,
    at: { type: "integer", minimum: 0, description: "pattern-relative tick; 0..pattern.length-1" },
    duration: { type: "integer", minimum: 1, description: "ticks; 1..pattern.length-at" },
    pitch: { type: "integer", minimum: 0, maximum: 127, description: "MIDI note, C4 = 60" },
    velocity: { type: "integer", minimum: 1, maximum: 127 },
  },
}
const patternSchema = {
  type: "object", additionalProperties: false, required: ["id", "length", "notes"],
  properties: {
    id: idString,
    length: { type: "integer", minimum: 1, maximum: MAX_TICK },
    notes: { type: "array", items: noteSchema },
  },
}
const clipSchema = {
  type: "object", additionalProperties: false, required: ["pattern", "at", "repeats", "transpose"],
  properties: {
    pattern: { type: "string", description: "id of a pattern in score.patterns" },
    at: { type: "integer", minimum: 0, maximum: MAX_TICK, description: "timeline start in ticks" },
    repeats: { type: "integer", minimum: 1, description: "positive repeats; depends on pattern length and at" },
    transpose: { type: "integer", minimum: -127, maximum: 127, description: "semitones added to every note pitch" },
  },
}
const trackSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "clips"],
  properties: {
    id: idString,
    name: { type: "string", minLength: 1, maxLength: 256 },
    clips: { type: "array", items: clipSchema },
    output: { ...nodeId, description: "output node; default premaster" },
    gainDb: { type: "number" },
    pan: { type: "number", minimum: -1, maximum: 1 },
    mute: { type: "boolean" },
    solo: { type: "boolean" },
  },
}
const deviceSchema = {
  type: "object", additionalProperties: false, required: ["id", "type", "params"],
  properties: {
    id: idString,
    type: { type: "string", description: "stock device type; call device {} for the catalog" },
    asset: { type: "string", description: "asset id/hash for stock.sampler" },
    params: {
      type: "object", description: "device-specific params; call device {type} for names, units and ranges",
      additionalProperties: { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }] },
    },
    key: {
      type: "object", additionalProperties: false, required: ["track", "tap"],
      properties: { track: { type: "string" }, tap: { type: "string", enum: ["postInsert", "postFader"] } },
    },
  },
}
const chainSchema = {
  type: "object", additionalProperties: false, required: ["id", "owner", "order"],
  properties: {
    id: idString,
    owner: { ...nodeId, description: "track or return id, \"premaster\", or \"master\" for the master rack" },
    order: { type: "array", items: { type: "string" }, description: "ordered device ids" },
  },
}
const sendSchema = {
  type: "object", additionalProperties: false, required: ["id", "from", "to", "tap", "gainDb"],
  properties: {
    id: idString, from: nodeId, to: nodeId,
    tap: { type: "string", enum: ["postFader", "postInsert"] },
    gainDb: { type: "number" },
  },
}
const returnSchema = {
  type: "object", additionalProperties: false, required: ["id", "output"],
  properties: { id: idString, output: nodeId, gainDb: { type: "number" } },
}
const automationSchema = {
  type: "object", additionalProperties: false, required: ["id", "device", "parameter", "unit", "curve", "points"],
  properties: {
    id: idString,
    device: { type: "string", description: "device id" },
    parameter: { type: "string", description: "param name from device {type}" },
    unit: { type: "string", description: "\"normalized\" (value 0..1) or the param's unit from device {type}" },
    curve: { type: "string", enum: ["linear", "step"], description: "step is required for bool/choice params" },
    points: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["tick", "value"],
        properties: {
          tick: { type: "integer", minimum: 0, maximum: MAX_TICK, description: "ascending, strictly increasing" },
          value: { type: "number" },
        },
      },
    },
  },
}
const assetSchema = {
  type: "object", additionalProperties: false, required: ["id", "hash"],
  properties: {
    id: idString,
    hash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "sha256 hex of the asset bytes" },
    meta: {
      type: "object", additionalProperties: false,
      properties: {
        source: { type: "string" }, tags: { type: "array", items: { type: "string" } },
        bpm: { type: "number" }, key: { type: "string" }, role: { type: "string" },
        features: {
          type: "object", additionalProperties: false,
          properties: { attackMs: { type: "number" }, centroidHz: { type: "number" }, decayMs: { type: "number" } },
        },
      },
    },
  },
}
const packageSchema = {
  type: "object", additionalProperties: false, required: ["id", "version", "hash"],
  properties: { id: idString, version: { type: "string" }, hash: { type: "string", pattern: "^sha256-[0-9a-f]{64}$" } },
}

export const SCORE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Soundloop Score",
  description: "Full score accepted by create/read/edit/script/bounce. Unknown fields are rejected.",
  type: "object", additionalProperties: false,
  required: ["version", "bpm", "tracks", "patterns"],
  properties: {
    version: { const: 1 },
    bpm: { type: "integer", minimum: 30, maximum: 300 },
    patterns: { type: "array", maxItems: 1024, items: patternSchema },
    tracks: { type: "array", minItems: 1, maxItems: 16, items: trackSchema },
    devices: { type: "array", maxItems: 1024, items: deviceSchema },
    chains: { type: "array", maxItems: 1024, items: chainSchema },
    sends: { type: "array", maxItems: 1024, items: sendSchema },
    returns: { type: "array", maxItems: 1024, items: returnSchema },
    automation: { type: "array", maxItems: 1024, items: automationSchema },
    assets: { type: "array", maxItems: 1024, items: assetSchema },
    packages: { type: "array", maxItems: 1024, items: packageSchema },
  },
}

const ENTITY_SCHEMAS = {
  pattern: patternSchema, track: trackSchema, device: deviceSchema, chain: chainSchema,
  send: sendSchema, return: returnSchema, automation: automationSchema,
  asset: assetSchema, package: packageSchema,
} as const
const ENTITY_KINDS = Object.keys(ENTITY_SCHEMAS) as (keyof typeof ENTITY_SCHEMAS)[]

export const SCRIPT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Soundloop script return value",
  description: "Return value of script: entity replacements/removals plus optional tempo. Unknown fields are rejected.",
  type: "object", additionalProperties: false,
  properties: {
    replace: {
      type: "array",
      items: {
        anyOf: ENTITY_KINDS.map((kind) => {
          const base = ENTITY_SCHEMAS[kind]
          return {
            ...base,
            required: ["kind", ...base.required],
            properties: { kind: { const: kind }, ...base.properties },
          }
        }),
      },
    },
    remove: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["kind", "id"],
        properties: { kind: { type: "string", enum: ENTITY_KINDS }, id: idString },
      },
    },
    bpm: { type: "integer", minimum: 30, maximum: 300 },
  },
}

// ---- device catalog --------------------------------------------------------

// mixer.ts keeps STOCK private; probe the stock names plus planned additions so
// listing follows describe() as the DSP workstream lands new devices.
// ponytail: candidate list; switch to an exported STOCK_TYPES if mixer adds one.
const STOCK_CANDIDATES = [
  "stock.gain", "stock.eq", "stock.compressor", "stock.delay", "stock.reverb",
  "stock.saturation", "stock.limiter", "stock.synth", "stock.drum", "stock.sampler",
  "stock.gate", "stock.filter", "stock.chorus", "stock.tape", "stock.bitcrusher",
  "stock.flanger", "stock.phaser",
]
const DEVICE_SUMMARIES: Record<string, string> = {
  "stock.gain": "trim, stereo width, mono fold and polarity",
  "stock.eq": "high-pass, low-pass and one peaking bell",
  "stock.compressor": "soft-knee compressor with sidechain key and mix",
  "stock.delay": "tempo-sync delay with feedback, ping-pong and tone filters",
  "stock.reverb": "room or plate reverb with pre-delay, damping and width",
  "stock.saturation": "soft/hard waveshaper with drive, tone and oversampling",
  "stock.limiter": "true-peak-aware lookahead limiter with ceiling",
  "stock.synth": "monophonic subtractive synth voice (waveform, filter, ADSR, glide)",
  "stock.drum": "pitched-noise drum voice (pitch/noise decays)",
  "stock.sampler": "sample player with tuning, attack/release and choke group",
  "stock.gate": "noise gate / chopper",
  "stock.filter": "standalone resonant filter",
  "stock.chorus": "chorus / ensemble modulation",
  "stock.tape": "tape saturation, wow/flutter and tone",
  "stock.bitcrusher": "bit-depth and sample-rate reduction",
  "stock.flanger": "modulated comb flanger",
  "stock.phaser": "all-pass phaser",
}

export function deviceCatalog() {
  return STOCK_CANDIDATES.flatMap((type) => {
    const d = describe(type)
    if (!d) return []
    return [{
      type, kind: d.kind,
      summary: DEVICE_SUMMARIES[type] ?? `${d.kind}, ${d.channels} channel`,
      params: d.params.map((p) => p.name),
    }]
  })
}

const LIMIT_KEYS = [
  "minLufs", "maxLufs", "maxTruePeakDbtp", "maxSamplePeakDbfs",
  "minDurationMs", "maxDurationMs", "maxTailMs", "lufsTolerance",
]
const verifyTool: McpTool = {
  description: "Check WAV duration and level limits. limits keys: " + LIMIT_KEYS.join(", ") +
    " (LUFS, dBTP, dBFS, ms, LU tolerance); every checked limit is reported pass/fail/unknown",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      session: { type: "string" },
      audio: { type: "string" },
      limits: {
        type: "object", additionalProperties: false,
        description: "valid keys: " + LIMIT_KEYS.join(", "),
        properties: Object.fromEntries(LIMIT_KEYS.map((k) => [k, { type: "number" }])),
      },
    },
    required: ["session", "audio", "limits"],
  },
}

export const tools: Record<string, McpTool> = {
  schema: tool("JSON Schema for the full score and for script's return value {replace, remove, bpm}; unknown fields are rejected"),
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
  device: tool("List stock device types and param names (no type), or describe one stock device's params/ranges", { "type?": "string" }),
  engine: tool("Check for installed UAPMD executables without launching them"),
  plan: tool("Calculate timing and routing without rendering", range),
  midi: tool("Export a type-1 MIDI artifact", revision),
  pack: tool("Export project history and assets", session),
  samples: tool("Search imported samples by metadata", { ...revision, "query?": "object" }),
  packages: tool("Search host registry", { "query?": "string" }),
  install: tool("Install a pinned artifact from the host registry", { id: "string", version: "string" }),
  ensure: tool("Install locked project packages", revision),
  bounce: tool("Render a revision and tap to WAV. Default float32; optionally pcm24. maxSeconds caps render duration; default tail is 600s max", { ...range, "format?": "string", "maxSeconds?": "number" }),
  inspect: tool("Analyze WAV artifact or asset by SHA-256", input),
  sheet: tool("Save a waveform, spectrum, stereo and energy SVG for a WAV ID", input),
  fingerprint: tool("Analyze sections of WAV by SHA-256", input),
  verify: verifyTool,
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
  const path = join(dir, `${id}.${extension}`)
  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmp, bytes, { flag: "wx" })
    renameSync(tmp, path)
  } catch (e) {
    const cause = e as NodeJS.ErrnoException
    const code = cause.code === "ENOSPC" || cause.code === "EDQUOT" ? "DISK_FULL" : "IO"
    throw Object.assign(new Error(`${code} writing ${path}: ${cause.message}`), { code, path, cause })
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
  }
  return { id, path }
}

/** Resolve bounce options incl. maxSeconds cap and the long-default-tail warning. */
export function planBounce(score: Parameters<typeof bouncePlan>[0], options: BounceOptions, maxSeconds?: number) {
  if (maxSeconds !== undefined
    && (typeof maxSeconds !== "number" || !Number.isFinite(maxSeconds) || maxSeconds <= 0))
    throw new RangeError(`maxSeconds must be a finite number > 0, got ${String(maxSeconds)}`)
  let plan = bouncePlan(score, options)
  if (maxSeconds !== undefined) {
    const cap = Math.floor(plan.fromFrame + maxSeconds * plan.sampleRate)
    if (cap < plan.untilFrame) plan = bouncePlan(score, { ...options, untilFrame: cap })
  }
  const barFrames = (4 * 60 * plan.sampleRate) / plan.bpm
  const lastBarEnd = Math.ceil(plan.scoreEndFrame / barFrames) * barFrames
  const extraFrames = plan.untilFrame - lastBarEnd
  const warning = options.untilFrame === undefined && extraFrames > 5 * plan.sampleRate
    ? `default tail extends the render ${(extraFrames / plan.sampleRate).toFixed(1)}s beyond the last bar; pass maxSeconds or untilFrame to trim`
    : undefined
  return { plan, warning }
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
  private readonly analyses = new Map<string, unknown>()

  constructor(root: string, registry: Registry = {}) {
    this.sessions = new Sessions(join(root, "sessions"))
    this.packages = new Packages({ cacheDir: join(root, "packages"), registry })
  }

  private async analysis<T>(p: Project, key: string, file: string, compute: () => T | Promise<T>): Promise<T> {
    const memoKey = `${p.dir}:${key}`
    if (this.analyses.has(memoKey)) return this.analyses.get(memoKey) as T
    const dir = join(p.dir, "exports")
    const disk = join(dir, file)
    if (existsSync(disk)) {
      try {
        const value = JSON.parse(readFileSync(disk, "utf8")) as T
        this.analyses.set(memoKey, value)
        return value
      } catch {}
    }
    const value = await compute()
    this.analyses.set(memoKey, value)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(disk, JSON.stringify(value))
    } catch {}
    return value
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
      case "schema": return {
        description: "JSON Schema for the full score and script's return value. Unknown fields are rejected.",
        score: SCORE_SCHEMA, script: SCRIPT_SCHEMA,
      }
      case "device": {
        if (a.type === undefined) return deviceCatalog()
        const desc = describe(a.type as string)
        if (!desc) {
          const valid = deviceCatalog().map((d) => d.type)
          throw Object.assign(
            new Error(`UNKNOWN_DEVICE: unknown device type ${String(a.type)}; valid types: ${valid.join(", ")}`),
            { code: "UNKNOWN_DEVICE" },
          )
        }
        return desc
      }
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
      case "inspect": case "fingerprint": case "compare": {
        const audioId = a.audio as string
        if (!/^[a-f0-9]{64}$/.test(audioId)) throw Error("Expected audio digest")
        if (name === "compare") {
          const otherId = a.other as string
          if (!/^[a-f0-9]{64}$/.test(otherId)) throw Error("Expected audio digest")
          const alignMs = a.alignMs as number | undefined
          return this.analysis(p, `compare:${audioId}:${otherId}:${alignMs ?? ""}`,
            `compare-${audioId}-${otherId}-${alignMs ?? "default"}.json`, async () => {
              const { channels, sampleRate } = await audio(p, audioId)
              const other = await audio(p, otherId)
              if (sampleRate !== other.sampleRate) throw Error("Comparison requires matching sample rates")
              return perception.diff(channels, other.channels, {
                sampleRate, match: "integrated-loudness", alignMs,
              })
            })
        }
        const analyze = name === "inspect" ? perception.inspect : perception.fingerprint
        return this.analysis(p, `${name}:${audioId}`, `${audioId}.${name}.json`, async () => {
          const { channels, sampleRate } = await audio(p, audioId)
          return analyze(channels, { sampleRate })
        })
      }
      case "verify": case "sheet": {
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
        return perception.verify(channels, a.limits as perception.Limits, { sampleRate })
      }
    }
    const score = p.read(revision)
    if (name === "ensure") return this.packages.ensure(score.packages ?? [])
    if (name === "read") return { revision, score }
    if (name === "graph") return compileGraph(score)
    if (name === "midi") return { revision, ...publish(p, encodeMidi(score), "mid") }
    const options = { tap: a.tap as string, fromFrame: a.fromFrame as number, untilFrame: a.untilFrame as number }
    if (name === "plan") return { revision, ...bouncePlan(score, options) }
    if (name !== "bounce") throw Error(`Unknown command ${name}`)
    const format = a.format ?? "float32"
    if (format !== "pcm24" && format !== "float32") throw Error("Expected pcm24 or float32")
    const { plan, warning } = planBounce(score, options, a.maxSeconds as number | undefined)
    const key = digest(canonical({ id, score, options, format, maxSeconds: a.maxSeconds, untilFrame: plan.untilFrame }))
    const job = this.jobs.submit({ key, revision, frames: plan.frames, run: async () => {
      const samples = samplerInputs(p, revision, plan.sampleRate)
      const channels = await bounce(score, { ...options, untilFrame: plan.untilFrame, samples, cache: this.stems })
      return encodeWav(channels, plan.sampleRate, format)
    } })
    const artifact = await job.done
    if (!artifact) throw Error("Cancelled")
    return {
      revision, job: job.id, frames: plan.frames,
      durationMs: Math.round((plan.frames / plan.sampleRate) * 1000),
      tailFrames: plan.tailFrames,
      ...(warning ? { warning } : {}),
      ...publish(p, artifact.data, "wav"),
    }
  }
}
