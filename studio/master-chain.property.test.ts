// studio/master-chain.property.test.ts — EBU Tech 3342 LRA conformance and
// the optional master M/S EQ + stock.multiband stages. LRA: 3 s
// sliding short-term windows, 100 ms hop, absolute gate -70 LUFS, relative
// gate -20 LU below the short-term average, p95 - p10. Master stages must
// default off (bit-identical default master) and converge through the same
// cached pre-limiter path so the LUFS solver only iterates the limiter.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounce } from "./bounce.ts"
import { Soundloop } from "./host.ts"
import { lraOf, lufsOf, tapMetrics, truePeakAmplitude } from "./perception.ts"
import type { Score } from "./types.ts"

const SR = 48000
const db = (x: number): number => 20 * Math.log10(x)
const ampForLufs = (lufs: number): number => 10 ** (lufs / 20) // stereo 1 kHz: LUFS == peak dBFS

/** Stereo tone blocks at the given LUFS levels, `blockSec` each. */
function blocks(levelsLufs: number[], blockSec = 3, hz = 1000): [Float32Array, Float32Array] {
  const per = Math.round(SR * blockSec)
  const n = per * levelsLufs.length
  const l = new Float32Array(n), r = new Float32Array(n)
  levelsLufs.forEach((lvl, b) => {
    const a = ampForLufs(lvl)
    for (let i = 0; i < per; i++) {
      const v = Math.fround(a * Math.sin((2 * Math.PI * hz * (b * per + i)) / SR))
      l[b * per + i] = v; r[b * per + i] = v
    }
  })
  return [l, r]
}

describe("EBU Tech 3342 LRA conformance", () => {
  exampleTest("alternating -20 / -30 LUFS 3 s blocks measure LRA within ±0.5 LU of 10.0", () => {
    // Windows landing fully inside one level need >= 3 s of plateau on each
    // side; two-block plateaus give the p95/p10 tails their pure windows.
    const sig = blocks([-20, -20, -30, -30, -20, -20, -30, -30])
    expect(Math.abs(lraOf(sig, SR) - 10)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(tapMetrics(sig, SR).lraLu - 10)).toBeLessThanOrEqual(0.5)
  })

  exampleTest("steady tone LRA < 0.5 LU", () => {
    const sig = blocks([-20, -20, -20, -20])
    expect(lraOf(sig, SR)).toBeLessThan(0.5)
  })

  exampleTest("signals shorter than 3 s or silent measure 0", () => {
    expect(lraOf(blocks([-20], 1.5), SR)).toBe(0)
    expect(lraOf([new Float32Array(SR * 8), new Float32Array(SR * 8)], SR)).toBe(0)
    expect(lraOf([], SR)).toBe(0)
  })

  exampleTest("absolute gate -70 LUFS: below-gate windows do not count as -75 LU", () => {
    // Pure -75 LUFS windows fall under the absolute gate; straddling windows
    // read between the levels, so the range stays far below the raw 55 LU
    // span a gate-less percentile would report.
    const sig = blocks([-20, -20, -75, -75, -20, -20], 3)
    const v = lraOf(sig, SR)
    expect(v).toBeGreaterThan(0)
    expect(v).toBeLessThan(20)
  })
})

// ---- host master with optional pre-limiter stages --------------------------

function hostFixture(): Score {
  // Two synth voices a fifth apart, hard-panned opposite: real side energy for
  // the M/S shelf to shape (a dual-mono fixture has none).
  return {
    version: 1, bpm: 120,
    patterns: [
      { id: "pl", length: 3840, notes: [{ id: "a", at: 0, duration: 3840, pitch: 45, velocity: 100 }] },
      { id: "pr", length: 3840, notes: [{ id: "b", at: 0, duration: 3840, pitch: 69, velocity: 100 }] },
    ],
    tracks: [
      { id: "t", name: "T", pan: -0.8, clips: [{ pattern: "pl", at: 0, repeats: 1, transpose: 0 }] },
      { id: "u", name: "U", pan: 0.8, clips: [{ pattern: "pr", at: 0, repeats: 1, transpose: 0 }] },
    ],
    devices: [
      { id: "syn", type: "stock.synth", params: { waveform: "saw", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 } },
      { id: "syn2", type: "stock.synth", params: { waveform: "saw", attackS: 0, decayS: 0, sustain: 1, releaseS: 0 } },
    ],
    chains: [{ id: "tc", owner: "t", order: ["syn"] }, { id: "uc", owner: "u", order: ["syn2"] }],
  }
}

