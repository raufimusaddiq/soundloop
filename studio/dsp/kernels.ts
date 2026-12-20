// studio/dsp/kernels.ts — compiled WebAssembly hot kernels for the heaviest stock devices.
// Emitted in-process with WasmBuilder (no toolchain, no checked-in binary): one module, three kernels
//   fft   radix-2 complex FFT, in place (stock.convolver)
//   mac   partition spectral multiply-accumulate over the input-spectrum history (stock.convolver)
//   fdn   8-line Hadamard FDN block with modulated Catmull-Rom delay reads (stock.reverb v2)
//   mb3/mb4  LR4 crossover tree + all-pass compensation + band envelope compressors (stock.multiband)
// A `Heap` is a per-device state region (slab-pooled wasm memory, or a plain ArrayBuffer for the pure-TS reference);
// devices lay out their state once and run the same code in either mode, so differential tests compare
// identical state. The module is compiled once and instantiated once per slab.
import { Asm, F64, I32, WasmBuilder } from "./wasm.ts"

export type KernelMode = "wasm" | "ts"
export interface KernelExports {
  fft(re: number, im: number, rev: number, cos: number, sin: number, n: number, inverse: number): void
  mac(hist: number, spec: number, accRe: number, accIm: number, size: number, nParts: number, histPos: number, histFilled: number): void
  fdn(lines: number, state: number, mid: number, side: number, outL: number, outR: number, n: number, wp: number, N: number, damp: number, modInc: number, modDepth: number): number
  mb3(state: number, l: number, r: number, worst: number, n: number, mix: number): void
  mb4(state: number, l: number, r: number, worst: number, n: number, mix: number): void
}

// ---- code generation ---------------------------------------------------------
const ADD = 0x6a, SUB = 0x6b, MUL = 0x6c, DIVU = 0x6e, SHL = 0x74, SHRU = 0x76
const EQZ = 0x45, EQ = 0x46, LTS = 0x48, GTU = 0x4b, GEU = 0x4f, GES = 0x4e, LTU = 0x49
const SELECT = 0x1b, TRUNC = 0x9d
const FLUSH = 1e-25 // -500 dBFS block-end denormal flush threshold (shared by all kernels)

/** Small i32/f64 stack-code helpers over Asm. Addresses are byte offsets into the heap. */
class Gen {
  constructor(readonly a: Asm) {}
  get = (l: number): void => this.a.localGet(l)
  set = (l: number): void => this.a.localSet(l)
  i = (v: number): void => this.a.i32Const(v)
  f = (v: number): void => this.a.f64Const(v)
  op = (o: number): void => this.a.op(o)
  /** push base + idx*2^shift (i32) */
  ea(base: number, idx: number, shift: number): void { this.get(base); this.get(idx); this.i(shift); this.op(SHL); this.op(ADD) }
  ld(base: number, idx: number, off = 0): void { this.ea(base, idx, 3); this.a.loadF64(off) }
  st(base: number, idx: number, value: () => void, off = 0): void { this.ea(base, idx, 3); value(); this.a.storeF64(off) }
  inc(l: number, by = 1): void { this.get(l); this.i(by); this.op(ADD); this.set(l) }
  /** for (l = 0; l <cmp> limit; l += step) body — `exit` pushes the loop-exit condition. */
  loop(label: string, exit: () => void, body: () => void): void {
    this.a.block(label + "d"); this.a.loop(label)
    exit(); this.a.brIf(label + "d")
    body()
    this.a.br(label)
    this.a.end(); this.a.end()
  }
  if(cond: () => void, then: () => void, els?: () => void): void {
    cond(); this.a.if()
    then()
    if (els) { this.a.else(); els() }
    this.a.end()
  }
}

function emitSin2Pi(b: WasmBuilder): number {
  // sin(2*pi*p) for p in [0,1): fold to [-1/4,1/4], then a degree-23 Taylor polynomial (|err| < 1e-18).
  const a = new Asm(1), g = new Gen(a)
  const q = a.newLocal(), x2 = a.newLocal(), r = a.newLocal()
  g.get(0); g.set(q)
  g.if(() => { g.get(q); g.f(0.5); a.fcmp(">") }, () => { g.get(q); g.f(1); a.sub(); g.set(q) })
  g.if(() => { g.get(q); g.f(0.25); a.fcmp(">") }, () => { g.f(0.5); g.get(q); a.sub(); g.set(q) },
    () => g.if(() => { g.get(q); g.f(-0.25); a.fcmp("<") }, () => { g.f(-0.5); g.get(q); a.sub(); g.set(q) }))
  g.get(q); g.f(2 * Math.PI); a.mul(); g.set(q) // x
  g.get(q); g.get(q); a.mul(); g.set(x2)
  const J = 11
  const c: number[] = []
  let fact = 1
  for (let j = 0; j <= J; j++) { if (j) fact *= (2 * j) * (2 * j + 1); c.push((j % 2 ? -1 : 1) / fact) }
  g.f(c[J]!); g.set(r)
  for (let j = J - 1; j >= 0; j--) { g.get(r); g.get(x2); a.mul(); g.f(c[j]!); a.add(); g.set(r) }
  g.get(q); g.get(r); a.mul()
  return b.addFunc(b.typeIdx([F64], [F64]), [F64], a)
}

