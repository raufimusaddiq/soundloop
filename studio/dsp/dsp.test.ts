import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Host, Runtime } from "psychoscript"
import { compileDsl, describeDsl, DslCompileError, MAX_MEMORY_BYTES, MAX_SOURCE_BYTES } from "./compiler.ts"
import { createDslDevice } from "./device.ts"
import { generateAsset } from "./generate.ts"
import { decodeWav } from "../wav.ts"

const PATCH_DIR = join(import.meta.dir, "patches")
const patchFiles = readdirSync(PATCH_DIR).filter((f) => f.endsWith(".js")).sort()
const patchSource = (name: string): string => readFileSync(join(PATCH_DIR, name), "utf8")
const SR = 48000
const MATH = { env: { sin: Math.sin, cos: Math.cos, tan: Math.tan, tanh: Math.tanh, exp: Math.exp, log: Math.log, pow: Math.pow } }

function renderInstrument(source: string, frames: number, events: { offset: number; pitch: number; velocity: number; durationFrames: number }[], params?: Record<string, number>): Float32Array {
  const dev = createDslDevice({ source, params }, SR)
  const L = new Float32Array(frames)
  const R = new Float32Array(frames)
  dev.process(L, R, { events })
  return L
}

function renderEffect(source: string, input: Float32Array, params?: Record<string, number>): [Float32Array, Float32Array] {
  return renderStereo(source, input, input, params)
}

function renderStereo(source: string, left: ArrayLike<number>, right: ArrayLike<number>, params?: Record<string, number>): [Float32Array, Float32Array] {
  const dev = createDslDevice({ source, params }, SR)
  const L = Float32Array.from(left)
  const R = Float32Array.from(right)
  dev.process(L, R, {})
  return [L, R]
}

