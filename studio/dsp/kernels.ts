// studio/dsp/kernels.ts — compiled WebAssembly hot kernels for the heaviest stock devices.
// Emitted in-process with WasmBuilder (no toolchain, no checked-in binary): one module, kernels
//   fft   radix-2 complex FFT, in place (stock.convolver)
//   mac   partition spectral multiply-accumulate over the input-spectrum history (stock.convolver)
//   fdn   8-line Hadamard FDN block with modulated Catmull-Rom delay reads (stock.reverb v2)
//   mb3/mb4  LR4 crossover tree + all-pass compensation + band envelope compressors (stock.multiband)
//   lim   true-peak lookahead limiter: 32-tap polyphase peak + monotonic deque + gain envelope (stock.limiter)
//   comp  stereo detector + attack/release envelope + soft-knee gain computer + makeup/mix (stock.compressor)
//   synth per-voice unison/polyBLEP + biquad(s) + ADSR + drive-saturation hot loop (stock.synth fast path)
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
  lim(st: number, l: number, r: number, dqIdx: number, dqVal: number, n: number, ringSize: number, look: number, inG: number, ceiling: number, atkC: number, relC: number, red: number, trig: number): number
  comp(st: number, l: number, r: number, kL: number, kR: number, n: number, red: number, det: number, fastLin: number): void
  synth(st: number, outL: number, outR: number, n: number, sr: number, bend: number, expr: number, mod: number, sus: number): void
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
  const N = 5 // |err| < 1e-9 in log10 (detDb err < 1e-7 dB); P2 differential law needs <=1e-6 output
  g.f(1 / (2 * N + 1)); g.set(m)
  for (let j = N - 1; j >= 0; j--) { g.get(m); g.get(sq); a.mul(); g.f(1 / (2 * j + 1)); a.add(); g.set(m) }
  g.get(e); a.i32ToF64(); g.f(0.30102999566398120); a.mul()
  g.f(2 * 0.43429448190325176); g.get(r); a.mul(); g.get(m); a.mul(); a.add()
  return b.addFunc(b.typeIdx([F64], [F64]), [F64], a)
}

