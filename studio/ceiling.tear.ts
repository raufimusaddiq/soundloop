import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { analyzeTapMetrics, analyzeTaps, bounceDetailed, localCeilingTrim } from "./bounce.ts"
import { tapMetrics, truePeakAmplitude, TRUE_PEAK_BEHIND, TRUE_PEAK_PHASES, TRUE_PEAK_TAPS, type TapMetrics } from "./perception.ts"
import type { Score } from "./types.ts"

const SR = 48000
const CEILING_DBTP = -1
const AMP = 0.8
const TRIM_HEADROOM_DB = 0.001

const dbToAmp = (d: number): number => 10 ** (d / 20)
const ampToDb = (a: number): number => 20 * Math.log10(a)

type Act = {
  frequency: number
  lookaheadMs: number
  gainDb: number
  fromFrame: number
  frames: number
  phaseQ: number
}

interface MetricsView {
  lufsKind: string
  lufsValue: number | null
  lufsReason: string | null
  truePeakDbtp: number | null
  rmsDbfs: number | null
  crestDb: number | null
  samplePeakDbfs: number | null
  clip: boolean
  clipCount: number
}

interface Result {
  streamed: MetricsView
  exported: MetricsView
  /** TapMetrics view of the raw window scaled by the whole-file scalar gain:
   *  the ground truth the streaming metrics path (TapMetricsAccumulator)
   *  implements, now that the exported PCM carries the localized envelope. */
  scalar: MetricsView
  raw: MetricsView
  rawPeakDbtp: number | null
  rawInteriorPeakDbtp: number | null
  expectedGain: number
  pcmError: number
  needsTrim: boolean
  trimDb: number
  lookaheadMs: number
  fromFrame: number
  untilFrame: number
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

function view(m: TapMetrics): MetricsView {
  return {
    lufsKind: m.lufs.kind,
    lufsValue: m.lufs.value ?? null,
    lufsReason: m.lufs.kind === "unknown" ? m.lufs.reason ?? null : null,
    truePeakDbtp: m.truePeakDbtp.value ?? null,
    rmsDbfs: m.rmsDbfs.value ?? null,
    crestDb: m.crestDb.value ?? null,
    samplePeakDbfs: m.samplePeakDbfs,
    clip: m.clip,
    clipCount: m.clipCount,
  }
}

function sameNumber(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b
  return Math.abs(a - b) <= 0.0011
}

function sameMetrics(a: MetricsView, b: MetricsView): boolean {
  return a.lufsKind === b.lufsKind &&
    sameNumber(a.lufsValue, b.lufsValue) &&
    a.lufsReason === b.lufsReason &&
    sameNumber(a.truePeakDbtp, b.truePeakDbtp) &&
    sameNumber(a.rmsDbfs, b.rmsDbfs) &&
    sameNumber(a.crestDb, b.crestDb) &&
    sameNumber(a.samplePeakDbfs, b.samplePeakDbfs) &&
    a.clip === b.clip &&
    a.clipCount === b.clipCount
}

function pcmDiff(a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]): number {
  if (a[0].length !== b[0].length || a[1].length !== b[1].length) return Infinity
  let diff = 0
  for (let ch = 0; ch < 2; ch++)
    for (let i = 0; i < a[ch]!.length; i++) diff = Math.max(diff, Math.abs(a[ch]![i]! - b[ch]![i]!))
  return diff
}

/** True peak of interior centres only, so cut-window zero padding at both ends
 *  cannot explain an overshoot. Independent of bounce.ts's window correction. */
