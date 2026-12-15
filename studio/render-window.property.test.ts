import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounceDetailed } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import { createDevice } from "./devices.ts"
import type { Score } from "./types.ts"

propTest("tape-wrap-keeps-constant-input-finite", { maxRuns: 3 }, property(
  gen.int({ min: 0, max: 12 }), driveDb => {
    const tape = createDevice("stock.tape", { driveDb, wowDepthMs: 1.2, wowRateHz: 0.6,
      flutterDepthMs: 0.15, flutterRateHz: 7, toneHz: 9000, hissLevel: 0 }, 48000)
    // Frame 1,260,000 lands within half an ulp of the delay ring boundary.
    const left = new Float32Array(1260100).fill(0.1), right = left.slice()
    tape.process(left, right)
    for (const ch of [left, right]) {
      expect(ch[1260000]).toBeCloseTo(ch[1259999], 6)
      expect(ch.at(-1)).toBeGreaterThan(0)
    }
  }))

const score = (source: string): Score => ({
  version: 1, bpm: 120, patterns: [], tracks: [{ id: "keys", name: "Keys", clips: [] }],
  devices: [{ id: "signal", type: "dsl", params: {}, source }, { id: "meter", type: "stock.gain", params: {} }],
  chains: [{ id: "chain", owner: "keys", order: ["signal", "meter"] }],
})

propTest("cached-window-excludes-loud-preroll-even-within-a-block", { maxRuns: 24 }, property(
  gen.int({ min: 257, max: 510 }), async start => {
    const s = score(`const state={i:0}; function process(l,r,p,s,d,ctx){
      s.i=s.i+1; const x=s.i<=${start}?0.8:0.1; return [x,x] }`)
    const opts = { cache: new StemCache(), untilFrame: 512 }
    const full = await bounceDetailed(s, opts)
    expect(full.telemetry.meter.max.peak).toBeCloseTo(0.8)
    for (let i = 0; i < 2; i++) {
      const part = await bounceDetailed(s, { ...opts, fromFrame: start })
      expect(part.telemetry.meter.max.peak).toBeCloseTo(0.1)
      expect(part.telemetry.meter.blocks).toBe(1)
      expect(part.channels[0]).toEqual(full.channels[0].slice(start))
    }
  }))

propTest("invalid-insert-stops-render-before-cache-commit", { maxRuns: 24 }, property(
  gen.int({ min: 1, max: 511 }), async frame => {
    const cache = new StemCache()
    const s = score(`const state={i:0}; function process(l,r,p,s,d,ctx){
      s.i=s.i+1; return [l,Math.sqrt(${frame}-s.i)] }`)
    await expect(bounceDetailed(s, { cache, untilFrame: 512 })).rejects.toThrow(
      `Non-finite right sample at frame ${frame} on node keys, device signal`)
    expect(cache.residentBytes).toBe(0)
  }))