function emitPow10(b: WasmBuilder): number {
  // 10^y = 2^k * exp(r), k = round(y log2 10), r = y ln10 - k ln2 in [-0.35, 0.35]; Taylor degree 8 (|err| < 1e-11)
  const a = new Asm(1), g = new Gen(a)
  const k = a.newLocal(), r = a.newLocal(), p = a.newLocal(), ki = a.newLocal(I32)
  g.get(0); g.f(3.3219280948873623); a.mul(); a.op(0x9e); g.set(k) // nearest
  g.get(k); g.f(-1000); a.fmax(); g.f(1000); a.fmin(); g.set(k)
  g.get(0); g.f(2.302585092994046); a.mul(); g.get(k); g.f(0.6931471803691238); a.mul(); a.sub(); g.get(k); g.f(1.9082149292705877e-10); a.mul(); a.sub(); g.set(r)
  const N = 8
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

function emitExp(b: WasmBuilder): number {
  // exp(x) via 2^k * exp(r) range reduction, |r| <= 0.35 Taylor degree 14; clamp k to [-1022,1023].
  const a = new Asm(1), g = new Gen(a)
  const k = a.newLocal(), r = a.newLocal(), p = a.newLocal(), ki = a.newLocal(I32)
  g.get(0); g.f(-709); a.fcmp("<"); a.if()
  { g.f(0); a.ret() }
  a.end()
  g.get(0); g.f(1.4426950408889634); a.mul(); a.op(0x9e); g.set(k)
  g.get(k); g.f(-1022); a.fmax(); g.f(1023); a.fmin(); g.set(k)
  g.get(0); g.get(k); g.f(0.6931471803691238); a.mul(); a.sub(); g.get(k); g.f(2.3190468138462996e-17); a.mul(); a.sub(); g.set(r)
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

function emitTanh(b: WasmBuilder, expf: number): number {
  // tanh(x) = sign(x)*(e^{2|x|}-1)/(e^{2|x|}+1); |x|>9 returns sign (error <1e-9).
  const a = new Asm(1), g = new Gen(a)
  const s = a.newLocal(), e = a.newLocal()
  g.get(0); g.f(0); a.fcmp(">"); a.i32ToF64()
  g.get(0); g.f(0); a.fcmp("<"); a.i32ToF64(); a.sub(); g.set(s)
  g.get(0); a.fabs(); g.f(18); a.fcmp(">"); a.if(); g.get(s); a.ret(); a.end()
  g.get(0); a.fabs(); g.f(2); a.mul(); a.call(expf); g.set(e)
  g.get(e); g.f(1); a.sub(); g.get(e); g.f(1); a.add(); a.div(); g.get(s); a.mul()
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

// ---- limiter -----------------------------------------------------------------
// State layout (f64 slots), R = ringSize (device-computed, <= 1024):
//   ringL=0, ringR=R, win=2R, k1=2R+32, k2=2R+64, k3=2R+96, gb=2R+128,
//   scalars at 2R+129: [gEnv, nAbs, trigC, blockGr, dqHead, dqLen] (nAbs/trigC as f64, exact < 2^53).
// Deque arrays are separate Heap regions passed as KL (i32 idx) / KR (f64 val), capacity 8192.
export const limLayout = (R: number) => ({
  ringL: 0, ringR: R, win: 2 * R, k1: 2 * R + 32, k2: 2 * R + 64, k3: 2 * R + 96, gb: 2 * R + 128,
  st: 2 * R + 129, bytes: (2 * R + 129 + 6) * 8,
})
export const LIM_DQ_CAP = 8192

function emitLim(b: WasmBuilder, log10Idx: number): number {
  const a = new Asm(14), g = new Gen(a)
  const [ST, L, RP, KL, KR, NN, RS, LOOK, ING, CEIL, ATK, REL, REDP, TRIGP] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
  const i = a.newLocal(I32), nAbs = a.newLocal(I32), slot = a.newLocal(I32), m = a.newLocal(I32)
  const iNew = a.newLocal(I32), pk = a.newLocal(), need = a.newLocal(), active = a.newLocal()
  const gEnv = a.newLocal(), trigC = a.newLocal(I32), blockGr = a.newLocal()
  const xL = a.newLocal(), xR = a.newLocal(), redv = a.newLocal(), t = a.newLocal()
  const j = a.newLocal(I32), ch = a.newLocal(I32), idx = a.newLocal(I32)
  const wmax = a.newLocal(), sum = a.newLocal(), v = a.newLocal(), ringPtr = a.newLocal(I32)
  const dqHead = a.newLocal(I32), dqLen = a.newLocal(I32), minIdx = a.newLocal(I32)
  const dqI = a.newLocal(I32), dqV = a.newLocal(I32), stB = a.newLocal(I32), tmp = a.newLocal(I32)
  const winB = a.newLocal(I32), kB = a.newLocal(I32), done = a.newLocal(I32)
  // stB = ST + (2R+129)*8 = ST + 16R + 1032 ; winB = ST + 16R ; gb at winB + 1024
  g.get(RS); g.i(4); g.op(SHL); g.set(tmp)
  g.get(ST); g.get(tmp); g.op(ADD); g.i(1032); g.op(ADD); g.set(stB)
  g.get(ST); g.get(tmp); g.op(ADD); g.set(winB)
  g.get(stB); a.loadF64(0); g.set(gEnv)
  g.get(stB); a.loadF64(8); a.f64ToI32(); g.set(nAbs)
  g.get(stB); a.loadF64(16); a.f64ToI32(); g.set(trigC)
  g.f(0); g.set(blockGr)
  g.get(KL); g.set(dqI); g.get(KR); g.set(dqV)
  g.get(stB); a.loadF64(32); a.f64ToI32(); g.set(dqHead)
  g.get(stB); a.loadF64(40); a.f64ToI32(); g.set(dqLen)
  const ringByte = (chL: number, idxL: number) => { g.get(ST); g.get(chL); g.get(RS); g.op(MUL); g.i(3); g.op(SHL); g.op(ADD); g.get(idxL); g.i(3); g.op(SHL); g.op(ADD) }
  const winSlot = (jL: number) => { g.get(winB); g.get(jL); g.i(3); g.op(SHL); g.op(ADD) }
  const winSlotC = (c: number) => { g.get(winB); g.i(c * 8); g.op(ADD) }
  const kSlot = (p: number, jL: number) => { g.get(winB); g.i(p * 256); g.op(ADD); g.get(jL); g.i(3); g.op(SHL); g.op(ADD) }
  g.i(0); g.set(i)
  g.loop("lm", () => { g.get(i); g.get(NN); g.op(GEU) }, () => {
    g.ld(L, i); g.get(ING); a.mul(); g.set(xL)
    g.ld(RP, i); g.get(ING); a.mul(); g.set(xR)
    g.get(nAbs); g.get(RS); a.op(0x6f); g.set(slot)
    g.get(ST); g.get(slot); g.i(3); g.op(SHL); g.op(ADD); g.get(xL); a.storeF64(0)
    // ringR: ST + RS*8 + slot*8
    g.get(ST); g.get(RS); g.i(3); g.op(SHL); g.op(ADD); g.get(slot); g.i(3); g.op(SHL); g.op(ADD); g.get(xR); a.storeF64(0)
    g.get(LOOK); g.i(0); a.op(0x46) /* eq: zero-lookahead path */; a.if()
    {
      // look == 0: instantaneous sample-peak limiting
      g.get(xL); a.fabs(); g.get(xR); a.fabs(); a.fmax(); g.set(pk)
      g.get(pk); g.get(CEIL); a.fcmp(">"); a.if(F64); g.get(CEIL); g.get(pk); a.div(); a.else(); g.f(1); a.end(); g.set(need)
      g.get(need); g.get(gEnv); a.fcmp("<"); a.if(); g.get(need); g.set(gEnv)
      a.else(); g.get(need); g.get(gEnv); a.fcmp(">")
      a.if(); g.get(gEnv); g.get(need); g.get(gEnv); a.sub(); g.get(REL); a.mul(); a.add(); g.set(gEnv); a.end(); a.end()
      g.st(L, i, () => { g.get(xL); g.get(gEnv); a.mul() })
      g.st(RP, i, () => { g.get(xR); g.get(gEnv); a.mul() })
      g.f(0); g.set(redv)
      g.get(gEnv); g.f(0.999999); a.fcmp("<"); a.if()
      {
        g.get(gEnv); a.fabs(); g.f(1e-6); a.fmax(); a.call(log10Idx); g.f(20); a.mul(); a.fneg(); g.set(redv)
        g.f(0); g.get(redv); a.fmax(); g.set(redv)
        g.get(redv); g.get(blockGr); a.fcmp(">"); a.if(); g.get(redv); g.set(blockGr); a.end()
      }
      a.end()
      g.st(REDP, i, () => g.get(redv))
      g.get(TRIGP); g.get(i); g.i(2); g.op(SHL); g.op(ADD); g.get(nAbs); a.storeI32(0)
    }
    a.else()
    {
      g.get(nAbs); g.i(15); g.op(SUB); g.set(iNew)
      g.get(iNew); g.i(0); a.op(0x48) /* lt_s */; a.op(0x45) /* eqz */
      a.if()
      {
        g.f(0); g.set(pk)
        for (let c = 0; c < 2; c++) {
          g.i(c); g.set(ch)
          g.f(0); g.set(wmax)
          // Ring cursor: one rem for the window start, then byte-pointer increments (no per-tap division/address math).
          g.get(iNew); g.i(16); g.op(SUB); g.set(idx)
          g.get(idx); g.get(RS); a.op(0x6f); g.set(tmp)
          g.get(tmp); g.i(0); a.op(0x48); a.if(); g.get(tmp); g.get(RS); g.op(ADD); g.set(tmp); a.end()
          g.get(ST); g.get(ch); g.get(RS); g.op(MUL); g.i(3); g.op(SHL); g.op(ADD); g.get(tmp); g.i(3); g.op(SHL); g.op(ADD); g.set(ringPtr)
          g.get(winB); g.set(kB) // kB reused as win write cursor here
          g.i(0); g.set(j)
          g.loop("wj" + c, () => { g.get(j); g.i(32); g.op(GEU) }, () => {
            g.get(iNew); g.get(j); g.op(ADD); g.i(16); g.op(SUB); g.set(idx)
            g.get(kB)
            g.get(idx); g.i(0); a.op(0x48); a.if(F64)
            g.f(0)
            a.else()
            g.get(ringPtr); a.loadF64(0)
            a.end()
            a.storeF64(0)
            g.get(kB); g.i(8); g.op(ADD); g.set(kB)
            g.inc(tmp); g.get(tmp); g.get(RS); g.op(0x46); a.if()
            { g.i(0); g.set(tmp); g.get(ST); g.get(ch); g.get(RS); g.op(MUL); g.i(3); g.op(SHL); g.op(ADD); g.set(ringPtr) }
            a.else(); g.get(ringPtr); g.i(8); g.op(ADD); g.set(ringPtr); a.end()
            g.get(kB); g.i(-8); g.op(ADD); a.loadF64(0); g.set(v)
            g.get(v); a.fabs(); g.get(wmax); a.fcmp(">"); a.if(); g.get(v); a.fabs(); g.set(wmax); a.end()
            g.inc(j)
          })
          winSlotC(16); a.loadF64(0); a.fabs(); g.set(t)
          g.get(t); g.get(pk); a.fcmp(">"); a.if(); g.get(t); g.set(pk); a.end()
          g.get(winB); g.i(1024); g.op(ADD); a.loadF64(0); g.set(t) // gb
          g.get(wmax); g.get(t); a.mul(); g.get(CEIL); a.fcmp("<=")
          a.if(); { g.get(wmax); g.get(pk); a.fcmp(">"); a.if(); g.get(wmax); g.set(pk); a.end() }
          a.else()
          {
            for (let p = 1; p <= 3; p++) {
              g.f(0); g.set(sum)
              g.get(winB); g.set(kB)
              g.get(winB); g.i(p * 256); g.op(ADD); g.set(ringPtr)
              g.i(0); g.set(j)
              g.loop("k" + c + "_" + p, () => { g.get(j); g.i(32); g.op(GEU) }, () => {
                g.get(sum)
                g.get(kB); a.loadF64(0)
                g.get(ringPtr); a.loadF64(0)
                a.mul(); a.add(); g.set(sum)
                g.get(kB); g.i(8); g.op(ADD); g.set(kB)
                g.get(ringPtr); g.i(8); g.op(ADD); g.set(ringPtr)
                g.inc(j)
              })
              g.get(sum); a.fabs(); g.set(t)
              g.get(t); g.get(pk); a.fcmp(">"); a.if(); g.get(t); g.set(pk); a.end()
            }
          }
          a.end()
        }
        g.get(pk); g.get(CEIL); a.fcmp(">"); a.if(F64); g.get(CEIL); g.get(pk); a.div(); a.else(); g.f(1); a.end(); g.set(need)
        // pushTarget: while len>head && dqVal[len-1]>=need: len--
        g.i(0); g.set(done)
        g.loop("pp", () => { g.get(done) }, () => {
          g.get(dqLen); g.get(dqHead); g.op(0x46) /* eq */
          a.if(); g.i(1); g.set(done)
          a.else()
          g.get(dqV); g.get(dqLen); g.i(1); g.op(SUB); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.get(need); a.fcmp(">=")
          a.if(); g.get(dqLen); g.i(1); g.op(SUB); g.set(dqLen)
          a.else(); g.i(1); g.set(done); a.end()
          a.end()
        })
        // compaction when head > 2048
        g.get(dqHead); g.i(2048); a.op(0x4a) /* gt_s */
        a.if()
        {
          g.i(0); g.set(j)
          g.loop("cp", () => { g.get(j); g.get(dqLen); g.get(dqHead); g.op(SUB); g.op(GEU) }, () => {
            g.get(dqI); g.get(j); g.i(2); g.op(SHL); g.op(ADD); g.get(dqI); g.get(dqHead); g.get(j); g.op(ADD); g.i(2); g.op(SHL); g.op(ADD); a.loadI32(0); a.storeI32(0)
            g.get(dqV); g.get(j); g.i(3); g.op(SHL); g.op(ADD); g.get(dqV); g.get(dqHead); g.get(j); g.op(ADD); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); a.storeF64(0)
            g.inc(j)
          })
          g.get(dqLen); g.get(dqHead); g.op(SUB); g.set(dqLen); g.i(0); g.set(dqHead)
        }
        a.end()
        g.get(dqI); g.get(dqLen); g.i(2); g.op(SHL); g.op(ADD); g.get(iNew); a.storeI32(0)
        g.get(dqV); g.get(dqLen); g.i(3); g.op(SHL); g.op(ADD); g.get(need); a.storeF64(0)
        g.inc(dqLen)
      }
      a.end()
      g.get(nAbs); g.get(LOOK); g.op(SUB); g.set(m)
      g.get(m); g.i(15); g.op(SUB); g.set(minIdx)
      g.i(0); g.set(done)
      g.loop("tr", () => { g.get(done) }, () => {
        g.get(dqLen); g.get(dqHead); g.op(0x46)
        a.if(); g.i(1); g.set(done)
        a.else()
        g.get(dqI); g.get(dqHead); g.i(2); g.op(SHL); g.op(ADD); a.loadI32(0); g.get(minIdx); g.op(0x48)
        a.if(); g.inc(dqHead); a.else(); g.i(1); g.set(done); a.end()
        a.end()
      })
      g.get(dqLen); g.get(dqHead); g.op(0x46); a.if(F64); g.f(1); a.else()
      g.get(dqV); g.get(dqHead); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); a.end(); g.set(active)
      g.get(active); g.get(gEnv); a.fcmp("<"); a.if()
      { g.get(gEnv); g.get(active); g.get(gEnv); a.sub(); g.get(ATK); a.mul(); a.add(); g.set(gEnv)
        g.get(dqI); g.get(dqHead); g.i(2); g.op(SHL); g.op(ADD); a.loadI32(0); g.set(trigC) }
      a.else(); g.get(active); g.get(gEnv); a.fcmp(">")
      a.if(); g.get(gEnv); g.get(active); g.get(gEnv); a.sub(); g.get(REL); a.mul(); a.add(); g.set(gEnv); a.end(); a.end()
      g.get(gEnv); g.f(0); a.fcmp(">"); a.if(F64); g.get(gEnv); a.else(); g.f(0); a.end(); g.set(gEnv)
      g.get(gEnv); g.f(1); a.fcmp("<"); a.if(F64); g.get(gEnv); a.else(); g.f(1); a.end(); g.set(gEnv)
      g.get(m); g.i(0); a.op(0x4e) /* ge_s: m>=0 output branch */
      a.if()
      {
        g.get(m); g.get(RS); a.op(0x6f); g.set(slot)
        g.st(L, i, () => { g.get(ST); g.get(slot); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.get(gEnv); a.mul() })
        g.st(RP, i, () => { g.get(ST); g.get(slot); g.i(3); g.op(SHL); g.op(ADD); g.get(RS); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.get(gEnv); a.mul() })
        g.f(0); g.set(redv)
        g.get(gEnv); g.f(0.999999); a.fcmp("<"); a.if()
        {
          g.get(gEnv); a.fabs(); g.f(1e-6); a.fmax(); a.call(log10Idx); g.f(20); a.mul(); a.fneg(); g.set(redv)
          g.f(0); g.get(redv); a.fmax(); g.set(redv)
          g.get(redv); g.get(blockGr); a.fcmp(">"); a.if(); g.get(redv); g.set(blockGr); a.end()
        }
        a.end()
        g.st(REDP, i, () => g.get(redv))
        g.get(TRIGP); g.get(i); g.i(2); g.op(SHL); g.op(ADD); g.get(trigC); a.storeI32(0)
      }
      a.else(); g.st(L, i, () => g.f(0)); g.st(RP, i, () => g.f(0))
      g.st(REDP, i, () => g.f(0))
      g.get(TRIGP); g.get(i); g.i(2); g.op(SHL); g.op(ADD); g.get(trigC); a.storeI32(0)
      a.end()
    }
    a.end()
    g.inc(nAbs); g.inc(i)
  })
  g.get(stB); g.get(gEnv); a.storeF64(0)
  g.get(stB); g.get(nAbs); a.i32ToF64(); a.storeF64(8)
  g.get(stB); g.get(trigC); a.i32ToF64(); a.storeF64(16)
  g.get(stB); g.get(blockGr); a.storeF64(24)
  g.get(stB); g.get(dqHead); a.i32ToF64(); a.storeF64(32)
  g.get(stB); g.get(dqLen); a.i32ToF64(); a.storeF64(40)
  g.get(blockGr)
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, I32, I32, I32, F64, F64, F64, F64, I32, I32], [F64]), [I32, I32, I32, I32, I32, I32, I32, I32, F64, F64, F64, F64, I32, I32], a)
}