describe("DSP compiler errors and limits", () => {
  test("syntax error is structured with line and column", () => {
    const r = compileDsl("const state = { x: 0 }\nfunction voice(v,p,s,d) {\n  return (1 +\n}")
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.line).toBeGreaterThan(0)
    expect(r.error.col).toBeGreaterThan(0)
    expect(r.error.message.length).toBeGreaterThan(0)
    expect(r.error.hint).toBeTruthy()
  })

  test("unknown param and unknown variable produce line:col and suggestion", () => {
    const src = `
const params = { cutoff: { default: 1200, min: 20, max: 18000, unit: "Hz" } }
function voice(v, p, s, d) {
  const x = v.freq / v.sr
  return p.cutof * x
}`
    const r = compileDsl(src)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.line).toBe(5)
    expect(r.error.col).toBe(12)
    expect(r.error.message).toContain("unknown param")
    expect(r.error.hint).toContain("cutoff")
  })

  test("closures, strings and while loops are rejected with hints", () => {
    const closure = compileDsl(`function voice(v,p,s,d) { const f = (x) => x + 1; return f(v.freq) }`)
    expect(!closure.ok && closure.error.hint?.includes("closures")).toBe(true)
    const str = compileDsl(`function voice(v,p,s,d) { return "loud" }`)
    expect(!str.ok && str.error.message.includes("strings")).toBe(true)
    const wh = compileDsl(`function voice(v,p,s,d) { while (v.age < 1) { } return 0 }`)
    expect(!wh.ok && wh.error.hint?.includes("for loop")).toBe(true)
    const arr = compileDsl(`function voice(v,p,s,d) { const a = [1,2]; return 0 }`)
    expect(!arr.ok && arr.error.message.includes("arrays")).toBe(true)
  })

  test("mode checks: effect return shape, adsr/voice fields, delay declarations", () => {
    const ret = compileDsl(`function process(inL,inR,p,s,d,ctx){ return inL }`)
    expect(!ret.ok && ret.error.message.includes("return [outL, outR]")).toBe(true)
    const adsr = compileDsl(`function process(inL,inR,p,s,d,ctx){ return [inL * adsr(1,0.1,0.1,0.5,0.1), inR] }`)
    expect(!adsr.ok && adsr.error.message.includes("adsr")).toBe(true)
    const vf = compileDsl(`function voice(v,p,s,d){ return v.nope }`)
    expect(!vf.ok && vf.error.hint?.includes("freq")).toBe(true)
    const dl = compileDsl(`function voice(v,p,s,d){ writeDelay(d.echo, 1); return readDelay(d.echo, 2) }`)
    expect(!dl.ok && dl.error.message.includes('unknown delay')).toBe(true)
  })

  test("for loops are capped at 64 iterations and require fixed form", () => {
    const ok = compileDsl(`function voice(v,p,s,d){ let acc = 0; for (let i = 0; i < 16; i++) { acc = acc + i } return acc }`)
    expect(ok.ok).toBe(true)
    const big = compileDsl(`function voice(v,p,s,d){ let acc = 0; for (let i = 0; i < 65; i++) { acc = acc + i } return acc }`)
    expect(!big.ok && big.error.message.includes("limit is 64")).toBe(true)
    const bad = compileDsl(`function voice(v,p,s,d){ let acc = 0; for (let i = 0; i < v.freq; i++) { acc += 1 } return acc }`)
    expect(bad.ok).toBe(false)
  })

  test("limits: source size, voices, and memory", () => {
    const big = ("// x\n").repeat(MAX_SOURCE_BYTES / 2)
    const r = compileDsl(big + `function voice(v,p,s,d){ return 0 }`)
    expect(!r.ok && r.error.message.includes("32768")).toBe(true)
    const voices = compileDsl(`const polyphony = 33\nfunction voice(v,p,s,d){ return 0 }`)
    expect(!voices.ok && voices.error.message.includes("polyphony")).toBe(true)
    const mem = compileDsl(`const polyphony = 8\nconst delays = { huge: 4000000 }\nfunction voice(v,p,s,d){ writeDelay(d.huge, 1); return readDelay(d.huge, 4) }`)
    expect(!mem.ok && mem.error.message.includes("16 MB")).toBe(true)
    expect(compileDsl(`const delays = { huge: 4000000 }\nfunction process(inL,inR,p,s,d,ctx){ writeDelay(d.huge, inL); return [readDelay(d.huge, 1), inR] }`).ok).toBe(false)
  })

  test("recursive and cyclic helper calls are rejected with line:col and hint", () => {
    const selfSrc = `function f(x) { return f(x + 1) }
function process(inL, inR, p, s, d, ctx) { return [f(inL), inR] }`
    const self = compileDsl(selfSrc)
    expect(self.ok).toBe(false)
    if (self.ok) return
    expect(self.error.line).toBe(1)
    expect(self.error.col).toBeGreaterThan(0)
    expect(self.error.message).toContain("recursive")
    expect(self.error.hint).toContain("recursion")

    const mutual = compileDsl(`function a(x) { return b(x) }
function b(x) { return a(x) }
function process(inL, inR, p, s, d, ctx) { return [a(inL), inR] }`)
    expect(mutual.ok).toBe(false)
    if (mutual.ok) return
    expect(mutual.error.message).toMatch(/cyclic|recursive/)
    expect(mutual.error.hint).toContain("recursion")

    // unused recursive helper is still rejected (static check on the whole call graph)
    const unused = compileDsl(`function f(x) { return f(x) }
function process(inL, inR, p, s, d, ctx) { return [inL, inR] }`)
    expect(unused.ok).toBe(false)

    // acyclic helpers still compile and run
    const ok = compileDsl(`function add1(x) { return x + 1 }
function twice(x) { return add1(add1(x)) }
function process(inL, inR, p, s, d, ctx) { return [twice(inL), inR] }`)
    expect(ok.ok).toBe(true)
  })

  test("expanded per-sample work is bounded including helper calls, loops and polyphony", () => {
    const heavy = `
function h(x) {
  let a = x
  for (let i = 0; i < 64; i++) { a = a * 0.5 + x }
  return a
}
function voice(v, p, s, d) {
  let a = 0
  for (let j = 0; j < 32; j++) { a = a + h(v.freq) }
  return a
}`
    // 1 voice fits the budget, 8 voices expands past it
    expect(compileDsl(`const polyphony = 1\n${heavy}`).ok).toBe(true)
    const over = compileDsl(`const polyphony = 8\n${heavy}`)
    expect(over.ok).toBe(false)
    if (over.ok) return
    expect(over.error.message).toContain("operations per sample")
    expect(over.error.message).toContain("limit is")
    expect(over.error.line).toBeGreaterThan(0)
    expect(over.error.hint).toBeTruthy()
    // 32 voices also rejected
    expect(compileDsl(`const polyphony = 32\n${heavy}`).ok).toBe(false)
  })

  test("equivalent for-loop spellings have identical estimates and acceptance; unaccounted forms are rejected", () => {
    const spellings: Record<string, string> = {
      postfix: "i++",
      prefix: "++i",
      addAssign: "i += 1",
      assignAdd: "i = i + 1",
      assignAddCommuted: "i = 1 + i",
    }
    const source = (upd: string, poly: number): string => `const polyphony = ${poly}
function voice(v,p,s,d) {
  let a = 0
  for (let i = 0; i < 64; i++) {
    const x = v.freq
    for (let j = 0; j < 4; ${upd}) { a = a * 0.5 + x + j }
  }
  return a
}`
    for (const poly of [1, 8, 12, 13, 14, 32]) {
      const ref = compileDsl(source(spellings.postfix!, poly))
      for (const [name, upd] of Object.entries(spellings)) {
        const r = compileDsl(source(upd, poly))
        expect(r.ok, `${name} poly=${poly}`).toBe(ref.ok)
        if (!r.ok && !ref.ok) {
          expect(r.error.message, `${name} poly=${poly}`).toBe(ref.error.message)
          expect(r.error.line).toBe(ref.error.line)
          expect(r.error.col).toBe(ref.error.col)
        }
      }
    }
    // reviewer repro: heavy program rejected for both i++ and i += 1 with the same estimate
    const heavy = (upd: string): string => `const polyphony = 8
function h(x) { let a = x; for (let k = 0; k < 64; ${upd.replace(/i/g, "k")}) { a = a * 0.5 + x } return a }
function voice(v,p,s,d) { let a = 0; for (let j = 0; j < 32; j++) { a = a + h(v.freq) } return a }`
    for (const upd of ["i++", "i += 1"]) {
      const r = compileDsl(heavy(upd))
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.error.message).toContain("operations per sample")
      expect(r.error.message).toContain("limit is 50000")
    }
    // rendering is identical across accepted spellings
    const renders: number[][] = []
    for (const upd of Object.values(spellings)) {
      const src = `function voice(v,p,s,d) { let a = 0; for (let i = 0; i < 16; ${upd}) { a = a + i * 0.01 + v.freq / v.sr } return a * 0.1 }`
      expect(compileDsl(src).ok).toBe(true)
      renders.push(Array.from(renderInstrument(src, 128, [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 64 }])))
    }
    for (const out of renders) expect(out).toEqual(renders[0])
    // anything not normalized by the loop grammar is rejected (validation and codegen share it)
    for (const bad of ["i += 2", "i -= 1", "i--", "i = i + 2", "i = 2 + i", "i = i * 2", "i = i - -1"]) {
      const r = compileDsl(source(bad, 1))
      expect(r.ok, bad).toBe(false)
      if (!r.ok) expect(r.error.message).toContain("for loop")
    }
    const badUpdate = source("i += 2", 1)
    const r = compileDsl(badUpdate)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.message).toContain("for loop")
    // malformed loop in an unused helper is rejected too
    const unusedBad = compileDsl(`function unused(x) { let a = 0; for (let i = 0; i < 4; i += 2) a += i; return a }
function voice(v,p,s,d) { return 0 }`)
    expect(unusedBad.ok).toBe(false)
  })

  test("static bound counts voice spawn/init work and effect-mode body", () => {
    // large per-voice delay clearing per spawn pushes even a trivial voice over budget
    const bigDelay = compileDsl(`const delays = { d: 200000 }
function voice(v,p,s,d) { writeDelay(d.d, 1); return readDelay(d.d, 1) }`)
    expect(bigDelay.ok).toBe(false)
    if (!bigDelay.ok) {
      expect(bigDelay.error.message).toContain("operations per sample")
      expect(bigDelay.error.message).toContain("limit is 50000")
    }
    // same delay in effect mode is zero-initialized, not cleared per spawn
    const effectDelay = compileDsl(`const delays = { d: 200000 }
function process(inL,inR,p,s,d,ctx) { writeDelay(d.d, inL); return [readDelay(d.d, 1), inR] }`)
    expect(effectDelay.ok).toBe(true)
    // effect mode process() body is counted per sample
    const heavyEffect = compileDsl(`function h(x) { let a = x; for (let i = 0; i < 64; i++) { a = a * 0.5 + x } return a }
function process(inL,inR,p,s,d,ctx) { let a = 0; for (let j = 0; j < 64; j++) { a = a + h(inL) + h(inR) } return [a, inR] }`)
    expect(heavyEffect.ok).toBe(false)
    if (!heavyEffect.ok) expect(heavyEffect.error.message).toContain("operations per sample")
  })

  test("memory layout arithmetic is safe for huge and aggregate delay declarations", () => {
    const huge = compileDsl(`const delays = { huge: 2 ** 31 }
function process(inL, inR, p, s, d, ctx) { return [inL, inR] }`)
    expect(huge.ok).toBe(false)
    if (huge.ok) return
    expect(`${huge.error.message} ${huge.error.hint ?? ""}`).toContain("16 MB")

    // each delay is individually plausible, but the aggregate exceeds 2**32 bytes
    const manyDelays = Array.from({ length: 300 }, (_, i) => `d${i}: 1800000`).join(", ")
    const many = compileDsl(`const delays = { ${manyDelays} }
function process(inL, inR, p, s, d, ctx) { return [inL, inR] }`)
    expect(many.ok).toBe(false)
    if (many.ok) return
    expect(`${many.error.message} ${many.error.hint ?? ""}`).toContain("16 MB")

    // two delays individually under the limit but together over it
    const pair = compileDsl(`const delays = { a: 1800000, b: 1800000 }
function process(inL, inR, p, s, d, ctx) { return [inL, inR] }`)
    expect(pair.ok).toBe(false)

    // a single 15 MB delay patch compiles without embedding a 15 MB zero data segment
    const big = compileDsl(`const delays = { big: 1800000 }
function process(inL, inR, p, s, d, ctx) { writeDelay(d.big, inL); return [readDelay(d.big, 10), inR] }`)
    expect(big.ok).toBe(true)
    if (!big.ok) return
    expect(big.compiled.layout.memoryBytes).toBeGreaterThan(14_000_000)
    expect(big.compiled.layout.memoryBytes).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
    // data segment only contains initial state + noise seed, so module stays tiny
    expect(big.compiled.bytes.length).toBeLessThan(100_000)
    expect(WebAssembly.validate(big.compiled.bytes as any)).toBe(true)
  })
})

