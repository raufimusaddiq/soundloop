import { describe, expect } from "bun:test"
import { exampleTest } from "../tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import {
  compileDsl,
  MAX_MEMORY_BYTES,
  MAX_REPEAT,
  MAX_SOURCE_BYTES,
} from "./compiler.ts"
import { createDslDevice } from "./device.ts"
import { getPatch, listPatches } from "./patches.ts"
import { tapMetrics } from "../perception.ts"
import { swing } from "../music.ts"
import { normalizeSectionBars } from "../score.ts"

const SPELLINGS = ["i++", "++i", "i += 1", "i = i + 1", "i = 1 + i"] as const

function loopSource(
  start: number,
  bound: number,
  inclusive: boolean,
  spelling: (typeof SPELLINGS)[number],
  body = "acc = acc + i * 2 - 3",
): string {
  const op = inclusive ? "<=" : "<"
  return `function process(inL, inR, p, s, d, ctx) {
  let acc = 0
  for (let i = ${start}; i ${op} ${bound}; ${spelling}) {
    ${body}
  }
  return [acc, inL]
}`
}

function processSource(line: string, extra = ""): string {
  return `${extra}
function process(inL, inR, p, s, d, ctx) {
  ${line}
  return [inL, inR]
}`
}

describe("DSP compiler loop and memory contracts", () => {
  propTest(
    "loop-unit-step-spellings-normalize-and-execute",
    property(
      gen.int({ min: -2, max: 2 }),
      gen.int({ min: -2, max: 6 }),
      gen.bool(),
      gen.constantFrom(...SPELLINGS),
      (start, bound, inclusive, spelling, cx) => {
        const end = inclusive ? bound + 1 : bound
        const count = end - start
        cx.collect(count < 0 ? "negative" : count === 0 ? "zero" : count <= 64 ? "in-range" : "over-limit")
        const source = loopSource(start, bound, inclusive, spelling)
        const r = compileDsl(source)
        if (count < 0 || count > MAX_REPEAT) {
          expect(r.ok, `count=${count} source=${source}`).toBe(false)
          if (!r.ok) {
            expect(r.error.line).toBeGreaterThanOrEqual(1)
            expect(r.error.col).toBeGreaterThanOrEqual(1)
            expect(r.error.message.length).toBeGreaterThan(0)
          }
          return
        }
        expect(r.ok, r.ok ? "" : r.error.message).toBe(true)
        if (!r.ok) return
        let expected = 0
        for (let i = start; i < end; i++) expected += i * 2 - 3
        const dev = createDslDevice({ source }, 48000)
        const left = new Float32Array([1])
        const right = new Float32Array([0])
        dev.process(left, right, {})
        expect(left[0]).toBeCloseTo(expected, 9)
        expect(right[0]).toBeCloseTo(1, 9)
      },
    ),
  )

  propTest(
    "invalid-loop-forms-return-structured-errors",
    property(
      gen.constantFrom(
        "for (let i = 0; i < 4; i += 2) { acc += i }",
        "for (let i = 0; i < 4; i = i + 2) { acc += i }",
        "for (let i = 0; i < 4; i = 2 + i) { acc += i }",
        "for (let i = 0; i < 4; i--) { acc += i }",
        "for (let i = 0; i < 4; --i) { acc += i }",
        "for (let i = 0; i < 4; i = i - 1) { acc += i }",
        "for (let i = 0; i > 4; i++) { acc += i }",
        "for (let i = 0; i < 4; i += 1.5) { acc += i }",
        "for (let i = 0; i < 65; i++) { acc += i }",
        "for (let i = 5; i < 4; i++) { acc += i }",
        "for (let i = 0; i <= 9007199254740991; i++) { acc += i }",
        "for (let i = 0; i < 4; i++) { i = 1 }",
        "for (const i = 0; i < 4; i++) { acc += i }",
        "for (let i = 0; i < 4;) { acc += i }",
        "while (1) { acc += 1 }",
        "for (let i = 0; i < 4; i++) { break }",
      ),
      (stmt, cx) => {
        cx.collect(stmt.slice(0, 24))
        const source = processSource(`let acc = 0\n  ${stmt}`)
        const r = compileDsl(source)
        expect(r.ok, `${stmt} unexpectedly compiled`).toBe(false)
        if (r.ok) return
        expect(Number.isInteger(r.error.line) && r.error.line >= 1).toBe(true)
        expect(Number.isInteger(r.error.col) && r.error.col >= 1).toBe(true)
        expect(typeof r.error.message === "string" && r.error.message.length > 0).toBe(true)
      },
    ),
  )

  propTest(
    "loop-and-delay-bounds-never-wrap-or-throw",
    property(
      gen.oneOf(
        gen.int({ min: -2, max: 66 }),
        gen.constantFrom(
          0,
          63,
          64,
          65,
          2 ** 31,
          Number.MAX_SAFE_INTEGER - 1,
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER + 1,
          -Number.MAX_SAFE_INTEGER - 1,
          1e16,
        ),
      ),
      gen.oneOf(
        gen.int({ min: 1, max: 2_100_000 }),
        gen.constantFrom(
          -1,
          0,
          1.5,
          2 ** 31,
          MAX_MEMORY_BYTES / 8,
          MAX_MEMORY_BYTES / 8 + 1,
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER + 1,
          1e16,
        ),
      ),
      (bound, delayMax, cx) => {
        cx.collect(bound <= 64 && bound >= 0 ? "small-bound" : "edge-bound")
        const loopOnly = processSource(
          `let acc = 0\n  for (let i = 0; i < ${bound}; i++) { acc = acc + i }\n  return [acc, inR]`,
        )
        const delayOnly = processSource(
          `writeDelay(d.d, inL)\n  return [inL, inR]`,
          `const delays = { d: ${delayMax} }`,
        )
        const loop = compileDsl(loopOnly)
        const delay = compileDsl(delayOnly)
        const loopValid = Number.isSafeInteger(bound) && bound >= 0 && bound <= MAX_REPEAT
        expect(loop.ok, `bound=${bound} msg=${loop.ok ? "" : loop.error.message}`).toBe(loopValid)
        const delayMaxValid = Number.isSafeInteger(delayMax) && delayMax >= 1 && delayMax <= MAX_MEMORY_BYTES / 8
        if (!delayMaxValid) expect(delay.ok, `delayMax=${delayMax}`).toBe(false)
        if (delay.ok) {
          const L = delay.compiled.layout
          expect(Number.isSafeInteger(L.memoryBytes)).toBe(true)
          expect(L.memoryBytes).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
          expect(L.pages * 65536).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
          const d = L.delays[0]!
          expect(d.max).toBe(delayMax)
          expect(Number.isSafeInteger(d.bufRel)).toBe(true)
          expect(d.bufRel + d.max * 8).toBeLessThanOrEqual(L.memoryBytes)
        } else {
          expect(delay.error.line).toBeGreaterThanOrEqual(1)
          expect(delay.error.message.length).toBeGreaterThan(0)
        }
      },
    ),
  )

  propTest(
    "aggregate-delay-layout-stays-within-budget",
    property(
      gen.oneOf(
        gen.int({ min: 1, max: 1_500_000 }),
        gen.constantFrom(0, MAX_MEMORY_BYTES / 8, MAX_MEMORY_BYTES / 8 + 1),
      ),
      gen.oneOf(
        gen.int({ min: 1, max: 1_500_000 }),
        gen.constantFrom(0, MAX_MEMORY_BYTES / 8, MAX_MEMORY_BYTES / 8 + 1),
      ),
      (a, b, cx) => {
        cx.collect(a <= MAX_MEMORY_BYTES / 8 && b <= MAX_MEMORY_BYTES / 8 ? "candidate" : "invalid")
        const source = `const delays = { a: ${a}, b: ${b} }
const polyphony = 1
function voice(v, p, s, d) {
  writeDelay(d.a, 1)
  writeDelay(d.b, 1)
  return 0
}`
        const r = compileDsl(source)
        for (const max of [a, b]) {
          if (!Number.isSafeInteger(max) || max < 1 || max > MAX_MEMORY_BYTES / 8) {
            expect(r.ok, `max=${max} should be rejected`).toBe(false)
          }
        }
        if (r.ok) {
          const L = r.compiled.layout
          expect(Number.isSafeInteger(L.memoryBytes)).toBe(true)
          expect(L.memoryBytes).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
          expect(L.pages * 65536).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
          for (const d of L.delays) {
            expect(Number.isSafeInteger(d.ptrRel) && Number.isSafeInteger(d.bufRel)).toBe(true)
            expect(d.bufRel + d.max * 8).toBeLessThanOrEqual(L.memoryBytes)
          }
        } else {
          expect(r.error.line).toBeGreaterThanOrEqual(1)
          expect(r.error.message.length).toBeGreaterThan(0)
        }
      },
    ),
  )

  // CRLF regression (Studio Windows test): \r\n and lone \r compile identically.
  const crlfBase = compileDsl("function voice(v, p, s, d) {\n  return v.freq * 0.001\n}\n")
  expect(crlfBase.ok).toBe(true)
  for (const variant of [
    "function voice(v, p, s, d) {\r\n  return v.freq * 0.001\r\n}\r\n",
    "function voice(v, p, s, d) {\r  return v.freq * 0.001\r}\r",
  ]) {
    const r = compileDsl(variant)
    expect(r.ok, variant).toBe(true)
    if (r.ok && crlfBase.ok) expect(r.compiled.bytes).toEqual(crlfBase.compiled.bytes)
  }
  // Built-in patch with CRLF (rhodes_tine.js on disk) compiles cleanly.
  const rhodes = getPatch("rhodes_tine").source.replaceAll("\n", "\r\n")
  expect(compileDsl(rhodes).ok).toBe(true)
  // Descriptive error, not a bare failure.
  const bad = compileDsl("function voice(v) {\r\n return nowhere_undefined_fn()\r\n}")
  expect(bad.ok).toBe(false)
  if (!bad.ok) expect(bad.error.message.length).toBeGreaterThan(0)

  // Patch-by-name and swing clamp.
  expect(createDslDevice({ source: "patch:rhodes_tine" }, 48000).description.kind).toBe("instrument")
  expect(createDslDevice({ source: "rhodes_tine" }, 48000).description.kind).toBe("instrument")
  expect(() => createDslDevice({ source: "patch:nope_nope" }, 48000)).toThrow(/unknown built-in patch/)
  const swung = swing(
    [{ id: "a", at: 480, duration: 480, pitch: 60, velocity: 100 }, { id: "b", at: 3360, duration: 960, pitch: 60, velocity: 100 }],
    1 / 3, { clampToLength: 3840 },
  )
  expect(swung[0]!.at).toBe(640)
  expect(swung[1]!.at + swung[1]!.duration).toBeLessThanOrEqual(3840)

  // Section roles normalize.
  expect(normalizeSectionBars([1, { bar: 13, role: "breakdown" }, 29], 32)).toEqual([
    { bar: 1 }, { bar: 13, role: "breakdown" }, { bar: 29 },
  ])
  expect(() => normalizeSectionBars([{ bar: 2 }], 32)).toThrow(/start at 1/)

  // Loudness sanity (Studio rec #5): every built-in instrument patch at
  // velocity 100, sustained single note, sits near -20 LUFS with headroom;
  // ks_pluck is peak-capped (bright pick transient) so it lands quieter.
  for (const p of listPatches()) {
    if (p.kind !== "instrument") continue
    const sr = 48000, n = sr * 3
    const L = new Float32Array(n), R = new Float32Array(n)
    createDslDevice({ source: getPatch(p.name).source }, sr)
      .process(L, R, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: Math.round(2.8 * sr) }] })
    const lufs = tapMetrics([L, R], sr).lufs.value
    let peak = 0
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!))
    expect(lufs, `${p.name} LUFS`).toBeGreaterThan(-26)
    expect(lufs, `${p.name} LUFS`).toBeLessThan(-18)
    expect(peak, `${p.name} peak`).toBeLessThan(1)
    expect(peak, `${p.name} peak`).toBeGreaterThan(0)
  }

  exampleTest("missing returns fail before WASM validation with source locations", () => {
    const voice = compileDsl("function voice(v, p, s, d) {\n  const x = v.freq\n}")
    expect(voice.ok).toBe(false)
    if (!voice.ok) {
      expect(voice.error.line).toBe(2)
      expect(voice.error.col).toBe(3)
      expect(voice.error.message).toContain("voice()")
      expect(voice.error.message).toContain("return")
      expect(voice.error.message).not.toContain("internal error")
    }
    const effect = compileDsl("function process(inL, inR, p, s, d, ctx) {\n  const y = inL\n}")
    expect(effect.ok).toBe(false)
    if (!effect.ok) {
      expect(effect.error.line).toBe(2)
      expect(effect.error.col).toBe(3)
      expect(effect.error.message).toContain("process()")
      expect(effect.error.message).toContain("return")
      expect(effect.error.message).not.toContain("internal error")
    }
  })

  exampleTest("specific compiler errors surface before missing-return diagnostics", () => {
    for (const [source, pattern] of [
      ["function voice(v, p, s, d) {\n  while (v.gate > 0) { return 0.5 }\n}", /while loops are not allowed/],
      ["function voice(v, p, s, d) {\n  switch (p.mode) { case 1: return 0.5; default: return 0.1 }\n}", /switch is not allowed/],
      ["function voice(v, p, s, d) {\n  try { return 0.5 } catch (e) { return 0.1 }\n}", /exceptions are not allowed/],
      ["function voice(v, p, s, d) {\n  const x = foo(1)\n}", /unknown function "foo"/],
    ] as const) {
      const r = compileDsl(source)
      expect(r.ok, source).toBe(false)
      if (r.ok) continue
      expect(r.error.line).toBe(2)
      expect(r.error.col).toBeGreaterThanOrEqual(1)
      expect(r.error.message).toMatch(pattern)
      expect(r.error.message).not.toContain("must return")
      expect(r.error.message).not.toContain("internal error")
    }
  })

  exampleTest("partial branch returns report actionable errors", () => {
    for (const source of [
      "function voice(v, p, s, d) {\n  if (v.gate > 0) return 0.5\n}",
      "function process(inL, inR, p, s, d, ctx) {\n  if (inL > 0) return [inL, inR]\n}",
      "function voice(v, p, s, d) {\n  if (v.gate > 0) { return 0.5 } else { const x = 0.25 }\n}",
      "function voice(v, p, s, d) {\n  for (let i = 0; i < 2; i++) { if (i > 0) return 0.5 }\n}",
    ]) {
      const r = compileDsl(source)
      expect(r.ok, source).toBe(false)
      if (r.ok) continue
      expect(r.error.line).toBe(2)
      expect(r.error.col).toBeGreaterThanOrEqual(1)
      expect(r.error.message).toMatch(/return/)
      expect(r.error.message).not.toContain("internal error")
      expect(r.error.hint).toBeTruthy()
    }
  })

  exampleTest("valid early-return and branch patterns still compile and execute", () => {
    const valid = [
      "function voice(v, p, s, d) {\n  if (v.gate > 0) { return 0.2 } else { return 0.8 }\n}",
      "function voice(v, p, s, d) {\n  if (v.gate > 0) return 0.2\n  return 0.8\n}",
      "function voice(v, p, s, d) {\n  if (v.gate > 0) {\n    if (v.vel > 0) { return 0.2 } else { return 0.1 }\n  } else { return 0.4 }\n}",
      "function voice(v, p, s, d) {\n  if (v.gate > 0) { return [0.2, 0.8] } else { return 0.4 }\n}",
      "function voice(v, p, s, d) {\n  for (let i = 0; i < 2; i++) { return 0.5 }\n}",
      "function process(inL, inR, p, s, d, ctx) {\n  if (inL > 0) { return [inL, inR] } else { return [inR, inL] }\n}",
    ]
    for (const source of valid) {
      const r = compileDsl(source)
      expect(r.ok, r.ok ? source : `${source}\n${r.error.message}`).toBe(true)
    }
    const source = "function process(inL, inR, p, s, d, ctx) {\n  if (inL > 0) { return [inL, inR] } else { return [inR, inL] }\n}"
    const dev = createDslDevice({ source }, 48000)
    const left = new Float32Array([1])
    const right = new Float32Array([0])
    dev.process(left, right, {})
    expect(left[0]).toBeCloseTo(1, 6)
    expect(right[0]).toBeCloseTo(0, 6)
  })

  propTest(
    "source-byte-limit-boundary",
    property(
      gen.int({ min: MAX_SOURCE_BYTES - 4, max: MAX_SOURCE_BYTES + 4 }),
      gen.int({ min: 0, max: 2 }),
      (targetBytes, multibyteChars, cx) => {
        cx.collect(targetBytes <= MAX_SOURCE_BYTES ? "within" : "over")
        const prefix = "function voice(v, p, s, d) { return 0 }\n//"
        const epsilon = multibyteChars === 0 ? "a" : multibyteChars === 1 ? "é" : "漢"
        const epsilonBytes = new TextEncoder().encode(epsilon).length
        const padBytes = targetBytes - new TextEncoder().encode(prefix).length
        const whole = Math.floor(padBytes / epsilonBytes)
        const rest = padBytes - whole * epsilonBytes
        const source = prefix + epsilon.repeat(whole) + " ".repeat(rest)
        const byteLength = new TextEncoder().encode(source).length
        expect(byteLength).toBe(targetBytes)
        const r = compileDsl(source)
        expect(r.ok, `bytes=${byteLength} msg=${r.ok ? "" : r.error.message}`).toBe(byteLength <= MAX_SOURCE_BYTES)
        if (!r.ok) expect(r.error.message).toContain("limit")
      },
    ),
  )
})