// ---- compressor ----------------------------------------------------------------
// State (f64 slots): 0 dk, 1 atk, 2 rel, 3 env, 4 dcl, 5 dcr, 6 gr, 7 detDb,
//   8..11 smThr(cur,tgt,step,remain) 12..15 smRatio 16..19 smKnee 20..23 smMakeup 24..27 smMix.
// JS writes dk/atk/rel + smoother targets (setTarget law) before each block; kernel advances
//   smoothers per sample with the identical linear law (Smoother.next).
// red[] scratch (f64, n entries) + det[] scratch receive per-sample values for metering/reset parity.
export const COMP_STATE_BYTES = 28 * 8
export const COMP_OFF = { dk: 0, atk: 1, rel: 2, env: 3, dcl: 4, dcr: 5, gr: 6, detDb: 7, smThr: 8, smRatio: 12, smKnee: 16, smMakeup: 20, smMix: 24 }

function emitComp(b: WasmBuilder, log10Idx: number, pow10Idx: number): number {
  const a = new Asm(9), g = new Gen(a)
  const [ST, L, RP, KL, KR, NN, RED, DET, FLIN] = [0, 1, 2, 3, 4, 5, 6, 7, 8]
  const i = a.newLocal(I32)
  const env = a.newLocal(), dcl = a.newLocal(), dcr = a.newLocal(), dk = a.newLocal()
  const atk = a.newLocal(), rel = a.newLocal(), thr = a.newLocal(), ratio = a.newLocal(), knee = a.newLocal()
  const makeupDb = a.newLocal(), mixv = a.newLocal(), redv = a.newLocal(), over = a.newLocal(), t = a.newLocal()
  const x = a.newLocal(), xr = a.newLocal(), av = a.newLocal(), tt = a.newLocal(), gain = a.newLocal(), detDbv = a.newLocal()
  const makeupLin = a.newLocal(), constMk = a.newLocal(I32), fastHit = a.newLocal(I32)
  const slot = (o: number) => { g.get(ST); a.loadF64(o * 8) }
  // Smoothers advance in locals for the whole block (loaded once, stored once at exit):
  // cur/tgt/step/remain per param, identical linear law to Smoother.next().
  const smLoc = (base: number) => ({ cur: a.newLocal(), tgt: a.newLocal(), step: a.newLocal(), rem: a.newLocal(), base })
  const sms = [smLoc(8), smLoc(12), smLoc(16), smLoc(20), smLoc(24)]
  const smDst = [thr, ratio, knee, makeupDb, mixv]
  for (const s of sms) { slot(s.base); g.set(s.cur); slot(s.base + 1); g.set(s.tgt); slot(s.base + 2); g.set(s.step); slot(s.base + 3); g.set(s.rem) }
  const nextSm = (s: typeof sms[0], dst: number) => {
    g.get(s.rem); g.f(0); a.fcmp(">"); a.if()
    {
      g.get(s.cur); g.get(s.step); a.add(); g.set(s.cur)
      g.get(s.rem); g.f(1); a.sub(); g.set(s.rem)
      g.get(s.rem); g.f(0); a.fcmp("=="); a.if(); g.get(s.tgt); g.set(s.cur); a.end()
    }
    a.end()
    g.get(s.cur); g.set(dst)
  }
  const storeSms = (): void => { for (const s of sms) { g.get(ST); g.get(s.cur); a.storeF64(s.base * 8); g.get(ST); g.get(s.tgt); a.storeF64((s.base + 1) * 8); g.get(ST); g.get(s.step); a.storeF64((s.base + 2) * 8); g.get(ST); g.get(s.rem); a.storeF64((s.base + 3) * 8) } }
  slot(0); g.set(dk); slot(1); g.set(atk); slot(2); g.set(rel)
  slot(3); g.set(env); slot(4); g.set(dcl); slot(5); g.set(dcr)
  slot(7); g.set(detDbv); slot(6); g.set(redv)
  // Constant makeup (smoother settled): db() once per block instead of per sample.
  g.get(sms[3]!.rem); g.f(0); a.fcmp("=="); a.if()
  { g.i(1); g.set(constMk); g.get(sms[3]!.cur); g.f(20); a.div(); a.call(pow10Idx); g.set(makeupLin) }
  a.else(); g.i(0); g.set(constMk); g.f(1); g.set(makeupLin); a.end()
  g.i(0); g.set(i)
  g.loop("cp", () => { g.get(i); g.get(NN); g.op(GEU) }, () => {
    nextSm(sms[0]!, thr); nextSm(sms[1]!, ratio); nextSm(sms[2]!, knee); nextSm(sms[3]!, makeupDb); nextSm(sms[4]!, mixv)
    g.ld(KL, i); g.set(x); g.ld(KR, i); g.set(xr)
    g.get(dk); g.f(0); a.fcmp(">"); a.if()
    {
      g.get(dcl); g.get(dk); g.get(x); g.get(dcl); a.sub(); a.mul(); a.add(); g.set(dcl)
      g.get(dcr); g.get(dk); g.get(xr); g.get(dcr); a.sub(); a.mul(); a.add(); g.set(dcr)
      g.get(x); g.get(dcl); a.sub(); g.set(x)
      g.get(xr); g.get(dcr); a.sub(); g.set(xr)
    }
    a.end()
    g.get(x); a.fabs(); g.get(xr); a.fabs(); a.fmax(); g.set(av)
    g.get(env); g.get(av); g.get(env); a.sub()
    g.get(av); g.get(env); a.fcmp(">"); a.if(F64); g.get(atk); a.else(); g.get(rel); a.end()
    a.mul(); a.add(); g.set(env)
    // Fast path: env safely below threshold (JS-computed FLIN with margin, smoothers settled):
    // reduction is exactly 0, detDb floor reported — skips log10/pow10 entirely.
    g.get(FLIN); g.f(0); a.fcmp("!="); g.get(env); g.get(FLIN); a.fcmp("<"); a.op(0x71) /* and */; g.set(fastHit)
    g.get(fastHit); a.if()
    {
      // fastLin skips the gain computer, but detector telemetry must stay the
      // true envelope level (20*log10(max(env,1e-6))), never the -120 floor.
      g.get(env); g.f(1e-6); a.fmax(); a.call(log10Idx); g.f(20); a.mul(); g.set(detDbv)
      g.st(DET, i, () => g.get(detDbv))
      g.f(0); g.set(redv)
      g.st(RED, i, () => g.f(0))
      g.get(constMk); a.if(F64); g.get(makeupLin)
      a.else(); g.get(makeupDb); g.f(20); a.div(); a.call(pow10Idx); a.end(); g.set(gain)
    }
    a.else()
    {
    g.get(env); g.f(1e-6); a.fmax(); a.call(log10Idx); g.f(20); a.mul(); g.set(t) // detDb
    g.get(t); g.set(detDbv)
    g.st(DET, i, () => g.get(t))
    g.get(t); g.get(thr); a.sub(); g.set(over)
    g.f(0); g.set(redv)
    g.f(1); g.f(1); g.get(ratio); g.f(1); a.fmax(); a.div(); a.sub(); g.set(t) // 1-1/max(ratio,1)
    g.get(knee); g.f(0); a.fcmp("<="); a.if()
    { g.get(over); g.f(0); a.fcmp(">"); a.if(); g.get(over); g.get(t); a.mul(); g.set(redv); a.end() }
    a.else()
    {
      g.get(over); g.get(knee); g.f(2); a.div(); a.fcmp(">")
      a.if(); { g.get(over); g.get(t); a.mul(); g.set(redv) }
      a.else()
      {
        g.get(over); g.get(knee); g.f(2); a.fneg(); a.div(); a.fcmp(">")
        a.if()
        {
          g.get(over); g.get(knee); g.f(2); a.div(); a.add(); g.set(tt)
          g.get(t); g.get(tt); a.mul(); g.get(tt); a.mul(); g.f(2); g.get(knee); a.mul(); a.div(); g.set(redv)
        }
        a.end()
      }
      a.end()
    }
    a.end()
    g.st(RED, i, () => g.get(redv))
    g.get(redv); g.f(0); a.fcmp("=="); a.if(F64); g.f(1)
    a.else(); g.get(redv); a.fneg(); g.f(20); a.div(); a.call(pow10Idx); a.end(); g.set(gain)
    g.get(constMk); a.if()
    { g.get(makeupLin); g.get(gain); a.mul(); g.set(gain) }
    a.else(); g.get(makeupDb); g.f(20); a.div(); a.call(pow10Idx); g.get(gain); a.mul(); g.set(gain); a.end()
    }
    a.end()
    g.ld(L, i); g.set(x); g.ld(RP, i); g.set(xr)
    g.st(L, i, () => { g.get(x); g.get(gain); a.mul(); g.get(x); a.sub(); g.get(mixv); a.mul(); g.get(x); a.add() })
    g.st(RP, i, () => { g.get(xr); g.get(gain); a.mul(); g.get(xr); a.sub(); g.get(mixv); a.mul(); g.get(xr); a.add() })
    g.inc(i)
  })
  storeSms()
  g.get(ST); g.get(env); a.storeF64(3 * 8)
  g.get(ST); g.get(dcl); a.storeF64(4 * 8)
  g.get(ST); g.get(dcr); a.storeF64(5 * 8)
  g.get(ST); g.get(redv); a.storeF64(6 * 8)
  g.get(ST); g.get(detDbv); a.storeF64(7 * 8)
  for (const l of [env, dcl, dcr]) { g.get(l); a.fabs(); g.f(FLUSH); a.fcmp("<"); a.if(); g.f(0); g.set(l); a.end() }
  g.get(ST); g.get(env); a.storeF64(3 * 8)
  g.get(ST); g.get(dcl); a.storeF64(4 * 8)
  g.get(ST); g.get(dcr); a.storeF64(5 * 8)
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, I32, I32, I32, I32, F64], []), [I32, I32, I32, I32, I32, I32, I32, I32, F64], a)
}