describe("SLDSP language = PsychoScript DSP subset", () => {
  test("library patches compile, validate, and expose described params", () => {
    expect(patchFiles.length).toBeGreaterThanOrEqual(10)
    for (const file of patchFiles) {
      const src = patchSource(file)
      const r = compileDsl(src)
      expect(r.ok, file).toBe(true)
      if (!r.ok) continue
      expect(WebAssembly.validate(r.compiled.bytes as any), file).toBe(true)
      const mod = new WebAssembly.Module(r.compiled.bytes as any)
      const imports = WebAssembly.Module.imports(mod)
      for (const im of imports) {
        expect(im.module).toBe("env")
        expect(["sin", "cos", "tan", "tanh", "exp", "log", "pow"]).toContain(im.name)
        expect(im.kind).toBe("function")
      }
      const desc = describeDsl(src)
      expect(desc.kind === "instrument" || desc.kind === "effect").toBe(true)
      for (const p of desc.params) {
        expect(typeof p.name).toBe("string")
        expect(p.min).toBeLessThanOrEqual(p.max)
        expect(p.default).toBeGreaterThanOrEqual(p.min)
        expect(p.default).toBeLessThanOrEqual(p.max)
        expect(typeof p.unit).toBe("string")
      }
    }
    const names = patchFiles.map((f) => f.replace(/\.js$/, ""))
    for (const required of ["fm_ep", "808", "reese", "supersaw_pad", "ks_pluck", "metallic_hat", "clap", "wavefold_bass", "granular_texture", "plucked_bell", "tape_wobble", "bitcrush", "gated_reverb"])
      expect(names).toContain(required)
  })

  test("instrument patch single-note peaks at velocity 100 are normalized to [-9, -3] dBFS", () => {
    const db = (x: number): number => 20 * Math.log10(Math.max(x, 1e-12))
    for (const file of patchFiles) {
      const src = patchSource(file)
      const desc = describeDsl(src)
      if (desc.kind !== "instrument") continue
      const dev = createDslDevice({ source: src }, SR)
      const L = new Float32Array(4 * SR)
      const R = new Float32Array(4 * SR)
      dev.process(L, R, { events: [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 3 * SR }] })
      let peak = 0
      for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!))
      const dbPeak = db(peak)
      expect(dbPeak, `${file} peak ${dbPeak.toFixed(2)} dBFS`).toBeGreaterThanOrEqual(-9)
      expect(dbPeak, `${file} peak ${dbPeak.toFixed(2)} dBFS`).toBeLessThanOrEqual(-3)
    }
  })

  test("sandbox: module imports only math functions and instantiates with only them", () => {
    const src = patchSource("fm_ep.js")
    const r = compileDsl(src)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const mod = new WebAssembly.Module(r.compiled.bytes as any)
    const imports = WebAssembly.Module.imports(mod)
    expect(imports.length).toBe(7)
    expect(new Set(imports.map((i) => i.name))).toEqual(new Set(["sin", "cos", "tan", "tanh", "exp", "log", "pow"]))
    const inst = new WebAssembly.Instance(mod, MATH)
    expect(inst.exports.memory).toBeInstanceOf(WebAssembly.Memory)
    expect(typeof inst.exports.process).toBe("function")
    expect(WebAssembly.Module.exports(mod).map((e) => e.name).sort()).toEqual(["memory", "process"])
  })

  test("instrument renders non-silent and bit-identical deterministically", () => {
    const src = patchSource("fm_ep.js")
    const ev = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 4800 }]
    const a = renderInstrument(src, 9600, ev)
    const b = renderInstrument(src, 9600, ev)
    let peak = 0
    let diff = 0
    for (let i = 0; i < a.length; i++) {
      peak = Math.max(peak, Math.abs(a[i]!))
      if (a[i] !== b[i]) diff++
    }
    expect(peak).toBeGreaterThan(0.05)
    expect(diff).toBe(0)
    // different retrigger sequences are deterministic too
    const ev2 = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 1200 }, { offset: 900, pitch: 64, velocity: 90, durationFrames: 1200 }]
    const c = renderInstrument(src, 4800, ev2)
    const d = renderInstrument(src, 4800, ev2)
    expect(c.some((x) => x !== 0)).toBe(true)
    expect(Array.from(c)).toEqual(Array.from(d))
  })

  test("param changes alter output; setParam clamps and validates", () => {
    const src = patchSource("fm_ep.js")
    const ev = [{ offset: 0, pitch: 60, velocity: 100, durationFrames: 2400 }]
    const a = renderInstrument(src, 4800, ev)
    const b = renderInstrument(src, 4800, ev, { index: 9, bright: 1.8 })
    expect(Array.from(a)).not.toEqual(Array.from(b))
    const dev = createDslDevice({ source: src }, SR)
    const c = new Float32Array(1024)
    const d = new Float32Array(1024)
    dev.process(c, d, { events: ev })
    expect(dev.params.index).toBe(3.2)
    dev.setParam("index", 99)
    expect(dev.params.index).toBe(12)
    expect(() => dev.setParam("nope", 1)).toThrow()
    expect(() => dev.setParam("index", NaN)).toThrow()
    const c2 = new Float32Array(1024)
    const d2 = new Float32Array(1024)
    dev.process(c2, d2, { events: ev.map((e) => ({ ...e, offset: 0 })) })
    expect(Array.from(c2)).not.toEqual(Array.from(c))
  })

  test("polyphony allocates voices, steals oldest, and releases notes", () => {
    const src = `const state = { phase: 0 }\nfunction voice(v,p,s,d){ s.phase = fract(s.phase + v.freq/v.sr); return Math.sin(2*Math.PI*s.phase) * adsr(v, 0.001, 0.01, 1, 0.05) * v.vel }`
    const dev = createDslDevice({ source: src }, SR)
    const L = new Float32Array(2048)
    const R = new Float32Array(2048)
    const events = Array.from({ length: 8 }, (_, i) => ({ offset: 0, pitch: 48 + i, velocity: 100, durationFrames: 2400 }))
    dev.process(L, R, { events })
    expect(dev.telemetry().voices).toBe(8)
    const L2 = new Float32Array(4096)
    const R2 = new Float32Array(4096)
    // 9th note steals a voice: still at most 8 active
    dev.process(L2, R2, { events: [{ offset: 0, pitch: 72, velocity: 100, durationFrames: 2400 }] })
    expect(dev.telemetry().voices).toBeLessThanOrEqual(8)
    // after durations + release the voices go quiet
    const L3 = new Float32Array(16384)
    const R3 = new Float32Array(16384)
    dev.process(L3, R3, {})
    expect(dev.telemetry().voices).toBe(0)
  })

  test("delay lines read/write with fractional interpolation", () => {
    // read-before-write: delay N returns the sample N frames earlier
    const delaySrc = `
const delays = { line: 1024 }
function process(inL, inR, p, s, d, ctx) {
  const old = readDelay(d.line, 10)
  writeDelay(d.line, inL)
  return [old, old]
}`
    const input = new Float32Array(64)
    input[0] = 1
    input[20] = 0.5
    const [out] = renderEffect(delaySrc, input)
    for (let i = 0; i < 10; i++) expect(out[i]).toBeCloseTo(0, 7)
    expect(out[10]).toBeCloseTo(1, 6)
    expect(out[30]).toBeCloseTo(0.5, 6)
    // fractional read interpolates between taps (ramp input)
    const fracSrc = `
const delays = { line: 1024 }
function process(inL, inR, p, s, d, ctx) {
  const v = readDelay(d.line, 2.5)
  writeDelay(d.line, inL)
  return [v, v]
}`
    const ramp = new Float32Array(64)
    for (let i = 0; i < ramp.length; i++) ramp[i] = i
    const [fo] = renderEffect(fracSrc, ramp)
    // at frame 5: writes at 0,1,2,3,4; read 2.5 samples behind pointer=5 -> pos 2.5 -> 0.5*2 + 0.5*3 = 2.5
    expect(fo[5]).toBeCloseTo(2.5, 5)
  })

  test("effect mode processes stereo and sidechain", () => {
    const src = `
function process(inL, inR, p, s, d, ctx) {
  const duck = 1 - Math.max(ctx.sidechainL, ctx.sidechainR) * 0.5
  return [inL * duck, inR * duck]
}`
    const dev = createDslDevice({ source: src }, SR)
    const L = new Float32Array(8).fill(1)
    const R = new Float32Array(8).fill(2)
    dev.process(L, R, { sidechain: [new Float32Array(8).fill(1), new Float32Array(8).fill(0)] })
    expect(L[0]).toBeCloseTo(0.5, 6)
    expect(R[0]).toBeCloseTo(1, 6)
  })

  test("compiled WASM matches the PsychoScript interpreter reference within 1e-6", async () => {
    const cases: { file: string; frames: number; durFrames: number; params?: Record<string, number> }[] = [
      { file: "fm_ep.js", frames: 2048, durFrames: 1200 },
      { file: "wavefold_bass.js", frames: 1024, durFrames: 600 },
      { file: "reese.js", frames: 1024, durFrames: 600 },
      { file: "plucked_bell.js", frames: 1024, durFrames: 600 },
    ]
    for (const c of cases) {
      const src = patchSource(c.file)
      const compiled = compileDsl(src)
      expect(compiled.ok, c.file).toBe(true)
      if (!compiled.ok) continue
      const desc = compiled.compiled.description
      const layout = compiled.compiled.layout
      const params: Record<string, number> = {}
      for (const p of desc.params) params[p.name] = c.params?.[p.name] ?? p.default
      const ref = await renderReference(src, compiled.compiled, params, c.frames, c.durFrames)
      const wasm = renderInstrument(src, c.frames, [{ offset: 0, pitch: 60, velocity: 100, durationFrames: c.durFrames }], c.params)
      expect(ref.length).toBe(c.frames)
      let maxDiff = 0
      for (let i = 0; i < c.frames; i++) maxDiff = Math.max(maxDiff, Math.abs(ref[i]! - wasm[i]!))
      expect(maxDiff, `${c.file} max diff ${maxDiff}`).toBeLessThan(1e-6)
    }
  })
})

