import { writeFileSync } from "node:fs"
import { layers, arrangement } from "/home/ubuntu/soundloop/studio/listening.ts"
import { validateScore } from "/home/ubuntu/soundloop/studio/score.ts"
import { builtinSample, BUILTIN_PRESETS } from "/home/ubuntu/soundloop/studio/sfz.ts"
import { ORCHESTRA, ORCHESTRA_LAYERS, orchestraSampleName } from "/home/ubuntu/soundloop/studio/orchestra.ts"
import { getPatch } from "/home/ubuntu/soundloop/studio/dsp/patches.ts"

const root = "/home/ubuntu/soundloop"
const SRC = "381f247d5531446839d8bae8982cc57468af4630"
const A = "a".repeat(64), B = "b".repeat(64)
const j = (x: any) => JSON.parse(JSON.stringify(x))
const pattern = { id: "p", length: 3840, notes: [{ id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "n2", at: 960, duration: 480, pitch: 64, velocity: 90 }] }
const cases: any[] = []
const add = (name: string, score: any, args: any, opts: any = {}) => {
  validateScore(score)
  const assets = opts.assets
  const info = assets ? (asset: string) => (assets[asset] ?? assets[score.assets?.find((a: any) => a.id === asset)?.hash ?? ""]) : undefined
  const l = j(layers(score, args.fromBar, args.untilBar, args.tracks, info))
  const row: any = { name, score, args, assets: assets ?? null, expectedLayers: l }
  if (opts.arrangement) row.expectedArrangement = j(arrangement(score, args.fromBar, args.untilBar, args.againstBar, args.intent))
  cases.push(row)
}

add("basic", { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "n2", at: 960, duration: 480, pitch: 64, velocity: 90 }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "B", name: "B", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }, {})
add("meter-window-bar2", { version: 1, bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }], patterns: [{ id: "p", length: 5760, notes: [{ id: "a", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "b", at: 2880, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }, { fromBar: 2, untilBar: 3 })
add("meter-window-both", { version: 1, bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }], patterns: [{ id: "p", length: 5760, notes: [{ id: "a", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "b", at: 2880, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }, { fromBar: 1, untilBar: 3 })
add("meter-window-filter", { version: 1, bpm: 120, meterMap: [{ atTick: 0, numerator: 3, denominator: 4 }], patterns: [{ id: "p", length: 5760, notes: [{ id: "a", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "b", at: 2880, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "t1", name: "T1", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }, { tracks: ["t1"] })
{
  const score = { version: 1, bpm: 120, sections: [{ role: "verse", startBar: 1 }, { role: "chorus", startBar: 2 }], patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "A", name: "A", solo: true, clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }, { id: "B", name: "B", frozen: true, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }], devices: [{ id: "d", type: "stock.multisampler", preset: "stock.keys", params: { mode: "tone" } }, { id: "e", type: "stock.multisampler", params: {} }], chains: [{ id: "c", owner: "A", order: ["d"] }] }
  add("frozen-solo-bar1", score, { fromBar: 1 })
  add("frozen-solo-chorus", score, { fromBar: 2 })
}
{
  const score = { version: 1, bpm: 120, sections: [{ role: "chorus", startBar: 1 }], patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "B", name: "B", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }
  add("doubling-chorus", score, {})
}
{
  const score = { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "B", name: "B", solo: true, frozen: true, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }
  add("solo-frozen-empty", score, {})
}
{
  const score = { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 1920, pitch: 60, velocity: 100 }] }], tracks: [{ id: "keys", name: "Keys", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "a", name: "A", clips: [], pan: 0.2, audioClips: [{ id: "c1", asset: A, anchor: { tick: 0 }, sourceEndFrame: 96000 }, { id: "m", asset: A, anchor: { tick: 0 }, muted: true }] }, { id: "b", name: "B", clips: [], audioClips: [{ id: "c2", asset: A, anchor: { tick: 0 }, sourceEndFrame: 48000 }] }] }
  add("audio-clips", score, { fromBar: 1, untilBar: 2 })
}
{
  const score = { version: 1, bpm: 120, patterns: [], tracks: [{ id: "a", name: "A", clips: [], audioClips: [{ id: "c", asset: B, anchor: { tick: 0 } }] }] }
  add("audio-unknown-extent", score, { fromBar: 1, untilBar: 2 })
  add("audio-known-asset", score, { fromBar: 1, untilBar: 3 }, { assets: { [B]: { frames: 96000, sampleRate: 48000 } } })
}
add("arrangement-compare", { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "n2", at: 1920, duration: 480, pitch: 62, velocity: 90 }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }, { pattern: "p", at: 7680, repeats: 1, transpose: 0 }] }], devices: [{ id: "d", type: "stock.gain", params: { mode: "warm" } }], chains: [{ id: "c", owner: "A", order: ["d"] }] }, { fromBar: 1, untilBar: 2, againstBar: 3 }, { arrangement: true })
{
  const score = { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100 }, { id: "n2", at: 1920, duration: 480, pitch: 62, velocity: 90 }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }, { pattern: "p", at: 7680, repeats: 1, transpose: 0 }] }], devices: [{ id: "d", type: "stock.gain", params: { mode: "warm" } }], chains: [{ id: "c", owner: "A", order: ["d"] }] }
  add("arrangement-sustain", score, { fromBar: 1, untilBar: 2, againstBar: 3, intent: "sustain" }, { arrangement: true })
  add("arrangement-breakdown", score, { fromBar: 1, untilBar: 2, againstBar: 3, intent: "breakdown" }, { arrangement: true })
}
add("arrangement-changes", { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n1", at: 480, duration: 480, pitch: 60, velocity: 100 }] }], tracks: [{ id: "early", name: "Early", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "late", name: "Late", clips: [{ pattern: "p", at: 7680, repeats: 1, transpose: 0 }] }, { id: "fr", name: "Frozen", frozen: true, clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }, { id: "muted", name: "Muted", mute: true, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }, { fromBar: 1, untilBar: 2, againstBar: 3 }, { arrangement: true })
{
  const ramp = { version: 1, bpm: 120, patterns: [{ id: "p", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100, bendCents: { from: 0, to: 100, ticks: 480 }, expression: { from: 0.2, to: 0.8, at: 120, ticks: 240 } }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p", at: 0, repeats: 2, transpose: 0 }] }] }
  add("arrangement-ramp-same", ramp, { fromBar: 1, untilBar: 2, againstBar: 2 }, { arrangement: true })
  const other = { version: 1, bpm: 120, patterns: [{ id: "p1", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100, expression: { from: 0.2, to: 0.8, at: 120, ticks: 240 } }] }, { id: "p2", length: 3840, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100, expression: { from: 0.3, to: 0.8, at: 120, ticks: 240 } }] }], tracks: [{ id: "A", name: "A", clips: [{ pattern: "p1", at: 0, repeats: 1, transpose: 0 }, { pattern: "p2", at: 7680, repeats: 1, transpose: 0 }] }] }
  add("arrangement-ramp-varied", other, { fromBar: 1, untilBar: 2, againstBar: 3 }, { arrangement: true })
}
{
  const src = getPatch("rhodes_tine").source
  const pat = { id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }
  const mk = (id: string, dev: any) => ({ typeId: id, dev })
  const devs = [
    { id: "d0", type: "dsl", params: {}, patch: "rhodes_tine" },
    { id: "d1", type: "dsl", params: {}, source: "patch:rhodes_tine" },
    { id: "d2", type: "dsl", params: {}, source: src },
    { id: "d3", type: "dsl", params: {}, patch: "organ" },
  ]
  const score = { version: 1, bpm: 120, patterns: [pat], tracks: devs.map((_, i) => ({ id: "t" + i, name: "T" + i, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] })), devices: devs, chains: devs.map((_, i) => ({ id: "c" + i, owner: "t" + i, order: ["d" + i] })) }
  add("patch-resolution", score, {})
}
writeFileSync(root + "/fixtures/blood/structure.json", JSON.stringify({ source: SRC, cases }, null, 2) + "\n")

