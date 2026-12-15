import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { analyzeTapMetrics, bounceDetailed, planRenderMemory } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import {
  DYNAMICS_ACTIVE_DB, DYNAMICS_MAX_WINDOWS, DYNAMICS_MIN_WINDOW_MS, DynamicsWindows, dynamicsPlan, dynamicsReport,
  type DynamicsTelemetry,
} from "./dynamics.ts"
import { createDevice } from "./devices.ts"
import type { Score } from "./types.ts"

const SR = 48000

propTest("partial-final-window-excludes-the-first-frame-outside-the-selection", property(
  gen.int({ min: 1, max: 4799 }), frames => {
    const windows = new DynamicsWindows(dynamicsPlan(frames, SR))
    windows.record(2, frames - 1, frames - 1)
    windows.record(10, frames, frames)
    expect(windows.toJSON().rows[0][1]).toBe(2)
  }))

propTest("dynamics-plan-is-bounded-and-covers-the-selection", { maxRuns: 60 }, property(
  gen.int({ min: 0, max: 48000 * 600 }), gen.int({ min: 8000, max: 96000 }),
  (frames, sr) => {
    const plan = dynamicsPlan(frames, sr)
    expect(plan.count).toBeLessThanOrEqual(DYNAMICS_MAX_WINDOWS)
    expect(plan.count * plan.windowFrames).toBeGreaterThanOrEqual(frames)
    if (plan.count > 1) expect((plan.count - 1) * plan.windowFrames).toBeLessThan(frames)
    if (frames > 0) expect((plan.windowFrames * 1000) / sr).toBeGreaterThanOrEqual(DYNAMICS_MIN_WINDOW_MS - 1000 / sr)
    expect(DynamicsWindows.bytes(plan)).toBeLessThanOrEqual(DYNAMICS_MAX_WINDOWS * 12)
  }))

propTest("window-accumulator-keeps-the-strongest-event-per-window-in-time-order", { maxRuns: 60 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 1000, max: 600000 }),
  (seed, frames) => {
    let s = seed
    const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
    const plan = dynamicsPlan(frames, SR)
    const w = new DynamicsWindows(plan, "key")
    const best = new Map<number, number>()
    for (let i = 0; i < 400; i++) {
      const at = Math.floor(rnd() * (frames + 50)) - 10 // some out of range
      const db = rnd() * 12
      w.record(db, at, at - 20)
      if (at >= 0 && at < frames) best.set(Math.floor(at / plan.windowFrames), Math.max(best.get(Math.floor(at / plan.windowFrames)) ?? 0, db))
    }
    const json: DynamicsTelemetry = w.toJSON()
    expect(json.key).toBe("key")
    expect(json.windows).toBe(plan.count)
    const starts = json.rows.map(r => r[0]!)
    expect(starts).toEqual([...starts].sort((a, b) => a - b))
    const expected = [...best.entries()].filter(([, db]) => db >= DYNAMICS_ACTIVE_DB)
    expect(json.rows.length).toBe(expected.length)
    for (const row of json.rows) {
      const win = Math.round(row[0]! / json.windowMs)
      expect(Math.abs(row[1]! - best.get(win)!)).toBeLessThanOrEqual(0.0051)
      expect(row[2]!).toBeGreaterThanOrEqual(row[0]! - 0.1)
      expect(row[2]!).toBeLessThan(row[0]! + json.windowMs + 0.1)
    }
    expect(JSON.stringify(json).length).toBeLessThan(64 * 40)
  }))

propTest("dynamics-report-is-bounded-and-merges-touching-windows-into-clusters", { maxRuns: 40 }, property(
  gen.int({ min: 1, max: 1e6 }), gen.int({ min: 1, max: 40 }),
  (seed, devices) => {
    let s = seed
    const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
    const plan = dynamicsPlan(60 * SR, SR)
    const inputs = Array.from({ length: devices }, (_, d) => {
      const w = new DynamicsWindows(plan)
      for (let i = 0; i < 90; i++) {
        const at = Math.floor(rnd() * 60 * SR)
        w.record(rnd() * 9, at, at - 100)
      }
      return { id: `d${d}`, node: "master", type: "stock.limiter", windows: w.toJSON() }
    })
    const report = dynamicsReport(inputs, { focus: new Set(inputs.map(i => i.id)), maxDevices: 5, maxRows: 7, maxClusters: 4 })!
    expect(report.devices.length).toBeLessThanOrEqual(5)
    expect(report.devices.length + (report.omittedDevices ?? 0)).toBe(inputs.filter(i => i.windows.rows.length).length)
    for (const d of report.devices) {
      expect(d.rows.length).toBeLessThanOrEqual(7)
      expect(d.maxDb).toBe(Math.max(...inputs.find(i => i.id === d.id)!.windows!.rows.map(r => r[1]!)))
      if (d.activeWindows > 7) expect(d.truncated).toBe(true)
    }
    for (let i = 1; i < report.devices.length; i++) expect(report.devices[i - 1]!.maxDb).toBeGreaterThanOrEqual(report.devices[i]!.maxDb)
    expect(report.clusters!.length).toBeLessThanOrEqual(4)
    // each cluster's peak must be a real window value of its device
    for (const c of report.clusters!) {
      const rows = inputs.find(i => i.id === c.device)!.windows.rows
      expect(rows.some(r => r[1] === c.maxDb)).toBe(true)
      expect(c.untilMs).toBeGreaterThan(c.fromMs)
    }
  }))

