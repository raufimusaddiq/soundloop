// Expressive notes and controllers drive stock.multisampler.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { bounce } from "./bounce.ts"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { replayTriggers, loadInstrument } from "./sfz.ts"
import { encodeWav } from "./wav.ts"
import { validateScore } from "./score.ts"
import type { Score } from "./types.ts"

const SR = 48000
const sine = (hz: number, seconds: number) => Float32Array.from({ length: Math.round(SR * seconds) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / SR))
const files = new Map([["a.wav", encodeWav([sine(440, 2)], SR, "float32")], ["b.wav", encodeWav([sine(880, 2)], SR, "float32")]])
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, b - a)) }
const hzOf = (x: Float32Array, from: number, until: number): number => {
  let c = 0, first = -1, last = -1
  for (let i = from + 1; i < until; i++) if (x[i - 1]! <= 0 && x[i]! > 0) { c++; if (first < 0) first = i; last = i }
  return c > 1 ? ((c - 1) * SR) / (last - first) : 0
}
const PLAIN = "<region> sample=a.wav pitch_keycenter=69 lokey=60 hikey=80 ampeg_release=0.01"
const KS = `<group> sw_lokey=24 sw_hikey=26 sw_default=24 sw_last=24 sw_label=Sustain <region> sample=a.wav pitch_keycenter=69 lokey=60 hikey=80 ampeg_release=0.01
<group> sw_lokey=24 sw_hikey=26 sw_last=25 sw_label=Spiccato <region> sample=b.wav pitch_keycenter=69 lokey=60 hikey=80 ampeg_release=0.01`
const inst = (sfz: string) => loadInstrument({ name: "t", sfz, files }, SR)

/** Render absolute-frame events through a multisampler, splitting blocks as given. */
function run(sfz: string, evs: { at: number; ev: Omit<DeviceEvent, "offset"> }[], frames: number, blocks = [256]): [Float32Array, Float32Array] {
  const dev = createDevice("stock.multisampler", {}, SR, { instrument: inst(sfz), id: "t" })
  const L = new Float32Array(frames), R = new Float32Array(frames)
  for (let o = 0, k = 0; o < frames;) {
    const n = Math.min(blocks[k++ % blocks.length]!, frames - o)
    const events = evs.filter((e) => e.at >= o && e.at < o + n).map((e) => ({ ...e.ev, offset: e.at - o }) as DeviceEvent)
    dev.process(L.subarray(o, o + n), R.subarray(o, o + n), { events })
    o += n
  }
  return [L, R]
}
const on = (at: number, durationFrames: number, extra: object = {}, pitch = 69) => ({ at, ev: { pitch, velocity: 127, durationFrames, ...extra } as never })
const ev = (at: number, e: object) => ({ at, ev: e as never })
const near = (a: number, b: number, tol = 0.02) => expect(Math.abs(a / b - 1)).toBeLessThan(tol)