describe("DSP caching is control-flow safe (F6)", () => {
  test("pass-through returns the right sample for both branch outcomes", () => {
    const src = `function process(inL, inR, p, s, d, ctx) { if (inR > 0) { return [inL, inR] } return [inL, inR] }`
    const [l1, r1] = renderStereo(src, [0.5, 0.25], [-0.25, 0.75])
    expect(Array.from(l1)).toEqual([0.5, 0.25])
    expect(Array.from(r1)).toEqual([-0.25, 0.75])
    const dev = createDslDevice({ source: src }, SR)
    const L = new Float32Array([0.5])
    const R = new Float32Array([-0.25])
    dev.process(L, R, {})
    expect(L[0]).toBe(0.5)
    expect(R[0]).toBe(-0.25)
  })

  test("cached loads survive skipped branches, early returns, ternaries, short-circuits, nested ifs and loops", () => {
    // early return: param cached only inside skipped branch must still be initialized afterwards
    const early = `const params = { gain: { default: 0.5, min: 0, max: 2 } }
function process(inL, inR, p, s, d, ctx) {
  if (inR > 0) { const g = p.gain; return [inL * g, inR] }
  if (inL < 0) { return [p.gain, inR] }
  return [inL * p.gain, inR]
}`
    const [el] = renderStereo(early, [0.5, -0.25], [0.5, -0.25], { gain: 0.4 })
    expect(el[0]).toBeCloseTo(0.2, 6)
    expect(el[1]).toBeCloseTo(0.4, 6)

    // ternary: inL first loaded in the untaken consequent
    const tern = `function process(inL, inR, p, s, d, ctx) {
  return [inR > 0 ? inL + 1 : inL * 0.5, inR]
}`
    const [tl] = renderStereo(tern, [0.5, -0.5], [-0.5, 0.5])
    expect(tl[0]).toBeCloseTo(0.25, 6)
    expect(tl[1]).toBeCloseTo(0.5, 6)

    // && short-circuit: right side (loading inL) skipped, then inL used in the alternate
    const andSrc = `function process(inL, inR, p, s, d, ctx) {
  return [(inR > 0 && inL > 0) ? inL : inL * 0.5, inR]
}`
    const [al] = renderStereo(andSrc, [0.5], [-0.5])
    expect(al[0]).toBeCloseTo(0.25, 6)

    // || short-circuit: right side skipped when left true, then inL used by consequent
    const orSrc = `function process(inL, inR, p, s, d, ctx) {
  return [(inR > 0 || inL > 0) ? inL : 0, inR]
}`
    const [ol] = renderStereo(orSrc, [0.5], [0.5])
    expect(ol[0]).toBeCloseTo(0.5, 6)

    // nested ifs + unrolled loop inside a skipped branch
    const nested = `const params = { gain: { default: 0.5, min: 0, max: 2 }, bias: { default: 0.1, min: -1, max: 1 } }
const state = { x: 0 }
function process(inL, inR, p, s, d, ctx) {
  if (inR > 0) {
    if (inL > 0) {
      for (let i = 0; i < 4; i++) { s.x = fract(s.x + p.gain) }
      return [p.bias, inR]
    }
  }
  return [inL * p.gain + p.bias, inR]
}`
    const [nl] = renderStereo(nested, [0.5], [-0.5], { gain: 0.4, bias: 0.1 })
    expect(nl[0]).toBeCloseTo(0.3, 6)
    const [nl2] = renderStereo(nested, [0.5], [0.5], { gain: 0.4, bias: 0.1 })
    expect(nl2[0]).toBeCloseTo(0.1, 6)

    // voice mode: voice fields and params cached in a skipped branch
    const voiceSrc = `const params = { gain: { default: 0.25, min: 0, max: 2 } }
const state = { x: 0 }
function voice(v, p, s, d) {
  if (v.freq < 10) { return v.freq + p.gain }
  return v.freq * 0 + p.gain
}`
    const devV = createDslDevice({ source: voiceSrc }, SR)
    const VL = new Float32Array(64)
    const VR = new Float32Array(64)
    devV.process(VL, VR, { events: [{ offset: 0, pitch: 69, velocity: 127, durationFrames: 64 }] })
    expect(VL[0]).toBeCloseTo(0.25, 6)
  })

  test("fuzz: 200 seeded random branchy programs match the interpreter within 1e-6", async () => {
    const rand = mulberry32(0x5eed1234)
    const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!
    const consts = ["0", "0.5", "-0.5", "0.25", "-0.25", "1", "-1"]
    const atoms = ["inL", "inR", "p.gain", "p.bias", "s.a", "s.b", "0.5", "-0.25", "0.125"]
    const expr = (depth: number): string => {
      if (depth <= 0 || rand() < 0.35) {
        const base = pick(atoms)
        const r = rand()
        if (r < 0.12) return `Math.sin(${base})`
        if (r < 0.22) return `Math.abs(${base})`
        if (r < 0.30) return `Math.tanh(${base})`
        return base
      }
      const r = rand()
      if (r < 0.72) {
        const op = pick(["+", "-", "*", "/"])
        if (op === "/") return `((${expr(depth - 1)}) / ${pick(["2", "4", "-2"])})`
        return `((${expr(depth - 1)}) ${op} (${expr(depth - 1)}))`
      }
      if (r < 0.86) return `Math.${pick(["min", "max"])}(${expr(depth - 1)}, ${expr(depth - 1)})`
      return `clamp(${expr(depth - 1)}, -2, 2)`
    }
    const boolExpr = (depth: number): string => {
      if (depth <= 0 || rand() < 0.45) return `(${expr(1)} ${pick([">", "<", ">=", "<="])} ${pick(consts)})`
      const r = rand()
      if (r < 0.35) return `((${boolExpr(depth - 1)}) && (${boolExpr(depth - 1)}))`
      if (r < 0.7) return `((${boolExpr(depth - 1)}) || (${boolExpr(depth - 1)}))`
      return `!(${boolExpr(depth - 1)})`
    }
    let localId = 0
    const stmt = (depth: number, allowReturn: boolean): string[] => {
      const r = rand()
      if (r < 0.2) return [`s.${pick(["a", "b"])} = clamp(${expr(2)}, -2, 2)`]
      if (r < 0.3) {
        const n = 2 + Math.floor(rand() * 3)
        return [`for (let i = 0; i < ${n}; i++) { s.b = clamp(s.b + (${expr(1)}) + i * 0.01, -2, 2) }`]
      }
      if (r < 0.38 && allowReturn) {
        return [`if (${boolExpr(1)}) { return [clamp(${expr(2)}, -4, 4), clamp(${expr(2)}, -4, 4)] }`]
      }
      if (depth > 0 && r < 0.8) {
        const tmp = `t${localId++}`
        const lines = [
          `if (${boolExpr(1)}) {`,
          `  const ${tmp} = ${expr(2)}`,
          `  s.a = clamp(s.a + ${tmp}, -2, 2)`,
        ]
        if (rand() < 0.5) lines.push(...stmt(depth - 1, false).map((x) => "  " + x))
        lines.push(`} else {`)
        lines.push(...stmt(depth - 1, false).map((x) => "  " + x))
        lines.push(`}`)
        return lines
      }
      return [`const u${localId++} = ${expr(2)}`, `s.a = clamp(s.a + u${localId - 1} * 0.25, -2, 2)`]
    }
    const makeProgram = (): { src: string; params: Record<string, number> } => {
      localId = 0
      const gain = pick([0.25, 0.5, 0.75, 1.25])
      const bias = pick([-0.5, -0.25, 0.1, 0.3])
      const initA = pick([0, 0.25, -0.25])
      const initB = pick([0, 0.5, -0.5])
      const lines: string[] = [
        `const params = { gain: { default: ${gain}, min: -2, max: 2 }, bias: { default: ${bias}, min: -2, max: 2 } }`,
        `const state = { a: ${initA}, b: ${initB} }`,
        `function process(inL, inR, p, s, d, ctx) {`,
      ]
      const nStmts = 1 + Math.floor(rand() * 3)
      for (let i = 0; i < nStmts; i++) lines.push(...stmt(1, true).map((x) => "  " + x))
      lines.push(`  return [clamp(${rand() < 0.5 ? `(${boolExpr(1)}) ? (${expr(2)}) : (${expr(2)})` : expr(2)}, -4, 4), clamp(${rand() < 0.5 ? `(${boolExpr(1)}) ? (${expr(2)}) : (${expr(2)})` : expr(2)}, -4, 4)]`)
      lines.push(`}`)
      return { src: lines.join("\n"), params: { gain, bias } }
    }
    const frames = 8
    const frameVals = [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75]
    for (let n = 0; n < 200; n++) {
      const { src, params } = makeProgram()
      const c = compileDsl(src)
      expect(c.ok, `fuzz #${n} compile failed: ${c.ok ? "" : JSON.stringify(c.error)}\n${src}`).toBe(true)
      if (!c.ok) continue
      const inL = Array.from({ length: frames }, () => pick(frameVals))
      const inR = Array.from({ length: frames }, () => pick(frameVals))
      const ref = await renderEffectReference(src, c.compiled, params, inL, inR)
      const dev = createDslDevice({ source: src, params }, SR)
      const L = Float32Array.from(inL)
      const R = Float32Array.from(inR)
      dev.process(L, R, {})
      let maxDiff = 0
      for (let i = 0; i < frames; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(ref[0][i]! - L[i]!), Math.abs(ref[1][i]! - R[i]!))
      }
      expect(maxDiff, `fuzz #${n} max diff ${maxDiff}\n${src}`).toBeLessThan(1e-6)
    }
  })
})