async function setupHost() {
  const root = mkdtempSync(join(tmpdir(), "soundloop-p1-master-"))
  const sl = new Soundloop(root)
  const created = await sl.call("create", {}) as { session: string; revision: string }
  const fx = hostFixture()
  const setup = await sl.call("edit", {
    session: created.session, base: created.revision, requestId: "setup",
    remove: [{ kind: "track", id: "main" }],
    replace: [
      ...fx.patterns.map((p) => ({ kind: "pattern", ...p })),
      ...fx.tracks.map((t) => ({ kind: "track", ...t })),
      ...fx.devices!.map((d) => ({ kind: "device", ...d })),
      ...fx.chains!.map((c) => ({ kind: "chain", ...c })),
    ],
  }) as { revision: string }
  return { root, sl, session: created.session, base: setup.revision }
}

type MasterRes = {
  ok: boolean; committed: boolean; revision: string | null
  lufs: number | null; lraLu: number; truePeakDbtp: number | null
  final: { lufs: number | null; lraLu: number; truePeakDbtp: number | null }
  iterations: number; search: { cached: boolean; predicted: unknown[] }
  limiter: { id: string; inputGainDb: number }
}

const MS_EQ = {
  band1Type: "highShelf", band1Hz: 8000, band1GainDb: 3, band1Q: 0.707, band1Channel: "side",
  band2Type: "lowShelf", band2Hz: 120, band2GainDb: -2, band2Q: 0.707, band2Channel: "mid",
}