function emitFft(b: WasmBuilder): number {
  const a = new Asm(7), g = new Gen(a)
  const [RE, IM, REV, COS, SIN, N, INV] = [0, 1, 2, 3, 4, 5, 6]
  const i = a.newLocal(I32), j = a.newLocal(I32), size = a.newLocal(I32), half = a.newLocal(I32), step = a.newLocal(I32)
  const k = a.newLocal(I32), tw = a.newLocal(I32), ia = a.newLocal(I32), ib = a.newLocal(I32)
  const t = a.newLocal(), wr = a.newLocal(), wi = a.newLocal(), xr = a.newLocal(), xi = a.newLocal(), ur = a.newLocal(), ui = a.newLocal(), sg = a.newLocal()
  // bit-reversal permutation
  g.i(0); g.set(i)
  g.loop("br", () => { g.get(i); g.get(N); g.op(GEU) }, () => {
    g.get(REV); g.get(i); g.i(2); g.op(SHL); g.op(ADD); a.loadI32(); g.set(j)
    g.if(() => { g.get(i); g.get(j); g.op(LTU) }, () => {
      for (const base of [RE, IM]) {
        g.ld(base, i); g.set(t)
        g.st(base, i, () => g.ld(base, j))
        g.st(base, j, () => g.get(t))
      }
    })
    g.inc(i)
  })
  // sg = inverse ? -1 : 1 (exact sign flip of the sine twiddle)
  g.get(INV); a.i32ToF64(); g.f(-2); a.mul(); g.f(1); a.add(); g.set(sg)
  g.i(2); g.set(size)
  g.loop("sz", () => { g.get(size); g.get(N); g.op(GTU) }, () => {
    g.get(size); g.i(1); g.op(SHRU); g.set(half)
    g.get(N); g.get(size); g.op(DIVU); g.set(step)
    g.i(0); g.set(i)
    g.loop("bl", () => { g.get(i); g.get(N); g.op(GEU) }, () => {
      g.i(0); g.set(k); g.i(0); g.set(tw)
      g.loop("bf", () => { g.get(k); g.get(half); g.op(GEU) }, () => {
        g.ld(COS, tw); g.set(wr)
        g.ld(SIN, tw); g.get(sg); a.mul(); g.set(wi)
        g.get(i); g.get(k); g.op(ADD); g.set(ia)
        g.get(ia); g.get(half); g.op(ADD); g.set(ib)
        g.ld(RE, ib); g.get(wr); a.mul(); g.ld(IM, ib); g.get(wi); a.mul(); a.sub(); g.set(xr)
        g.ld(RE, ib); g.get(wi); a.mul(); g.ld(IM, ib); g.get(wr); a.mul(); a.add(); g.set(xi)
        g.ld(RE, ia); g.set(ur); g.ld(IM, ia); g.set(ui)
        g.st(RE, ia, () => { g.get(ur); g.get(xr); a.add() })
        g.st(IM, ia, () => { g.get(ui); g.get(xi); a.add() })
        g.st(RE, ib, () => { g.get(ur); g.get(xr); a.sub() })
        g.st(IM, ib, () => { g.get(ui); g.get(xi); a.sub() })
        g.inc(k); g.get(tw); g.get(step); g.op(ADD); g.set(tw)
      })
      g.get(i); g.get(size); g.op(ADD); g.set(i)
    })
    g.get(size); g.i(1); g.op(SHL); g.set(size)
  })
  g.if(() => g.get(INV), () => {
    g.f(1); g.get(N); a.i32ToF64(); a.div(); g.set(t) // t = 1/n
    g.i(0); g.set(i)
    g.loop("sc", () => { g.get(i); g.get(N); g.op(GEU) }, () => {
      for (const base of [RE, IM]) g.st(base, i, () => { g.ld(base, i); g.get(t); a.mul() })
      g.inc(i)
    })
  })
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, I32, I32], []), [I32, I32, I32, I32, I32, I32, I32], a)
}