describe("expressive notes drive stock.multisampler", () => {
  exampleTest("per-note tuning (Note.detuneCents) and track pitch bend retune the voice", () => {
    near(hzOf(run(PLAIN, [on(0, 30000)], 30000)[0]!, 2000, 28000), 440)
    near(hzOf(run(PLAIN, [on(0, 30000), ev(0, { expr: "tuning", key: 69, value: 12 })], 30000)[0]!, 2000, 28000), 880)
    const [bent] = run(PLAIN, [on(0, 40000), ev(20000, { pitchBend: 12 })], 40000)
    near(hzOf(bent!, 2000, 18000), 440)
    near(hzOf(bent!, 22000, 38000), 880)
  })
  exampleTest("per-note pan places the voice; CC11 scales its level", () => {
    const [l, r] = run(PLAIN, [on(0, 20000), ev(0, { expr: "pan", key: 69, value: -1 })], 20000)
    expect(rms(l, 1000, 18000)).toBeGreaterThan(0.1)
    expect(rms(r, 1000, 18000)).toBeLessThan(1e-6)
    const full = rms(run(PLAIN, [on(0, 20000)], 20000)[0]!, 1000, 18000)
    const half = rms(run(PLAIN, [on(0, 20000), ev(0, { cc: 11, value: 64 })], 20000)[0]!, 1000, 18000)
    near(half / full, 64 / 127, 0.01)
  })
  exampleTest("CC64 sustain pedal holds the voice past note-off until released", () => {
    const frames = 60000
    const dry = run(PLAIN, [on(0, 3000)], frames)[0]!
    expect(rms(dry, 10000, 20000)).toBeLessThan(1e-6)
    const held = run(PLAIN, [ev(0, { cc: 64, value: 127 }), on(0, 3000), ev(30000, { cc: 64, value: 0 })], frames)[0]!
    expect(rms(held, 10000, 20000)).toBeGreaterThan(0.1)
    expect(rms(held, 32000, 36000)).toBeLessThan(1e-6) // released at pedal-up (10 ms tail)
  })
  exampleTest("Note.articulation selects an sw_label keyswitch (sticky), by note name too; unknown names are ignored", () => {
    const hz = (e: object[]) => hzOf(run(KS, e.map((x, i) => (x as { at?: number }).at !== undefined ? x : on(i * 20000, 15000, x)) as never, 40000)[0]!, 22000, 34000)
    near(hz([{}, { articulation: "spiccato" }]), 880)
    near(hz([{ articulation: "spiccato" }, { articulation: "foo" }]), 880)  // keyswitch persists
    near(hz([{ articulation: "spiccato" }, { articulation: "c1" }]), 440)   // note name 24 = Sustain switch
    near(hz([{}, { articulation: "nope" }]), 440)
    const notes = [{ start: 0, dur: 100, pitch: 69, velocity: 100, articulation: "Spiccato" }]
    expect(replayTriggers(inst(KS).regions, notes, SR)[0]!.swLast).toBe(25)
  })
  exampleTest("everything together is invariant to block layout", () => {
    const evs = [ev(0, { cc: 64, value: 127 }), on(0, 3000), ev(0, { expr: "tuning", key: 69, value: 0.37 }), ev(0, { expr: "pan", key: 69, value: 0.5 }),
      ev(5000, { cc: 11, value: 90 }), ev(9000, { pitchBend: 2 }), on(12000, 4000, { articulation: "spiccato" }, 70), ev(30000, { cc: 64, value: 0 })]
    const a = run(KS, evs, 50000, [256]), b = run(KS, evs, 50000, [1, 97, 333, 1024])
    for (let c = 0; c < 2; c++) expect(Array.from(a[c]!)).toEqual(Array.from(b[c]!))
  })
  exampleTest("through a score bounce: detuneCents, pan and a cc64 lane reach the multisampler", async () => {
    const score = (note: object, automation: object[] = []): Score => validateScore({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 120, pitch: 69, velocity: 127, ...note }] }],
      tracks: [{ id: "t", name: "t", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
      devices: [{ id: "ms", type: "stock.multisampler", sfz: PLAIN, params: {} }],
      chains: [{ id: "c", owner: "t", order: ["ms"] }],
      automation,
    } as never)
    const opts = { tap: "t", untilFrame: 40000, instruments: new Map([["ms", inst(PLAIN)]]) }
    const base = await bounce(score({}), opts)
    near(hzOf(base[0], 1000, 5000), 440)
    expect(rms(base[0], 20000, 30000)).toBeLessThan(1e-6)
    const detuned = await bounce(score({ detuneCents: 1200, pan: -1 }), opts)
    near(hzOf(detuned[0], 1000, 5000), 880)
    expect(rms(detuned[1], 500, 5000)).toBeLessThan(1e-6)
    const pedal = [{ id: "ped", target: { kind: "track", id: "t", parameter: "cc64" }, unit: "cc", curve: "step", points: [{ tick: 0, value: 127 }, { tick: 1920, value: 0 }] }]
    const held = await bounce(score({}, pedal), opts)
    expect(rms(held[0], 20000, 30000)).toBeGreaterThan(0.1)
  })
})