propTest("limiter-reports-the-peak-that-triggered-it-block-by-block", { maxRuns: 30 }, property(
  gen.int({ min: 1000, max: 3000 }), gen.int({ min: 2, max: 8 }), gen.int({ min: 1, max: 300 }),
  (spike, lookaheadMs, block) => {
    const lim = createDevice("stock.limiter", { inputGainDb: 0, ceilingDbtp: -6, releaseMs: 80, lookaheadMs }, SR)
    const n = 6000
    const l = new Float32Array(n).fill(0.01)
    l[spike] = 1.5
    const r = l.slice()
    let best = { db: 0, frame: -1, trigger: -1, base: 0 }
    for (let start = 0; start < n; start += block) {
      const end = Math.min(n, start + block)
      const reduction = (db: number, frame: number, trigger: number) => {
        if (db > best.db) best = { db, frame, trigger, base: start }
      }
      lim.process(l.subarray(start, end), r.subarray(start, end), { meter: { from: 0, until: end - start, values: {}, reduction } })
    }
    expect(best.db).toBeGreaterThan(8)
    // trigger is input-time (block-relative): the spike, give or take the interpolation centre
    expect(Math.abs(best.base + best.trigger - spike)).toBeLessThanOrEqual(2)
    // the reduction is carried by the output sample that holds the delayed spike
    expect(Math.abs(best.base + best.frame - (spike + lim.latency))).toBeLessThanOrEqual(lim.latency)
  }))

const spikeScore = (spikeFrame: number, lookaheadMs: number, ceilingDbtp: number): Score => ({
  version: 1, bpm: 120, patterns: [], tracks: [{ id: "keys", name: "Keys", clips: [] }],
  devices: [
    { id: "signal", type: "dsl", params: {}, source: `const state={i:0}; function process(l,r,p,s,d,ctx){
      s.i=s.i+1; const x=s.i===${spikeFrame + 1}?1.5:0.01; return [x,x] }` },
    { id: "limTrack", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp, lookaheadMs, releaseMs: 80 } },
    { id: "limMaster", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 80 } },
  ],
  chains: [
    { id: "kc", owner: "keys", order: ["signal", "limTrack"] },
    { id: "mc", owner: "master", order: ["limMaster"] },
  ],
})

propTest("reduction-is-binned-before-discarding-block-peaks", { maxRuns: 4 }, property(
  gen.int({ min: 1, max: 10 }), async delta => {
    // 4800 is inside a 256-frame block. A peak immediately before it
    // reduces the following sample in the one-frame final window too.
    const r = await bounceDetailed(spikeScore(4800 - delta, 0, -6), { untilFrame: 4801 })
    const rows = r.telemetry.limTrack.windows!.rows
    expect(rows.map(row => row[0])).toEqual([0, 100])
    expect(rows[1][1]).toBeGreaterThan(6)
  }))

propTest("render-windows-are-latency-aligned-cached-streamed-and-consistent-with-overall-stats", { maxRuns: 6 }, property(
  gen.int({ min: 20000, max: 40000 }), gen.int({ min: 3, max: 8 }), gen.int({ min: -12, max: -6 }),
  async (spike, lookaheadMs, ceilingDbtp) => {
    const score = spikeScore(spike, lookaheadMs, ceilingDbtp)
    const cache = new StemCache()
    const untilFrame = 60000
    const first = await bounceDetailed(score, { untilFrame, cache })
    const tel = first.telemetry.limTrack!
    const w = tel.windows!
    expect(w.rows.length).toBeGreaterThan(0)
    // overall stats stay in step with the windows
    expect(Math.max(...w.rows.map(r => r[1]!))).toBeCloseTo(tel.max.gainReductionDb!, 1)
    const peak = w.rows.reduce((a, r) => (r[1]! > a[1]! ? r : a))
    const spikeMs = (spike * 1000) / SR
    expect(Math.abs(peak[3]! - spikeMs)).toBeLessThan(0.1) // trigger = the offending input moment
    // latency aligned: the reduction lands on the spike, not lookahead later
    expect(Math.abs(peak[2]! - spikeMs)).toBeLessThan(Math.max(1.5, lookaheadMs / 2))
    expect(first.telemetry.limMaster!.windows === undefined || first.telemetry.limMaster!.windows!.windows === w.windows).toBe(true)

    // a cache hit must reproduce the same windows and stats
    const second = await bounceDetailed(score, { untilFrame, cache })
    expect(second.telemetry.limTrack!.windows).toEqual(w)
    expect(second.telemetry.limTrack!.max.gainReductionDb).toBe(tel.max.gainReductionDb)

    // streaming mix analysis reports the same windows without retaining audio
    const streamed = await analyzeTapMetrics(score, { untilFrame }, ["keys", "master"])
    expect(streamed.telemetry.limTrack!.windows).toEqual(w)

    // a sub-selection re-bases the windows on its own start
    const from = spike - 4000
    const sub = await bounceDetailed(score, { fromFrame: from, untilFrame: spike + 8000 })
    const sw = sub.telemetry.limTrack!.windows!
    const sp = sw.rows.reduce((a, r) => (r[1]! > a[1]! ? r : a))
    expect(Math.abs(sp[3]! - (spike - from) * 1000 / SR)).toBeLessThan(0.1)
    expect(sw.windows).toBeLessThanOrEqual(DYNAMICS_MAX_WINDOWS)
  }))

propTest("dynamics-windows-are-part-of-the-render-memory-plan", { maxRuns: 3 }, property(
  gen.int({ min: 1, max: 4 }),
  (seconds) => {
    const score = spikeScore(1000, 4, -6)
    const plan = planRenderMemory(score, { untilFrame: seconds * SR })
    expect(plan.dynamicsBytes).toBeGreaterThan(0)
    expect(plan.dynamicsBytes).toBeLessThanOrEqual(3 * DYNAMICS_MAX_WINDOWS * 12)
    expect(plan.fixedBytes).toBeGreaterThanOrEqual(plan.dynamicsBytes)
  }))
