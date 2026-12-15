import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { analyzeTapMetrics, bounceDetailed } from "./bounce.ts"
import { tapMetrics } from "./perception.ts"
import type { Score } from "./types.ts"

const SR = 48000
const CEILING_DBTP = -1
const AMP = 0.8

type Act = {
  frequency: number
  lookaheadMs: number
  gainDb: number
  fromFrame: number
  frames: number
  phaseQ: number
}

interface Result {
  streamedPeak: number | null
  lookaheadMs: number
  fromFrame: number
  untilFrame: number
  truePeakDbtp: number | null
  samplePeakDbfs: number | null
}

interface App {
  last: Result | null
}

function score(lookaheadMs: number, gainDb: number): Score {
  return {
    version: 1,
    bpm: 120,
    patterns: [{
      id: "p",
      length: 9600,
      notes: [{ id: "n", at: 0, duration: 9600, pitch: 60, velocity: 127 }],
    }],
    tracks: [{ id: "t", name: "t", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
    devices: [
      {
        id: "s",
        type: "stock.sampler",
        params: { rootPitch: 60, attackMs: 0, releaseMs: 0, gainDb: 0, velocityCurve: 1 },
      },
      {
        id: "lim",
        type: "stock.limiter",
        params: { inputGainDb: gainDb, ceilingDbtp: CEILING_DBTP, lookaheadMs, releaseMs: 100 },
      },
    ],
    chains: [
      { id: "tc", owner: "t", order: ["s"] },
      { id: "mc", owner: "master", order: ["lim"] },
    ],
  }
}

function pcm(frequency: number, phaseSamples: number, frames: number): Map<string, [Float32Array, Float32Array]> {
  const l = new Float32Array(frames)
  const r = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    l[i] = AMP * Math.sin((2 * Math.PI * frequency * i) / SR)
    r[i] = AMP * Math.sin((2 * Math.PI * frequency * (i + phaseSamples)) / SR)
  }
  return new Map([["s", [l, r]]])
}

const rig = host<App, Act, Result, Result | null>({
  open: () => ({ last: null }),
  async act(app, a) {
    const untilFrame = a.fromFrame + a.frames
    const lookFrames = Math.round((a.lookaheadMs * SR) / 1000)
    const sampleFrames = untilFrame + lookFrames + 512
    const song = score(a.lookaheadMs, a.gainDb)
    const options = {
      sampleRate: SR,
      samples: pcm(a.frequency, 0.25 + a.phaseQ * 0.25, sampleFrames),
      fromFrame: a.fromFrame,
      untilFrame,
    }
    const rendered = await bounceDetailed(song, options)
    const streamed = await analyzeTapMetrics(song, options)
    const metrics = tapMetrics(rendered.channels, SR)
    const result: Result = {
      streamedPeak: streamed.taps.master.truePeakDbtp.value ?? null,
      lookaheadMs: a.lookaheadMs,
      fromFrame: a.fromFrame,
      untilFrame,
      truePeakDbtp: metrics.truePeakDbtp.value ?? null,
      samplePeakDbfs: metrics.samplePeakDbfs,
    }
    app.last = result
    return result
  },
  observe: (app) => app.last,
})

export default test<Act, undefined, { rig: typeof rig }>({
  id: "master-limiter-retained-window-ceiling",
  maxSteps: 10,
  hosts: { rig },
  choices(): Choice<Act>[] {
    return [
      generated<Act>(
        "render-sine-window",
        g.object({
          frequency: g.int(12000, 13000),
          lookaheadMs: g.int(1, 10),
          gainDb: g.int(4, 8),
          fromFrame: g.int(0, 64),
          frames: g.int(128, 768),
          phaseQ: g.int(0, 3),
        }),
        4,
      ),
      choice<Act>({ frequency: 12800, lookaheadMs: 4, gainDb: 6, fromFrame: 0, frames: 755, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12600, lookaheadMs: 10, gainDb: 6, fromFrame: 0, frames: 607, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12600, lookaheadMs: 0, gainDb: 6, fromFrame: 0, frames: 512, phaseQ: 0 }, 1),
    ]
  },
  act(w, a) {
    w.hosts.rig.send(a)
  },
  check(w) {
    const s = w.snapshots.rig
    if (s === null) return
    assert(s.streamedPeak !== null && s.truePeakDbtp !== null && Math.abs(s.streamedPeak - s.truePeakDbtp) < 0.0011,
      "streaming-matches-export", `${s.streamedPeak} vs ${s.truePeakDbtp} dBTP`)
    if (s.lookaheadMs >= 1) {
      assert(
        s.truePeakDbtp !== null && s.truePeakDbtp <= CEILING_DBTP + 1e-9,
        "limiter-final-window-ceiling",
        `retained window [${s.fromFrame},${s.untilFrame}) true peak ${s.truePeakDbtp} dBTP exceeds ceiling ${CEILING_DBTP} dBTP (lookahead ${s.lookaheadMs} ms)`,
      )
    } else {
      assert(
        s.samplePeakDbfs !== null && s.samplePeakDbfs <= CEILING_DBTP + 1e-3,
        "zero-lookahead-sample-peak",
        `0 ms limiter sample peak ${s.samplePeakDbfs} dBFS exceeds ceiling ${CEILING_DBTP} dBFS`,
      )
    }
  },
})
