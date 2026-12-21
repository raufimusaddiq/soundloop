// studio/wavetable-dsl-v3.property.test.ts — coverage (DSL v3 wavetables):
// 1. compiler: `const tables`, readTable / readTable2D validation, op accounting, memory planning, cache keys.
// 2. interpreter-vs-WASM equivalence (<1e-6) for readTable / readTable2D over negative, large and special phases/morphs.
// 3. asset-backed WAV/FLAC wavetables through library.tableInputs + bounce + lab.probe + the host.
// 4. the morph_wavetable reference patch: CRLF-clean, stereo, ~-20 LUFS at velocity 100, lab.integrity clean.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Host, Runtime } from "psychoscript"
import { compileDsl, MAX_MEMORY_BYTES, type DslLayout } from "./dsp/compiler.ts"
import { compileWithTables, createDslDevice } from "./dsp/device.ts"
import { getPatch, listPatches } from "./dsp/patches.ts"
import {
  BUILTIN_TABLES, builtinTable, materializeTables, readTable2DRef, readTableRef, wrapPhase, type TableData,
} from "./dsp/tables.ts"
import { bounce } from "./bounce.ts"
import { importAsset, tableInputs } from "./library.ts"
import { integrity, probe } from "./lab.ts"
import { validateMixReport } from "./mixer.ts"
import { tapMetrics } from "./perception.ts"
import { validateScore } from "./score.ts"
import { Soundloop } from "./host.ts"
import { encodeWav, decodeWav } from "./wav.ts"
import { decodeAudio } from "./sfz.ts"
import { FLAC_M24 } from "./p1-sfz-packs.fixtures.ts"
import type { Score } from "./types.ts"

const SR = 48000
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex")

// ---- shared sources ------------------------------------------------------------

const TABLES = `const tables = { wt: "builtin:analog_morph", st: [0, 1, 0, -1, 0.5, -0.25, 0.75, -1] }`
const READ_SRC = `${TABLES}
const state = { x: 0 }
function process(inL, inR, p, s, d, ctx, t) {
  return [readTable2D(t.wt, inR, inL), readTable(t.st, inL)]
}`
const voiceSrc = (body: string, tables = TABLES): string => `${tables}
function voice(v, p, s, d, t) { return ${body} }`
const compileOk = (src: string, sizes?: Parameters<typeof compileDsl>[1]) => {
  const r = compileDsl(src, sizes)
  if (!r.ok) throw new Error(`${r.error.line}:${r.error.col} ${r.error.message}`)
  return r.compiled
}
const compileErr = (src: string): string => {
  const r = compileDsl(src)
  if (r.ok) throw new Error("expected a compile error")
  return `${r.error.message} ${r.error.hint ?? ""}`
}

// ---- 1. compiler -------------------------------------------------------------

