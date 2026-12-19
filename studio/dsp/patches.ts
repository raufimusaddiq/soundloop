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

// Match a sound family only after a literal search. These are discovery
// hints; an instrument in the same family need not be an exact timbre.
// Every family has its own query and candidate patterns so synonyms stay
// one-way: "bass" reaches 808/reese but never contrabass or bassoon.
const families = [
  { q: /\b(?:violins?|violas?|cellos?|violoncellos?|fiddles?|double bass(?:es)?|contrabass(?:es)?|bowed strings?|strings|strings? (?:section|ensemble|quartet))\b/i,
    c: /\b(?:violins?|violas?|cellos?|violoncellos?|fiddles?|double bass(?:es)?|contrabass(?:es)?|bowed strings?|strings|strings? (?:section|ensemble|quartet))\b/i },
  { q: /\b(?:woodwinds?|winds|wood winds?|flutes?|piccolos?|oboes?|clarinets?|bassoons?|sax(?:ophones?|es)?)\b/i,
    c: /\b(?:woodwinds?|winds|wood winds?|flutes?|piccolos?|oboes?|clarinets?|bassoons?|sax(?:ophones?|es)?)\b/i },
  { q: /\b(?:brass|horns?|trumpets?|trombones?|tubas?|cornets?)\b/i,
    c: /\b(?:brass|horns?|trumpets?|trombones?|tubas?|cornets?)\b/i },
  { q: /\b(?:drums?|percussion)\b/i,
    c: /\b(?:drums?|percussion|kicks?|snares?|claps?|hi ?hats?|hats?|cymbals?)\b/i },
  { q: /\b(?:kicks?|bass drums?|808s?)\b/i,
    c: /\b(?:kicks?|bass drums?|808s?)\b/i },
  { q: /\bsnares?\b/i, c: /\bsnares?\b/i },
  { q: /\b(?:claps?|hand ?claps?)\b/i, c: /\b(?:claps?|hand ?claps?)\b/i },
  { q: /\b(?:hi ?hats?|hats?|cymbals?|metallic hats?)\b/i,
    c: /\b(?:hi ?hats?|hats?|cymbals?)\b/i },
  { q: /\b(?:pianos?|keys|keyboards?|rhodes|electric piano|ep)\b/i,
    c: /\b(?:pianos?|keys|keyboards?|rhodes|electric piano|ep)\b/i },
  { q: /\b(?:bass(?:es)?|basslines?|sub|subbass|808|reese)\b/i,
    c: /\b(?:bass(?:es)?|basslines?|sub|subbass|808|reese)\b/i },
  { q: /\b(?:pads?|soundscapes?|atmospheres?|ambient layers?)\b/i,
    c: /\b(?:pads?|soundscapes?|atmospheres?|ambient layers?)\b/i },
  { q: /\b(?:plucks?|plucked|plucking|guitars?|harps?|pizzicato)\b/i,
    c: /\b(?:plucks?|plucked|plucking|guitars?|harps?|pizzicato)\b/i },
  { q: /\b(?:vocals?|voices?|choirs?|vox|formants?|singers?)\b/i,
    c: /\b(?:vocals?|vocal\w*|vox|choirs?|formant\w*)\b/i },
  { q: /\b(?:bells?|mallets?|marimbas?|vibraphones?)\b/i,
    c: /\b(?:bells?|mallets?|marimbas?|vibraphones?)\b/i },
  { q: /\b(?:echo(?:es)?|delays?|delayed)\b/i,
    c: /\b(?:echo(?:es)?|delays?|delayed)\b/i },
  { q: /\b(?:rooms?|halls?|reverbs?|reverberation|ambience|convolvers?)\b/i,
    c: /\b(?:rooms?|halls?|reverbs?|reverberation|ambience|convolvers?)\b/i },
  { q: /\bacoustic\b/i, c: /\b(?:nylon guitar|piano|flute|bowed string|marimba)\b/i },
  { q: /\b(?:effects?|sfx|fx)\b/i,
    c: /\b(?:effects?|sfx|fx)\b/i },
  { q: /\b(?:compress(?:ion|ors?|ed|ing)?|dynamics?|limit(?:er|ing|ed)?)\b/i,
    c: /\b(?:compress\w*|limit\w*|multiband|dynamics?)\b/i },
  { q: /\b(?:distort\w*|overdriv\w*|saturat\w*|fuzz|waveshap\w*|drive)\b/i,
    c: /\b(?:distort\w*|overdriv\w*|saturat\w*|waveshap\w*|drive)\b/i },
  { q: /\b(?:electronic|synths?|synthesizers?|synthesi[sz]e)\b/i,
    c: /\b(?:synth\w*|synthesi[sz]er|pwm analog)\b/i },
]
const ensemble = /\b(?:orchestras?|orchestral|symphonic|symphonies|symphony|philharmonic|classical|baroque|concertos?)\b/i

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ")
  .replace(/\bhihats?\b/g, m => "hi " + m.slice(2))
  .replace(/\bbass drums?\b/g, "kick")
  .replace(/\b(?:bass synth(?:esizer)?|synth(?:esizer)? bass)\b/g, "bass").trim()
