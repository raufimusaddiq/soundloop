import { existsSync, readdirSync, readFileSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"
import { getPatch, listPatches, tryGetPatchSource } from "./dsp/patches.ts"

export type SourceCategory =
  | "dslCustom"
  | "dslPatch"
  | "multisamplerPreset"
  | "multisamplerSfz"
  | "multisamplerPackAsset"
  | "stockSynth"
  | "stockDrum"
  | "stockSampler"
  | "plugin"
  | "missingEmpty"
  | "other"

export const SOURCE_CATEGORIES: readonly SourceCategory[] = [
  "dslCustom", "dslPatch", "multisamplerPreset", "multisamplerSfz", "multisamplerPackAsset",
  "stockSynth", "stockDrum", "stockSampler", "plugin", "missingEmpty", "other",
]

export type SourceCounts = Record<SourceCategory, number>

export interface StoreReport {
  home: string
  sessionsScanned: number
  invalidSessions: number
  sessionsWithAuthoredDsl: number
  devices: number
  mixDevices: number
  sources: SourceCounts
}

export interface SourceReport {
  homes: StoreReport[]
  totals: Omit<StoreReport, "home">
}

interface ScoreDevice {
  type?: unknown
  source?: unknown
  patch?: unknown
  preset?: unknown
  sfz?: unknown
  pack?: unknown
  asset?: unknown
  plugin?: unknown
}

const str = (v: unknown): string => typeof v === "string" ? v.trim() : ""
const nonempty = (v: unknown): boolean => str(v).length > 0

const normalizeSource = (s: string): string => s.replace(/\r\n?/g, "\n").trim()
let librarySources: Set<string> | undefined
/** True when `source` matches the current bundled library's patch source text.
 *  Limit: patches pinned from an archived/older library version whose source has
 *  since changed will not match and are counted as custom DSL. */
function isLibraryPatchSource(source: string): boolean {
  if (librarySources === undefined) {
    librarySources = new Set(listPatches().map((p) => normalizeSource(getPatch(p.name).source)))
  }
  return librarySources.has(normalizeSource(source))
}

export function emptyCounts(): SourceCounts {
  return Object.fromEntries(SOURCE_CATEGORIES.map((k) => [k, 0])) as SourceCounts
}

export function classifyDevice(device: ScoreDevice): SourceCategory | "mix" {
  const type = str(device?.type)
  if (type === "dsl") {
    if (nonempty(device.patch)) return "dslPatch"
    const source = str(device.source)
    if (!source) return "missingEmpty"
    if (source.startsWith("patch:")) return "dslPatch"
    // Legacy bare built-in name, e.g. source: "rhodes_tine".
    if (/^[A-Za-z0-9_-]+$/.test(source) && tryGetPatchSource(source) !== undefined) return "dslPatch"
    // Committed scores pin patch refs by replacing them with exact library source.
    if (isLibraryPatchSource(source)) return "dslPatch"
    return "dslCustom"
  }
  if (type === "stock.multisampler") {
    const preset = str(device.preset)
    if (preset.startsWith("stock.")) return "multisamplerPreset"
    if (nonempty(device.sfz)) return "multisamplerSfz"
    if (nonempty(device.pack) || nonempty(device.asset)) return "multisamplerPackAsset"
    if (preset) return "multisamplerPreset"
    return "missingEmpty"
  }
  if (type === "stock.synth") return "stockSynth"
  if (type === "stock.drum") return "stockDrum"
  if (type === "stock.sampler") return nonempty(device.asset) ? "stockSampler" : "missingEmpty"
  if (type === "plugin") return "plugin"
  if (type.startsWith("stock.")) return "mix"
  return "other"
}

function readHeadScore(home: string, sessionDir: string): ScoreDevice[] | null {
  try {
    const manifest = JSON.parse(readFileSync(join(sessionDir, "project.json"), "utf8")) as { head?: unknown }
    const head = typeof manifest?.head === "string" ? manifest.head : ""
    if (!head) return null
    const rev = JSON.parse(readFileSync(join(sessionDir, "revisions", head + ".json"), "utf8")) as { score?: unknown }
    if (typeof rev?.score !== "string" || !rev.score) return null
    const score = JSON.parse(readFileSync(join(sessionDir, "objects", rev.score), "utf8")) as { devices?: unknown }
    return Array.isArray(score?.devices) ? score.devices as ScoreDevice[] : []
  } catch {
    return null
  }
}

export function scanHome(home: string): StoreReport {
  const counts = emptyCounts()
  const report: StoreReport = {
    home,
    sessionsScanned: 0,
    invalidSessions: 0,
    sessionsWithAuthoredDsl: 0,
    devices: 0,
    mixDevices: 0,
    sources: counts,
  }
  const sessionsDir = join(home, "sessions")
  let entries: string[]
  try {
    entries = readdirSync(sessionsDir).sort()
  } catch {
    return report
  }
  for (const name of entries) {
    const dir = join(sessionsDir, name)
    if (!existsSync(join(dir, "project.json"))) continue
    report.sessionsScanned++
    const devices = readHeadScore(home, dir)
    if (devices === null) {
      report.invalidSessions++
      continue
    }
    let authoredDsl = 0
    for (const device of devices) {
      const kind = classifyDevice(device)
      report.devices++
      if (kind === "mix") report.mixDevices++
      else {
        counts[kind]++
        if (kind === "dslCustom") authoredDsl++
      }
    }
    if (authoredDsl > 0) report.sessionsWithAuthoredDsl++
  }
  return report
}

function sumReports(stores: StoreReport[]): Omit<StoreReport, "home"> {
  const sources = emptyCounts()
  const totals = { sessionsScanned: 0, invalidSessions: 0, sessionsWithAuthoredDsl: 0, devices: 0, mixDevices: 0, sources }
  for (const store of stores) {
    totals.sessionsScanned += store.sessionsScanned
    totals.invalidSessions += store.invalidSessions
    totals.sessionsWithAuthoredDsl += store.sessionsWithAuthoredDsl
    totals.devices += store.devices
    totals.mixDevices += store.mixDevices
    for (const key of SOURCE_CATEGORIES) totals.sources[key] += store.sources[key]
  }
  return totals
}

export function scanHomes(homes: string[]): SourceReport {
  const stores = homes.map(scanHome)
  return { homes: stores, totals: sumReports(stores) }
}

export function formatText(report: SourceReport): string {
  const lines: string[] = []
  const describe = (label: string, r: Omit<StoreReport, "home">) => {
    lines.push(label)
    lines.push(`  sessions: ${r.sessionsScanned} (invalid ${r.invalidSessions}, authored-dsl ${r.sessionsWithAuthoredDsl})`)
    lines.push(`  devices: ${r.devices} (mix ${r.mixDevices})`)
    for (const key of SOURCE_CATEGORIES) lines.push(`  ${key}: ${r.sources[key]}`)
  }
  for (const store of report.homes) describe(store.home, store)
  describe("totals", report.totals)
  return lines.join("\n")
}

export function run(argv: string[], env: Record<string, string | undefined> = process.env): SourceReport & { text: boolean } {
  const paths: string[] = []
  let text = false
  for (const arg of argv) {
    if (arg === "--text") text = true
    else if (arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`)
    else paths.push(arg)
  }
  if (!paths.length) {
    const raw = env.SOUNDLOOP_HOMES ?? env.SOUNDLOOP_HOME
    if (raw) {
      for (const part of raw.split(delimiter)) if (part.trim()) paths.push(part.trim())
    }
  }
  const homes = paths.length ? paths.map((p) => resolve(p)) : [resolve(".soundloop")]
  return { ...scanHomes(homes), text }
}

if (import.meta.main) {
  try {
    const result = run(process.argv.slice(2))
    const { text, ...report } = result
    console.log(text ? formatText(report) : JSON.stringify(report, null, 2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
