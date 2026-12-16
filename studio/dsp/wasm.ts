// studio/dsp/wasm.ts — minimal WebAssembly binary encoder + assembler.
// Only what the DSP compiler needs: types, math imports, one memory, f64/i32 code.
export const I32 = 0x7f
export const F64 = 0x7c
export const VOID = 0x40

export function uleb(n: number): number[] {
  const out: number[] = []
  let v = n >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v !== 0) b |= 0x80
    out.push(b)
  } while (v !== 0)
  return out
}

export function sleb(n: number): number[] {
  const out: number[] = []
  let v = n | 0
  let more = true
  while (more) {
    let b = v & 0x7f
    v >>= 7
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false
    else b |= 0x80
    out.push(b)
  }
  return out
}

const enc = new TextEncoder()
const f64Scratch = new DataView(new ArrayBuffer(8))
function str(s: string): number[] {
  const b = enc.encode(s)
  return [...uleb(b.length), ...b]
}
function section(id: number, payload: number[]): number[] {
  const head = uleb(payload.length)
  const out = new Array<number>(1 + head.length + payload.length)
  out[0] = id
  for (let i = 0; i < head.length; i++) out[1 + i] = head[i]!
  for (let i = 0; i < payload.length; i++) out[1 + head.length + i] = payload[i]!
  return out
}
const pushAll = (out: number[], xs: number[]): void => {
  for (let i = 0; i < xs.length; i++) out.push(xs[i]!)
}

export interface FuncBody {
  typeIdx: number
  paramsTypes: number[] // valtype per param (already counted before locals)
  localTypes: number[]
  code: number[]
}

/** Structured instruction emitter over a byte buffer. */
export class Asm {
  code: number[] = []
  /** Control frames: kind + optional label. Branch depth computed from open frames. */
  private ctrl: { kind: "block" | "loop" | "if"; label?: string }[] = []
  localTypes: number[] = []
  private paramCount: number

  constructor(paramCount: number) {
    this.paramCount = paramCount
  }

  newLocal(type: number = F64): number {
    this.localTypes.push(type)
    return this.paramCount + this.localTypes.length - 1
  }

  bytes(bs: number[] | Uint8Array): void {
    for (const b of bs) this.code.push(b)
  }
  op(b: number): void { this.code.push(b) }
  i32Const(v: number): void { this.op(0x41); this.bytes(sleb(v)) }
  f64Const(v: number): void {
    this.op(0x44)
    f64Scratch.setFloat64(0, v, true)
    for (let i = 0; i < 8; i++) this.code.push(f64Scratch.getUint8(i))
  }
  localGet(i: number): void { this.op(0x20); this.bytes(uleb(i)) }
  localSet(i: number): void { this.op(0x21); this.bytes(uleb(i)) }
  localTee(i: number): void { this.op(0x22); this.bytes(uleb(i)) }
  call(i: number): void { this.op(0x10); this.bytes(uleb(i)) }
  loadI32(offset = 0, align = 2): void { this.op(0x28); this.bytes(uleb(align)); this.bytes(uleb(offset)) }
  loadF64(offset = 0, align = 3): void { this.op(0x2b); this.bytes(uleb(align)); this.bytes(uleb(offset)) }
  storeI32(offset = 0, align = 2): void { this.op(0x36); this.bytes(uleb(align)); this.bytes(uleb(offset)) }
  storeF64(offset = 0, align = 3): void { this.op(0x39); this.bytes(uleb(align)); this.bytes(uleb(offset)) }
  localAddr(idx: number, scale = 8): void {
    // idx*scale on the stack
    this.localGet(idx)
    if (scale === 8) { this.op(0x41); this.bytes(sleb(8)); this.op(0x6c) }
    else if (scale !== 1) { this.op(0x41); this.bytes(sleb(scale)); this.op(0x6c) }
  }

  block(label?: string, resultType?: number): void {
    this.op(0x02); this.bytes([resultType ?? VOID])
    this.ctrl.push({ kind: "block", label })
  }
  loop(label?: string): void {
    this.op(0x03); this.op(VOID)
    this.ctrl.push({ kind: "loop", label })
  }
  if(resultType?: number): void {
    this.op(0x04); this.bytes([resultType ?? VOID])
    this.ctrl.push({ kind: "if" })
  }
  else(): void { this.op(0x05) }
  end(): void {
    if (this.ctrl.length === 0) throw new Error("wasm assembler: unbalanced end")
    this.ctrl.pop()
    this.op(0x0b)
  }
  private depth(label: string): number {
    for (let i = this.ctrl.length - 1; i >= 0; i--)
      if (this.ctrl[i]!.label === label) return this.ctrl.length - 1 - i
    throw new Error(`wasm assembler: unknown label ${label}`)
  }
  br(label: string): void { this.op(0x0c); this.bytes(uleb(this.depth(label))) }
  brIf(label: string): void { this.op(0x0d); this.bytes(uleb(this.depth(label))) }
  brDepth(d: number): void { this.op(0x0c); this.bytes(uleb(d)) }
  brIfDepth(d: number): void { this.op(0x0d); this.bytes(uleb(d)) }
  ret(): void { this.op(0x0f) }
  drop(): void { this.op(0x1a) }