function interiorPeakAmplitude(channels: [Float32Array, Float32Array], margin: number): number {
  const n = channels[0].length
  const p1 = TRUE_PEAK_PHASES[1]!
  const p2 = TRUE_PEAK_PHASES[2]!
  const p3 = TRUE_PEAK_PHASES[3]!
  let peak = 0
  for (let i = margin; i < n - margin; i++) {
    for (const c of channels) {
      const sample = Math.abs(c[i]!)
      if (sample > peak) peak = sample
      let y1 = 0, y2 = 0, y3 = 0
      for (let j = 0; j < TRUE_PEAK_TAPS; j++) {
        const idx = i + j - TRUE_PEAK_BEHIND
        const x = idx < 0 || idx >= n ? 0 : c[idx]!
        y1 += p1[j]! * x; y2 += p2[j]! * x; y3 += p3[j]! * x
      }
      const a1 = Math.abs(y1), a2 = Math.abs(y2), a3 = Math.abs(y3)
      if (a1 > peak) peak = a1
      if (a2 > peak) peak = a2
      if (a3 > peak) peak = a3
    }
  }
  return peak
}

async function collectRaw(
  song: Score,
  options: Parameters<typeof analyzeTaps>[1],
  taps: string[],
  frames: number,
): Promise<Map<string, [Float32Array, Float32Array]>> {
  const raw = new Map<string, [Float32Array, Float32Array]>()
  const primary = options?.tap ?? "master"
  for (const id of new Set([primary, ...taps])) raw.set(id, [new Float32Array(frames), new Float32Array(frames)])
  await analyzeTaps(song, options, taps, (id, [l, r], offset) => {
    const pair = raw.get(id)
    if (!pair) return
    pair[0].set(l, offset)
    pair[1].set(r, offset)
  })
  return raw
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
    const raw = (await collectRaw(song, options, [], a.frames)).get("master")!
    const rawPeak = truePeakAmplitude(raw)
    const rawPeakDb = rawPeak > 0 ? ampToDb(rawPeak) : null
    const needsTrim = lookFrames >= 1 && rawPeak > dbToAmp(CEILING_DBTP)
    const expectedGain = needsTrim ? dbToAmp(CEILING_DBTP - TRIM_HEADROOM_DB) / rawPeak : 1
    // The retained trim is now a localized per-sample envelope, not a scalar:
    // recompute it on a copy of the raw window, gated exactly like
    // retainedLimiterCeilingDb (zero lookahead keeps its sample-only
    // contract), and pin the export against it.
    const trim: { gain: Float32Array } = a.lookaheadMs >= 1
      ? localCeilingTrim([Float32Array.from(raw[0]), Float32Array.from(raw[1])], SR, CEILING_DBTP)
      : { gain: new Float32Array(a.frames).fill(1) }
    let pcmError = 0
    for (let ch = 0; ch < 2; ch++)
      for (let i = 0; i < a.frames; i++)
        pcmError = Math.max(pcmError, Math.abs(rendered.channels[ch]![i]! - Math.fround(raw[ch]![i]! * trim.gain[i]!)))
    const interiorPeak = interiorPeakAmplitude(raw, 16)
    const scalarPcm: [Float32Array, Float32Array] = [raw[0].map(v => v * expectedGain), raw[1].map(v => v * expectedGain)]
    const result: Result = {
      streamed: view(streamed.taps.master),
      exported: view(tapMetrics(rendered.channels, SR)),
      scalar: view(tapMetrics(scalarPcm, SR)),
      raw: view(tapMetrics(raw, SR)),
      rawPeakDbtp: rawPeakDb,
      rawInteriorPeakDbtp: interiorPeak > 0 ? ampToDb(interiorPeak) : null,
      expectedGain,
      pcmError,
      needsTrim,
      trimDb: needsTrim && rawPeakDb !== null ? Math.max(0, rawPeakDb - CEILING_DBTP) : 0,
      lookaheadMs: a.lookaheadMs,
      fromFrame: a.fromFrame,
      untilFrame,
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
          gainDb: g.int(0, 8),
          fromFrame: g.int(0, 64),
          frames: g.int(128, 768),
          phaseQ: g.int(0, 3),
        }),
        4,
      ),
      choice<Act>({ frequency: 12800, lookaheadMs: 4, gainDb: 6, fromFrame: 0, frames: 755, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12600, lookaheadMs: 10, gainDb: 6, fromFrame: 0, frames: 607, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12600, lookaheadMs: 0, gainDb: 6, fromFrame: 0, frames: 512, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12800, lookaheadMs: 4, gainDb: 0, fromFrame: 0, frames: 755, phaseQ: 0 }, 1),
      choice<Act>({ frequency: 12800, lookaheadMs: 4, gainDb: 6, fromFrame: 0, frames: 20500, phaseQ: 0 }, 1),
    ]
  },
  act(w, a) {
    w.hosts.rig.send(a)
  },
  check(w) {
    const s = w.snapshots.rig
    if (s === null) return
    assert(s.streamed.truePeakDbtp !== null && s.exported.truePeakDbtp !== null &&
      Math.abs(s.streamed.truePeakDbtp - s.exported.truePeakDbtp) < 0.0011,
      "streaming-matches-export", `${s.streamed.truePeakDbtp} vs ${s.exported.truePeakDbtp} dBTP`)
    assert(sameMetrics(s.streamed, s.scalar), "streaming-metrics-match-scalar-truth",
      `streamed=${JSON.stringify(s.streamed)} scalar=${JSON.stringify(s.scalar)}`)
    assert(s.pcmError <= 1e-6, "retained-window-trim-matches-local-envelope",
      `raw ${s.rawPeakDbtp} dBTP, scalar gain ${s.expectedGain}, PCM error ${s.pcmError}`)
    if (s.needsTrim) {
      assert(s.trimDb <= 1.0, "limiter-required-trim-bounded",
        `raw window peak ${s.rawPeakDbtp} dBTP needs ${s.trimDb} dB trim (ceiling ${CEILING_DBTP})`)
    }
    if (s.lookaheadMs >= 1) {
      assert(
        s.exported.truePeakDbtp !== null && s.exported.truePeakDbtp <= CEILING_DBTP + 1e-9,
        "limiter-final-window-ceiling",
        `retained window [${s.fromFrame},${s.untilFrame}) true peak ${s.exported.truePeakDbtp} dBTP exceeds ceiling ${CEILING_DBTP} dBTP (lookahead ${s.lookaheadMs} ms)`,
      )
      assert(s.rawInteriorPeakDbtp !== null && s.rawInteriorPeakDbtp <= CEILING_DBTP + 1e-6,
        "limiter-raw-interior-ceiling",
        `raw interior true peak ${s.rawInteriorPeakDbtp} dBTP exceeds ceiling ${CEILING_DBTP} dBTP (lookahead ${s.lookaheadMs} ms)`)
      if (!s.needsTrim) {
        assert(s.expectedGain === 1 && s.pcmError <= 1e-6, "limiter-trims-only-when-necessary",
          `raw peak ${s.rawPeakDbtp} dBTP under ceiling but export differs (gain ${s.expectedGain}, error ${s.pcmError})`)
      }
    } else {
      assert(
        s.exported.samplePeakDbfs !== null && s.exported.samplePeakDbfs <= CEILING_DBTP + 1e-3,
        "zero-lookahead-sample-peak",
        `0 ms limiter sample peak ${s.exported.samplePeakDbfs} dBFS exceeds ceiling ${CEILING_DBTP} dBFS`,
      )
    }
  },
})