function emitMac(b: WasmBuilder): number {
  // acc[0..size/2] = sum over lag of hist[lag] * spec[lag] on the half spectrum, then Hermitian mirror
  // acc[size-b] = conj(acc[b]): both operands are spectra of real signals, so the product is Hermitian.
  const a = new Asm(8), g = new Gen(a)
  const [HIST, SPEC, ARE, AIM, SIZE, NP, HPOS, HFILL] = [0, 1, 2, 3, 4, 5, 6, 7]
  const half = a.newLocal(I32), b0 = a.newLocal(I32), lag = a.newLocal(I32), t = a.newLocal(I32), pH = a.newLocal(I32), pS = a.newLocal(I32), o = a.newLocal(I32)
  const hr = a.newLocal(), hi = a.newLocal(), sr = a.newLocal(), si = a.newLocal()
  g.get(SIZE); g.i(1); g.op(SHRU); g.set(half)
  g.i(0); g.set(b0)
  g.loop("z", () => { g.get(b0); g.get(half); a.op(0x4a) /* gt_s */ }, () => {
    g.st(ARE, b0, () => g.f(0)); g.st(AIM, b0, () => g.f(0)); g.inc(b0)
  })
  g.i(0); g.set(lag)
  g.loop("lg", () => { g.get(lag); g.get(HFILL); g.op(GES) }, () => {
    // t = (histPos - 1 - lag) mod nParts
    g.get(HPOS); g.i(1); g.op(SUB); g.get(lag); g.op(SUB); g.set(t)
    g.get(t); g.get(NP); g.op(ADD); g.get(t); g.get(t); g.i(0); g.op(LTS); g.op(SELECT); g.set(t)
    g.get(HIST); g.get(t); g.get(SIZE); g.op(MUL); g.i(4); g.op(SHL); g.op(ADD); g.set(pH)
    g.get(SPEC); g.get(lag); g.get(SIZE); g.op(MUL); g.i(4); g.op(SHL); g.op(ADD); g.set(pS)
    g.i(0); g.set(b0)
    g.loop("bn", () => { g.get(b0); g.get(half); a.op(0x4a) }, () => {
      g.get(b0); g.i(4); g.op(SHL); g.set(o)
      g.get(pH); g.get(o); g.op(ADD); a.loadF64(0); g.set(hr)
      g.get(pH); g.get(o); g.op(ADD); a.loadF64(8); g.set(hi)
      g.get(pS); g.get(o); g.op(ADD); a.loadF64(0); g.set(sr)
      g.get(pS); g.get(o); g.op(ADD); a.loadF64(8); g.set(si)
      g.st(ARE, b0, () => { g.ld(ARE, b0); g.get(hr); g.get(sr); a.mul(); g.get(hi); g.get(si); a.mul(); a.sub(); a.add() })
      g.st(AIM, b0, () => { g.ld(AIM, b0); g.get(hr); g.get(si); a.mul(); g.get(hi); g.get(sr); a.mul(); a.add(); a.add() })
      g.inc(b0)
    })
    g.inc(lag)
  })
  g.i(1); g.set(b0)
  g.loop("mi", () => { g.get(b0); g.get(half); g.op(GEU) }, () => {
    g.get(SIZE); g.get(b0); g.op(SUB); g.set(t)
    g.st(ARE, t, () => g.ld(ARE, b0))
    g.st(AIM, t, () => { g.ld(AIM, b0); a.fneg() })
    g.inc(b0)
  })
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, I32, I32, I32], []), [I32, I32, I32, I32, I32, I32, I32, I32], a)
}

// FDN constants shared with the TS reference (devices.ts keeps its own copies of the matrix signs).
export const FDN_IN_M = [1, -1, 1, 1, -1, 1, -1, -1]
export const FDN_IN_S = [1, 1, -1, -1, -1, 1, 1, -1]
export const FDN_OUT_L = [1, 1, -1, -1, 1, 1, -1, -1]
export const FDN_OUT_R = [1, -1, -1, 1, 1, -1, -1, 1]
/** byte offsets inside the FDN state block: 4 rows of 8 f64 */
export const FDN_PHASE = 0, FDN_LP = 64, FDN_LEN = 128, FDN_GAIN = 192, FDN_STATE_BYTES = 256

