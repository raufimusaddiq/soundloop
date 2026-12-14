// studio/dsp/patches.ts — read-only view of the built-in PsychoScript patch library.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describeDsl } from "./compiler.ts"

const PATCH_DIR = join(import.meta.dir, "patches")
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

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
  for (const file of readdirSync(PATCH_DIR).filter((f) => f.endsWith(".js")).sort()) {
    const name = file.replace(/\.js$/, "")
    const source = readFileSync(join(PATCH_DIR, file), "utf8")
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
  if (!SAFE_NAME.test(name)) throw new Error(`invalid patch name: ${String(name)}`)
  const file = join(PATCH_DIR, `${name}.js`)
  if (!existsSync(file)) {
    const names = listPatches().map((p) => p.name)
    throw new Error(`unknown patch ${JSON.stringify(name)}; available: ${names.join(", ")}`)
  }
  return { name, source: readFileSync(file, "utf8") }
}