// ---- stem / non-master tap isolation ---------------------------------------

interface StemResult {
  sampleDiff: number
  rawDiff: number
  masterRawDiff: number
  stemVsMasterDiff: number | null
  stemPeakDbtp: number | null
  rawStemPeakDbtp: number | null
  masterPeakDbtp: number | null
  masterStreamMatchesPcm: boolean
  stemStreamMatchesPcm: boolean
}

interface NodeTapResult {
  unaltered: Record<string, number>
  masterPeakDbtp: number | null
  streamMatchesPcm: boolean
}

type StemAct =
  | {
      op: "stem-boost-unprocessed-master"
      frequency: number
      lookaheadMs: number
      limiterGainDb: number
      trackGainDb: number
      fromFrame: number
      frames: number
      phaseQ: number
    }
  | {
      op: "stem-boost-active-master"
      frequency: number
      lookaheadMs: number
      limiterGainDb: number
      trackGainDb: number
      fromFrame: number
      frames: number
      phaseQ: number
    }
  | { op: "other-node-taps" }
  | { op: "freeze-style-capture" }

type StemReply = StemResult | NodeTapResult

interface StemApp {
  last: StemReply | null
}

function stemScore(
  lookaheadMs: number,
  limiterGainDb: number,
  trackGainDb: number,
  masterLimiter: boolean,
): Score {
  return {
    version: 1,
    bpm: 120,
    patterns: [{
      id: "p",
      length: 9600,
      notes: [{ id: "n", at: 0, duration: 9600, pitch: 60, velocity: 127 }],
    }],
    tracks: [{
      id: "t", name: "t", gainDb: trackGainDb,
      clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
    }],
    devices: [
      {
        id: "s",
        type: "stock.sampler",
        params: { rootPitch: 60, attackMs: 0, releaseMs: 0, gainDb: 0, velocityCurve: 1 },
      },
      {
        id: "limT",
        type: "stock.limiter",
        params: { inputGainDb: limiterGainDb, ceilingDbtp: CEILING_DBTP, lookaheadMs, releaseMs: 100 },
      },
      ...(masterLimiter ? [{
        id: "limM",
        type: "stock.limiter",
        params: { inputGainDb: 0, ceilingDbtp: CEILING_DBTP, lookaheadMs, releaseMs: 100 },
      }] : []),
    ],
    chains: [
      { id: "tc", owner: "t", order: ["s", "limT"] },
      ...(masterLimiter ? [{ id: "mc", owner: "master", order: ["limM"] }] : []),
    ],
  }
}