function emitFdn(b: WasmBuilder, sin2pi: number): number {
  const a = new Asm(12), g = new Gen(a)
  const [LINES, STATE, MID, SIDE, OUTL, OUTR, NN, WP, N, DAMP, MODINC, MODDEPTH] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  const K = [0, 1, 2, 3, 4, 5, 6, 7]
  const base = K.map(() => a.newLocal(I32))
  const ph = K.map(() => a.newLocal()), lp = K.map(() => a.newLocal()), ln = K.map(() => a.newLocal()), gn = K.map(() => a.newLocal())
  const d = K.map(() => a.newLocal())
  const i = a.newLocal(I32), wp8 = a.newLocal(I32), i0 = a.newLocal(I32), ix = a.newLocal(I32), idx = a.newLocal(I32)
  const midv = a.newLocal(), sidev = a.newLocal(), wL = a.newLocal(), wR = a.newLocal(), rd = a.newLocal(), fl = a.newLocal(), fr = a.newLocal()
  const ym = a.newLocal(), y0 = a.newLocal(), y1 = a.newLocal(), y2 = a.newLocal(), s = a.newLocal(), t0 = a.newLocal(), t1 = a.newLocal()
  const Nf = a.newLocal()
  g.get(N); a.i32ToF64(); g.set(Nf)
  for (const k of K) {
    // line k starts at lines + k*N*8 bytes
    g.get(LINES); g.get(N); g.i(3); g.op(SHL); g.i(k); g.op(MUL); g.op(ADD); g.set(base[k]!)
    g.get(STATE); a.loadF64(FDN_PHASE + k * 8); g.set(ph[k]!)
    g.get(STATE); a.loadF64(FDN_LP + k * 8); g.set(lp[k]!)
    g.get(STATE); a.loadF64(FDN_LEN + k * 8); g.set(ln[k]!)
    g.get(STATE); a.loadF64(FDN_GAIN + k * 8); g.set(gn[k]!)
  }
  const line = (k: number, ixl: number): void => { g.get(base[k]!); g.get(ixl); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0) }
  g.i(0); g.set(i)
  g.loop("sm", () => { g.get(i); g.get(NN); g.op(GEU) }, () => {
    g.ld(MID, i); g.set(midv); g.ld(SIDE, i); g.set(sidev)
    g.f(0); g.set(wL); g.f(0); g.set(wR)
    g.get(WP); g.i(3); g.op(SHL); g.set(wp8)
    for (const k of K) {
      // phase advance (frac), modulated read position
      g.get(ph[k]!); g.get(MODINC); g.f(0.83 + 0.093 * k); a.mul(); a.add(); g.set(ph[k]!)
      g.get(ph[k]!); g.get(ph[k]!); a.op(TRUNC); a.sub(); g.set(ph[k]!)
      g.get(WP); a.i32ToF64(); g.get(ln[k]!); g.get(MODDEPTH); g.get(ph[k]!); a.call(sin2pi); a.mul(); a.add(); a.sub(); g.set(rd)
      g.if(() => { g.get(rd); g.f(0); a.fcmp("<") }, () => { g.get(rd); g.get(Nf); a.add(); g.set(rd) })
      g.get(rd); a.ffloor(); g.set(fl)
      g.get(rd); g.get(fl); a.sub(); g.set(fr)
      g.get(fl); a.f64ToI32(); g.set(i0)
      // ym = line[i0 == 0 ? N-1 : i0-1]
      g.get(N); g.i(1); g.op(SUB); g.get(i0); g.i(1); g.op(SUB); g.get(i0); g.op(EQZ); g.op(SELECT); g.set(ix); line(k, ix); g.set(ym)
      line(k, i0); g.set(y0)
      for (const [off, dst] of [[1, y1], [2, y2]] as const) {
        g.get(i0); g.i(off); g.op(ADD); g.set(idx)
        g.get(idx); g.get(N); g.op(SUB); g.get(idx); g.get(idx); g.get(N); g.op(GEU); g.op(SELECT); g.set(ix)
        line(k, ix); g.set(dst)
      }
      // s = y0 + fr*(0.5*(y1-ym) + fr*(ym - 2.5*y0 + 2*y1 - 0.5*y2 + fr*(0.5*(y2-ym) + 1.5*(y0-y1))))
      g.get(y0)
      g.get(fr)
      g.f(0.5); g.get(y1); g.get(ym); a.sub(); a.mul()
      g.get(fr)
      g.get(ym); g.f(2.5); g.get(y0); a.mul(); a.sub(); g.f(2); g.get(y1); a.mul(); a.add(); g.f(0.5); g.get(y2); a.mul(); a.sub()
      g.get(fr)
      g.f(0.5); g.get(y2); g.get(ym); a.sub(); a.mul(); g.f(1.5); g.get(y0); g.get(y1); a.sub(); a.mul(); a.add()
      a.mul(); a.add() // ym.. + fr*(..)
      a.mul(); a.add() // 0.5*(y1-ym) + fr*(..)
      a.mul(); a.add() // y0 + fr*(..)
      g.set(s)
      g.get(wL); g.get(s); FDN_OUT_L[k]! > 0 ? a.add() : a.sub(); g.set(wL)
      g.get(wR); g.get(s); FDN_OUT_R[k]! > 0 ? a.add() : a.sub(); g.set(wR)
      g.get(lp[k]!); g.get(DAMP); g.get(s); g.get(lp[k]!); a.sub(); a.mul(); a.add(); g.set(lp[k]!)
      g.get(gn[k]!); g.get(lp[k]!); a.mul(); g.set(d[k]!)
    }
    // orthonormal fast Walsh-Hadamard (same stage order as the reference), 1/sqrt(8) folded into the write
    for (let h = 1; h < 8; h <<= 1)
      for (let aa = 0; aa < 8; aa += h << 1)
        for (let bb = aa; bb < aa + h; bb++) {
          g.get(d[bb]!); g.set(t0); g.get(d[bb + h]!); g.set(t1)
          g.get(t0); g.get(t1); a.add(); g.set(d[bb]!)
          g.get(t0); g.get(t1); a.sub(); g.set(d[bb + h]!)
        }
    for (const k of K) {
      g.get(base[k]!); g.get(wp8); g.op(ADD)
      g.get(d[k]!); g.f(0.35355339); a.mul()
      g.f(0.5); g.get(midv); g.f(FDN_IN_M[k]!); a.mul(); g.get(sidev); g.f(FDN_IN_S[k]!); a.mul(); a.add(); a.mul(); a.add()
      a.storeF64(0)
    }
    g.st(OUTL, i, () => g.get(wL)); g.st(OUTR, i, () => g.get(wR))
    g.get(WP); g.i(1); g.op(ADD); g.set(WP)
    g.if(() => { g.get(WP); g.get(N); g.op(GEU) }, () => { g.i(0); g.set(WP) })
    g.inc(i)
  })
  // block-end flush: lp states and delay-line taps below -500 dBFS become exact 0 (no subnormal tails)
  for (const k of K) {
    g.get(lp[k]!); a.fabs(); g.f(FLUSH); a.fcmp("<"); a.if(); g.f(0); g.set(lp[k]!); a.end()
    g.i(0); g.set(i)
    g.loop("fl" + k, () => { g.get(i); g.get(N); g.op(GEU) }, () => {
      g.get(base[k]!); g.get(i); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.set(t0)
      g.get(t0); a.fabs(); g.f(FLUSH); a.fcmp("<"); a.if()
      g.get(base[k]!); g.get(i); g.i(3); g.op(SHL); g.op(ADD); g.f(0); a.storeF64(0)
      a.end()
      g.inc(i)
    })
  }
  for (const k of K) {
    g.get(STATE); g.get(ph[k]!); a.storeF64(FDN_PHASE + k * 8)
    g.get(STATE); g.get(lp[k]!); a.storeF64(FDN_LP + k * 8)
  }
  g.get(WP)
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, I32, I32, I32, I32, F64, F64, F64], [I32]), [I32, I32, I32, I32, I32, I32, I32, I32, I32, F64, F64, F64], a)
}