// Slow reference execution: source definitions run unmodified in the PsychoScript
// interpreter; built-ins are JS host globals. Harness drives one voice for N frames.
async function renderReference(
  source: string,
  compiled: { layout: { delays: { name: string; max: number }[]; params: { name: string; default: number }[] } },
  params: Record<string, number>,
  frames: number,
  durFrames: number,
): Promise<number[]> {
  const delayHandles = new Map<number, { buf: Float64Array; ptr: number; max: number }>()
  compiled.layout.delays.forEach((d, i) => delayHandles.set(i, { buf: new Float64Array(d.max), ptr: 0, max: d.max }))
  let seed = 2654435761
  const fract = (x: number): number => x - Math.floor(x)
  const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))
  const polyblep = (t: number, dt: number): number => {
    if (dt > 0) {
      if (t < dt) { const u = t / dt; return u + u - u * u - 1 }
      if (t > 1 - dt) { const u = (t - 1) / dt; return u * u + u + u + 1 }
    }
    return 0
  }
  const saw = (p: number, dt: number): number => 2 * p - 1 - polyblep(p, dt)
  const square = (p: number, dt: number): number => (p < 0.5 ? 1 : -1) + polyblep(p, dt) - polyblep(fract(p + 0.5), dt)
  const tri = (p: number, _dt: number): number => 1 - 4 * Math.abs(fract(p + 0.25) - 0.5)
  const getDelay = (id: number) => {
    const d = delayHandles.get(Number(id))
    if (!d) throw new Error(`bad delay handle ${id}`)
    return d
  }
  const noise = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 1) / 2147483648 - 1
  }
  const adsr = (v: any, a: number, d: number, sus: number, r: number): number => {
    const age = Number(v.age)
    const dur = Number(v.durS)
    let val = 0
    if (age < dur) {
      if (age < a) val = a > 0 ? age / a : 1
      else if (age < a + d) val = d > 0 ? 1 - (1 - sus) * (age - a) / d : sus
      else val = sus
    } else {
      let held = 0
      if (dur < a) held = a > 0 ? dur / a : 1
      else if (dur < a + d) held = d > 0 ? 1 - (1 - sus) * (dur - a) / d : sus
      else held = sus
      if (r > 0 && age < dur + r) val = held * (1 - (age - dur) / r)
    }
    return val
  }
  const readDelay = (id: number, samples: number): number => {
    const d = getDelay(id)
    const s = clamp(Number(samples), 0, d.max - 1)
    let pos = d.ptr - s
    pos -= d.max * Math.floor(pos / d.max)
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const i1 = (i0 + 1) % d.max
    return d.buf[i0]! * (1 - frac) + d.buf[i1]! * frac
  }
  const writeDelay = (id: number, x: number): number => {
    const d = getDelay(id)
    d.buf[d.ptr] = x
    d.ptr = (d.ptr + 1) % d.max
    return x
  }
  const sr = SR
  const durS = durFrames / sr
  const delayInit = compiled.layout.delays.map((d, i) => `${d.name}: delayHandle(${i})`).join(", ")
  const harness = `
const p = ${JSON.stringify(params)}
const d = { ${delayInit} }
const out = []
const sr = ${sr}
const durS = ${durS}
const v = { freq: 440 * Math.pow(2, (60 - 69) / 12), gate: 1, vel: 100 / 127, age: 0, sr: sr, bpm: 120, durS: durS }
for (let i = 0; i < ${frames}; i++) {
  v.age = i / sr
  v.gate = i < ${durFrames} ? 1 : 0
  out.push(voice(v, p, state, d))
}
return out
`
  const vm = Runtime.make({
    limits: { timeoutMs: 10000, maxOutputBytes: 2_000_000 },
    globals: () => ({
      fract: Host.fn(([x]) => fract(Number(x))),
      clamp: Host.fn(([x, lo, hi]) => clamp(Number(x), Number(lo), Number(hi))),
      saw: Host.fn(([p, dt]) => saw(Number(p), Number(dt))),
      square: Host.fn(([p, dt]) => square(Number(p), Number(dt))),
      tri: Host.fn(([p, dt]) => tri(Number(p), Number(dt))),
      noise: Host.fn(() => noise()),
      adsr: Host.fn(([v, a, d, s, r]) => adsr(v, Number(a), Number(d), Number(s), Number(r))),
      readDelay: Host.fn(([id, n]) => readDelay(Number(id), Number(n))),
      writeDelay: Host.fn(([id, x]) => writeDelay(Number(id), Number(x))),
      delayHandle: Host.fn(([i]) => Number(i)),
    }),
  })
  const res = await vm.execute(source + "\n" + harness)
  if (!res.ok) throw new Error(`reference interpreter failed: ${res.error.message}`)
  return res.value as number[]
}