// ---- synth voice (fast path) ---------------------------------------------------
// One voice at a time in a fixed 256-slot block; JS copies SynthVoice state in/out around the call.
// Eligibility (JS-side gate): no mod matrix, no active LFOs, no filter env, no HB drive,
//   no pending expression, no bend/expression ramps, steady (inactive) filter/pressure smoothers,
//   no tempo ramp. Everything else stays on the TS path bit-identically.
export const SYNTH_VSTRIDE = 256
export const SYNTH_OFF = {
  f0: 0, fg: 1, tau: 2, amp: 3, gl: 4, gr: 5, aF: 6, dF: 7, sus: 8, rF: 9, dur: 10, life: 11, age: 12,
  tuneSemis: 13, pw: 14, pitchEnvAmt: 15, pitchEnvDecayF: 16, driveGain: 17, driveNorm: 18, driveDb: 19,
  subLevel: 20, noiseLevel: 21, osc2Ratio: 22, osc2Level: 23, unisonNorm: 24, lfoRate: 25,
  wave: 27, osc2Wave: 28, unisonN: 29, lp24: 30, driveMode: 31, startI: 32, hbOn: 34,
  ph1: 40, ph2: 47, detune: 54, panL: 61, panR: 68, phSub: 75, hbL: 76, hbR: 140, hbW: 204, hbN: 205,
  noiseSeed: 206, modPhase: 207,
  fL0: 210, fR0: 219, f2L0: 228, f2R0: 237, level: 246, releasing: 247, lastL: 248, lastR: 249, ageOut: 250,
}