// log10 / 10^x without JS imports (a wasm->JS call costs ~40 ns, which dominates the per-sample envelope math).
// Bytes 0..15 of every slab are never allocated and serve as the f64 <-> i32 bit-pattern scratch.
function emitLog10(b: WasmBuilder): number {
  // x > 0 normal: x = m * 2^e, m in [sqrt(1/2), sqrt 2); ln m = 2 atanh((m-1)/(m+1)) as an odd series (|err| < 1e-17)
  const a = new Asm(1), g = new Gen(a)
  const hi = a.newLocal(I32), e = a.newLocal(I32), m = a.newLocal(), sq = a.newLocal(), r = a.newLocal()
  g.i(0); g.get(0); a.storeF64(0)
  g.i(0); a.loadI32(4); g.set(hi)
  g.get(hi); g.i(20); g.op(SHRU); g.i(1023); g.op(SUB); g.set(e)
  g.i(0); g.get(hi); g.i(0xfffff); g.op(0x71); g.i(1023 << 20); g.op(0x72); a.storeI32(4)
  g.i(0); a.loadF64(0); g.set(m)
  g.if(() => { g.get(m); g.f(Math.SQRT2); a.fcmp(">") }, () => { g.get(m); g.f(0.5); a.mul(); g.set(m); g.get(e); g.i(1); g.op(ADD); g.set(e) })
  g.get(m); g.f(1); a.sub(); g.get(m); g.f(1); a.add(); a.div(); g.set(r) // s
  g.get(r); g.get(r); a.mul(); g.set(sq)
  const N = 10
  g.f(1 / (2 * N + 1)); g.set(m)
  for (let j = N - 1; j >= 0; j--) { g.get(m); g.get(sq); a.mul(); g.f(1 / (2 * j + 1)); a.add(); g.set(m) }
  g.get(e); a.i32ToF64(); g.f(0.30102999566398120); a.mul()
  g.f(2 * 0.43429448190325176); g.get(r); a.mul(); g.get(m); a.mul(); a.add()
  return b.addFunc(b.typeIdx([F64], [F64]), [F64], a)
}

