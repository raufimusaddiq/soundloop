import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readScore } from "../compose.ts"
import { describe as describeStock, divisionMs, resolveParams, validateMix } from "../mixer.ts"
import { compileDsl } from "../dsp/compiler.ts"

const ROOT = join(import.meta.dir, "..", "..")
const PALETTE_DIR = import.meta.dir
const PATCH_DIR = join(ROOT, "studio", "dsp", "patches")
const EXAMPLE_DIR = join(ROOT, "studio", "examples")
const GENRES = ["trap", "house", "lofi", "ambient", "dnb", "synthwave", "afrobeats", "drill", "techno", "pop-ballad"]
const ROLES = ["drums", "bass", "keys", "lead", "texture", "bus"]
const NEW_PATCHES = ["organ", "pwm_brass", "rhodes_tine", "shimmer_pad", "sub_harm",
  "formant_vox", "steel_marimba", "noise_riser", "reverse_swell"]

type DeviceSpec = { id: string; type: string; params: Record<string, number | string | boolean>; patch?: string }
type Variant = { name: string; description: string; devices: DeviceSpec[]; chains: { id: string; order: string[] }[] }
type Role = { summary: string; default: Variant; signatures: Variant[] }
type Palette = {
  genre: string; bpm: [number, number]; feel: string; identity: string[]; avoid: string[]
  roles: Record<string, Role>
}