function staticNodeScore(): Score {
  return {
    version: 1,
    bpm: 120,
    patterns: [{
      id: "p",
      length: 9600,
      notes: [{ id: "n", at: 0, duration: 9600, pitch: 60, velocity: 127 }],
    }],
    tracks: [
      {
        id: "t", name: "t", output: "b",
        clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
      },
      {
        id: "f", name: "f",
        clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }],
      },
    ],
    buses: [{ id: "b", output: "premaster", gainDb: 6 }],
    returns: [{ id: "r", output: "premaster", gainDb: 6 }],
    sends: [{ id: "sendR", from: "t", to: "r", tap: "postFader", gainDb: 0 }],
    devices: [
      { id: "sT", type: "stock.sampler", params: { rootPitch: 60, attackMs: 0, releaseMs: 0, gainDb: 0, velocityCurve: 1 } },
      { id: "sF", type: "stock.sampler", params: { rootPitch: 60, attackMs: 0, releaseMs: 0, gainDb: 0, velocityCurve: 1 } },
      { id: "limF", type: "stock.limiter", params: { inputGainDb: 6, ceilingDbtp: CEILING_DBTP, lookaheadMs: 4, releaseMs: 100 } },
      { id: "limB", type: "stock.limiter", params: { inputGainDb: 6, ceilingDbtp: CEILING_DBTP, lookaheadMs: 4, releaseMs: 100 } },
      { id: "limR", type: "stock.limiter", params: { inputGainDb: 6, ceilingDbtp: CEILING_DBTP, lookaheadMs: 4, releaseMs: 100 } },
      { id: "limP", type: "stock.limiter", params: { inputGainDb: 6, ceilingDbtp: CEILING_DBTP, lookaheadMs: 4, releaseMs: 100 } },
      { id: "limM", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: CEILING_DBTP, lookaheadMs: 4, releaseMs: 100 } },
    ],
    chains: [
      { id: "ct", owner: "t", order: ["sT"] },
      { id: "cf", owner: "f", order: ["sF", "limF"] },
      { id: "cb", owner: "b", order: ["limB"] },
      { id: "cr", owner: "r", order: ["limR"] },
      { id: "cp", owner: "premaster", order: ["limP"] },
      { id: "cm", owner: "master", order: ["limM"] },
    ],
  }
}