function emitPow10(b: WasmBuilder): number {
  // 10^y = 2^k * exp(r), k = round(y log2 10), r = y ln10 - k ln2 in [-0.35, 0.35]; Taylor degree 14
  const a = new Asm(1), g = new Gen(a)
  const k = a.newLocal(), r = a.newLocal(), p = a.newLocal(), ki = a.newLocal(I32)
  g.get(0); g.f(3.3219280948873623); a.mul(); a.op(0x9e); g.set(k) // nearest
  g.get(k); g.f(-1000); a.fmax(); g.f(1000); a.fmin(); g.set(k)
  g.get(0); g.f(2.302585092994046); a.mul(); g.get(k); g.f(0.6931471803691238); a.mul(); a.sub(); g.get(k); g.f(1.9082149292705877e-10); a.mul(); a.sub(); g.set(r)
  const N = 14
  let fact = 1
  const inv: number[] = [1]
  for (let j = 1; j <= N; j++) { fact *= j; inv.push(1 / fact) }
  g.f(inv[N]!); g.set(p)
  for (let j = N - 1; j >= 0; j--) { g.get(p); g.get(r); a.mul(); g.f(inv[j]!); a.add(); g.set(p) }
  g.get(k); a.f64ToI32(); g.set(ki)
  g.i(0); g.i(0); a.storeI32(0)
  g.i(0); g.get(ki); g.i(1023); g.op(ADD); g.i(20); g.op(SHL); a.storeI32(4)
  g.get(p); g.i(0); a.loadF64(0); a.mul()
  return b.addFunc(b.typeIdx([F64], [F64]), [F64], a)
}

// ---- multiband ---------------------------------------------------------------
// State block (f64 slots): 48 biquads x 9 [b0 b1 b2 a1 a2 x1 x2 y1 y2], 4 bands x 8 [thr k atk rel env makeup live fastLin], 4 red.
export const MB_BAND = 48 * 9, MB_RED = 48 * 9 + 32, MB_STATE_BYTES = (48 * 9 + 36) * 8
/** Biquad slot index of channel c, Lr4 id (0..2 crossovers, 3..5 all-pass pairs (0,1),(0,2),(1,2)), part (lo0 lo1 hi0 hi1). */
export const mbBiq = (c: number, lr: number, part: number): number => ((c * 6 + lr) * 4 + part) * 9
export const mbApId = (i: number, j: number): number => (i === 0 ? j - 1 : 2) + 3