  // value helpers (operate on wasm stack)
  add(): void { this.op(0xa0) }
  sub(): void { this.op(0xa1) }
  mul(): void { this.op(0xa2) }
  div(): void { this.op(0xa3) }
  fmod(): void { // a - trunc(a / b) * b
    // stack: a, b -> (need a twice; use a temp local)
    const a = this.newLocal()
    const b = this.newLocal()
    this.localSet(b); this.localSet(a)
    this.localGet(a); this.localGet(a); this.localGet(b); this.div(); this.op(0x9d); this.localGet(b); this.mul(); this.sub()
  }
  fneg(): void { this.op(0x9a) }
  fabs(): void { this.op(0x99) }
  ffloor(): void { this.op(0x9c) }
  fceil(): void { this.op(0x9b) }
  fsqrt(): void { this.op(0x9f) }
  fmin(): void { this.op(0xa4) }
  fmax(): void { this.op(0xa5) }
  fcmp(op: string): void {
    const map: Record<string, number> = { "<": 0x63, ">": 0x64, "<=": 0x65, ">=": 0x66, "==": 0x61, "!=": 0x62 }
    const opc = map[op]
    if (opc === undefined) throw new Error(`bad fcmp ${op}`)
    this.op(opc)
  }
  i32ToF64(): void { this.op(0xb7) }
  f64ToI32(): void { this.op(0xfc); this.op(0x02) } // trunc_sat
}

export class WasmBuilder {
  private types: { params: number[]; results: number[] }[] = []
  private typeMap = new Map<string, number>()
  imports: { module: string; name: string; typeIdx: number; kind: "func" }[] = []
  funcs: FuncBody[] = []
  exports: { name: string; kind: "func" | "memory"; index: number }[] = []
  importsCount = 0
  memoryPages = 1
  memoryMaxPages = 1
  memoryBytes = 0
  /** When set, linear memory is imported (caller-owned, any size >= 1 page) instead of declared. */
  importMemory: { module: string; name: string } | undefined
  data: { offset: number; bytes: Uint8Array } | undefined

  typeIdx(params: number[], results: number[]): number {
    const key = `${params.join(",")}>${results.join(",")}`
    const hit = this.typeMap.get(key)
    if (hit !== undefined) return hit
    const idx = this.types.length
    this.types.push({ params, results })
    this.typeMap.set(key, idx)
    return idx
  }
  addImport(module: string, name: string, params: number[], results: number[]): number {
    const typeIdx = this.typeIdx(params, results)
    const funcIdx = this.importsCount
    this.importsCount++
    this.imports.push({ module, name, typeIdx, kind: "func" })
    return funcIdx
  }
  addFunc(typeIdx: number, params: number[], asm: Asm): number {
    const funcIdx = this.importsCount + this.funcs.length
    this.funcs.push({ typeIdx, paramsTypes: params, localTypes: [...asm.localTypes], code: asm.code })
    return funcIdx
  }
  encode(): Uint8Array {
    const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
    // type
    const t: number[] = [...uleb(this.types.length)]
    for (const ft of this.types) t.push(0x60, ...uleb(ft.params.length), ...ft.params, ...uleb(ft.results.length), ...ft.results)
    pushAll(out, section(1, t))
    // import
    if (this.imports.length || this.importMemory) {
      const im: number[] = [...uleb(this.imports.length + (this.importMemory ? 1 : 0))]
      for (const i of this.imports) { pushAll(im, str(i.module)); pushAll(im, str(i.name)); im.push(0x00); pushAll(im, uleb(i.typeIdx)) }
      if (this.importMemory) { pushAll(im, str(this.importMemory.module)); pushAll(im, str(this.importMemory.name)); im.push(0x02, 0x00, 1) }
      pushAll(out, section(2, im))
    }
    // function
    const fn: number[] = [...uleb(this.funcs.length)]
    for (const f of this.funcs) pushAll(fn, uleb(f.typeIdx))
    pushAll(out, section(3, fn))
    // memory (min + max)
    if (!this.importMemory) pushAll(out, section(5, [1, 0x01, ...uleb(this.memoryPages), ...uleb(this.memoryMaxPages)]))
    // export
    const ex: number[] = [...uleb(this.exports.length)]
    for (const e of this.exports) { pushAll(ex, str(e.name)); ex.push(e.kind === "func" ? 0x00 : 0x02); pushAll(ex, uleb(e.index)) }
    pushAll(out, section(7, ex))
    // code
    const code: number[] = [...uleb(this.funcs.length)]
    for (const f of this.funcs) {
      const body: number[] = []
      // local declarations in exact allocation order (indices depend on it)
      const groups: { type: number; count: number }[] = []
      for (const lt of f.localTypes) {
        const last = groups[groups.length - 1]
        if (last && last.type === lt) last.count++
        else groups.push({ type: lt, count: 1 })
      }
      pushAll(body, uleb(groups.length))
      for (const g of groups) { pushAll(body, uleb(g.count)); body.push(g.type) }
      pushAll(body, f.code); body.push(0x0b)
      pushAll(code, uleb(body.length)); pushAll(code, body)
    }
    pushAll(out, section(10, code))
    // data
    if (this.data) {
      const d: number[] = [1, 0x00, 0x41, ...sleb(this.data.offset), 0x0b, ...uleb(this.data.bytes.length), ...this.data.bytes]
      pushAll(out, section(11, d))
    }
    return new Uint8Array(out)
  }
}