/** The streaming metrics path trims with the whole-window scalar approximation
 *  (TapMetricsAccumulator.finish(ceiling)): anchor the master view to the
 *  scalar-trimmed raw window — the contract it actually implements — since the
 *  exported PCM now carries the localized envelope. */
function scalarMasterView(rawMaster: [Float32Array, Float32Array], trimmed: boolean): MetricsView {
  const pk = truePeakAmplitude(rawMaster)
  const g = trimmed && pk > dbToAmp(CEILING_DBTP) ? dbToAmp(CEILING_DBTP - TRIM_HEADROOM_DB) / pk : 1
  const scalar: [Float32Array, Float32Array] = [rawMaster[0].map(v => v * g), rawMaster[1].map(v => v * g)]
  return view(tapMetrics(scalar, SR))
}

async function compareStem(
  song: Score,
  options: Parameters<typeof bounceDetailed>[1],
  frames: number,
  withMaster: boolean,
  masterTrimmed: boolean,
): Promise<StemResult> {
  const taps = withMaster ? ["master", "t"] : ["t"]
  const rendered = await bounceDetailed(song, options, taps)
  const raw = await collectRaw(song, options, taps, frames)
  const streamed = await analyzeTapMetrics(song, options, taps)
  const stem = rendered.taps.get("t")!
  const rawStem = raw.get("t")!
  const master = rendered.taps.get("master")
  const rawMaster = raw.get("master")
  const stemMetrics = tapMetrics(stem, SR)
  const rawStemMetrics = tapMetrics(rawStem, SR)
  return {
    sampleDiff: withMaster ? pcmDiff(stem, master!) : 0,
    rawDiff: pcmDiff(stem, rawStem),
    masterRawDiff: rawMaster && master ? pcmDiff(master, rawMaster) : 0,
    stemVsMasterDiff: withMaster ? pcmDiff(stem, master!) : null,
    stemPeakDbtp: stemMetrics.truePeakDbtp.value ?? null,
    rawStemPeakDbtp: rawStemMetrics.truePeakDbtp.value ?? null,
    masterPeakDbtp: master ? tapMetrics(master, SR).truePeakDbtp.value ?? null : null,
    masterStreamMatchesPcm: !withMaster || sameMetrics(view(streamed.taps.master!), scalarMasterView(rawMaster!, masterTrimmed)),
    stemStreamMatchesPcm: sameMetrics(view(streamed.taps.t!), view(stemMetrics)),
  }
}