function emitSynth(b: WasmBuilder, sin2pi: number, expf: number, tanhf: number): number {
  const a = new Asm(9), g = new Gen(a)
  const [ST, OL, OR2, NN, SRP, BEND, EXPRP, MODP, SUSP] = [0, 1, 2, 3, 4, 5, 6, 7, 8]
  const OFF = SYNTH_OFF
  const i = a.newLocal(I32), age = a.newLocal(), endAge = a.newLocal(), done = a.newLocal(I32)
  const baseF = a.newLocal(), pitchMul = a.newLocal(), t = a.newLocal(), u2 = a.newLocal()
  const rawL = a.newLocal(), rawR = a.newLocal(), sig = a.newLocal(), dtv = a.newLocal(), dt2v = a.newLocal()
  const y = a.newLocal(), bl1 = a.newLocal(), bl2 = a.newLocal(), p2v = a.newLocal()
  const envv = a.newLocal(), flv = a.newLocal(), frv = a.newLocal(), outv = a.newLocal()
  const u = a.newLocal(I32), seedv = a.newLocal(I32), idx = a.newLocal(I32)
  const held = a.newLocal(), fv = a.newLocal(), waveC = a.newLocal(I32), osc2C = a.newLocal(I32), osc2W = a.newLocal(I32)
  const freq = a.newLocal(), phv = a.newLocal(), tmpF = a.newLocal(), panv = a.newLocal(), pwv = a.newLocal(), subV = a.newLocal(), durV = a.newLocal()
  const slot = (o: number) => { g.get(ST); a.loadF64(o * 8) }
  const stS = (o: number, l: number) => { g.get(ST); g.get(l); a.storeF64(o * 8) }
  const blep = (tv: number, dtL: number, dst: number) => {
    g.f(0); g.set(dst)
    g.get(dtL); g.f(0); a.fcmp(">"); a.if()
    {
      g.get(tv); g.get(dtL); a.fcmp("<"); a.if()
      { g.get(tv); g.get(dtL); a.div(); g.set(t); g.get(t); g.get(t); a.add(); g.get(t); g.get(t); a.mul(); a.sub(); g.f(1); a.sub(); g.set(dst) }
      a.else()
      {
        g.get(tv); g.f(1); g.get(dtL); a.sub(); a.fcmp(">")
        a.if()
        {
          g.get(tv); g.f(1); a.sub(); g.get(dtL); a.div(); g.set(t)
          g.get(t); g.get(t); a.mul(); g.get(t); a.add(); g.get(t); a.add(); g.f(1); a.add(); g.set(dst)
        }
        a.end()
      }
      a.end()
    }
    a.end()
  }
  const osc = (waveL: number, phL: number, dtL: number, dst: number) => {
    g.f(0); g.set(dst)
    g.get(waveL); g.i(0); a.op(0x46); a.if(); g.get(phL); a.call(sin2pi); g.set(dst); a.end()
    g.get(waveL); g.i(1); a.op(0x46); a.if()
    { blep(phL, dtL, bl1); g.f(2); g.get(phL); a.mul(); g.f(1); a.sub(); g.get(bl1); a.sub(); g.set(dst) }
    a.end()
    g.get(waveL); g.i(2); a.op(0x46); a.if()
    {
      g.get(phL); g.f(0.5); a.fcmp("<"); a.if(F64); g.f(1); a.else(); g.f(-1); a.end(); g.set(y)
      blep(phL, dtL, bl1)
      g.get(phL); g.f(0.5); a.add(); g.f(1); a.fcmp(">="); a.if(F64); g.get(phL); g.f(0.5); a.sub(); a.else(); g.get(phL); g.f(0.5); a.add(); a.end(); g.set(p2v)
      blep(p2v, dtL, bl2)
      g.get(y); g.get(bl1); a.add(); g.get(bl2); a.sub(); g.set(dst)
    }
    a.end()
    g.get(waveL); g.i(3); a.op(0x46); a.if()
    {
      slot(OFF.pw); g.set(pwv)
      g.get(phL); g.get(pwv); a.fcmp("<"); a.if(F64); g.f(1); a.else(); g.f(-1); a.end(); g.set(y)
      blep(phL, dtL, bl1)
      g.get(phL); g.f(1); g.get(pwv); a.sub(); a.add(); g.set(p2v)
      g.get(p2v); g.f(1); a.fcmp(">="); a.if(F64); g.get(p2v); g.f(1); a.sub(); a.else(); g.get(p2v); a.end(); g.set(p2v)
      blep(p2v, dtL, bl2)
      g.get(y); g.get(bl1); a.add(); g.get(bl2); a.sub(); g.set(dst)
    }
    a.end()
    g.get(waveL); g.i(4); a.op(0x46); a.if()
    { g.get(phL); a.op(0x9e); g.get(phL); a.sub(); a.fabs(); g.f(4); a.mul(); g.f(1); a.sub(); g.f(-1); a.mul(); g.set(dst) }
    a.end()
  }
  // envRise(x)->dst ; envFall(x)->dst (x in u2)
  const envRise = (dst: number) => {
    g.get(u2); g.f(0); a.fcmp("<="); a.if(F64); g.f(0)
    a.else(); g.get(u2); g.f(1); a.fcmp(">="); a.if(F64); g.f(1)
    a.else(); g.f(1); g.get(u2); g.f(-4); a.mul(); a.call(expf); a.sub(); g.f(1 - Math.exp(-4)); a.div(); a.end(); a.end(); g.set(dst)
  }
  const envFall = (dst: number) => {
    g.get(u2); g.f(0); a.fcmp("<="); a.if(F64); g.f(1)
    a.else(); g.get(u2); g.f(1); a.fcmp(">="); a.if(F64); g.f(0)
    a.else(); g.get(u2); g.f(-4); a.mul(); a.call(expf); g.f(Math.exp(-4)); a.sub(); g.f(1 - Math.exp(-4)); a.div(); a.end(); a.end(); g.set(dst)
  }
  // heldAt(ageL) -> fv
  const heldAt = (ageL: number) => {
    slot(OFF.aF); g.set(t)
    g.get(ageL); g.get(t); a.fcmp("<"); a.if()
    {
      g.get(ageL); g.get(t); a.fcmp("=="); a.if()
      { g.f(1); g.set(fv) }
      a.else(); { g.get(ageL); g.get(t); a.div(); g.set(u2); envRise(fv) }
      a.end()
      // TS: envRise(aF>0? age/aF : 1); aF==0 here means age<0 impossible except age<aF branch entered only when age<aF, aF>0. safe.
    }
    a.else()
    {
      slot(OFF.dF); g.set(t)
      g.get(t); g.f(0); a.fcmp(">"); a.if()
      {
        g.get(ageL); slot(OFF.aF); g.get(t); a.add(); a.fcmp("<"); a.if()
        {
          g.get(ageL); slot(OFF.aF); a.sub(); g.get(t); a.div(); g.set(u2); envFall(held)
          g.f(1); slot(OFF.sus); a.sub(); g.get(held); a.mul(); slot(OFF.sus); a.add(); g.set(fv)
        }
        a.else(); slot(OFF.sus); g.set(fv); a.end()
      }
      a.else(); slot(OFF.sus); g.set(fv); a.end()
    }
    a.end()
  }
  // envAt(ageL) -> envv, using dur slot
  const envAt = (ageL: number) => {
    slot(OFF.dur); g.set(durV)
    g.get(ageL); g.get(durV); a.fcmp("<"); a.if()
    { heldAt(ageL); g.get(fv); g.set(envv) }
    a.else()
    {
      slot(OFF.rF); g.f(0); a.fcmp(">"); a.if()
      {
        heldAt(durV)
        g.get(ageL); g.get(durV); a.sub(); slot(OFF.rF); a.div(); g.set(u2); envFall(tmpF)
        g.get(fv); g.get(tmpF); a.mul(); g.set(envv)
        g.get(envv); g.f(1e-6); a.fcmp("<"); a.if(); g.f(0); g.set(envv); a.end()
      }
      a.else(); g.f(0); g.set(envv); a.end()
    }
    a.end()
  }
  const bqSrc = a.newLocal()
  const bqRun = (base: number, srcL: number, dstL: number) => {
    const o = base
    g.get(srcL); g.set(bqSrc) // src may alias dst (lp24 cascade): snapshot input first
    const L = (s: number) => slot(o + s)
    L(0); g.get(bqSrc); a.mul(); L(1); L(5); a.mul(); a.add(); L(2); L(6); a.mul(); a.add(); L(3); L(7); a.mul(); a.sub(); L(4); L(8); a.mul(); a.sub(); g.set(dstL)
    g.get(ST); slot(o + 7); a.storeF64((o + 8) * 8)
    g.get(ST); g.get(dstL); a.storeF64((o + 7) * 8)
    g.get(ST); slot(o + 5); a.storeF64((o + 6) * 8)
    g.get(ST); g.get(bqSrc); a.storeF64((o + 5) * 8)
  }
  slot(OFF.age); g.set(age); g.get(age); g.set(endAge)
  g.get(ST); a.loadI32(OFF.noiseSeed * 8); g.set(seedv)
  slot(OFF.wave); a.f64ToI32(); g.set(waveC)
  slot(OFF.osc2Wave); a.f64ToI32(); g.set(osc2C)
  g.get(osc2C); g.i(1); g.op(SUB); g.set(osc2W)
  g.i(0); g.set(done); g.i(0); g.set(i)
  g.loop("sn", () => { g.get(i); g.get(NN); g.op(GEU) }, () => {
    g.if(() => { g.get(done); g.i(0); a.op(0x46) }, () => {
      slot(OFF.startI); a.f64ToI32(); g.get(i); g.op(ADD); g.set(idx)
      // sustain extension
      g.get(SUSP); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.f(0); a.fcmp("!="); a.if()
      {
        g.get(age); g.f(1); a.add(); slot(OFF.dur); a.fcmp(">="); a.if()
        {
          g.get(age); slot(OFF.dur); g.f(1); a.add(); a.fcmp("<="); a.if()
          {
            g.get(age); g.f(2); a.add(); g.set(t); g.get(ST); g.get(t); a.storeF64(OFF.dur * 8)
            g.get(ST); g.get(t); slot(OFF.rF); g.f(0); a.fmax(); a.add(); a.storeF64(OFF.life * 8)
          }
          a.end()
        }
        a.end()
      }
      a.end()
      slot(OFF.life); g.get(age); a.fcmp("<="); a.if()
      { g.i(1); g.set(done) }
      a.else()
      {
        // baseF with glide
        slot(OFF.tau); g.f(0); a.fcmp(">"); a.if()
        {
          g.get(age); slot(OFF.tau); a.div(); a.fneg(); a.call(expf); g.set(t)
          slot(OFF.fg); slot(OFF.f0); a.sub(); g.get(t); a.mul(); slot(OFF.f0); a.add(); g.set(baseF)
        }
        a.else(); slot(OFF.f0); g.set(baseF); a.end()
        // pitchMul: bend+tune
        g.f(1); g.set(pitchMul)
        g.get(BEND); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.set(t)
        g.get(t); slot(OFF.tuneSemis); a.add(); g.set(u2)
        g.get(u2); g.f(0); a.fcmp("!="); a.if()
        { g.get(u2); g.f(1 / 12); a.mul(); g.f(0.6931471805599453); a.mul(); a.call(expf); g.get(pitchMul); a.mul(); g.set(pitchMul) }
        a.end()
        // mod wheel vibrato
        g.get(MODP); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.f(0); a.fcmp(">"); a.if()
        {
          slot(OFF.modPhase); slot(OFF.lfoRate); g.get(SRP); a.div(); a.add(); g.set(t)
          g.get(ST); g.get(t); g.get(t); a.op(TRUNC); a.sub(); a.storeF64(OFF.modPhase * 8)
          g.get(t); a.call(sin2pi)
          g.get(MODP); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); a.mul(); g.f(50); a.mul(); g.f(1 / 1200); a.mul(); g.f(0.6931471805599453); a.mul(); a.call(expf)
          g.get(pitchMul); a.mul(); g.set(pitchMul)
        }
        a.end()
        // pitch env
        slot(OFF.pitchEnvAmt); g.f(0); a.fcmp("!="); a.if()
        {
          g.get(age); slot(OFF.pitchEnvDecayF); a.div(); a.fneg(); a.call(expf); slot(OFF.pitchEnvAmt); a.mul(); g.f(1 / 12); a.mul(); g.f(0.6931471805599453); a.mul(); a.call(expf)
          g.get(baseF); a.mul(); g.set(baseF)
        }
        a.end()
        // sub
        g.f(0); g.set(sig) // reuse sig as subSig temp holder -> use y
        slot(OFF.phSub); g.get(baseF); g.f(0.5); a.mul(); g.get(pitchMul); a.mul(); g.get(SRP); a.div(); a.add(); g.set(t)
        g.get(ST); g.get(t); g.get(t); a.op(TRUNC); a.sub(); a.storeF64(OFF.phSub * 8)
        g.get(t); a.call(sin2pi); slot(OFF.subLevel); a.mul(); g.set(subV)
        // unison
        g.f(0); g.set(rawL); g.f(0); g.set(rawR)
        g.i(0); g.set(u)
        g.loop("un", () => { g.get(u); slot(OFF.unisonN); a.f64ToI32(); g.op(GEU) }, () => {
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.detune * 8); g.op(ADD); a.loadF64(0); g.set(t)
          g.get(baseF); g.get(pitchMul); a.mul(); g.get(t); a.mul(); g.set(freq)
          g.get(freq); g.get(SRP); a.div(); g.f(1e-9); a.fmax(); g.f(0.4999); a.fmin(); g.set(dtv)
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.ph1 * 8); g.op(ADD); a.loadF64(0)
          g.get(dtv); a.add(); g.set(phv)
          g.get(phv); g.get(phv); a.op(TRUNC); a.sub(); g.set(phv)
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.ph1 * 8); g.op(ADD); g.get(phv); a.storeF64(0)
          osc(waveC, phv, dtv, sig)
          g.get(osc2C); g.i(0); a.op(0x46); a.op(0x45); a.if() // osc2Wave != 0 (off=0)
          {
            g.get(freq); slot(OFF.osc2Ratio); a.mul(); g.get(SRP); a.div(); g.f(1e-9); a.fmax(); g.f(0.4999); a.fmin(); g.set(dt2v)
            g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.ph2 * 8); g.op(ADD); a.loadF64(0)
            g.get(dt2v); a.add(); g.set(phv)
            g.get(phv); g.get(phv); a.op(TRUNC); a.sub(); g.set(phv)
            g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.ph2 * 8); g.op(ADD); g.get(phv); a.storeF64(0)
            osc(osc2W, phv, dt2v, tmpF)
            g.get(tmpF); slot(OFF.osc2Level); a.mul(); g.get(sig); a.add(); g.set(sig)
          }
          a.end()
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.panL * 8); g.op(ADD); a.loadF64(0); g.set(panv)
          g.get(sig); g.get(panv); a.mul(); g.get(rawL); a.add(); g.set(rawL)
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.panR * 8); g.op(ADD); a.loadF64(0); g.set(tmpF)
          g.get(sig); g.get(tmpF); a.mul(); g.get(rawR); a.add(); g.set(rawR)
          g.inc(u)
        })
        slot(OFF.subLevel); g.f(0); a.fcmp("!="); a.if(); g.get(rawL); g.get(subV); a.add(); g.set(rawL); g.get(rawR); g.get(subV); a.add(); g.set(rawR); a.end()
        slot(OFF.noiseLevel); g.f(0); a.fcmp("!="); a.if()
        {
          g.get(seedv); g.i(1664525); a.op(MUL); g.i(1013904223); g.op(ADD); g.set(seedv)
          g.get(seedv); a.op(0xb8); g.f(2147483648); a.div(); g.f(1); a.sub(); slot(OFF.noiseLevel); a.mul(); g.set(t)
          g.get(rawL); g.get(t); a.add(); g.set(rawL); g.get(rawR); g.get(t); a.add(); g.set(rawR)
        }
        a.end()
        g.get(rawL); slot(OFF.unisonNorm); a.mul(); g.set(rawL)
        g.get(rawR); slot(OFF.unisonNorm); a.mul(); g.set(rawR)
        // hb history push (when hbOn)
        slot(OFF.hbOn); g.f(0); a.fcmp("!="); a.if()
        {
          slot(OFF.hbW); a.f64ToI32(); g.set(u)
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.hbL * 8); g.op(ADD); g.get(rawL); a.storeF64(0)
          g.get(ST); g.get(u); g.i(3); g.op(SHL); g.op(ADD); g.i(OFF.hbR * 8); g.op(ADD); g.get(rawR); a.storeF64(0)
          g.get(u); g.i(1); g.op(ADD); g.i(63); a.op(0x71); g.set(u)
          g.get(ST); g.get(u); a.i32ToF64(); a.storeF64(OFF.hbW * 8)
          g.get(ST); slot(OFF.hbN); g.f(1); a.add(); g.f(64); a.fmin(); a.storeF64(OFF.hbN * 8)
        }
        a.end()
        // drive (simple path)
        slot(OFF.driveMode); g.f(0); a.fcmp("!="); a.if()
        {
          const driveS = (srcL: number) => {
            g.get(srcL); slot(OFF.driveGain); a.mul(); a.call(tanhf); slot(OFF.driveNorm); a.div(); g.set(tmpF)
            slot(OFF.driveDb); g.f(3); a.fcmp(">="); a.if()
            { g.get(tmpF); g.set(srcL === rawL ? rawL : rawR) }
            a.else()
            {
              slot(OFF.driveDb); g.f(3); a.div(); g.set(u2)
              g.get(u2); g.get(u2); a.mul(); g.f(3); g.f(2); g.get(u2); a.mul(); a.sub(); a.mul(); g.set(t)
              g.get(tmpF); g.get(srcL); a.sub(); g.get(t); a.mul(); g.set(tmpF)
              g.get(srcL); g.get(tmpF); a.add(); g.set(srcL === rawL ? rawL : rawR)
            }
            a.end()
          }
          driveS(rawL); driveS(rawR)
        }
        a.end()
        bqRun(OFF.fL0, rawL, flv); bqRun(OFF.fR0, rawR, frv)
        slot(OFF.lp24); g.f(0); a.fcmp("!="); a.if()
        { bqRun(OFF.f2L0, flv, flv); bqRun(OFF.f2R0, frv, frv) }
        a.end()
        envAt(age)
        g.get(EXPRP); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.set(t)
        g.get(envv); slot(OFF.amp); a.mul(); g.get(t); a.mul(); g.set(envv)
        g.get(flv); g.get(envv); a.mul(); slot(OFF.gl); a.mul(); g.set(outv)
        g.get(OL); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.get(outv); a.add(); g.set(outv)
        g.get(OL); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); g.get(outv); a.storeF64(0)
        g.get(ST); g.get(outv); a.storeF64(OFF.lastL * 8)
        g.get(frv); g.get(envv); a.mul(); slot(OFF.gr); a.mul(); g.set(outv)
        g.get(OR2); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); a.loadF64(0); g.get(outv); a.add(); g.set(outv)
        g.get(OR2); g.get(idx); g.i(3); g.op(SHL); g.op(ADD); g.get(outv); a.storeF64(0)
        g.get(ST); g.get(outv); a.storeF64(OFF.lastR * 8)
        g.get(ST); g.get(envv); a.storeF64(OFF.level * 8)
        g.get(ST); slot(OFF.dur); g.get(age); a.fcmp("<="); a.if(F64); g.f(1); a.else(); g.f(0); a.end(); a.storeF64(OFF.releasing * 8)
        g.get(age); g.f(1); a.add(); g.set(endAge)
      }
      a.end()
    })
    g.get(age); g.f(1); a.add(); g.set(age); g.inc(i)
  })
  g.get(ST); g.get(endAge); a.storeF64(OFF.ageOut * 8)
  g.get(ST); g.get(seedv); a.storeI32(OFF.noiseSeed * 8)
  return b.addFunc(b.typeIdx([I32, I32, I32, I32, F64, I32, I32, I32, I32], []), [I32, I32, I32, I32, F64, I32, I32, I32, I32], a)
}

/** The kernel module binary (deterministic: same bytes every build). */
export function kernelModuleBytes(): Uint8Array {
  const b = new WasmBuilder()
  b.importMemory = { module: "env", name: "mem" }
  const sin2pi = emitSin2Pi(b)
  const log10 = emitLog10(b), pow10 = emitPow10(b), expf = emitExp(b)
  const tanhf = emitTanh(b, expf)
  const fft = emitFft(b), mac = emitMac(b), fdn = emitFdn(b, sin2pi)
  const mb3 = emitMultiband(b, 3, log10, pow10), mb4 = emitMultiband(b, 4, log10, pow10)
  const limk = emitLim(b, log10), compk = emitComp(b, log10, pow10), synthk = emitSynth(b, sin2pi, expf, tanhf)
  for (const [name, index] of Object.entries({ fft, mac, fdn, mb3, mb4, lim: limk, comp: compk, synth: synthk })) b.exports.push({ name, kind: "func", index })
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