function emitMultiband(b: WasmBuilder, nb: 3 | 4, log10: number, pow10: number): number {
  const a = new Asm(6), g = new Gen(a)
  const [ST, LP, RP, WORST, NN, MIX] = [0, 1, 2, 3, 4, 5]
  const i = a.newLocal(I32)
  const rest = a.newLocal(), y = a.newLocal(), x = a.newLocal(), tmp = a.newLocal(), hiOut = a.newLocal()
  const band = [0, 1].map(() => [0, 1, 2, 3].map(() => a.newLocal()))
  const outL = a.newLocal(), outR = a.newLocal(), worst = a.newLocal(), av = a.newLocal(), env = a.newLocal()
  const red = a.newLocal(), gain = a.newLocal(), over = a.newLocal(), gg = a.newLocal()
  // Direct-form-I biquad inlined at constant slot offsets from the state pointer (a call per biquad costs more than the math).
  const bqRun = (c: number, lr: number, part: number, src: number, dst: number): void => {
    const o = mbBiq(c, lr, part)
    const L = (slot: number): void => { g.get(ST); a.loadF64((o + slot) * 8) }
    L(0); g.get(src); a.mul(); L(1); L(5); a.mul(); a.add(); L(2); L(6); a.mul(); a.add(); L(3); L(7); a.mul(); a.sub(); L(4); L(8); a.mul(); a.sub(); g.set(dst)
    g.get(ST); L(5); a.storeF64((o + 6) * 8); g.get(ST); g.get(src); a.storeF64((o + 5) * 8)
    g.get(ST); L(7); a.storeF64((o + 8) * 8); g.get(ST); g.get(dst); a.storeF64((o + 7) * 8)
  }
  const low = (c: number, lr: number, src: number, dst: number): void => { bqRun(c, lr, 0, src, tmp); bqRun(c, lr, 1, tmp, dst) }
  const high = (c: number, lr: number, src: number, dst: number): void => { bqRun(c, lr, 2, src, tmp); bqRun(c, lr, 3, tmp, dst) }
  const slot = (off: number): void => { g.get(ST); a.loadF64(off * 8) }
  g.i(0); g.set(i)
  g.loop("sm", () => { g.get(i); g.get(NN); g.op(GEU) }, () => {
    for (let c = 0; c < 2; c++) {
      g.ld(c ? RP : LP, i); g.set(rest)
      for (let k = 0; k < nb - 1; k++) {
        low(c, k, rest, y)
        high(c, k, rest, hiOut); g.get(hiOut); g.set(rest)
        for (let j = k + 1; j < nb - 1; j++) {
          g.get(y); g.set(x)
          low(c, mbApId(k, j), x, y); high(c, mbApId(k, j), x, hiOut); g.get(y); g.get(hiOut); a.add(); g.set(y)
        }
        g.get(y); g.set(band[c]![k]!)
      }
      g.get(rest); g.set(band[c]![nb - 1]!)
    }
    g.f(0); g.set(outL); g.f(0); g.set(outR); g.f(0); g.set(worst)
    for (let k = 0; k < nb; k++) {
      const base = MB_BAND + k * 8, bl = band[0]![k]!, br = band[1]![k]!
      g.f(0); g.set(red)
      slot(base + 6); g.f(0); a.fcmp("!="); a.if()
      {
        slot(base + 5); g.set(gain)
        g.get(bl); a.fabs(); g.get(br); a.fabs(); a.fmax(); g.set(av)
        slot(base + 4); g.set(env)
        // env += (a - env) * (a > env ? attack : release)
        g.get(env); g.get(av); g.get(env); a.sub()
        g.get(av); g.get(env); a.fcmp(">"); a.if(F64); slot(base + 2); a.else(); slot(base + 3); a.end()
        a.mul(); a.add(); g.set(env)
        g.get(ST); g.get(env); a.storeF64((base + 4) * 8)
        // fastLin: safely below threshold => red = 0 and gain = makeup, skipping log10/pow
        g.if(() => { g.get(env); slot(base + 7); a.fcmp(">=") }, () => {
          g.f(20); g.get(env); g.f(1e-6); a.fmax(); a.call(log10); a.mul(); slot(base); a.sub(); g.set(over)
          g.if(() => { g.get(over); g.f(0); a.fcmp(">") }, () => {
            g.get(over); slot(base + 1); a.mul(); g.set(red)
            g.get(red); a.fneg(); g.f(20); a.div(); a.call(pow10); slot(base + 5); a.mul(); g.set(gain)
          })
        })
      }
      a.else(); g.f(1); g.set(gain); a.end()
      g.get(ST); g.get(red); a.storeF64((MB_RED + k) * 8)
      // g = 1 - mix + mix * gain
      g.f(1); g.get(MIX); a.sub(); g.get(MIX); g.get(gain); a.mul(); a.add(); g.set(gg)
      g.get(outL); g.get(bl); g.get(gg); a.mul(); a.add(); g.set(outL)
      g.get(outR); g.get(br); g.get(gg); a.mul(); a.add(); g.set(outR)
      g.if(() => { g.get(red); g.get(worst); a.fcmp(">") }, () => { g.get(red); g.set(worst) })
    }
    g.st(LP, i, () => g.get(outL)); g.st(RP, i, () => g.get(outR)); g.st(WORST, i, () => g.get(worst))
    g.inc(i)
  })
  // block-end flush: 48 biquad delay slots (x1 x2 y1 y2) and 4 band envelope followers
  for (let q = 0; q < 48; q++) for (let slot = 5; slot <= 8; slot++) {
    const off = (q * 9 + slot) * 8
    g.get(ST); a.loadF64(off); a.fabs(); g.f(FLUSH); a.fcmp("<"); a.if()
    g.get(ST); g.f(0); a.storeF64(off)
    a.end()
  }
  for (let k = 0; k < 4; k++) {
    const off = (MB_BAND + k * 8 + 4) * 8
    g.get(ST); a.loadF64(off); a.fabs(); g.f(FLUSH); a.fcmp("<"); a.if()
    g.get(ST); g.f(0); a.storeF64(off)
    a.end()
  }
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, F64], []), [I32, I32, I32, I32, I32, F64], a)
}

/** The kernel module binary (deterministic: same bytes every build). */
export function kernelModuleBytes(): Uint8Array {
  const b = new WasmBuilder()
  b.importMemory = { module: "env", name: "mem" }
  const sin2pi = emitSin2Pi(b)
  const log10 = emitLog10(b), pow10 = emitPow10(b)
  const fft = emitFft(b), mac = emitMac(b), fdn = emitFdn(b, sin2pi)
  const mb3 = emitMultiband(b, 3, log10, pow10), mb4 = emitMultiband(b, 4, log10, pow10)
  for (const [name, index] of Object.entries({ fft, mac, fdn, mb3, mb4 })) b.exports.push({ name, kind: "func", index })
  return b.encode()
}

// ---- heaps -------------------------------------------------------------------
let compiled: WebAssembly.Module | null | undefined
function kernelModule(): WebAssembly.Module | null {
  if (compiled !== undefined) return compiled
  try { compiled = new WebAssembly.Module(kernelModuleBytes() as BufferSource) } catch { compiled = null }
  return compiled
}

