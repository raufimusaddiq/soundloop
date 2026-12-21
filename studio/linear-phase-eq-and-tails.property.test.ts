import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { BlockCache } from "./block-cache.ts"
import { StemCache } from "./cache.ts"
import { bounce, bounceDetailed, bouncePlan, verifyRenderTails } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { compileGraph, describe as describeDevice, EQ_LINPHASE_LATENCY, EQ_LINPHASE_M } from "./mixer.ts"
import type { Score } from "./types.ts"

const SR = 48000

const runEq = (params: Record<string, number | string>, n = 16384, pos = 100, block = 256): { l: Float32Array; r: Float32Array; latency: number } => {
  const d = createDevice("stock.eq", params as never, SR)
  const l = new Float32Array(n), r = new Float32Array(n)
  l[pos] = 1; r[pos] = 1
  for (let i = 0; i < n; i += block) d.process(l.subarray(i, Math.min(n, i + block)), r.subarray(i, Math.min(n, i + block)))
  return { l, r, latency: d.latency }
}
const peakAt = (x: Float32Array): { idx: number; val: number } => {
  let idx = 0, val = -1
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]!) > val) { val = Math.abs(x[i]!); idx = i }
  return { idx, val }
}

describe("stock.eq linear phase", () => {
  exampleTest("schema: phaseMode enum, auto:false, smooth none; default minimum", () => {
    const spec = describeDevice("stock.eq")!.params.find((p) => p.name === "phaseMode")!
    expect(spec).toBeTruthy()
    expect(spec.auto).toBe(false)
    expect(spec.smooth).toBe("none")
    expect(spec.unit).toBe("minimum|linear")
  })

  exampleTest("impulse response symmetric around latencyFrames (zero phase)", () => {
    const { l, latency } = runEq({ phaseMode: "linear", bellGainDb: 6, bellHz: 1000, bellQ: 1 })
    expect(latency).toBe(EQ_LINPHASE_LATENCY)
    const { idx } = peakAt(l)
    expect(idx).toBe(100 + EQ_LINPHASE_LATENCY)
    let err = 0
    for (let k = 1; k <= 2200; k++) err = Math.max(err, Math.abs((l[idx - k] ?? 0) - (l[idx + k] ?? 0)))
    expect(err).toBeLessThan(1e-9)
  })

  exampleTest("+6 dB bell at 1 kHz magnitude within 0.5 dB; +6/-6 bells cancel", () => {
    const gainDb = (params: Record<string, number | string>, hz: number): number => {
      const d = createDevice("stock.eq", params as never, SR)
      const n = 16384
      const l = new Float32Array(n), r = new Float32Array(n)
      for (let i = 0; i < n; i++) { const v = Math.sin(2 * Math.PI * hz * i / SR) * 0.5; l[i] = v; r[i] = v }
      for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
      let s = 0
      for (let i = n - 4096; i < n; i++) s += l[i]! * l[i]!
      return 20 * Math.log10(Math.sqrt(s / 4096) / (0.5 / Math.SQRT2))
    }
    const g = gainDb({ phaseMode: "linear", bellGainDb: 6, bellHz: 1000, bellQ: 1 }, 1000)
    expect(Math.abs(g - 6)).toBeLessThanOrEqual(0.5)
    const a = runEq({ phaseMode: "linear", bellGainDb: 6, bellHz: 1000, bellQ: 1 })
    const b = runEq({ phaseMode: "linear", bellGainDb: -6, bellHz: 1000, bellQ: 1 })
    let err = 0
    for (let i = 0; i < a.l.length; i++) {
      const ref = i === 100 + EQ_LINPHASE_LATENCY ? 2 : 0
      err = Math.max(err, Math.abs(a.l[i]! + b.l[i]! - ref))
    }
    expect(err).toBeLessThan(0.05)
  })

  exampleTest("minimum mode bit-identical to baseline hash; latency 0", () => {
    const d = createDevice("stock.eq", { bellGainDb: 6, bellHz: 1000, hpHz: 100, band1Type: "bell", band1Hz: 2000, band1GainDb: -3 } as never, SR)
    const l = new Float32Array(8192), r = new Float32Array(8192)
    l[100] = 1; r[100] = 0.5
    for (let i = 0; i < 31; i++) d.process(l.subarray(i * 256, (i + 1) * 256), r.subarray(i * 256, (i + 1) * 256))
    let h = 0
    for (let i = 0; i < 8192; i++) { h = (h * 31 + Math.round(l[i]! * 1e7)) >>> 0; h = (h * 31 + Math.round(r[i]! * 1e7)) >>> 0 }
    expect(h.toString(16)).toBe("8cd8058")
    expect(d.latency).toBe(0)
    const explicit = runEq({ phaseMode: "minimum", bellGainDb: 6, bellHz: 1000 })
    const implicit = runEq({ bellGainDb: 6, bellHz: 1000 })
    for (let i = 0; i < implicit.l.length; i++) expect(explicit.l[i]).toBe(implicit.l[i]!)
  })

  exampleTest("Device.reset clears linear history; bs64 vs bs256 invariant", () => {
    const d = createDevice("stock.eq", { phaseMode: "linear", bellGainDb: 6, bellHz: 1000 } as never, SR)
    const n = 8192
    const l1 = new Float32Array(n), r1 = new Float32Array(n)
    l1[100] = 1; r1[100] = 1
    for (let i = 0; i < n; i += 256) d.process(l1.subarray(i, Math.min(n, i + 256)), r1.subarray(i, Math.min(n, i + 256)))
    d.reset?.()
    const l2 = new Float32Array(n), r2 = new Float32Array(n)
    l2[100] = 1; r2[100] = 1
    for (let i = 0; i < n; i += 256) d.process(l2.subarray(i, Math.min(n, i + 256)), r2.subarray(i, Math.min(n, i + 256)))
    for (let i = 0; i < n; i++) expect(l2[i]).toBe(l1[i]!)
    const a = runEq({ phaseMode: "linear", bellGainDb: 6, bellHz: 1000 }, 8192, 100, 64)
    const b = runEq({ phaseMode: "linear", bellGainDb: 6, bellHz: 1000 }, 8192, 100, 256)
    let err = 0
    for (let i = 0; i < 8192; i++) err = Math.max(err, Math.abs(a.l[i]! - b.l[i]!))
    expect(err).toBeLessThan(1e-6)
  })

  exampleTest("mixer PDC: linear EQ latency reported; bounce aligns parallel tracks", async () => {
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
      tracks: [
        { id: "a", name: "A", pan: -1, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
        { id: "b", name: "B", pan: 1, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] },
      ],
      devices: [
        { id: "sa", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age===0?0.5:0}" },
        { id: "sb", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age===0?0.5:0}" },
        { id: "eq", type: "stock.eq", params: { phaseMode: "linear", bellGainDb: 6, bellHz: 1000 } },
      ],
      chains: [{ id: "ca", owner: "a", order: ["sa", "eq"] }, { id: "cb", owner: "b", order: ["sb"] }],
    }
    const graph = compileGraph(score, { sampleRate: SR })
    const eq = graph.nodes.find((n) => n.id === "a")!.inserts.find((i) => i.id === "eq")!
    expect(eq.latencyMs).toBeCloseTo((EQ_LINPHASE_LATENCY * 1000) / SR, 9)
    expect(bouncePlan(score, { sampleRate: SR }).latencyFrames).toBe(EQ_LINPHASE_LATENCY)
    const [l, r] = await bounce(score, { sampleRate: SR })
    const first = (x: Float32Array): number => { for (let i = 0; i < x.length; i++) if (Math.abs(x[i]!) > 1e-4) return i; return -1 }
    expect(first(l)).toBe(0)
    expect(first(r)).toBe(0)
  })

  exampleTest("M/S side band routes cleanly (side-only boost affects difference only)", () => {
    const params = { phaseMode: "linear", band1Type: "bell", band1Hz: 1000, band1GainDb: 6, band1Q: 1, band1Channel: "side" }
    const d = createDevice("stock.eq", params as never, SR)
    const n = 16384
    const l = new Float32Array(n), r = new Float32Array(n)
    l[100] = 1; r[100] = -1 // pure side (S=1, M=0 at impulse)
    for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
    const { idx, val } = peakAt(l)
    expect(idx).toBe(100 + EQ_LINPHASE_LATENCY)
    // Impulse peak through a +6 dB bell kernel is ~1.05 (kernel shape, not
    // sine gain); B9's sine-gain checks below prove exact routing. The old
    // scheme LOOKED boosted here only because delta doubled the side.
    expect(val).toBeGreaterThan(1.0)
    expect(val).toBeLessThan(1.2)
    expect(Math.abs(l[idx]! + r[idx]!)).toBeLessThan(1e-6) // mid stays 0
    // B9 regression: no -100% pre-echo at t+512.
    expect(Math.abs(l[100 + 512]!)).toBeLessThan(1e-4)
    expect(Math.abs(r[100 + 512]!)).toBeLessThan(1e-4)
  })

  // B9: the old dual-convolver + linDryS scheme corrupted EVERY stereo signal.
  exampleTest("flat stereo: L=1,R=0 -> unity at t+1536, silence at t+512", () => {
    const { l, r } = runEqStereo({ phaseMode: "linear" }, 100)
    expect(l[100 + EQ_LINPHASE_LATENCY]).toBeCloseTo(1, 3)
    expect(r[100 + EQ_LINPHASE_LATENCY]).toBeCloseTo(0, 3)
    expect(Math.abs(l[100 + 512]!)).toBeLessThan(1e-4) // was -0.5 pre-echo
    expect(Math.abs(r[100 + 512]!)).toBeLessThan(1e-4) // was +0.5 pre-echo
  })

  exampleTest("pure side: L=1,R=-1 -> exact +1/-1 at t+1536, silence at t+512", () => {
    const d = createDevice("stock.eq", { phaseMode: "linear" } as never, SR)
    const n = 16384
    const l = new Float32Array(n), r = new Float32Array(n)
    l[100] = 1; r[100] = -1
    for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
    const at = 100 + EQ_LINPHASE_LATENCY
    expect(l[at]).toBeCloseTo(1, 3) // was +2.0 (+6 dB error)
    expect(r[at]).toBeCloseTo(-1, 3)
    expect(Math.abs(l[100 + 512]!)).toBeLessThan(1e-4) // was -1.0 pre-echo
    expect(Math.abs(r[100 + 512]!)).toBeLessThan(1e-4)
  })

  exampleTest("mid-only +6 dB bell leaves pure side at 0.00 dB", () => {
    const gainDb = (params: Record<string, number | string>): number => {
      const d = createDevice("stock.eq", params as never, SR)
      const n = 16384, hz = 1000
      const l = new Float32Array(n), r = new Float32Array(n)
      for (let i = 0; i < n; i++) { const v = Math.sin(2 * Math.PI * hz * i / SR) * 0.5; l[i] = v; r[i] = -v } // pure side
      for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
      let s = 0
      for (let i = n - 4096; i < n; i++) s += l[i]! * l[i]!
      return 20 * Math.log10(Math.sqrt(s / 4096) / (0.5 / Math.SQRT2))
    }
    const g = gainDb({ phaseMode: "linear", band1Type: "bell", band1Hz: 1000, band1GainDb: 6, band1Q: 1, band1Channel: "mid" })
    expect(Math.abs(g)).toBeLessThanOrEqual(0.05) // was +11.12 dB
  })

  exampleTest("side-only +6 dB bell leaves pure mid at 0.00 dB", () => {
    const gainDb = (params: Record<string, number | string>): number => {
      const d = createDevice("stock.eq", params as never, SR)
      const n = 16384, hz = 1000
      const l = new Float32Array(n), r = new Float32Array(n)
      for (let i = 0; i < n; i++) { const v = Math.sin(2 * Math.PI * hz * i / SR) * 0.5; l[i] = v; r[i] = v } // pure mid
      for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
      let s = 0
      for (let i = n - 4096; i < n; i++) s += l[i]! * l[i]!
      return 20 * Math.log10(Math.sqrt(s / 4096) / (0.5 / Math.SQRT2))
    }
    const g = gainDb({ phaseMode: "linear", band1Type: "bell", band1Hz: 1000, band1GainDb: 6, band1Q: 1, band1Channel: "side" })
    expect(Math.abs(g)).toBeLessThanOrEqual(0.05)
  })

  exampleTest("mixed stereo+mid+side bands: impulses stay separated", () => {
    const params = {
      phaseMode: "linear", bellGainDb: 6, bellHz: 1000, bellQ: 1,
      band1Type: "bell", band1Hz: 500, band1GainDb: 6, band1Q: 1, band1Channel: "mid",
      band2Type: "bell", band2Hz: 2000, band2GainDb: -6, band2Q: 1, band2Channel: "side",
    }
    const d = createDevice("stock.eq", params as never, SR)
    const n = 16384
    const l = new Float32Array(n), r = new Float32Array(n)
    l[100] = 1; r[100] = 0 // M=0.5, S=0.5
    for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
    const at = 100 + EQ_LINPHASE_LATENCY
    // Both components pass through finite, distinct kernels: no pre-echo,
    // no NaN, mid stays separable from side.
    expect(Number.isFinite(l[at])).toBe(true)
    expect(Math.abs(l[100 + 512]!)).toBeLessThan(0.05)
    expect(Math.abs(r[100 + 512]!)).toBeLessThan(0.05)
    expect(l[at]).not.toBeCloseTo(0, 1)
  })
})

