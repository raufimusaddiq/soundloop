// Read-only discovery: never load a plugin, render a patch or download a package.
import { listPatches, patchSearchFields, searchScore } from "./dsp/patches.ts"
import type { IntentFields } from "./dsp/patches.ts"
import { BUILTIN_PRESETS } from "./sfz.ts"
import { sfzAssets } from "./library.ts"
import type { Project } from "./project.ts"
import type { Packages } from "./packages.ts"
import type { pluginReadiness } from "./plugins/readiness.ts"

type Inventory = Awaited<ReturnType<typeof pluginReadiness>>
type Device = { type: string; kind: string; summary: string }
type ProjectAt = { project: Project; session: string; revision: string }
type Ranked<T> = { value: T; score: number }

const rank = <T>(q: string, items: T[], fields: (item: T) => IntentFields): Ranked<T>[] => q
  ? items.map(value => ({ value, score: searchScore(q, fields(value)) }))
      .filter(x => x.score > 0).sort((a, b) => b.score - a.score)
  : items.map(value => ({ value, score: 0 }))

export async function capabilities(query: string, catalog: Device[], plugins: Inventory,
  packages: Packages, current?: ProjectAt) {
  const q = query.trim().toLowerCase()
  const presetRanked = rank(q, Object.entries(BUILTIN_PRESETS), ([preset, p]) =>
    ({ id: preset, role: p.summary, detail: "SFZ stock.multisampler" }))
  const presets = presetRanked.map(({ value: [preset, p] }) => ({ preset, summary: p.summary }))
  const patchItems = listPatches(q)
  const patchRanked = q
    ? patchItems.map(value => ({ value, score: searchScore(q, patchSearchFields(value)) })).filter(x => x.score > 0)
    : patchItems.map(value => ({ value, score: 0 }))
  const patches = patchItems.map(({ name, kind }) => ({ name, kind }))
  const stockRanked = rank(q, catalog.filter(d => d.type.startsWith("stock.")),
    d => ({ id: d.type, kind: d.kind, role: d.summary }))
  const score = current?.project.read(current.revision)
  const mappings = current ? sfzAssets(current.project, current.revision) : []
  const session = current ? { session: current.session, revision: current.revision } : {}
  const builtins = { patches, presets, stock: stockRanked.map(x => x.value.type) }
  const cached = await packages.installed()
  const registryAll = packages.list().flatMap(({ id, versions }) => versions.flatMap(v =>
    v.kind && v.kind !== "code" ?
      [{ id, version: v.version, hash: v.integrity, kind: v.kind, summary: v.summary, license: v.license }] : []))
  const registryRanked = rank(q, registryAll, entry => ({ id: entry.id, kind: entry.kind, role: entry.summary ?? "" }))
  const registry = registryRanked.map(x => x.value)
  const { entries, ...hosts } = plugins
  const candidatesRanked = rank(q, entries, entry => ({ id: entry.id, name: entry.name, kind: entry.kind, detail: entry.format + " " + entry.vendor }))
  const candidates = candidatesRanked.map(x => x.value)
  const probeCandidates: { score: number; kind: string; example: { type: string; preset?: string; patch?: string } }[] = []
  if (q) {
    for (const { value, score } of patchRanked)
      if (score > 0) probeCandidates.push({ score, kind: value.kind, example: { type: "dsl", patch: value.name } })
    for (const { value, score } of stockRanked) {
      if (score > 0 && value.type !== "stock.sampler" && value.type !== "stock.multisampler")
        probeCandidates.push({ score, kind: value.kind, example: { type: value.type } })
    }
    for (const { value: [preset], score } of presetRanked)
      if (score > 0) probeCandidates.push({ score, kind: catalog.find(d => d.type === "stock.multisampler")?.kind ?? "", example: { type: "stock.multisampler", preset } })
  }
  probeCandidates.sort((a, b) => b.score - a.score)
  const example = probeCandidates[0]?.example
  const exampleKind = probeCandidates[0]?.kind
  const percussion = /\b(?:kicks?|drums?|percussion|snares?|claps?|hi ?hats?|hats?|cymbals?|808)\b/.test(q) ||
    example?.patch === "808" || example?.patch === "clap" || example?.patch === "metallic_hat"
  const notes = example && exampleKind === "instrument" &&
    (percussion || "preset" in example && example.preset === "stock.kit" || example.type === "stock.drum")
    ? [{ id: "hit", at: 0, duration: 240, pitch: /snare/.test(q) ? 38 : /hat|cymbal/.test(q) ? 42 : 36, velocity: 100 }]
    : undefined
  return {
    query: q,
    builtins,
    ...(example ? { probe: { ...session, chain: [{ id: "test", ...example, params: {} }], ...(notes ? { notes } : {}), textOnly: true } } : {}),
    ...(!current ? { project: null } : { project: {
      ...session, sfz: mappings.slice(0, 32), sfzCount: mappings.length,
      audioAssets: (score?.assets ?? []).filter(a => a.meta?.role !== "sfz").length,
      locks: score?.packages ?? [],
    } }),
    packs: { registry: registry.slice(0, 32), matchingVersions: registry.length,
      installed: cached.slice(0, 32), installedCount: cached.length,
      check: "Registry offers, local cache pointers and project locks are separate. Verify locks with ensure and test the instrument with probe." },
    plugins: { ...hosts, matches: candidates.length, entries: candidates.slice(0, 32),
      check: "Discovery does not execute plugins. Use plugins.list for paging and probe to confirm processing." },
    formats: {
      sfz: "stock.multisampler: select exactly one top-level preset, sfz, asset or pack. Use local import for a .sfz plus its samples.",
      sf2: "Local CLI: soundfont-list then soundfont-import to convert one preset to an SFZ asset.",
      sf3: "Same import path; compressed samples require FFmpeg.",
    },
    tools: { sampling: ["sfz.import", "samples", "generate", "install", "ensure"],
      instruments: ["dsl", "lab", "generate", "device", "patches", "packages", "samples", "preset.list", "probe"],
      mixing: ["mix", "phase", "masking", "contribution", "translation"],
      mastering: ["master", "bounce", "review", "verify", "deliver"] },
    next: current ? "Author or adapt a brief-specific dsl voice and probe it first; use guide design and guide instruments for starter examples. Use stock FX for mix/master." :
      "Create or select a session and supply its session ID to probe a designed dsl voice. Use guide design and guide instruments for starter examples.",
  }
}
