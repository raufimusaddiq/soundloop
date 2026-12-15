import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { SCORE_SCHEMA, SCRIPT_SCHEMA } from "./host.ts"
import { validateMix, validateMixReport } from "./mixer.ts"
import { validateScore } from "./score.ts"
import type { Score } from "./types.ts"

// Minimal JSON Schema validator for the subset used by SCORE_SCHEMA/SCRIPT_SCHEMA.
// ponytail: no refs/format; add them if the schema grows beyond these keywords.
export function validateSchema(schema: any, value: unknown, path = "$"): string[] {
  const errors: string[] = []
  if (schema === true) return errors
  if (schema === false) return [`${path}: schema is false`]
  if (typeof schema !== "object" || schema === null) return errors
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
  if ("const" in schema && !same(value, schema.const)) errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`)
  if (Array.isArray(schema.enum) && !schema.enum.some((x: unknown) => same(value, x)))
    errors.push(`${path}: not in enum`)
  if (schema.type !== undefined) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type]
    const ok = types.some((t) => t === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
      : t === "array" ? Array.isArray(value)
      : t === "integer" ? typeof value === "number" && Number.isInteger(value)
      : t === "number" ? typeof value === "number" && Number.isFinite(value)
      : t === "string" ? typeof value === "string"
      : t === "boolean" ? typeof value === "boolean"
      : t === "null" ? value === null : true)
    if (!ok) errors.push(`${path}: expected type ${types.join("|")}`)
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${path}: below minimum`)
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${path}: above maximum`)
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}: too short`)
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${path}: too long`)
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern mismatch`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${path}: too few items`)
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${path}: too many items`)
    if (schema.items !== undefined)
      value.forEach((item, i) => errors.push(...validateSchema(schema.items, item, `${path}[${i}]`)))
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    for (const key of schema.required ?? [])
      if (!Object.hasOwn(obj, key)) errors.push(`${path}: missing required ${key}`)
    const props = schema.properties ?? {}
    for (const [key, v] of Object.entries(obj)) {
      if (Object.hasOwn(props, key)) errors.push(...validateSchema(props[key], v, `${path}.${key}`))
      else if (schema.additionalProperties === false) errors.push(`${path}: unknown property ${key}`)
      else if (typeof schema.additionalProperties === "object")
        errors.push(...validateSchema(schema.additionalProperties, v, `${path}.${key}`))
    }
  }
  for (const sub of schema.allOf ?? []) errors.push(...validateSchema(sub, value, path))
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s: any) => validateSchema(s, value, path).length === 0))
    errors.push(`${path}: no anyOf branch matched`)
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((s: any) => validateSchema(s, value, path).length === 0).length
    if (matches !== 1) errors.push(`${path}: expected exactly one oneOf branch, got ${matches}`)
  }
  if (schema.not !== undefined && validateSchema(schema.not, value, path).length === 0)
    errors.push(`${path}: matched forbidden not schema`)
  if (schema.if !== undefined && validateSchema(schema.if, value, path).length === 0 && schema.then !== undefined)
    errors.push(...validateSchema(schema.then, value, path))
  return errors
}

const fixtureDir = join(import.meta.dir, "..", "tests", "fixtures")
const fixtures = readdirSync(fixtureDir).filter((f) => f.endsWith(".json")).sort()

test("every fixture under tests/fixtures validates against SCORE_SCHEMA and score validation", () => {
  expect(fixtures.length).toBeGreaterThan(0)
  for (const file of fixtures) {
    const parsed = JSON.parse(readFileSync(join(fixtureDir, file), "utf8"))
    expect({ file, errors: validateSchema(SCORE_SCHEMA, parsed) }).toEqual({ file, errors: [] })
    expect(() => validateScore(parsed)).not.toThrow()
    const mix = validateMix(parsed as Score)
    expect({ file, errors: mix }).toEqual({ file, errors: [] })
  }
})

function baseScore(): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  }
}

test("SCORE_SCHEMA and validation agree: stock params, dsl source, plugin id, exclusive automation, send pan", () => {
  const missingParams = { ...baseScore(), devices: [{ id: "g", type: "stock.gain" }] }
  expect(validateSchema(SCORE_SCHEMA, missingParams).length).toBeGreaterThan(0)
  expect(() => validateScore(missingParams)).toThrow(/Expected params object/)

  const dslNoSource = { ...baseScore(), devices: [{ id: "d", type: "dsl", params: {} }] }
  expect(validateSchema(SCORE_SCHEMA, dslNoSource).length).toBeGreaterThan(0)
  expect(validateMix(dslNoSource as Score).some((e) => /dsl source/.test(e))).toBe(true)

  const pluginNoId = { ...baseScore(), devices: [{ id: "p", type: "plugin", params: {} }] }
  expect(validateSchema(SCORE_SCHEMA, pluginNoId).length).toBeGreaterThan(0)
  expect(validateMix(pluginNoId as Score).some((e) => /plugin must be/.test(e))).toBe(true)

  const sendPan = {
    ...baseScore(),
    returns: [{ id: "ret", output: "premaster" }],
    sends: [{ id: "snd", from: "t", to: "ret", tap: "postFader", gainDb: -6 }],
    automation: [{ id: "a", target: { kind: "send", id: "snd", parameter: "pan" }, unit: "pan", curve: "linear",
      points: [{ tick: 0, value: 0 }] }],
  }
  expect(validateSchema(SCORE_SCHEMA, sendPan).length).toBeGreaterThan(0)
  expect(validateMix(sendPan as Score).some((e) => /send cannot automate pan/.test(e))).toBe(true)

  const both = {
    ...baseScore(),
    automation: [{ id: "a", device: "g", parameter: "trimDb", target: { kind: "track", id: "t", parameter: "gainDb" },
      unit: "dB", curve: "linear", points: [] }],
  }
  expect(validateSchema(SCORE_SCHEMA, both).length).toBeGreaterThan(0)
  expect(validateMix(both as Score).some((e) => /either device or target/.test(e))).toBe(true)

  const neither = { ...baseScore(), automation: [{ id: "a", unit: "dB", curve: "linear", points: [] }] }
  expect(validateSchema(SCORE_SCHEMA, neither).length).toBeGreaterThan(0)
  expect(validateMix(neither as Score).some((e) => /missing device or target/.test(e))).toBe(true)

  const pinned = {
    ...baseScore(),
    devices: [{ id: "pl", type: "plugin", plugin: "clap:x", binaryDigest: "a".repeat(64), params: {} }],
  }
  expect(validateSchema(SCORE_SCHEMA, pinned)).toEqual([])
  const report = validateMixReport(pinned as Score)
  expect(report.errors).toEqual([])
  expect(report.warnings.some((w) => /unresolved/.test(w))).toBe(true)
  const badDigest = {
    ...baseScore(),
    devices: [{ id: "pl", type: "plugin", plugin: "clap:x", binaryDigest: "nope", params: {} }],
  }
  expect(() => validateScore(badDigest)).toThrow(/binaryDigest/)
  expect(validateSchema(SCORE_SCHEMA, badDigest).length).toBeGreaterThan(0)
  expect(validateSchema(SCRIPT_SCHEMA, { bpm: 120 })).toEqual([])
})