const sampleIndices = [0, 1, 17, 1000, 18522, 44100, 55384, 79379]
const recordSample = (name: string) => {
  const w = builtinSample(name)
  if (!w) return null
  const frames = w.channels[0]!.length
  const chans = w.channels.map(ch => sampleIndices.filter(i => i < ch.length).map(i => ({ index: i, value: ch[i]! })))
  return { rate: w.sampleRate, channels: w.channels.length, frames, samples: chans }
}
const known: string[] = []
const unknown: string[] = [
  "gen/missing.wav",
  "gen/strings_99_soft.wav",
  "gen/not_an_orchestra.wav",
  "gen/key_60_weird.wav",
  "gen/key_soft.wav",
  "gen/kick_v10_rr1.wav",
  "gen/kick_v0_rr10.wav",
  "gen/closedhat_vx_rr1.wav",
  "gen/strings_60_mid.flac",
  "gen/key_60_mid.wav.extra",
  "gen/",
]
for (const c of [36, 48, 60, 72, 84, 96, 108]) for (const l of ["soft", "mid", "hard"]) known.push("gen/key_" + c + "_" + l + ".wav")
known.push("gen/key_release.wav")
for (const kind of ["kick", "snare", "closedhat", "openhat"]) for (let l = 0; l < 2; l++) for (let rr = 1; rr <= 2; rr++) known.push("gen/" + kind + "_v" + l + "_rr" + rr + ".wav")
for (const family of ["strings", "winds", "brass"] as const) for (const z of ORCHESTRA[family].zones) for (const l of ORCHESTRA_LAYERS) known.push(orchestraSampleName(family, z.center, l))
known.push("gen/key_999_soft.wav")
const validKnown = known.filter(n => builtinSample(n) !== undefined)
const validUnknown = unknown.filter(n => builtinSample(n) === undefined)
const recorded: Record<string, any> = {}
for (const n of ["gen/key_60_soft.wav", "gen/key_60_mid.wav", "gen/key_60_hard.wav", "gen/key_36_soft.wav", "gen/key_release.wav", "gen/kick_v0_rr1.wav", "gen/snare_v1_rr2.wav", "gen/closedhat_v0_rr1.wav", "gen/openhat_v1_rr2.wav", "gen/strings_48_mid.wav", "gen/winds_60_hard.wav", "gen/brass_36_soft.wav"]) recorded[n] = recordSample(n)
writeFileSync(root + "/fixtures/blood/sfz_generated.json", JSON.stringify({ source: SRC, known: validKnown, unknown: validUnknown, samples: recorded }, null, 2) + "\n")
console.log("structure cases", cases.length, "known", validKnown.length, "unknown", validUnknown.length, "samples", Object.keys(recorded).length)