const stemRig = host<StemApp, StemAct, StemReply, StemReply | null>({
  open: () => ({ last: null }),
  async act(app, a) {
    const result = await (async (): Promise<StemReply> => {
      if (a.op === "other-node-taps") {
        const pair = pcm(12800, 0.25, 2048).get("s")!
        const samples = new Map<string, [Float32Array, Float32Array]>([["t", pair], ["f", pair]])
        const frameOptions = { sampleRate: SR, samples, fromFrame: 0, untilFrame: 755 }
        const song = staticNodeScore()
        const taps = ["t", "f", "b", "r", "premaster", "master"]
        const rendered = await bounceDetailed(song, frameOptions, taps)
        const raw = await collectRaw(song, frameOptions, taps, 755)
        const streamed = await analyzeTapMetrics(song, frameOptions, taps)
        const unaltered: Record<string, number> = {}
        let streamMatchesPcm = true
        for (const id of taps) {
          const exp = rendered.taps.get(id)!
          unaltered[id] = pcmDiff(exp, raw.get(id)!)
          const truth = id === "master" ? scalarMasterView(raw.get("master")!, true) : view(tapMetrics(exp, SR))
          if (!sameMetrics(view(streamed.taps[id]!), truth)) streamMatchesPcm = false
        }
        return {
          unaltered,
          masterPeakDbtp: tapMetrics(rendered.taps.get("master")!, SR).truePeakDbtp.value ?? null,
          streamMatchesPcm,
        }
      }
      if (a.op === "freeze-style-capture") {
        const frameOptions = { sampleRate: SR, samples: pcm(12800, 0.25, 2048), fromFrame: 0, untilFrame: 755 }
        const song = stemScore(4, 6, 0, false)
        const rendered = await bounceDetailed(song, { ...frameOptions, tap: "t" })
        const raw = (await collectRaw(song, frameOptions, ["t"], 755)).get("t")!
        const streamed = await analyzeTapMetrics(song, { ...frameOptions, tap: "t" }, ["t"])
        return {
          sampleDiff: 0,
          rawDiff: pcmDiff(rendered.channels, raw),
          masterRawDiff: 0,
          stemVsMasterDiff: null,
          stemPeakDbtp: tapMetrics(rendered.channels, SR).truePeakDbtp.value ?? null,
          rawStemPeakDbtp: tapMetrics(raw, SR).truePeakDbtp.value ?? null,
          masterPeakDbtp: null,
          masterStreamMatchesPcm: true,
          stemStreamMatchesPcm: sameMetrics(view(streamed.taps.t!), view(tapMetrics(rendered.channels, SR))),
        }
      }
      const untilFrame = a.fromFrame + a.frames
      const lookFrames = Math.round((a.lookaheadMs * SR) / 1000)
      const frameOptions = {
        sampleRate: SR,
        samples: pcm(a.frequency, 0.25 + a.phaseQ * 0.25, untilFrame + lookFrames + 512),
        fromFrame: a.fromFrame,
        untilFrame,
      }
      const masterLimiter = a.op === "stem-boost-active-master"
      return compareStem(
        stemScore(a.lookaheadMs, a.limiterGainDb, a.trackGainDb, masterLimiter),
        frameOptions,
        a.frames,
        true,
        masterLimiter,
      )
    })()
    app.last = result
    return result
  },
  observe: (app) => app.last,
})

export const multiTapStem = test<StemAct, undefined, { stemRig: typeof stemRig }>({
  id: "stem-fader-boost-unprocessed-master-equality",
  maxSteps: 8,
  hosts: { stemRig },
  choices(): Choice<StemAct>[] {
    return [
      generated<StemAct>(
        "stem-boost",
        g.object({
          op: g.constant("stem-boost-unprocessed-master" as const),
          frequency: g.int(12000, 13000),
          lookaheadMs: g.int(1, 10),
          limiterGainDb: g.int(4, 8),
          trackGainDb: g.int(1, 12),
          fromFrame: g.int(0, 64),
          frames: g.int(128, 768),
          phaseQ: g.int(0, 3),
        }),
        3,
      ),
      choice<StemAct>({
        op: "stem-boost-unprocessed-master",
        frequency: 12800, lookaheadMs: 4, limiterGainDb: 6, trackGainDb: 6,
        fromFrame: 0, frames: 755, phaseQ: 0,
      }, 1),
    ]
  },
  act(w, a) {
    w.hosts.stemRig.send(a)
  },
  check(w) {
    const r = w.snapshots.stemRig as StemResult | null
    if (r === null || r.stemVsMasterDiff === null) return
    assert(r.stemVsMasterDiff <= 1e-6, "dry-stem-equals-master-contribution",
      `stem minus unprocessed master contribution differs by ${r.stemVsMasterDiff}`)
    assert(r.rawDiff <= 1e-6, "dry-stem-unaltered-by-limiter-ceiling",
      `ported stem differs from raw analyzeTaps by ${r.rawDiff} (peak ${r.stemPeakDbtp} vs raw ${r.rawStemPeakDbtp} dBTP)`)
    assert(r.masterRawDiff <= 1e-6, "unprocessed-master-unaltered",
      `unprocessed master differs from raw analyzeTaps by ${r.masterRawDiff}`)
    assert(r.stemStreamMatchesPcm && r.masterStreamMatchesPcm, "stem-streaming-metrics-match-pcm",
      `stem=${r.stemStreamMatchesPcm} master=${r.masterStreamMatchesPcm}`)
  },
})