// "voice" alone is ambiguous synthesis terminology ("kick voice", "synth
// voice"); vocal intent is matched by vocal/formant/vox/choir instead.
const fieldText = (s?: string) => s ? norm(s).replace(/\bvoices?\b/g, " ").replace(/\s+/g, " ").trim() : ""

export interface IntentFields {
  id?: string
  name?: string
  kind?: string
  role?: string
  detail?: string
  tags?: string
}

const bassFamily = families.findIndex(f => f.q.test("bass"))
const lowStrings = (q: string) => /\b(?:double bass|contrabass)(?:es)?\b/.test(q)
// Bass modifies the register of these instruments. A phrase like
// "bass synth" or "bass distortion" still describes bass.
const bassModifier = (q: string) => /\bbass (?:clarinet|flute|sax(?:ophone)?|trombone|guitar|brass|trumpet|tuba|horn|choir|voice|vocal|singer)s?\b/.test(q)
const activeFamilies = (q: string) => {
  if (lowStrings(q)) return [families[0]]
  const modifier = bassModifier(q)
  return families.filter((f, i) => i !== (modifier ? bassFamily : -1) &&
    (f.q.test(q) || (i < 3 && ensemble.test(q))))
}

/** One ranking rule for every search surface: exact identifier, then id/name
 *  tokens, primary role and intent family, then kind, incidental detail and
 *  genre/tags. Genre/framing words only break ties at the bottom. */
export function searchScore(query: string, fields: IntentFields): number {
  const q = norm(query)
  if (!q) return 0
  const qTokens = [...new Set(q.split(" "))]
  const active = activeFamilies(q)
  const suppressBass = lowStrings(q) || bassModifier(q)
  const parts: { raw?: string; token: number; family: number; identifier: boolean; familyMatch: boolean }[] = [
    { raw: fields.id, token: 200, family: 50, identifier: true, familyMatch: true },
    { raw: fields.name, token: 200, family: 50, identifier: true, familyMatch: true },
    { raw: fields.kind, token: 30, family: 15, identifier: false, familyMatch: true },
    { raw: fields.role, token: 60, family: 30, identifier: false, familyMatch: true },
    { raw: fields.detail, token: 10, family: 5, identifier: false, familyMatch: true },
    // Genre/tag words support literal genre queries only; they never satisfy
    // an instrument-family intent (so "bassoon" tags cannot become bass).
    { raw: fields.tags, token: 4, family: 0, identifier: false, familyMatch: false },
  ]
  let exact = false, eligible = false, score = 0
  const seen = new Set<string>()
  for (const { raw, token: tokenWeight, family: familyWeight, identifier, familyMatch } of parts) {
    const text = fieldText(raw)
    if (!text || (!familyMatch && active.length)) continue
    const key = `${identifier ? "id" : "f"}:${tokenWeight}:${text}`
    if (seen.has(key)) continue
    seen.add(key)
    if (identifier && (text === q || text === "stock " + q)) { exact = true; eligible = true }
    if ((` ${text} `).includes(` ${q} `)) eligible = true
    const words = new Set(text.split(" "))
    for (const token of qTokens) if (words.has(token) && !(suppressBass && token === "bass")) score += tokenWeight
    if (familyMatch && active.some(f => f.c.test(text))) { eligible = true; score += familyWeight }
  }
  return eligible ? score + (exact ? 10000 : 0) : 0
}

export function matchesInstrument(query: string, text: string): boolean {
  const q = norm(query)
  if (!q || !text) return false
  const words = norm(text)
  return activeFamilies(q).some(f => f.c.test(words))
}

export function splitRole(text: string): { role: string; detail: string } {
  const i = text.indexOf(":")
  return i < 0 ? { role: text.trim(), detail: "" } : { role: text.slice(0, i).trim(), detail: text.slice(i + 1).trim() }
}

export function patchSearchFields(p: PatchInfo): IntentFields {
  const { role, detail } = splitRole(p.description)
  return { id: p.name, kind: p.kind, role, detail: [detail, p.character].filter(Boolean).join(" "), tags: p.genres.join(" ") }
}

export function listPatches(query?: string): PatchInfo[] {
  const q = (query ?? "").trim().toLowerCase()
  const out: PatchInfo[] = []
  const scored: { item: PatchInfo; score: number }[] = []
  for (const [name, source] of Object.entries(sources)) {
    const meta = metaFromSource(source)
    const desc = describeDsl(source)
    const info: PatchInfo = {
      name, kind: desc.kind, description: meta.description,
      ...(meta.character ? { character: meta.character } : {}),
      genres: meta.genres, params: desc.params.map((p) => p.name),
    }
    if (!q) { out.push(info); continue }
    const score = searchScore(q, patchSearchFields(info))
    if (score > 0) scored.push({ item: info, score })
  }
  return q ? scored.sort((a, b) => b.score - a.score).map(x => x.item) : out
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