const patchFiles = readdirSync(PATCH_DIR).filter((f) => f.endsWith(".js")).sort()
const patchSource = (name: string): string => readFileSync(join(PATCH_DIR, `${name}.js`), "utf8")
const paletteSource = (genre: string): string => readFileSync(join(PALETTE_DIR, `${genre}.js`), "utf8")
const palettes = new Map<string, Palette>()
const dslCache = new Map<string, { ok: boolean; kind?: string; params?: { name: string; min: number; max: number }[]; error?: string }>()
function dslInfo(name: string) {
  const hit = dslCache.get(name)
  if (hit) return hit
  let info: { ok: boolean; kind?: string; params?: { name: string; min: number; max: number }[]; error?: string }
  try {
    const r = compileDsl(patchSource(name))
    info = r.ok
      ? { ok: true, kind: r.compiled.description.kind, params: r.compiled.description.params }
      : { ok: false, error: r.error.message }
  } catch (e) {
    info = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  dslCache.set(name, info)
  return info
}

async function loadPalette(genre: string, errors: string[]): Promise<Palette> {
  const hit = palettes.get(genre)
  if (hit) return hit
  try {
    // Palette files are plain-return PsychoScript/JS programs (`return { ... }`).
    const loaded = new Function(paletteSource(genre))() as Palette
    palettes.set(genre, loaded)
    return loaded
  } catch (e) {
    errors.push(`${genre}: palette load failed: ${e instanceof Error ? e.message : String(e)}`)
    return { genre, bpm: [0, 0], feel: "", identity: [], avoid: [], roles: {} }
  }
}

function checkStockParams(where: string, device: DeviceSpec, errors: string[]): void {
  const spec = describeStock(device.type)
  if (!spec) { errors.push(`${where} ${device.id}: unknown stock type ${device.type}`); return }
  for (const [name, value] of Object.entries(device.params)) {
    const p = spec.params.find((x) => x.name === name)
    if (!p) { errors.push(`${where} ${device.id}: unknown param ${name}`); continue }
    if (p.unit === "bool") {
      if (typeof value !== "boolean") errors.push(`${where} ${device.id}.${name} must be bool`)
    } else if (p.auto === "step") {
      if (typeof value !== "string" || !p.unit.split("|").includes(value))
        errors.push(`${where} ${device.id}.${name} ${String(value)} not in ${p.unit}`)
    } else if (p.unit.endsWith("|division") && typeof value === "string") {
      try { divisionMs(value, 120) } catch { errors.push(`${where} ${device.id}.${name} bad division ${value}`) }
    } else if (typeof value !== "number" || !Number.isFinite(value) || value < p.min || value > p.max) {
      errors.push(`${where} ${device.id}.${name} ${String(value)} out of ${p.min}..${p.max}`)
    }
  }
  // resolveParams falls back to defaults on invalid values; valid params must round-trip.
  const resolved = resolveParams(device.type, device.params)
  for (const [name, value] of Object.entries(device.params))
    if (resolved[name] !== value) errors.push(`${where} ${device.id}.${name} fell back to default`)
}

function checkVariant(genre: string, role: string, variant: Variant, errors: string[]): void {
  const where = `${genre}.${role}.${variant.name}`
  if (!variant.name) errors.push(`${genre}.${role}: missing variant name`)
  if (!variant.description) errors.push(`${where}: missing description`)
  if (!variant.devices?.length) { errors.push(`${where}: no devices`); return }
  const ids = new Set<string>()
  for (const d of variant.devices) {
    if (ids.has(d.id)) errors.push(`${where}: duplicate device id ${d.id}`)
    ids.add(d.id)
    if (d.type === "dsl") {
      if (typeof d.patch !== "string" || !patchFiles.includes(`${d.patch}.js`)) {
        errors.push(`${where} ${d.id}: missing patch ${String(d.patch)}`); continue
      }
      const info = dslInfo(d.patch)
      if (!info.ok) { errors.push(`${where} ${d.id}: patch ${d.patch} does not compile: ${info.error}`); continue }
      for (const [name, value] of Object.entries(d.params)) {
        const p = info.params!.find((x) => x.name === name)
        if (!p) { errors.push(`${where} ${d.id}: unknown dsl param ${d.patch}.${name}`); continue }
        if (typeof value !== "number" || !Number.isFinite(value) || value < p.min || value > p.max)
          errors.push(`${where} ${d.id}.${name} ${String(value)} out of ${p.min}..${p.max}`)
      }
    } else {
      if (!d.type.startsWith("stock.")) errors.push(`${where} ${d.id}: unknown type ${d.type}`)
      checkStockParams(where, d, errors)
    }
  }
  const chained = new Set<string>()
  for (const c of variant.chains ?? []) {
    if (!c.id) errors.push(`${where}: chain missing id`)
    if (!(c.order?.length > 0)) { errors.push(`${where}: empty chain ${c.id}`); continue }
    let instruments = 0
    c.order.forEach((id, i) => {
      if (!ids.has(id)) errors.push(`${where}: chain ${c.id} missing device ${id}`)
      if (chained.has(id)) errors.push(`${where}: device ${id} in two chains`)
      chained.add(id)
      const d = variant.devices.find((x) => x.id === id)
      if (!d) return
      const kind = d.type === "dsl"
        ? (d.patch && dslInfo(d.patch).kind) || "unknown"
        : describeStock(d.type)?.kind
      if (kind === "instrument") {
        instruments++
        if (i !== 0) errors.push(`${where}: instrument ${id} must start chain ${c.id}`)
      }
    })
    if (instruments > 1) errors.push(`${where}: chain ${c.id} has ${instruments} instruments`)
  }
  for (const d of variant.devices)
    if (!chained.has(d.id)) errors.push(`${where}: device ${d.id} not in a chain`)
}

test("all ten palettes load as PsychoScript and cover required roles and signatures", async () => {
  const errors: string[] = []
  for (const genre of GENRES) {
    const p = await loadPalette(genre, errors)
    if (p.genre !== genre) errors.push(`${genre}: genre field ${p.genre}`)
    if (!(p.bpm?.[0] <= p.bpm?.[1])) errors.push(`${genre}: bad bpm range`)
    if (!(p.feel?.length > 10)) errors.push(`${genre}: missing feel`)
    if (!(p.identity?.length >= 2)) errors.push(`${genre}: needs identity`)
    if (!(p.avoid?.length >= 2)) errors.push(`${genre}: needs avoid`)
    for (const role of ROLES) {
      const r = p.roles?.[role]
      if (!r) { errors.push(`${genre}: missing role ${role}`); continue }
      if (!(r.summary?.length > 5)) errors.push(`${genre}.${role}: missing summary`)
      if (!(r.signatures?.length >= 1 && r.signatures?.length <= 3))
        errors.push(`${genre}.${role}: needs 1-3 signatures, got ${r.signatures?.length}`)
      const names = new Set<string>()
      for (const v of [r.default, ...(r.signatures ?? [])]) {
        if (!v) { errors.push(`${genre}.${role}: missing variant`); continue }
        if (names.has(v.name)) errors.push(`${genre}.${role}: duplicate variant ${v.name}`)
        names.add(v.name)
        checkVariant(genre, role, v, errors)
      }
    }
  }
  expect(palettes.size).toBe(10)
  expect(errors).toEqual([])
})

test("no two genres share the same bass device params", async () => {
  const errors: string[] = []
  const signatures = new Map<string, string>()
  for (const genre of GENRES) {
    const p = await loadPalette(genre, errors)
    const bass = p.roles?.bass?.default
    if (!bass) { errors.push(`${genre}: missing default bass`); continue }
    const sig = JSON.stringify(bass.devices.map((d) => ({ type: d.type, patch: d.patch ?? null, params: d.params })))
    if (signatures.has(sig)) errors.push(`${genre} bass default duplicates ${signatures.get(sig)}`)
    signatures.set(sig, genre)
  }
  expect(signatures.size).toBe(GENRES.length)
  expect(errors).toEqual([])
})

test("new DSP patches compile with headers and all library patches compile", () => {
  const errors: string[] = []
  if (NEW_PATCHES.length < 6) errors.push("need at least 6 new patches")
  const existing = patchFiles.filter((f) => !NEW_PATCHES.includes(f.replace(/\.js$/, "")))
  if (existing.length < 13) errors.push(`expected >=13 existing patches, got ${existing.length}`)
  // Every DSL patch in the library compiles via compileDsl.
  for (const file of patchFiles) {
    const name = file.replace(/\.js$/, "")
    const info = dslInfo(name)
    if (!info.ok) { errors.push(`${file}: compile failed ${info.error}`); continue }
    if (NEW_PATCHES.includes(name)) {
      if (info.kind !== "instrument") errors.push(`${name}: must be an instrument`)
      const header = patchSource(name).split("\n").slice(0, 3).join("\n")
      if (!header.includes("Character:") || !header.includes("Suits:"))
        errors.push(`${name}: header needs Character and Suits`)
    }
  }
  expect(errors).toEqual([])
})

test("every stock-only example score validates through the CLI readScore path and validates its mix", async () => {
  const errors: string[] = []
  const examples = readdirSync(EXAMPLE_DIR).filter((f) => f.endsWith(".js") && !f.endsWith(".dsl.js")).sort()
  for (const genre of GENRES)
    if (!examples.includes(`${genre}.js`)) errors.push(`missing example for ${genre}`)
  for (const file of examples) {
    const src = readFileSync(join(EXAMPLE_DIR, file), "utf8")
    let score: ReturnType<typeof readScore> extends Promise<infer T> ? T : never
    try {
      score = await readScore(src)
    } catch (e) {
      errors.push(`${file}: ${e instanceof Error ? e.message : String(e)}`); continue
    }
    if (!(score.tracks.length > 0)) errors.push(`${file}: no tracks`)
    const mixErrors = validateMix(score)
    if (mixErrors.length) errors.push(`${file} mix: ${mixErrors.join("; ")}`)
    // 8–16 bars of constant 4/4 (3840 ticks/bar), based on the longest clip end.
    let end = 0
    const patternLen = new Map(score.patterns.map((p) => [p.id, p.length]))
    for (const t of score.tracks)
      for (const c of t.clips) end = Math.max(end, c.at + c.repeats * patternLen.get(c.pattern)!)
    const bars = end / 3840
    if (!Number.isInteger(bars) || bars < 8 || bars > 16) errors.push(`${file}: bars ${bars} not 8..16 aligned`)
    // Humanization: varied velocities and near-simultaneous 3+ pitch chord clusters.
    const notes = score.patterns.flatMap((p) => p.notes)
    if (new Set(notes.map((n) => n.velocity)).size < 4) errors.push(`${file}: needs velocity humanization`)
    const poly = score.patterns.some((p) => {
      const ns = [...p.notes].sort((a, b) => a.at - b.at)
      return ns.some((n) => new Set(ns
        .filter((m) => m.at >= n.at - 24 && m.at <= n.at + 48)
        .map((m) => m.pitch)).size >= 3)
    })
    if (!poly) errors.push(`${file}: needs chord/voiced harmony`)
    if (!src.includes("music.chord(")) errors.push(`${file}: should use music.chord`)
    if (!/inversion:|voicing:/.test(src)) errors.push(`${file}: should use inversion/voicing`)
    if (!src.includes("music.humanize(")) errors.push(`${file}: should use humanize`)
  }
  expect(errors).toEqual([])
})

test("DSL example variants are present, load as scripts, and use dsl devices with embedded patch source", async () => {
  const errors: string[] = []
  for (const genre of GENRES) {
    const file = `${genre}.dsl.js`
    const src = readFileSync(join(EXAMPLE_DIR, file), "utf8")
    let raw: any
    try {
      const notes = [60, 64, 67, 71, 74].map((pitch, i) => ({ id: "c" + i, at: 0, duration: 960, pitch, velocity: 100 }))
      const music = {
        chord: () => notes.map((n) => ({ ...n })),
        humanize: (ns: any[]) => ns.map((n) => ({ ...n })),
        swing: (ns: any[]) => ns.map((n) => ({ ...n })),
        bar: (b: number) => (b - 1) * 3840,
      }
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as any
      raw = await new AsyncFunction("music", src)(music)
    } catch (e) {
      errors.push(`${file}: load failed: ${e instanceof Error ? e.message : String(e)}`); continue
    }
    if (!Array.isArray(raw.devices)) { errors.push(`${file}: devices missing`); continue }
    const dsl = raw.devices.filter((d: any) => d.type === "dsl")
    if (dsl.length < 1) errors.push(`${file}: needs at least one dsl device`)
    for (const d of dsl) {
      if (typeof d.source !== "string") { errors.push(`${file}: device ${d.id} source missing`); continue }
      if (!compileDsl(d.source).ok) errors.push(`${file}: device ${d.id} dsl does not compile`)
      if (!(Object.keys(d.params ?? {}).length > 0)) errors.push(`${file}: device ${d.id} params missing`)
    }
  }
  expect(errors).toEqual([])
})