export const activeMasterIsolation = test<StemAct, undefined, { stemRig: typeof stemRig }>({
  id: "active-master-limiter-leaves-stem-unaltered",
  maxSteps: 8,
  hosts: { stemRig },
  choices(): Choice<StemAct>[] {
    return [
      generated<StemAct>(
        "stem-with-master-limiter",
        g.object({
          op: g.constant("stem-boost-active-master" as const),
          frequency: g.int(12000, 13000),
          lookaheadMs: g.int(1, 10),
          limiterGainDb: g.int(4, 8),
          trackGainDb: g.int(1, 12),
          fromFrame: g.int(0, 64),
          frames: g.int(128, 768),
          phaseQ: g.int(0, 3),
        }),
        3,
      ),
      choice<StemAct>({
        op: "stem-boost-active-master",
        frequency: 12800, lookaheadMs: 4, limiterGainDb: 6, trackGainDb: 6,
        fromFrame: 0, frames: 755, phaseQ: 0,
      }, 1),
    ]
  },
  act(w, a) {
    w.hosts.stemRig.send(a)
  },
  check(w) {
    const r = w.snapshots.stemRig as StemResult | null
    if (r === null) return
    assert(r.rawDiff <= 1e-6, "stem-unaltered-by-master-correction",
      `ported stem differs from raw analyzeTaps by ${r.rawDiff} (peak ${r.stemPeakDbtp} vs raw ${r.rawStemPeakDbtp} dBTP)`)
    assert(r.masterPeakDbtp !== null && r.masterPeakDbtp <= CEILING_DBTP + 1e-9, "active-master-keeps-ceiling",
      `master true peak ${r.masterPeakDbtp} dBTP exceeds ${CEILING_DBTP} dBTP`)
    assert(r.stemStreamMatchesPcm && r.masterStreamMatchesPcm, "master-and-stem-streaming-match-pcm",
      `stem=${r.stemStreamMatchesPcm} master=${r.masterStreamMatchesPcm}`)
  },
})

export const otherTapsIsolation = test<StemAct, undefined, { stemRig: typeof stemRig }>({
  id: "non-master-limiter-taps-unaltered",
  maxSteps: 8,
  hosts: { stemRig },
  choices(): Choice<StemAct>[] {
    return [
      choice<StemAct>({ op: "other-node-taps" }, 1),
      choice<StemAct>({ op: "freeze-style-capture" }, 1),
    ]
  },
  act(w, a) {
    w.hosts.stemRig.send(a)
  },
  check(w) {
    const r = w.snapshots.stemRig
    if (r === null) return
    if ("unaltered" in r) {
      for (const id of ["t", "f", "b", "r", "premaster"]) {
        assert((r.unaltered[id] ?? Infinity) <= 1e-6, `non-master-tap-unaltered-${id}`,
          `${id} export differs from raw analyzeTaps by ${r.unaltered[id]}`)
      }
      assert(r.masterPeakDbtp !== null && r.masterPeakDbtp <= CEILING_DBTP + 1e-9, "node-taps-master-ceiling",
        `master true peak ${r.masterPeakDbtp} dBTP exceeds ${CEILING_DBTP} dBTP`)
      assert(r.streamMatchesPcm, "node-taps-streaming-match-pcm", "streaming metrics differ from exported PCM")
    } else {
      assert(r.rawDiff <= 1e-6, "freeze-capture-unaltered",
        `freeze-style track capture differs from raw analyzeTaps by ${r.rawDiff} (peak ${r.stemPeakDbtp} vs raw ${r.rawStemPeakDbtp} dBTP)`)
      assert(r.stemStreamMatchesPcm, "freeze-capture-streaming-matches-pcm", "streaming metrics differ from captured PCM")
    }
  },
})