async function renderEffectReference(
  source: string,
  compiled: { layout: { delays: { name: string; max: number }[]; params: { name: string; default: number }[] } },
  params: Record<string, number>,
  inputL: number[],
  inputR: number[],
): Promise<[number[], number[]]> {
  const delayHandles = new Map<number, { buf: Float64Array; ptr: number; max: number }>()
  compiled.layout.delays.forEach((d, i) => delayHandles.set(i, { buf: new Float64Array(d.max), ptr: 0, max: d.max }))
  let seed = 12345
  const fract = (x: number): number => x - Math.floor(x)
  const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))
  const polyblep = (t: number, dt: number): number => {
    if (dt > 0) {
      if (t < dt) { const u = t / dt; return u + u - u * u - 1 }
      if (t > 1 - dt) { const u = (t - 1) / dt; return u * u + u + u + 1 }
    }
    return 0
  }
  const saw = (p: number, dt: number): number => 2 * p - 1 - polyblep(p, dt)
  const square = (p: number, dt: number): number => (p < 0.5 ? 1 : -1) + polyblep(p, dt) - polyblep(fract(p + 0.5), dt)
  const tri = (p: number, _dt: number): number => 1 - 4 * Math.abs(fract(p + 0.25) - 0.5)
  const getDelay = (id: number) => {
    const d = delayHandles.get(Number(id))
    if (!d) throw new Error(`bad delay handle ${id}`)
    return d
  }
  const noise = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 1) / 2147483648 - 1
  }
  const readDelay = (id: number, samples: number): number => {
    const d = getDelay(id)
    const sm = clamp(Number(samples), 0, d.max - 1)
    let pos = d.ptr - sm
    pos -= d.max * Math.floor(pos / d.max)
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const i1 = (i0 + 1) % d.max
    return d.buf[i0]! * (1 - frac) + d.buf[i1]! * frac
  }
  const writeDelay = (id: number, x: number): number => {
    const d = getDelay(id)
    d.buf[d.ptr] = x
    d.ptr = (d.ptr + 1) % d.max
    return x
  }
  const delayInit = compiled.layout.delays.map((d, i) => `${d.name}: delayHandle(${i})`).join(", ")
  const harness = `
const p = ${JSON.stringify(params)}
const d = { ${delayInit} }
const ctxVal = { sr: ${SR}, bpm: 120, sidechainL: 0, sidechainR: 0 }
const inL = ${JSON.stringify(inputL)}
const inR = ${JSON.stringify(inputR)}
const outL = []
const outR = []
for (let i = 0; i < ${inputL.length}; i++) {
  const r = process(inL[i], inR[i], p, state, d, ctxVal)
  outL.push(r[0])
  outR.push(r[1])
}
return [outL, outR]
`
  const vm = Runtime.make({
    limits: { timeoutMs: 10000, maxOutputBytes: 2_000_000 },
    globals: () => ({
      fract: Host.fn(([x]) => fract(Number(x))),
      clamp: Host.fn(([x, lo, hi]) => clamp(Number(x), Number(lo), Number(hi))),
      saw: Host.fn(([p, dt]) => saw(Number(p), Number(dt))),
      square: Host.fn(([p, dt]) => square(Number(p), Number(dt))),
      tri: Host.fn(([p, dt]) => tri(Number(p), Number(dt))),
      noise: Host.fn(() => noise()),
      adsr: Host.fn(() => 0),
      readDelay: Host.fn(([id, n]) => readDelay(Number(id), Number(n))),
      writeDelay: Host.fn(([id, x]) => writeDelay(Number(id), Number(x))),
      delayHandle: Host.fn(([i]) => Number(i)),
    }),
  })
  const res = await vm.execute(source + "\n" + harness)
  if (!res.ok) throw new Error(`effect reference interpreter failed: ${res.error.message}`)
  return res.value as [number[], number[]]
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---- spectral distinctness ------------------------------------------------