describe("master: default unchanged, reports lraLu", () => {
  exampleTest("no M/S EQ / multiband: bit-identical committed limiter, lraLu reported", async () => {
    const { root, sl, session, base } = await setupHost()
    try {
      const res = await sl.call("master", {
        session, base, requestId: "m-default", targetLufs: -16, ceilingDbtp: -1, maxIterations: 4,
      }) as MasterRes
      expect(res.ok).toBe(true)
      expect(typeof res.lraLu).toBe("number")
      expect(res.final.lraLu).toBe(res.lraLu)
      expect(Math.abs((res.lufs ?? 99) - -16)).toBeLessThanOrEqual(0.3)
      expect(res.truePeakDbtp ?? 99).toBeLessThanOrEqual(-1)
      expect(res.search.cached).toBe(true)

      const committed = (await sl.call("read", { session, revision: res.revision! }) as { score: Score }).score
      const mchain = committed.chains!.find((c) => c.owner === "master")!
      // exactly the solver's limiter, no inserted stages
      expect(mchain.order).toEqual([res.limiter.id])
      const m = tapMetrics(await bounce(committed, {}), SR)
      expect(m.lraLu).toBe(res.lraLu)
      expect(Math.abs((m.lufs.value ?? 99) - (res.lufs ?? 0))).toBeLessThan(0.15)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 120000)
})

describe("master: M/S EQ + multiband stages", () => {
  exampleTest("converges within budget, respects ceiling, shapes side/multiband, deterministic", async () => {
    const { root, sl, session, base } = await setupHost()
    try {
      const run = async (requestId: string) => sl.call("master", {
        session, base, requestId, targetLufs: -16, ceilingDbtp: -1, maxIterations: 6,
        midSideEq: MS_EQ, multiband: "glue",
      }) as Promise<MasterRes>
      const res = await run("m-stages")
      expect(res.ok).toBe(true)
      expect(res.committed).toBe(true)
      expect(Math.abs((res.lufs ?? 99) - -16)).toBeLessThanOrEqual(0.3)
      expect(res.truePeakDbtp ?? 99).toBeLessThanOrEqual(-1)
      expect(res.iterations).toBeLessThanOrEqual(6)
      expect(res.search.cached).toBe(true) // pre-limiter chain cached; only limiter iterated
      expect(typeof res.lraLu).toBe("number")

      const committed = (await sl.call("read", { session, revision: res.revision! }) as { score: Score }).score
      const mchain = committed.chains!.find((c) => c.owner === "master")!
      const byId = new Map((committed.devices ?? []).map((d) => [d.id, d]))
      const eq = mchain.order.map((id) => byId.get(id)).find((d) => d?.type === "stock.eq")
      const mb = mchain.order.map((id) => byId.get(id)).find((d) => d?.type === "stock.multiband")
      expect(eq).toBeDefined()
      expect(mb).toBeDefined()
      expect(mchain.order[mchain.order.length - 1]).toBe(res.limiter.id) // limiter stays final
      expect(eq!.params.band1Channel).toBe("side")
      expect(eq!.params.band2Channel).toBe("mid")

      // Committed bounce agrees with the report, and the stages audibly shape:
      // side energy up (side shelf) versus the same master without stages.
      const withStages = await bounce(committed, {})
      const m = tapMetrics(withStages, SR)
      expect(Math.abs((m.lufs.value ?? 99) - (res.lufs ?? 0))).toBeLessThan(0.15)
      expect(m.lraLu).toBe(res.lraLu)
      expect(db(truePeakAmplitude(withStages))).toBeLessThanOrEqual(-1)
      // Side shelf measurably widens: side/mid energy ratio vs a plain master.
      const sideRatio = (ch: Float32Array[]): number => {
        let me = 0, se = 0
        for (let i = 0; i < ch[0].length; i++) {
          me += ((ch[0][i]! + ch[1][i]!) / 2) ** 2
          se += ((ch[0][i]! - ch[1][i]!) / 2) ** 2
        }
        return se / Math.max(me, 1e-30)
      }
      // Strip the inserted stages at the committed limiter gain: the side
      // shelf must measurably widen what the plain limiter-only master has.
      const plainScore: Score = { ...committed,
        devices: (committed.devices ?? []).filter((d) => d.type !== "stock.eq" && d.type !== "stock.multiband"),
        chains: (committed.chains ?? []).map((c) => c.owner === "master"
          ? { ...c, order: [res.limiter.id] } : c) }
      expect(sideRatio(withStages)).toBeGreaterThan(sideRatio(await bounce(plainScore, {})))
      // Deterministic across repeated runs: fresh host, same base, fresh requestId.
      {
        const fresh = await setupHost()
        try {
          const again = await fresh.sl.call("master", {
            session: fresh.session, base: fresh.base, requestId: "m-stages", targetLufs: -16,
            ceilingDbtp: -1, maxIterations: 6, midSideEq: MS_EQ, multiband: "glue",
          }) as MasterRes
          expect(again.ok).toBe(true)
          expect(again.lufs).toBe(res.lufs)
          expect(again.lraLu).toBe(res.lraLu)
          expect(again.truePeakDbtp).toBe(res.truePeakDbtp)
          expect(again.revision).toBe(res.revision)
        } finally { rmSync(fresh.root, { recursive: true, force: true }) }
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 180000)

  exampleTest("multiband params object works; bogus preset rejected", async () => {
    const { root, sl, session, base } = await setupHost()
    try {
      const res = await sl.call("master", {
        session, base, requestId: "m-mb-params", targetLufs: -16, ceilingDbtp: -1, maxIterations: 6,
        multiband: { bands: "3", band2ThresholdDb: -18, band2Ratio: 4, band2AttackMs: 20, band2ReleaseMs: 150 },
      }) as MasterRes
      expect(res.ok).toBe(true)
      expect(Math.abs((res.lufs ?? 99) - -16)).toBeLessThanOrEqual(0.3)
      expect(res.truePeakDbtp ?? 99).toBeLessThanOrEqual(-1)
      await expect(sl.call("master", {
        session, base, requestId: "m-mb-bad", targetLufs: -16, multiband: "nope",
      })).rejects.toThrow(/multiband/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 120000)

  exampleTest("invalid stage params reject with INVALID_ARGUMENT", async () => {
    const { root, sl, session, base } = await setupHost()
    try {
      const bad: Record<string, unknown>[] = [
        { multiband: { bands: "9" } },
        { midSideEq: { band1Type: "not_a_type" } },
        { midSideEq: { band1GainDb: 999 } },
        { multiband: null },
        { multiband: [1, 2] },
      ]
      for (const [i, extra] of bad.entries()) {
        let caught: unknown
        try { await sl.call("master", { session, base, requestId: `bad-${i}`, targetLufs: -16, ...extra }) }
        catch (e) { caught = e }
        expect(caught, JSON.stringify(extra)).toBeDefined()
        const msg = caught instanceof Error ? `${caught.message} ${(caught as { code?: string }).code ?? ""}` : String(caught)
        expect(msg).toMatch(/INVALID_ARGUMENT|invalid|multiband|midSideEq/)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 120000)

  exampleTest("lufsOf unchanged by the LRA refactor (calibration pin)", () => {
    const sig = blocks([-20, -30, -20, -30])
    const m = lufsOf(sig, SR)
    expect(m.kind).toBe("measured")
    // energy mean of -20/-30 LUFS blocks (gated: relative -10 LU keeps both)
    const expected = 10 * Math.log10((10 ** (-20 / 10) + 10 ** (-30 / 10)) / 2)
    expect(Math.abs((m.value ?? 99) - expected)).toBeLessThan(0.2)
  })
})
