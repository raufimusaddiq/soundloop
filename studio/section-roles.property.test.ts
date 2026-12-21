import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { critiqueSectionRoles, sectionExpectation, type SectionRoleInput } from "./critique.ts"
import { SCORE_SCHEMA, tools } from "./host.ts"
import { isQuietSection, isSectionRoleName, normalizeSectionBars, PPQ, SECTION_ROLE_PATTERN, SECTION_ROLES, validateScore } from "./score.ts"
import type { Score, SectionRole } from "./types.ts"

const KNOWN = new Set<string>(SECTION_ROLES)
const CUSTOM = ["hook", "build", "pre-drop", "verse2", "tag", "vamp"]
const rate = 8000

const score = (sections: unknown): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 4 * PPQ, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 8, transpose: 0 }] }],
  sections,
} as unknown as Score)

const loud = (n: number): Float32Array[] => { const L = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(i / 20)); return [L, L.slice()] }
const plan = (roles: string[], extra: Partial<SectionRoleInput>[] = []): SectionRoleInput[] => roles.map((role, k) =>
  ({ fromMs: k * 2000, toMs: (k + 1) * 2000, role, lufs: -20, centroidHz: 220, fromBar: k * 4 + 1, ...extra[k] }))

propTest("any-safe-role-name-is-accepted-by-score-and-sectionBars-and-unsafe-is-rejected-by-both", property(
  gen.constantFrom(...SECTION_ROLES, ...CUSTOM), gen.constantFrom("", "Hook", "1up", "a b", "a_b", "__proto__", "hook!", "x".repeat(65), "é"),
  (good, bad) => {
    expect(isSectionRoleName(good)).toBe(true)
    expect(validateScore(score([{ role: good, startBar: 1 }])).sections![0]!.role).toBe(good)
    expect(normalizeSectionBars([{ bar: 1, role: good }], 8)[0]!.role).toBe(good)
    expect(isSectionRoleName(bad)).toBe(false)
    expect(() => validateScore(score([{ role: bad, startBar: 1 }]))).toThrow(/section role/)
    if (bad !== "") expect(() => normalizeSectionBars([{ bar: 1, role: bad }], 8)).toThrow(/sectionBars role/)
  }))

exampleTest("section role is required and must be a string", () => {
  expect(() => validateScore(score([{ startBar: 1 }]))).toThrow(/section role/)
  expect(() => validateScore(score([{ role: 7, startBar: 1 }]))).toThrow(/section role/)
})

exampleTest("schemas for sections[].role and sectionBars[].role use the validator's pattern and list the known defaults", () => {
  const role = (SCORE_SCHEMA as any).properties.sections.items.properties.role
  expect(role.enum).toBeUndefined()
  expect(role.pattern).toBe(SECTION_ROLE_PATTERN)
  const bars = (tools.review as any).inputSchema.properties.sectionBars.items.anyOf[1].properties.role
  expect(bars.pattern).toBe(SECTION_ROLE_PATTERN)
  for (const r of [role, bars]) for (const k of SECTION_ROLES) expect(r.description).toContain(k)
  for (const c of CUSTOM) expect(new RegExp(role.pattern).test(c)).toBe(true)
  const t: SectionRole = "hook" // custom names type-check alongside known ones
  expect(t).toBe("hook")
})

propTest("custom-roles-have-no-implicit-expectation-but-keep-every-explicit-override", property(
  gen.constantFrom(...CUSTOM), gen.constantFrom("lift", "reduction", "release", "sustain", "contrast", "breakdown"),
  (role, intent) => {
    const s: SectionRoleInput = { fromMs: 0, toMs: 2000, role, lufs: -20, centroidHz: 200, fromBar: 5 }
    expect(sectionExpectation(s, undefined)).toEqual({ expect: "none", source: "default" })
    const e = sectionExpectation(s, undefined, { intents: new Map([[5, intent]]) })
    expect(e.source).toBe("intent")
    expect(e.expect).toBe(intent === "lift" ? "lift" : intent === "sustain" || intent === "contrast" ? "none" : "setup")
    expect(sectionExpectation({ ...s, expectLift: true }, undefined).expect).toBe("lift")
    expect(sectionExpectation({ ...s, expectLift: false }, undefined).expect).toBe("none")
    expect(sectionExpectation({ ...s, energyTarget: 0.9 }, { ...s, energyTarget: 0.4 })).toEqual({ expect: "lift", source: "energyTarget" })
    expect(sectionExpectation({ ...s, energyTarget: 0.2 }, { ...s, energyTarget: 0.4 })).toEqual({ expect: "setup", source: "energyTarget" })
  }))

propTest("known-role-defaults-are-preserved", property(gen.constantFrom(...SECTION_ROLES), role => {
  const e = sectionExpectation({ fromMs: 0, toMs: 1, role, lufs: -20, centroidHz: 200, fromBar: 1 }, undefined)
  const want = role === "chorus" || role === "drop" ? "lift" : ["intro", "breakdown", "outro", "interlude"].includes(role) ? "setup" : "none"
  expect(e.expect).toBe(want)
  expect(e.source).toBe(want === "none" ? "default" : "role")
}))

propTest("custom-role-sections-are-never-warned-by-role-and-quiet-defaults-do-not-apply", property(
  gen.constantFrom(...CUSTOM), role => {
    const checks = critiqueSectionRoles(loud(rate * 4), rate, plan(["verse", role]))
    const c = checks.find(x => x.id === `section-${role}-5`)
    if (c) expect(c.status).toBe("pass")
    expect(KNOWN.has(role)).toBe(false)
    const sc = validateScore(score([{ role: "verse", startBar: 1 }, { role, startBar: 5 }]))
    expect(isQuietSection(sc, 5)).toBe(false)
    expect(isQuietSection(sc, 5, role)).toBe(false)
    const quiet = validateScore(score([{ role: "verse", startBar: 1 }, { role, startBar: 5, expectLift: false }]))
    expect(isQuietSection(quiet, 5)).toBe(true)
    // Known quiet defaults still apply and are overridden only by explicit input.
    expect(isQuietSection(validateScore(score([{ role: "breakdown", startBar: 1 }])), 1)).toBe(true)
    expect(isQuietSection(validateScore(score([{ role: "breakdown", startBar: 1, expectLift: true }])), 1)).toBe(false)
  }))