function fftMag(samples: Float32Array): Float64Array {
  const n = 1
  let size = 1
  while (size * 2 <= samples.length) size *= 2
  const N = Math.min(size, 16384)
  const re = new Float64Array(N)
  const im = new Float64Array(N)
  for (let i = 0; i < N; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1))
    re[i] = samples[i]! * w
  }
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < N; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k]!
        const ui = im[i + k]!
        const vr = re[i + k + len / 2]! * cr - im[i + k + len / 2]! * ci
        const vi = re[i + k + len / 2]! * ci + im[i + k + len / 2]! * cr
        re[i + k] = ur + vr
        im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr
        im[i + k + len / 2] = ui - vi
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
  const mag = new Float64Array(N / 2)
  for (let i = 0; i < N / 2; i++) mag[i] = Math.hypot(re[i]!, im[i]!)
  return mag
}

function fingerprint(samples: Float32Array): number[] {
  const mag = fftMag(samples)
  const N = samples.length
  let sum = 0
  let weighted = 0
  let logSum = 0
  let low = 0
  let mid = 0
  let high = 0
  const eps = 1e-12
  let bins = 0
  for (let i = 1; i < mag.length; i++) {
    const f = (i * SR) / N
    const m = mag[i]!
    sum += m
    weighted += f * m
    logSum += Math.log(m + eps)
    bins++
    if (f < 300) low += m
    else if (f < 2500) mid += m
    else high += m
  }
  const centroid = sum > 0 ? weighted / sum : 1
  const flatness = sum > 0 ? Math.exp(logSum / bins) / (sum / bins) : 0
  return [
    Math.log2(Math.max(centroid, 20) / 100),
    flatness * 2,
    low / (sum + eps),
    mid / (sum + eps),
    high / (sum + eps),
  ]
}

function distance(a: number[], b: number[]): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += (a[i]! - b[i]!) ** 2
  return Math.sqrt(s)
}

describe("library timbre distinctness", () => {
  test("instrument patches are spectrally distinct pairwise", () => {
    const instruments = patchFiles.filter((f) => compileDsl(patchSource(f)).ok && (compileDsl(patchSource(f)).ok && (compileDsl(patchSource(f)) as any).compiled.description.kind === "instrument"))
    expect(instruments.length).toBeGreaterThanOrEqual(10)
    const fps: { name: string; fp: number[] }[] = []
    for (const file of instruments) {
      const out = renderInstrument(patchSource(file), 16384, [{ offset: 0, pitch: 60, velocity: 110, durationFrames: 8000 }])
      fps.push({ name: file, fp: fingerprint(out) })
    }
    let minDist = Infinity
    let minPair = ""
    for (let i = 0; i < fps.length; i++) {
      for (let j = i + 1; j < fps.length; j++) {
        const d = distance(fps[i]!.fp, fps[j]!.fp)
        if (d < minDist) { minDist = d; minPair = `${fps[i]!.name} vs ${fps[j]!.name}` }
      }
    }
    // deterministic renders; threshold sits below the closest real pair (~0.19) with margin
    expect(minDist, `closest pair ${minPair}: ${minDist.toFixed(4)}`).toBeGreaterThan(0.08)
  })
})