/** Requested mode: explicit option, else SOUNDLOOP_KERNELS=ts, else wasm. wasm falls back to ts if unavailable. */
export function resolveKernelMode(requested?: KernelMode): KernelMode {
  const want = requested ?? (process.env.SOUNDLOOP_KERNELS === "ts" ? "ts" : "wasm")
  return want === "wasm" && kernelModule() ? "wasm" : "ts"
}

/** Byte layout planner; offsets are 8-aligned and 0 is never handed out (a null pointer stays invalid). */
export class Layout {
  private top = 8
  reserve(bytes: number): number { const o = this.top; this.top += (bytes + 7) & ~7; return o }
  get size(): number { return this.top }
}

// WebAssembly.Memory construction is slow (8-90 ms each on Windows), so devices carve their state out of a few
// shared slabs instead of owning a Memory. Regions are zeroed on allocation and returned on dispose() or, as a
// backstop, when the Heap is garbage collected.
const SLAB_BYTES = 32 << 20
interface Slab { buf: ArrayBuffer; k: KernelExports; free: { off: number; len: number }[]; pooled: boolean }
interface Region { slab: Slab; off: number; len: number }
const slabs: Slab[] = []
const newSlab = (bytes: number, pooled: boolean): Slab => {
  const pages = Math.max(1, Math.ceil(bytes / 65536))
  const mem = new WebAssembly.Memory({ initial: pages, maximum: pages })
  const k = new WebAssembly.Instance(kernelModule()!, { env: { mem } }).exports as unknown as KernelExports
  return { buf: mem.buffer, k, free: [{ off: 16, len: pages * 65536 - 16 }], pooled }
}
function allocRegion(bytes: number): Region {
  const len = (bytes + 15) & ~15
  const take = (slab: Slab): Region | undefined => {
    const f = slab.free.find((x) => x.len >= len)
    if (!f) return undefined
    const off = f.off
    f.off += len; f.len -= len
    if (f.len === 0) slab.free.splice(slab.free.indexOf(f), 1)
    new Uint8Array(slab.buf, off, len).fill(0)
    return { slab, off, len }
  }
  if (len <= SLAB_BYTES / 2) {
    for (const slab of slabs) { const r = take(slab); if (r) return r }
    const slab = newSlab(SLAB_BYTES, true)
    slabs.push(slab)
    return take(slab)!
  }
  return take(newSlab(len + 16, false))!
}
function releaseRegion({ slab, off, len }: Region): void {
  if (!slab.pooled) { slab.free.length = 0; return } // dedicated memory: dropped with the last reference
  const f = slab.free
  let i = 0
  while (i < f.length && f[i]!.off < off) i++
  f.splice(i, 0, { off, len })
  if (i + 1 < f.length && f[i]!.off + f[i]!.len === f[i + 1]!.off) { f[i]!.len += f[i + 1]!.len; f.splice(i + 1, 1) }
  if (i > 0 && f[i - 1]!.off + f[i - 1]!.len === f[i]!.off) { f[i - 1]!.len += f[i]!.len; f.splice(i, 1) }
}
const reclaim = new FinalizationRegistry<Region>(releaseRegion)
/** Pool usage (leak checks): slab count and bytes currently handed out. */
export function kernelPoolStats(): { slabs: number; usedBytes: number } {
  return { slabs: slabs.length, usedBytes: slabs.reduce((s, x) => s + x.buf.byteLength - 16 - x.free.reduce((a, f) => a + f.len, 0), 0) }
}

/** One device's state memory. `k` is bound to it in wasm mode and null for the TS reference. */
export class Heap {
  readonly buf: ArrayBuffer
  readonly k: KernelExports | null
  readonly mode: KernelMode
  private readonly base: number
  private region: Region | null = null
  constructor(layout: Layout, requested?: KernelMode) {
    this.mode = resolveKernelMode(requested)
    if (this.mode === "wasm") {
      const region = allocRegion(layout.size)
      this.region = region; this.base = region.off; this.k = region.slab.k; this.buf = region.slab.buf
      reclaim.register(this, region, region)
    } else { this.k = null; this.buf = new ArrayBuffer(layout.size); this.base = 0 }
  }
  f64(off: number, n: number): Float64Array { return new Float64Array(this.buf, this.base + off, n) }
  u32(off: number, n: number): Uint32Array { return new Uint32Array(this.buf, this.base + off, n) }
  /** Return the region to the pool now; views from this heap must not be used afterwards. */
  dispose(): void {
    if (!this.region) return
    reclaim.unregister(this.region)
    releaseRegion(this.region)
    this.region = null
  }
}

/** Absolute byte address of a view created by Heap.f64/u32 (slab-relative in wasm mode). */
export const ptr = (v: ArrayBufferView): number => v.byteOffset
