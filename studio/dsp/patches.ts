// studio/dsp/patches.ts — read-only view of the built-in PsychoScript patch library.
import { patchSources } from "./patches.macro.ts" with { type: "macro" }
import { describeDsl, normalizeNewlines } from "./compiler.ts"
import { closest, recoverable } from "../errors.ts"

const sources = Object.fromEntries(Object.entries(patchSources()).map(([k, v]) => [k, normalizeNewlines(v)]))

export interface PatchInfo {
  name: string
  kind: "instrument" | "effect"
  description: string
  character?: string
  genres: string[]
  params: string[]
}

function metaFromSource(source: string): { description: string; character?: string; genres: string[] } {
  const lines = source.split("\n").slice(0, 8)
  let description = ""
  let character: string | undefined
  const genres: string[] = []
  for (const line of lines) {
    const m = /^\/\/\s*(.*)$/.exec(line.trim())
    if (!m) continue
    const text = m[1]!.trim()
    if (/^Character:/i.test(text)) character = text.replace(/^Character:\s*/i, "")
    else if (/^Suits:/i.test(text)) genres.push(...text.replace(/^Suits:\s*/i, "").split(",").map((s) => s.trim()).filter(Boolean))
    else if (!description && !/^Character:|^Suits:/i.test(text)) description = text
  }
  return { description, character, genres }
}

export function listPatches(query?: string): PatchInfo[] {
  const q = (query ?? "").trim().toLowerCase()
  const out: PatchInfo[] = []
  for (const [name, source] of Object.entries(sources)) {
    const meta = metaFromSource(source)
    const desc = describeDsl(source)
    const info: PatchInfo = {
      name, kind: desc.kind, description: meta.description,
      ...(meta.character ? { character: meta.character } : {}),
      genres: meta.genres, params: desc.params.map((p) => p.name),
    }
    if (q && !`${name} ${info.description} ${info.character ?? ""} ${info.genres.join(" ")}`.toLowerCase().includes(q)) continue
    out.push(info)
  }
  return out
}

export function getPatch(name: string): { name: string; source: string } {
  if (!Object.hasOwn(sources, name)) {
    const names = Object.keys(sources)
    const hint = closest(String(name), names)
    throw recoverable("UNKNOWN_PATCH", `unknown patch ${JSON.stringify(name)}; available: ${names.join(", ")}`, {
      entity: { kind: "patch", id: name }, expected: names,
      suggestions: [hint ? `Use patch ${hint}.` : "Run patches <query> to search by character or genre."] })
  }
  return { name, source: sources[name] }
}

export function tryGetPatchSource(name: string): string | undefined {
  return Object.hasOwn(sources, name) ? sources[name] : undefined
}

export function hasPatch(name: string): boolean {
  return Object.hasOwn(sources, name)
}

/** Test seam: model a library update by replacing (or, with undefined, removing) one built-in's source.
 *  Returns the function that restores the original. */
export function overridePatchForTests(name: string, source: string | undefined): () => void {
  const had = Object.hasOwn(sources, name)
  const prior = sources[name]
  if (source === undefined) delete sources[name]
  else sources[name] = normalizeNewlines(source)
  return () => { if (had) sources[name] = prior!; else delete sources[name] }
}