describe("DSL v3 tables: compiler validation", () => {
  exampleTest("const tables declares builtin, literal and slot tables with exact layout", () => {
    const c = compileOk(`const tables = { a: "builtin:glass_bell", b: [0, 1, 0, -1], c: { builtin: "vocal_formant" }, d: { data: [0, 1, 2, 3, 4, 5], frames: 3 }, e: { frames: 4 } }
function voice(v, p, s, d, t) { return readTable(t.a, 0.1) }`)
    const by = Object.fromEntries(c.layout.tables.map((t) => [t.name, t]))
    expect(by.a).toMatchObject({ kind: "builtin", frames: 8, length: 8 * 2048, ref: "builtin:glass_bell" })
    expect(by.b).toMatchObject({ kind: "inline", frames: 1, length: 4, resolved: true })
    expect(by.c).toMatchObject({ kind: "builtin", frames: 8, length: 8 * 2048 })
    expect(by.d).toMatchObject({ kind: "inline", frames: 3, length: 6 })
    expect(by.e).toMatchObject({ kind: "slot", frames: 4, resolved: false })
    expect(c.description.tables?.map((t) => t.name)).toEqual(["a", "b", "c", "d", "e"])
    expect(BUILTIN_TABLES).toEqual(["analog_morph", "vocal_formant", "glass_bell"])
  })

  exampleTest("asset refs parse (asset: prefix) and keep their hash", () => {
    const h = "ab".repeat(32)
    const c = compileOk(`const tables = { wt: { asset: "asset:${h}", frames: 16 }, w2: "${h}" }
function voice(v, p, s, d, t) { return readTable2D(t.wt, 0.5, 0.1) + readTable(t.w2, 0.2) }`)
    expect(c.layout.tables.map((t) => [t.kind, t.ref, t.frames])).toEqual([["asset", `asset:${h}`, 16], ["asset", `asset:${h}`, 1]])
  })

  exampleTest("bad declarations, unknown / missing tables and misuse are rejected with hints", () => {
    expect(compileErr(`const tables = { wt: "builtin:nope" }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/not a table reference/)
    expect(compileErr(`const tables = { wt: "hello" }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/not a table reference/)
    expect(compileErr(`const tables = { wt: { builtin: "analog_morph", frames: 3 } }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/has 16 frames, not 3/)
    expect(compileErr(`const tables = { wt: [0.5] }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/do not split into 1 frame of at least 2/)
    expect(compileErr(`const tables = { wt: { data: [0,1,2,3], frames: 3 } }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/do not split/)
    expect(compileErr(`const tables = { wt: { frames: 0 } }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/frames must be an integer/)
    expect(compileErr(`const tables = { wt: { asset: "builtin:analog_morph", data: [0,1] } }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/one of asset, builtin or data/)
    expect(compileErr(`const tables = { wt: { wat: 1 } }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/unknown table field/)
    expect(compileErr(`const tables = { wt: "builtin:analog_morph" }\nconst tables2 = 1\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/unknown top-level const/)
    expect(compileErr(`const tables = { a: [0,1], }\nconst tables = { b: [0,1] }\nfunction voice(v,p,s,d,t){return 0}`)).toMatch(/declared twice|already/)
    // unknown name, with a did-you-mean
    expect(compileErr(voiceSrc("readTable(t.wtx, 0.1)"))).toMatch(/unknown table "wtx"/)
    expect(compileErr(`const tables = { wave: "builtin:analog_morph" }\nfunction voice(v,p,s,d,t){return readTable(t.wav, 0.1)}`)).toMatch(/did you mean "wave"/)
    // missing t parameter / wrong argument shapes / read-only / value use / helpers
    expect(compileErr(`${TABLES}\nfunction voice(v, p, s, d) { return readTable(t.wt, 0.1) }`)).toBeTruthy()
    expect(compileErr(`${TABLES}\nfunction voice(v, p, s, d) { return readTable(wt, 0.1) }`)).toMatch(/t\.<tableName>|table parameter/)
    expect(compileErr(voiceSrc("readTable(t.wt)"))).toMatch(/readTable\(t\.name, phase\)/)
    expect(compileErr(voiceSrc("readTable2D(t.wt, 0.5)"))).toMatch(/readTable2D\(t\.name, morph, phase\)/)
    expect(compileErr(voiceSrc("readTable(0.5, 0.1)"))).toMatch(/t\.<tableName>/)
    expect(compileErr(`${TABLES}\nfunction voice(v, p, s, d, t) { t.wt = 1; return 0 }`)).toMatch(/read-only/)
    expect(compileErr(voiceSrc("t.wt + 1"))).toMatch(/cannot be read as values/)
    expect(compileErr(`${TABLES}\nfunction h(x) { return x }\nfunction voice(v, p, s, d, t) { return tables.wt }`)).toMatch(/cannot be read inside DSP functions/)
    expect(compileErr(`${TABLES}\nfunction h(t, x) { return readTable(t.wt, x) }\nfunction voice(v, p, s, d, t) { return h(t, 0.1) }`)).toBeTruthy()
    expect(compileErr(`${TABLES}\nfunction voice(v, p, s, d, t, extra) { return 0 }`)).toMatch(/must take 4 parameters/)
  })

  exampleTest("unbound slot, unknown binding and invalid data never reach linear memory", () => {
    const slot = `const tables = { wt: { frames: 2 } }\nfunction voice(v, p, s, d, t) { return readTable2D(t.wt, 0.5, 0.1) }`
    expect(() => createDslDevice({ source: slot }, SR)).toThrow(/not bound/)
    expect(() => createDslDevice({ source: slot, tables: { wt: [0, 1, 0, -1] } }, SR)).not.toThrow()
    expect(() => createDslDevice({ source: slot, tables: { nope: "builtin:glass_bell" } }, SR)).toThrow(/unknown table "nope"/)
    expect(() => createDslDevice({ source: slot, tables: { wt: "builtin:zzz" } }, SR)).toThrow(/builtin:<analog_morph/)
    expect(() => createDslDevice({ source: slot, tables: { wt: [0, 1, 0, NaN] } }, SR)).toThrow(/not finite/)
    expect(() => createDslDevice({ source: slot, tables: { wt: [0, 1, 0] } }, SR)).toThrow(/do not split/)
    expect(() => createDslDevice({ source: slot, tables: { wt: { data: [0, 1, 0, -1], frames: 3 } } }, SR)).toThrow(/do not split/)
    expect(() => createDslDevice({ source: slot, tables: { wt: "ab".repeat(32) } }, SR)).toThrow(/needs asset/)
    expect(() => materializeTables([], { x: "builtin:glass_bell" })).toThrow(/unknown table "x"/)
  })

  exampleTest("readTable / readTable2D are in the op budget; MODEL_OPS cost is charged per call", () => {
    const base = compileOk(voiceSrc("0.5")).work.perFrameOps
    const one = compileOk(voiceSrc("readTable(t.wt, 0.3)")).work.perFrameOps
    const two = compileOk(voiceSrc("readTable2D(t.wt, 0.5, 0.3)")).work.perFrameOps
    expect(one - base).toBeGreaterThanOrEqual(100)
    expect(two - one).toBeGreaterThanOrEqual(100)
    // enough reads exceed the per-sample op ceiling instead of compiling silently
    const reads = Array.from({ length: 400 }, (_, i) => `readTable2D(t.wt, 0.5, ${i / 400})`).join(" + ")
    expect(compileErr(voiceSrc(reads))).toMatch(/op|work|limit|budget/i)
  })

  exampleTest("memory planning: the immutable table section follows the work buffers, sized exactly", () => {
    const a = compileOk(voiceSrc("0.5", `const tables = { wt: "builtin:analog_morph" }`))
    const L: DslLayout = a.layout
    const t = L.tables[0]!
    expect(t.length).toBe(16 * 2048)
    expect(t.offset % 8).toBe(0)
    const bare = compileOk(`function voice(v, p, s, d) { return 0.5 }`).layout
    expect(L.memoryBytes - bare.memoryBytes).toBe(t.length * 8)
    expect(t.offset + t.length * 8).toBe(L.memoryBytes)
    // 2 tables lay out back to back and stay inside the 16 MB deterministic budget
    const two = compileOk(`const tables = { a: "builtin:analog_morph", b: "builtin:glass_bell" }\nfunction voice(v,p,s,d,t){return readTable(t.a,0.1)+readTable(t.b,0.1)}`).layout
    expect(two.tables[1]!.offset).toBe(two.tables[0]!.offset + two.tables[0]!.length * 8)
    expect(two.memoryBytes).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
    // too much table data is a compile error, not an out-of-bounds write
    const slot = `const tables = { wt: { frames: 1 } }\nfunction voice(v,p,s,d,t){return readTable(t.wt,0.1)}`
    expect(compileDsl(slot, { wt: { length: 2_097_152, frames: 1 } }).ok).toBe(false)
    expect(compileDsl(slot, { wt: { length: 2_097_153, frames: 1 } }).ok).toBe(false)
    expect(compileDsl(slot, { wt: { length: 1_000_000, frames: 1 } }).ok).toBe(true)
    expect(compileDsl(slot, { wt: { length: 1000, frames: 7 } }).ok).toBe(false)
    expect(compileDsl(slot, { zz: { length: 4, frames: 1 } }).ok).toBe(false)
  })

  exampleTest("compileDsl LRU cache is keyed on source + table dimensions, never on sample data", () => {
    const slot = `const tables = { wt: { frames: 2 } }\nfunction voice(v,p,s,d,t){return readTable2D(t.wt,0.5,0.1)}`
    const a = compileDsl(slot, { wt: { length: 64, frames: 2 } })
    expect(compileDsl(slot, { wt: { length: 64, frames: 2 } })).toBe(a)
    expect(compileDsl(slot, { wt: { length: 128, frames: 2 } })).not.toBe(a)
    expect(compileDsl(slot)).toBe(compileDsl(slot))
    // different sample data with equal dimensions shares one module
    const x = compileWithTables(slot, { wt: [0, 1, 0, -1] }), y = compileWithTables(slot, { wt: [9, 9, 9, 9] })
    expect(x.compiled).toBe(y.compiled)
    expect(x.tables.wt!.data).not.toBe(y.tables.wt!.data)
    // and neither device sees the other's data
    const outs = [[0, 1, 0, -1], [9, 9, 9, 9]].map((data) => {
      const src = `const tables = { wt: { frames: 1 } }\nfunction voice(v,p,s,d,t){return readTable(t.wt,0.25)}`
      const dev = createDslDevice({ source: src, tables: { wt: data } }, SR)
      const l = new Float32Array(8), r = new Float32Array(8)
      dev.process(l, r, { events: [{ offset: 0, pitch: 69, velocity: 127, durationFrames: 8 }] })
      return l[3]!
    })
    expect(outs).toEqual([1, 9]) // grid point 0.25 of each table, no envelope
  })

  exampleTest("built-in banks are deterministic, zero-DC, equal-RMS and band-limited", () => {
    for (const name of BUILTIN_TABLES) {
      const a = builtinTable(name), b = builtinTable(name)
      expect(b.data).toBe(a.data) // cached, immutable-by-convention
      const len = a.data.length / a.frames
      expect(len).toBe(2048)
      for (let f = 0; f < a.frames; f++) {
        let sum = 0, sq = 0
        for (let i = 0; i < len; i++) { const x = a.data[f * len + i]!; sum += x; sq += x * x; expect(Math.abs(x)).toBeLessThanOrEqual(1 + 1e-12) }
        expect(Math.abs(sum / len)).toBeLessThan(1e-9)
        expect(Math.sqrt(sq / len)).toBeGreaterThan(0.2)
        expect(Math.sqrt(sq / len)).toBeLessThan(0.5 + 1e-9)
      }
    }
  })
})

// ---- 2. interpreter vs WASM ------------------------------------------------------

/** Reference harness: the patch source runs unmodified in the interpreter; readTable/readTable2D are host closures
 *  over the same resolved tables (the semantics in tables.ts). Phase and morph are fed through the effect inputs. */
async function referenceEffect(source: string, inL: number[], inR: number[]): Promise<{ l: number[]; r: number[] }> {
  const c = compileOk(source)
  const tables = materializeTables(c.layout.tables, undefined)
  const list: TableData[] = c.layout.tables.map((t) => tables[t.name]!)
  const tableOf = (h: unknown): TableData => list[Number(h)]!
  const names = c.layout.tables.map((t, i) => `${t.name}: tableHandle(${i})`).join(", ")
  const vm = Runtime.make({ limits: { timeoutMs: 30000, maxOutputBytes: 16_000_000 }, globals: () => ({
    readTable: Host.fn(([h, ph]) => readTableRef(tableOf(h), Number(ph))),
    readTable2D: Host.fn(([h, m, ph]) => readTable2DRef(tableOf(h), Number(m), Number(ph))),
    tableHandle: Host.fn(([i]) => Number(i)),
  }) })
  const res = await vm.execute(`${source}
const tt = { ${names} }
const inL = ${JSON.stringify(inL.map((x) => (Number.isFinite(x) ? x : String(x))))}
const inR = ${JSON.stringify(inR.map((x) => (Number.isFinite(x) ? x : String(x))))}
const outL = []
const outR = []
for (let i = 0; i < inL.length; i++) {
  const r = process(inL[i], inR[i], {}, state, {}, { sr: ${SR}, bpm: 120, sidechainL: 0, sidechainR: 0 }, tt)
  outL.push(r[0])
  outR.push(r[1])
}
return [outL, outR]`)
  if (!res.ok) throw new Error(`reference interpreter failed: ${res.error.message}`)
  const [l, r] = res.value as [unknown[], unknown[]]
  return { l: l.map(Number), r: r.map(Number) }
}

function wasmEffect(source: string, inL: number[], inR: number[]): { l: Float32Array; r: Float32Array } {
  const dev = createDslDevice({ source }, SR)
  const l = Float32Array.from(inL), r = Float32Array.from(inR)
  dev.process(l, r, {})
  return { l, r }
}

const worst = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!))
  return m
}

describe("DSL v3 tables: interpreter vs WASM equivalence", () => {
  // The reference interpreter is fed numbers (non-finite ones as strings in JSON); sanitize through Number() in the harness source.
  exampleTest("hand-checked values on a tiny table (grid points, wrap, clamp, Hermite midpoint)", () => {
    const t: TableData = { data: [0, 1, 0, -1], frames: 1 }
    expect(readTableRef(t, 0)).toBe(0)
    expect(readTableRef(t, 0.25)).toBe(1)
    expect(readTableRef(t, 0.5)).toBe(0)
    expect(readTableRef(t, 0.75)).toBe(-1)
    expect(readTableRef(t, 1.25)).toBeCloseTo(1, 12)
    expect(readTableRef(t, -0.75)).toBeCloseTo(1, 12)
    // Catmull-Rom between y1=1 and y2=0 (y0=0, y3=-1) at f=0.5: c1=0, c2=-2, c3=1 -> ((c3 f + c2) f + c1) f + y1
    expect(readTableRef(t, 0.375)).toBeCloseTo(0.625, 12)
    const two: TableData = { data: [0, 0, 0, 0, 1, 1, 1, 1], frames: 2 }
    expect(readTable2DRef(two, 0, 0.3)).toBe(0)
    expect(readTable2DRef(two, 1, 0.3)).toBe(1)
    expect(readTable2DRef(two, 0.5, 0.3)).toBeCloseTo(0.5, 12)
    expect(readTable2DRef(two, -3, 0.3)).toBe(0) // clamped
    expect(readTable2DRef(two, 9, 0.3)).toBe(1)
    expect(readTable2DRef(two, NaN, 0.3)).toBe(0)
    for (const bad of [NaN, Infinity, -Infinity]) expect(wrapPhase(bad)).toBe(0)
    expect(wrapPhase(-1e-20)).toBe(0) // rounds up to 1.0 -> 0
    expect(wrapPhase(-0)).toBe(0)
  })

  exampleTest("WASM matches hand-checked values", () => {
    const src = `const tables = { a: [0, 1, 0, -1], b: { data: [0, 0, 0, 0, 1, 1, 1, 1], frames: 2 } }
function process(inL, inR, p, s, d, ctx, t) { return [readTable(t.a, inL), readTable2D(t.b, inR, 0.3)] }`
    const ph = [0, 0.25, 0.5, 0.75, 1.25, -0.75, 0.375, 1e6 + 0.25, -1e-20, 3e15]
    const mo = [0, 0.5, 1, -3, 9, 0.25, 0.75, 1, 0.1, 0.9]
    const w = wasmEffect(src, ph, mo)
    ph.forEach((x, i) => expect(Math.abs(w.l[i]! - readTableRef({ data: [0, 1, 0, -1], frames: 1 }, Math.fround(x)))).toBeLessThan(1e-6))
    mo.forEach((m, i) => expect(Math.abs(w.r[i]! - Math.min(1, Math.max(0, Math.fround(m))))).toBeLessThan(1e-6))
  })

  exampleTest("non-finite phase and morph read as 0 in WASM (no NaN, no out-of-bounds)", () => {
    const ph = [NaN, Infinity, -Infinity, 0.3, 0.3, 0.3]
    const mo = [0.5, 0.5, 0.5, NaN, Infinity, -Infinity]
    const w = wasmEffect(READ_SRC, ph, mo)
    for (const x of [...w.l, ...w.r]) expect(Number.isFinite(x)).toBe(true)
    const t = compileOk(READ_SRC)
    const tab = materializeTables(t.layout.tables, undefined)
    expect(w.l[0]).toBeCloseTo(readTable2DRef(tab.wt!, 0.5, 0), 6)
    expect(w.l[3]).toBeCloseTo(readTable2DRef(tab.wt!, 0, 0.3), 6)
    expect(w.l[4]).toBeCloseTo(readTable2DRef(tab.wt!, 1, 0.3), 6)
    expect(w.l[5]).toBeCloseTo(readTable2DRef(tab.wt!, 0, 0.3), 6)
  })

  propTest("readTable / readTable2D match the interpreter within 1e-6 for any phase and morph", { maxRuns: 6 }, property(
    gen.int({ min: -40000, max: 40000 }), // phase numerator
    gen.int({ min: 1, max: 997 }),        // phase divisor
    gen.int({ min: -300, max: 400 }),     // morph x100 (outside [0,1] clamps)
    gen.int({ min: 0, max: 5 }),          // large-offset class
    async (num, den, morphPct, big, cx) => {
      cx.collect(`offset-${big}`)
      const offset = [0, 1, -1, 1000, -123456, 1e7][big]!
      const n = 96
      const inL = Array.from({ length: n }, (_, i) => Math.fround(offset + (num + i * 37) / den))
      const inR = Array.from({ length: n }, (_, i) => Math.fround((morphPct + i * 3) / 100))
      const ref = await referenceEffect(READ_SRC, inL, inR)
      const wasm = wasmEffect(READ_SRC, inL, inR)
      expect(worst(ref.l, wasm.l), `2D num=${num} den=${den} offset=${offset}`).toBeLessThan(1e-6)
      expect(worst(ref.r, wasm.r), `1D num=${num} den=${den} offset=${offset}`).toBeLessThan(1e-6)
    },
  ))

  exampleTest("multi-frame tables from every builtin bank match the interpreter at the 1e-6 gate", async () => {
    for (const name of BUILTIN_TABLES) {
      const src = `const tables = { wt: "builtin:${name}" }
const state = { x: 0 }
function process(inL, inR, p, s, d, ctx, t) { return [readTable2D(t.wt, inR, inL), readTable(t.wt, inL * 2)] }`
      const inL = Array.from({ length: 160 }, (_, i) => Math.fround(-7.3 + i * 0.1337))
      const inR = Array.from({ length: 160 }, (_, i) => Math.fround(-0.2 + i * 0.0083))
      const ref = await referenceEffect(src, inL, inR)
      const wasm = wasmEffect(src, inL, inR)
      expect(worst(ref.l, wasm.l), name).toBeLessThan(1e-6)
      expect(worst(ref.r, wasm.r), name).toBeLessThan(1e-6)
    }
  })

  exampleTest("a voice reading a table through helpers' arguments is bit-deterministic", () => {
    const src = `const tables = { wt: "builtin:glass_bell" }
const state = { ph: 0 }
function voice(v, p, s, d, t) {
  s.ph = fract(s.ph + v.freq / v.sr)
  return [readTable2D(t.wt, v.age, s.ph) * 0.3, readTable(t.wt, s.ph * 2) * 0.3]
}`
    const run = () => {
      const l = new Float32Array(2000), r = new Float32Array(2000)
      createDslDevice({ source: src }, SR).process(l, r, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 1500 }] })
      return [l, r]
    }
    const [a, b] = [run(), run()]
    expect(worst(a[0]!, b[0]!)).toBe(0)
    expect(worst(a[1]!, b[1]!)).toBe(0)
    expect(a[0]!.some((x) => Math.abs(x) > 0.01)).toBe(true)
  })
})

// ---- 3. asset-backed tables ------------------------------------------------------

const FRAMES = 4, FLEN = 256
/** 4 frames x 256 samples: frame k is the k+1'th harmonic sine (all distinct, zero-DC). */
const frameData = (): Float32Array => Float32Array.from({ length: FRAMES * FLEN }, (_, i) =>
  0.8 * Math.sin(2 * Math.PI * (Math.floor(i / FLEN) + 1) * (i % FLEN) / FLEN))

const ASSET_SRC = (ref: string): string => `const tables = { wt: ${ref} }
const params = { morph: { default: 0.5, min: 0, max: 1 } }
const state = { ph: 0 }
function voice(v, p, s, d, t) {
  s.ph = fract(s.ph + v.freq / v.sr)
  const g = expAdsr(v, 0.005, 0.2, 0.8, 0.1) * 0.5
  return [readTable2D(t.wt, p.morph, s.ph) * g, readTable2D(t.wt, p.morph, s.ph + 0.25) * g]
}`

function withProject<T>(fn: (p: ReturnType<Soundloop["sessions"]["attach"]>, sl: Soundloop, session: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "p2-wt-"))
  const sl = new Soundloop(root)
  return (async () => {
    try {
      const { session } = await sl.call("create", {}) as { session: string }
      return await fn(sl.sessions.attach(session), sl, session)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })()
}

describe("DSL v3 tables: asset-backed WAV/FLAC wavetables", () => {
  const wavBytes = encodeWav([frameData()], SR, "float32")
  const wavHash = sha(wavBytes)

  const scoreWith = (dev: Record<string, unknown>): Partial<Score> => ({
    patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 57, velocity: 100, duration: 960 }] }],
    tracks: [{ id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [dev as never],
    chains: [{ id: "c", owner: "main", order: [dev.id as string] }],
  })

  const commit = (p: Parameters<Parameters<typeof withProject>[0]>[0], dev: Record<string, unknown>): string => {
    const base = p.head()
    return p.edit({ base, requestId: `e-${dev.id}`, replace: [
      ...(scoreWith(dev).patterns!.map((x) => ({ kind: "pattern", ...x }))),
      ...(scoreWith(dev).tracks!.map((x) => ({ kind: "track", ...x }))),
      { kind: "device", ...dev },
      { kind: "chain", id: "c", owner: "main", order: [dev.id] },
    ] as never })
  }

  exampleTest("WAV and FLAC assets decode into tables; bounce through library.tableInputs equals an inline table", async () => {
    await withProject(async (p) => {
      const rev = importAsset(p, wavBytes, { source: "wt.wav" }, p.head(), "imp-wav")
      expect(rev).toBeTruthy()
      // device-bound slot
      const r1 = commit(p, { id: "slot", type: "dsl", source: ASSET_SRC("{ frames: 4 }"), params: {}, tables: { wt: wavHash } })
      const t1 = tableInputs(p, r1)
      expect(t1.get("slot")!.wt!.frames).toBe(4)
      expect(t1.get("slot")!.wt!.data.length).toBe(FRAMES * FLEN)
      const viaAsset = await bounce(p.read(r1), { tables: t1, untilFrame: 9600 })
      // reference: the same samples as a literal (device binding of an already-decoded array)
      const decoded = decodeWav(wavBytes).channels[0]!
      const inline = await bounce(p.read(r1), { tables: new Map([["slot", { wt: { data: decoded, frames: 4 } }]]), untilFrame: 9600 })
      expect(worst(viaAsset[0]!, inline[0]!)).toBe(0)
      expect(viaAsset[0]!.some((x) => Math.abs(x) > 0.01)).toBe(true)
      // a missing/unbound asset is a clear error at host time, not silence
      expect(() => tableInputs(p, r1, [{ id: "x", type: "dsl", source: ASSET_SRC("{ frames: 4 }"), params: {}, tables: { wt: "cd".repeat(32) } }])).toThrow(/Missing table asset/)
      expect(() => tableInputs(p, r1, [{ id: "x", type: "dsl", source: ASSET_SRC("{ frames: 4 }"), params: {} }])).toThrow(/not bound/)
      // validateMixReport flags unknown / unbound / malformed bindings before render
      const bad = validateScore({ ...p.read(r1), devices: [{ id: "slot", type: "dsl", source: ASSET_SRC("{ frames: 4 }"), params: {}, tables: { nope: wavHash } }] })
      expect(validateMixReport(bad).errors.join("\n")).toMatch(/unknown table nope[\s\S]*table wt is not bound/)
      const malformed = validateScore({ ...p.read(r1), devices: [{ id: "slot", type: "dsl", source: ASSET_SRC("{ frames: 4 }"), params: {}, tables: { wt: "garbage" } }] })
      expect(validateMixReport(malformed).errors.join("\n")).toMatch(/must be builtin:<name>, asset:<sha256> or a sha256/)
    })
  }, 60000)

  exampleTest("a source-declared asset: ref resolves without any device binding; FLAC assets load too", async () => {
    await withProject(async (p) => {
      importAsset(p, wavBytes, { source: "wt.wav" }, p.head(), "imp-wav")
      const flac = new Uint8Array(Buffer.from(FLAC_M24, "base64"))
      importAsset(p, flac, { source: "wt.flac" }, p.head(), "imp-flac")
      const fh = sha(flac)
      const flacData = decodeAudio(flac).channels[0]!
      expect(flacData.length).toBeGreaterThanOrEqual(2)
      const rev = commit(p, { id: "decl", type: "dsl", source: ASSET_SRC(`{ asset: "asset:${wavHash}", frames: 4 }`), params: {} })
      expect(tableInputs(p, rev).get("decl")!.wt!.frames).toBe(4)
      const out = await bounce(p.read(rev), { tables: tableInputs(p, rev), untilFrame: 9600 })
      expect(out[0]!.some((x) => Math.abs(x) > 0.01)).toBe(true)
      // FLAC table: 1 frame, wrapped single cycle
      const frev = commit(p, { id: "fl", type: "dsl", source: `const tables = { wt: "asset:${fh}" }\nfunction voice(v,p,s,d,t){ return readTable(t.wt, v.age * v.freq) * 0.5 }`, params: {} })
      const tin = tableInputs(p, frev).get("fl")!.wt!
      expect(tin.frames).toBe(1)
      expect(tin.data.length).toBe(flacData.length)
      const fo = await bounce(p.read(frev), { tables: tableInputs(p, frev), untilFrame: 4800 })
      expect(fo[0]!.some((x) => Math.abs(x) > 0.001)).toBe(true)
      // frames that do not divide the data are rejected with the table name
      expect(() => tableInputs(p, frev, [{ id: "z", type: "dsl", source: ASSET_SRC(`{ asset: "asset:${wavHash}", frames: 7 }`), params: {} }])).toThrow(/do not split into 7 frames/)
    })
  }, 60000)

  exampleTest("lab.probe builds table devices from the host's decoded assets (source and chain), integrity clean", async () => {
    await withProject(async (p, sl, session) => {
      importAsset(p, wavBytes, { source: "wt.wav" }, p.head(), "imp-wav")
      const rev = p.head()
      const source = ASSET_SRC(`{ frames: 4 }`)
      const dec = tableInputs(p, rev, [{ id: "probe-source", type: "dsl", source, params: {}, tables: { wt: wavHash } }])
      const r = await probe(120, { source, tables: { wt: wavHash }, seconds: 1 }, { tables: dec })
      expect(r.channels[0]!.some((x) => Math.abs(x) > 0.01)).toBe(true)
      expect(r.metadata.integrity.railWindows).toBe(0)
      await expect(probe(120, { source, seconds: 1 }, {})).rejects.toThrow(/not bound/)
      await expect(probe(120, { chain: [{ id: "c1", type: "dsl", source, params: {} }], tables: { wt: wavHash } }, {})).rejects.toThrow(/tables requires source/)
      // a built-in table needs no host data at all
      const builtin = await probe(120, { source: ASSET_SRC(`{ frames: 16 }`), tables: { wt: "builtin:analog_morph" }, seconds: 0.5 }, {})
      expect(builtin.channels[0]!.some((x) => Math.abs(x) > 0.01)).toBe(true)
      // through the host tool surface (probe op resolves project assets)
      const hosted = await sl.call("probe", { session, source, tables: { wt: wavHash }, seconds: 0.5 }) as { levels?: unknown }
      expect(hosted).toBeTruthy()
      const chained = await sl.call("probe", { session, chain: [{ id: "d1", type: "dsl", source, params: {}, tables: { wt: wavHash } }], seconds: 0.5 })
      expect(chained).toBeTruthy()
      // dsl op reports the declared tables
      const desc = await sl.call("dsl", { source }) as { ok: boolean; tables?: { name: string; kind: string; frames: number }[] }
      expect(desc.ok).toBe(true)
      expect(desc.tables).toEqual([{ name: "wt", kind: "slot", frames: 4 }])
      // host bounce renders the asset-backed device end to end (preflight first)
      await sl.call("edit", { session, base: (await sl.call("read", { session }) as { revision: string }).revision, requestId: "dev", replace: [
        { kind: "pattern", id: "p", length: 960, notes: [{ id: "n", at: 0, pitch: 57, velocity: 100, duration: 480 }] },
        { kind: "track", id: "main", name: "Main", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { kind: "device", id: "wt1", type: "dsl", source, params: {}, tables: { wt: wavHash } },
        { kind: "chain", id: "c", owner: "main", order: ["wt1"] },
      ] })
      await sl.call("preflight", { session })
      const out = await sl.call("bounce", { session, format: "pcm24" }) as { id: string }
      expect(out.id).toBeTruthy()
    })
  }, 120000)

  exampleTest("score validation: tables belong to dsl devices and are bounded", () => {
    const mk = (dev: Record<string, unknown>) => () => validateScore({ version: 1, bpm: 120, patterns: [], tracks: [{ id: "t", name: "T", clips: [] }], devices: [dev as never] })
    expect(mk({ id: "d", type: "dsl", source: "function voice(v,p,s,d){return 0}", params: {}, tables: { wt: "builtin:analog_morph" } })).not.toThrow()
    expect(mk({ id: "d", type: "stock.synth", params: {}, tables: { wt: "builtin:analog_morph" } })).toThrow(/only for type dsl/)
    expect(mk({ id: "d", type: "dsl", source: "x", params: {}, tables: { wt: { frames: 2 } } })).toThrow(/needs a ref or data/)
    expect(mk({ id: "d", type: "dsl", source: "x", params: {}, tables: { wt: { data: new Array(8193).fill(0) } } })).toThrow(/8192/)
    expect(mk({ id: "d", type: "dsl", source: "x", params: {}, tables: { wt: { ref: "builtin:glass_bell", frames: 1.5 } } })).toThrow(/frames integer/)
  })
})

// ---- 4. reference patch ------------------------------------------------------------

describe("morph_wavetable reference patch", () => {
  const source = getPatch("morph_wavetable").source

  exampleTest("is listed, uses const tables + readTable2D + ladder + expression, and compiles (also with CRLF)", () => {
    expect(listPatches().map((x) => x.name)).toContain("morph_wavetable")
    expect(source).toMatch(/const tables = /)
    expect(source).toMatch(/readTable2D\(t\.wt, /)
    expect(source).toMatch(/v\.expr/)
    expect(source).toMatch(/v\.mod/)
    expect(source).toMatch(/Character:/)
    const crlf = source.replace(/\n/g, "\r\n")
    const a = compileOk(source), b = compileOk(crlf)
    expect(b.description).toEqual(a.description)
    const dev = createDslDevice({ source: crlf }, SR)
    expect(dev.description.kind).toBe("instrument")
    expect(dev.description.stereoVoice).toBe(true)
    expect(a.layout.tables[0]).toMatchObject({ name: "wt", kind: "builtin", frames: 16 })
  })

  for (const pitch of [60, 72]) {
    exampleTest(`pitch ${pitch}: stereo, ~-20 LUFS at velocity 100, zero DC, lab.integrity clean`, async () => {
      const r = await probe(120, { source, seconds: 3, notes: [{ id: "a", at: 0, pitch, velocity: 100, duration: 1920 }] }, {})
      const m = r.metadata
      expect(m.levels.lufs.value!).toBeGreaterThan(-22)
      expect(m.levels.lufs.value!).toBeLessThan(-18)
      expect(m.levels.truePeakDbtp.value!).toBeLessThan(-3)
      expect(m.integrity.railWindows).toBe(0)
      for (const dc of m.integrity.dc) expect(Math.abs(dc)).toBeLessThan(0.005)
      expect(m.integrity.warnings).toEqual([])
      expect(m.stereo.correlation.value!).toBeLessThan(0.999)
      const direct = integrity(r.channels, 48000)
      expect(direct.warnings).toEqual([])
    }, 30000)
  }

  exampleTest("CC11 (v.expr), CC1 (v.mod) and CC74 (v.bright) each change the render; every sample stays finite", () => {
    const render = (cc: { cc: number; value: number }[]) => {
      const dev = createDslDevice({ source }, SR)
      const l = new Float32Array(SR), r = new Float32Array(SR)
      dev.process(l, r, { events: [...cc.map((c) => ({ offset: 0, ...c })), { offset: 0, pitch: 60, velocity: 100, durationFrames: Math.round(SR * 0.9) }] })
      for (const x of [...l, ...r]) expect(Number.isFinite(x)).toBe(true)
      return { l, r }
    }
    const base = render([]), expr = render([{ cc: 11, value: 40 }]), mod = render([{ cc: 1, value: 127 }]), bright = render([{ cc: 74, value: 127 }])
    for (const other of [expr, mod, bright]) expect(worst(base.l, other.l)).toBeGreaterThan(1e-3)
    const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, b) => a + b * b, 0) / x.length)
    expect(rms(expr.l)).toBeLessThan(rms(base.l))
  })
})