/** Impulse L-only through a fresh EQ (B9 helper). */
function runEqStereo(params: Record<string, number | string>, pos = 100): { l: Float32Array; r: Float32Array } {
  const d = createDevice("stock.eq", params as never, SR)
  const n = 16384
  const l = new Float32Array(n), r = new Float32Array(n)
  l[pos] = 1
  for (let i = 0; i < n; i += 256) d.process(l.subarray(i, Math.min(n, i + 256)), r.subarray(i, Math.min(n, i + 256)))
  return { l, r }
}

describe("automated tail verification", () => {
  const cleanScore = (): Score => ({
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [{ id: "syn", type: "stock.synth", params: {} }],
    chains: [{ id: "c", owner: "t", order: ["syn"] }],
  })
  const longTail = (): Score => ({
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [
      { id: "syn", type: "stock.synth", params: {} },
      { id: "dl", type: "stock.delay", params: { time: 2000, feedback: 0.95, mix: 1 } },
    ],
    chains: [{ id: "c", owner: "t", order: ["syn", "dl"] }],
  })

  exampleTest("clean well-bounded track: no findings", async () => {
    expect(await verifyRenderTails(cleanScore(), { sampleRate: 8000 })).toEqual([])
  })

  exampleTest("long-tail delay past declared tail flagged > -80 dBFS", async () => {
    const findings = await verifyRenderTails(longTail(), { sampleRate: 8000 })
    const f = findings.find((x) => x.device === "dl")
    expect(f).toBeTruthy()
    expect(f!.node).toBe("t")
    expect(f!.declaredTailS).toBe(270)
    expect(f!.residualPeakDbfs).toBeGreaterThan(-80)
    expect(Number.isFinite(f!.residualRmsDbfs)).toBe(true)
  })

  exampleTest("gated DSL tone + linear EQ (+12 dB) yields no false-positive findings", async () => {
    const gated: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 480, notes: [{ id: "n", at: 0, duration: 480, pitch: 69, velocity: 100 }] }],
      tracks: [{ id: "t", name: "T", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [
        // Gated (single-frame) source: all post-note energy is FIR ringing.
        { id: "syn", type: "dsl", params: {}, source: "function voice(v,p,s,d){return v.age===0?0.5:0}" },
        { id: "eq", type: "stock.eq", params: { phaseMode: "linear", bellGainDb: 12, bellHz: 1000, bellQ: 2 } },
      ],
      chains: [{ id: "c", owner: "t", order: ["syn", "eq"] }],
    }
    // tailOf now declares the FIR's 1024-sample post-ring, so the plan tail
    // covers it and TailVerifier sees silence. (Was: -34.5 dBFS false positive.)
    expect(await verifyRenderTails(gated, { sampleRate: 8000 })).toEqual([])
    const findings = await verifyRenderTails(longTail(), { sampleRate: 8000 })
    expect(findings.find((x) => x.device === "dl")).toBeTruthy() // genuine tails still flag
  })

  exampleTest("verifyTails catches long tail identically under parallel + warm caches", async () => {
    const s = longTail()
    const serial = await verifyRenderTails(s, { sampleRate: 8000 })
    expect(serial.find((x) => x.device === "dl")).toBeTruthy()
    // Parallel preseed must be disabled (preseeded nodes skip TailVerifier).
    const par = await bounceDetailed(s, { sampleRate: 8000, verifyTails: true, parallel: 2 })
    expect(par.tailFindings.find((x) => x.device === "dl")).toBeTruthy()
    // Warm StemCache: first (cold) pass populates, second must still measure.
    const stems = new StemCache(64 * 1024 * 1024)
    await bounceDetailed(s, { sampleRate: 8000, cache: stems })
    const warmStem = await bounceDetailed(s, { sampleRate: 8000, verifyTails: true, cache: stems })
    expect(warmStem.tailFindings.find((x) => x.device === "dl")).toBeTruthy()
    // Warm BlockCache: same guarantee.
    const blocks = new BlockCache(64 * 1024 * 1024)
    await bounceDetailed(s, { sampleRate: 8000, blockCache: blocks })
    const warmBlock = await bounceDetailed(s, { sampleRate: 8000, verifyTails: true, blockCache: blocks })
    expect(warmBlock.tailFindings.find((x) => x.device === "dl")).toBeTruthy()
  })

  exampleTest("default renders unaffected: verifyTails unset gives empty findings, same plan length as before", async () => {
    const score = cleanScore()
    const plain = await bounceDetailed(score, { sampleRate: 8000 })
    expect(plain.tailFindings).toEqual([])
    const verified = await bounceDetailed(score, { sampleRate: 8000, verifyTails: true })
    expect(plain.plan.untilFrame).toBe(bouncePlan(score, { sampleRate: 8000 }).untilFrame)
    expect(verified.plan.untilFrame).toBe(plain.plan.untilFrame + 2 * 8000)
    // default audio prefix bit-identical
    for (let i = 0; i < plain.channels[0]!.length; i++) expect(verified.channels[0]![i]).toBe(plain.channels[0]![i]!)
  })
})