describe("FM EP 8-voice render correctness", () => {
  test("renders, is non-silent, and is deterministic", () => {
    const src = patchSource("fm_ep.js")
    const events = Array.from({ length: 8 }, (_, i) => ({
      offset: 0,
      pitch: 48 + i * 2,
      velocity: 96,
      durationFrames: 48000,
    }))
    const run = () => {
      const dev = createDslDevice({ source: src }, SR)
      const L = new Float32Array(48000)
      const R = new Float32Array(48000)
      dev.process(L, R, { events })
      return { L, R, telemetry: dev.telemetry() }
    }
    const a = run()
    const b = run()
    let peak = 0
    let identical = true
    for (let i = 0; i < a.L.length; i++) {
      peak = Math.max(peak, Math.abs(a.L[i]!), Math.abs(a.R[i]!))
      if (a.L[i] !== b.L[i] || a.R[i] !== b.R[i]) identical = false
    }
    expect(identical).toBe(true)
    expect(peak).toBeGreaterThan(0.001)
    expect(a.telemetry.voices).toBe(8)
    expect(a.telemetry.calls).toBe(1)
  })
})

describe("generated assets", () => {
  test("psychoscript one-shot, stereo and wavetable with provenance", async () => {
    const script = `
const sr = sampleRate()
const n = length()
const out = []
for (let i = 0; i < n; i++) out.push(Math.sin(2 * Math.PI * 220 * i / sr) * 0.5)
return out
`
    const a = await generateAsset(script, { lengthS: 0.01 })
    expect(a.wav[0]).toBe(0x52) // RIFF
    expect(a.wav[1]).toBe(0x49)
    const wav = decodeWav(a.wav)
    expect(wav.sampleRate).toBe(48000)
    expect(wav.channels.length).toBe(1)
    expect(wav.channels[0]!.length).toBe(480)
    expect(Math.abs(wav.channels[0]![60]!)).toBeGreaterThan(0.01)
    expect(a.meta.source).toBe("generated")
    expect(a.meta.engine).toBe("psychoscript")
    expect(a.meta.sourceDigest).toMatch(/^[0-9a-f]{64}$/)
    const b = await generateAsset(script, { lengthS: 0.01 })
    expect(b.meta.sourceDigest).toBe(a.meta.sourceDigest)
    expect(Array.from(b.wav)).toEqual(Array.from(a.wav))

    const stereo = await generateAsset(`
const sr = sampleRate(); const n = length();
const l = []; const r = [];
for (let i = 0; i < n; i++) { l.push(Math.sin(i * 0.1)); r.push(Math.cos(i * 0.1)) }
return [l, r]
`, { lengthS: 0.002 })
    const sw = decodeWav(stereo.wav)
    expect(sw.channels.length).toBe(2)
    expect(sw.channels[1]![0]).not.toBe(sw.channels[0]![0])

    const wt = await generateAsset(`
const frames = 2; const size = 2048; const out = [];
for (let f = 0; f < frames; f++) {
  for (let i = 0; i < size; i++) out.push(Math.sin(2 * Math.PI * i / size * (f + 1)))
}
return out
`, { kind: "wavetable", frames: 2 })
    expect(wt.meta.wavetable).toEqual({ frameSize: 2048, frames: 2 })
    const ww = decodeWav(wt.wav)
    expect(ww.channels[0]!.length).toBe(4096)
    expect(wt.meta.frames).toBe(4096)

    const nested = await generateAsset(`
const rows = [];
for (let f = 0; f < 2; f++) {
  const row = [];
  for (let i = 0; i < 2048; i++) row.push(Math.sin(i * 0.01 * (f + 1)))
  rows.push(row)
}
return rows
`, { kind: "wavetable", frames: 2 })
    expect(nested.meta.wavetable).toEqual({ frameSize: 2048, frames: 2 })
  })

  test("dsp-wasm one-shot and impulse response", async () => {
    const src = patchSource("fm_ep.js")
    const a = await generateAsset(src, { engine: "dsp-wasm", lengthS: 0.02, pitch: 60, velocity: 100 })
    const wav = decodeWav(a.wav)
    expect(wav.sampleRate).toBe(48000)
    expect(a.meta.source).toBe("generated")
    expect(a.meta.engine).toBe("dsp-wasm")
    expect(a.meta.sourceDigest).toMatch(/^[0-9a-f]{64}$/)
    let peak = 0
    for (const x of wav.channels[0]!) peak = Math.max(peak, Math.abs(x))
    expect(peak).toBeGreaterThan(0.001)
    // same source -> same digest and WAV
    const a2 = await generateAsset(src, { engine: "dsp-wasm", lengthS: 0.02, pitch: 60, velocity: 100 })
    expect(Array.from(a2.wav)).toEqual(Array.from(a.wav))

    const irSrc = `
function process(inL, inR, p, s, d, ctx) {
  return [inL * 0.5, inR * 0.25]
}`
    const ir = await generateAsset(irSrc, { engine: "dsp-wasm", kind: "ir", lengthS: 0.001 })
    const iw = decodeWav(ir.wav)
    expect(iw.channels.length).toBe(2)
    expect(iw.channels[0]![0]).toBeCloseTo(0.5, 5)
    expect(iw.channels[1]![0]).toBeCloseTo(0.25, 5)
  })

  test("limits, errors, and provenance digest changes", async () => {
    const s1 = "const n = length(); const out = []; for (let i = 0; i < n; i++) out.push(0.1); return out"
    const s2 = "const n = length(); const out = []; for (let i = 0; i < n; i++) out.push(0.2); return out"
    const a = await generateAsset(s1, { lengthS: 0.001 })
    const b = await generateAsset(s2, { lengthS: 0.001 })
    expect(a.meta.sourceDigest).not.toBe(b.meta.sourceDigest)
    await expect(generateAsset(s1, { lengthS: 11 })).rejects.toThrow()
    await expect(generateAsset(`\nfunction voice(v,p,s,d){ return p.missing }`, { engine: "dsp-wasm" })).rejects.toThrow(DslCompileError)
    const wtFlat = await generateAsset(s1, { kind: "wavetable", frames: 2 })
    expect(wtFlat.meta.wavetable).toEqual({ frameSize: 2048, frames: 2 })
    await expect(generateAsset(`return [1, 2, 3]`, { kind: "wavetable", frames: 1 })).rejects.toThrow()
    await expect(generateAsset(`return "hi"`, { lengthS: 0.001 })).rejects.toThrow()
    await expect(generateAsset(`const n = length(); const out = []; for (let i = 0; i < n; i++) out.push(0.1); return out`, { lengthS: 11 })).rejects.toThrow()
  })
})
