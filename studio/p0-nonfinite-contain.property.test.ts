// studio/p0-nonfinite-contain.property.test.ts — P0 Item 91:
// onNonFinite "abort" (legacy throw) vs "contain" (zero block + device.reset + finding),
// and Device.reset() clearing poisoned stock/DSL state.
import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { bounceDetailed } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import { STOCK_TYPES } from "./mixer.ts"
import { createDslDevice } from "./dsp/device.ts"
import type { Score } from "./types.ts"

const SR = 48000
const BLOCK = 256
const UNTIL = 1536

const poisonSource = (frame: number): string => `const state = { i: 0, bad: 0 }
function process(inL, inR, p, s, d, ctx) {
  s.i = s.i + 1
  if (s.i === ${frame + 1}) s.bad = 1
  if (s.bad !== 0) return [Math.sqrt(-1), Math.sqrt(-1)]
  return [inL, inR]
}`

const passSource = `function process(inL, inR, p, s, d, ctx) {
  return [inL, inR]
}`

const score = (source: string): Score => ({
  version: 1,
  bpm: 120,
  patterns: [
    { id: "keysP", length: 480, notes: [{ id: "k", at: 0, duration: 480, pitch: 57, velocity: 100 }] },
    { id: "padP", length: 480, notes: [{ id: "p", at: 0, duration: 480, pitch: 64, velocity: 80 }] },
  ],
  tracks: [
    { id: "keys", name: "Keys", clips: [{ pattern: "keysP", at: 0, repeats: 1, transpose: 0 }] },
    { id: "pad", name: "Pad", clips: [{ pattern: "padP", at: 0, repeats: 1, transpose: 0 }] },
  ],
  devices: [{ id: "signal", type: "dsl", params: {}, source }],
  chains: [{ id: "c", owner: "keys", order: ["signal"] }],
})

const allFinite = (channels: [Float32Array, Float32Array]): boolean => {
  for (const ch of channels) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i]!)) return false
  return true
}

propTest("dsl nonfinite is contained, recorded, isolated and recovers after reset", { maxRuns: 8 }, property(
  gen.int({ min: 1000, max: 1200 }), async frame => {
    const rendered = await bounceDetailed(score(poisonSource(frame)),
      { untilFrame: UNTIL, onNonFinite: "contain" }, ["keys", "pad"])
    const baseline = await bounceDetailed(score(passSource), { untilFrame: UNTIL }, ["keys", "pad"])

    expect(rendered.nonFinite).toEqual([{ node: "keys", device: "signal", frame }])
    expect(allFinite(rendered.channels)).toBe(true)
    expect(allFinite(rendered.taps.get("keys")!)).toBe(true)
    expect(allFinite(rendered.taps.get("pad")!)).toBe(true)

    // The other track is untouched by the contained fault.
    const [padL, padR] = baseline.taps.get("pad")!
    const [rPadL, rPadR] = rendered.taps.get("pad")!
    expect(Array.from(rPadL)).toEqual(Array.from(padL))
    expect(Array.from(rPadR)).toEqual(Array.from(padR))

    const blockStart = Math.floor(frame / BLOCK) * BLOCK
    const blockEnd = blockStart + BLOCK
    // The offending block is zeroed on the faulting node.
    const [keysL, keysR] = rendered.taps.get("keys")!
    for (let i = blockStart; i < blockEnd; i++) {
      expect(keysL[i]).toBe(0)
      expect(keysR[i]).toBe(0)
    }

    // After reset the DSL device recovers: later blocks match the healthy pass-through render.
    const [baseL, baseR] = baseline.taps.get("keys")!
    for (let i = blockEnd; i < UNTIL; i++) {
      expect(keysL[i]).toBeCloseTo(baseL[i]!, 6)
      expect(keysR[i]).toBeCloseTo(baseR[i]!, 6)
    }
    let energyAfter = 0
    for (let i = blockEnd; i < UNTIL; i++) energyAfter += Math.abs(rendered.channels[0]![i]!) + Math.abs(rendered.channels[1]![i]!)
    expect(energyAfter).toBeGreaterThan(0)

    // Default ("abort") preserves the legacy NON_FINITE_AUDIO throw.
    let thrown: unknown
    try { await bounceDetailed(score(poisonSource(frame)), { untilFrame: UNTIL }) } catch (error) { thrown = error }
    expect((thrown as { code?: string })?.code).toBe("NON_FINITE_AUDIO")
    expect((thrown as Error)?.message).toBe(`Non-finite left sample at frame ${frame} on node keys, device signal`)
  }))

propTest("stock Device.reset clears poisoned state cleanly", { maxRuns: 3 }, property(
  gen.int({ min: 0, max: STOCK_TYPES.length - 1 }), offset => {
    // Rotate through every stock type on each run so coverage is complete regardless of seed.
    for (let k = 0; k < STOCK_TYPES.length; k++) {
      const type = STOCK_TYPES[(offset + k) % STOCK_TYPES.length]!
      const poisoned = createDevice(type, {}, SR)
      const fresh = createDevice(type, {}, SR)
      try {
        const badL = new Float32Array(256).fill(NaN)
        const badR = new Float32Array(256).fill(Infinity)
        poisoned.process(badL, badR)
        expect(typeof poisoned.reset).toBe("function")
        poisoned.reset!()

        const outL = new Float32Array(256)
        const outR = new Float32Array(256)
        poisoned.process(outL, outR)
        const refL = new Float32Array(256)
        const refR = new Float32Array(256)
        fresh.process(refL, refR)
        expect(Array.from(outL), type).toEqual(Array.from(refL))
        expect(Array.from(outR), type).toEqual(Array.from(refR))
        expect(allFinite([outL, outR]), type).toBe(true)
      } finally {
        poisoned.dispose?.()
        fresh.dispose?.()
      }
    }
  }))

propTest("dsl device reset clears effect state and restores fixed controls", { maxRuns: 8 }, property(
  gen.int({ min: 1, max: 512 }), frames => {
    const dev = createDslDevice({
      source: `const params = { gain: { default: 1, min: 0, max: 2 } }
const state = { x: 0 }
function process(inL, inR, p, s, d, ctx) {
  s.x = s.x + 1
  return [s.x * p.gain, inR]
}`,
    }, SR)
    dev.setParam("gain", 0.5)
    const aL = new Float32Array(frames), aR = new Float32Array(frames)
    dev.process(aL, aR)
    expect(aL[frames - 1]).toBeCloseTo(frames * 0.5, 5)
    dev.reset()
    const bL = new Float32Array(frames), bR = new Float32Array(frames)
    dev.process(bL, bR)
    expect(Array.from(bL)).toEqual(Array.from(aL))
    expect(Array.from(bR)).toEqual(Array.from(aR))
    expect(dev.telemetry().calls).toBe(1)
  }))
