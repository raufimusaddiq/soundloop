// studio/dsp/stress.ts — shared 64-track mixed stress score (bench + tests): per-track multiband, 16 tracks with
// their own FDN reverb, and two shared sends returns (convolver concert_hall + FDN reverb).
import { validateScore } from "../score.ts"
import type { Score } from "../types.ts"

export function stressScore(tracks = 64, bars = 2): Score {
  const ids = Array.from({ length: tracks }, (_, i) => `t${i}`)
  return validateScore({
    version: 1, bpm: 120,
    patterns: ids.map((id, i) => ({
      id: `p${i}`, length: bars * 3840,
      notes: Array.from({ length: bars * 4 }, (_, k) => ({ id: `n${k}`, at: k * 960, duration: 840, pitch: 48 + ((i * 3 + k * 5) % 24), velocity: 80 + ((i + k) % 40) })),
    })),
    tracks: ids.map((id, i) => ({ id, name: id, pan: ((i % 9) - 4) / 5, clips: [{ pattern: `p${i}`, at: 0, repeats: 1, transpose: 0 }] })),
    returns: [{ id: "cv", output: "premaster" }, { id: "rv", output: "premaster" }],
    devices: [
      ...ids.map((id) => ({ id: `mb-${id}`, type: "stock.multiband", params: {} })),
      ...ids.filter((_, i) => i % 4 === 0).map((id) => ({ id: `rev-${id}`, type: "stock.reverb", params: { mix: 0.25 } })),
      { id: "cv-dev", type: "stock.convolver", params: { preset: "concert_hall", mix: 1 } },
      { id: "rv-dev", type: "stock.reverb", params: { mix: 1, decayS: 2.2 } },
    ],
    chains: [
      ...ids.map((id, i) => ({ id: `c-${id}`, owner: id, order: i % 4 === 0 ? [`mb-${id}`, `rev-${id}`] : [`mb-${id}`] })),
      { id: "c-cv", owner: "cv", order: ["cv-dev"] }, { id: "c-rv", owner: "rv", order: ["rv-dev"] },
    ],
    sends: ids.flatMap((id, i) => [
      { id: `s-cv-${id}`, from: id, to: "cv", tap: "postFader", gainDb: -12 - (i % 6) },
      { id: `s-rv-${id}`, from: id, to: "rv", tap: "postFader", gainDb: -10 - (i % 5) },
    ]),
  } as never)
}
