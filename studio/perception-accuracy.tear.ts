import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { diff, inspect, verify } from "./perception.ts"

type Act =
  | { op: "unknowns" }
  | { op: "tone-level" }
  | { op: "stereo-gain" }
  | { op: "key-tempo" }

interface Reply {
  op: Act["op"]
  [key: string]: unknown
}

const SR = 48000

function sine(freq: number, amp: number, frames: number, sr = SR, phase = 0): Float32Array {
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr + phase)
  return out
}

function chord(freqs: number[], sr: number, seconds: number, amp = 0.15): Float32Array {
  const n = Math.round(sr * seconds)
  const out = new Float32Array(n)
  for (const f of freqs) {
    for (let i = 0; i < n; i++) out[i] += amp * Math.sin((2 * Math.PI * f * i) / sr)
  }
  return out
}

function clickTrain(sr: number, seconds: number, bpm: number): Float32Array {
  const n = Math.round(sr * seconds)
  const out = new Float32Array(n)
  const period = 60 / bpm
  for (let k = 0; k * period < seconds; k++) {
    const start = Math.round(k * period * sr)
    for (let j = 0; j < Math.round(0.03 * sr) && start + j < n; j++) {
      out[start + j] += Math.exp(-j / (0.005 * sr)) * Math.sin((2 * Math.PI * 1000 * j) / sr) * 0.8
    }
  }
  return out
}

const app = host<Record<string, never>, Act, Reply, Record<string, never>>({
  open: () => ({}),
  act(_app, action) {
    if (action.op === "unknowns") {
      const zeros = new Float32Array(4000) // 0.5 s at 8 kHz
      const silence = inspect([zeros, zeros], { sampleRate: 8000 })
      const verdicts = verify([zeros, zeros], { minLufs: -60 }, { sampleRate: 8000 })
      const short = inspect([sine(1000, 0.5, 4608), sine(1000, 0.5, 4608)], { sampleRate: SR })
      return {
        op: action.op,
        silenceLufsKind: silence.levels.lufs.kind,
        silencePeakKind: silence.levels.truePeakDbtp.kind,
        silenceCentroidKind: silence.tone.centroidHz.kind,
        silenceKeyKind: silence.chroma.key.kind,
        silenceCorrelationKind: silence.stereo.correlation.kind,
        verdicts,
        shortLufsKind: short.levels.lufs.kind,
        shortLufsReason: short.levels.lufs.reason,
        shortCentroidKind: short.tone.centroidHz.kind,
      }
    }
    if (action.op === "tone-level") {
      const n = 19200 // exactly 0.4 s, one full BS.1770 block
      const oneK = sine(1000, 0.5, n, SR, Math.PI / 2)
      const long = inspect([oneK, oneK], { sampleRate: SR })
      const n2 = 4608 // > TONE_WIN, < one 400 ms block
      const oneKShort = sine(1000, 0.5, n2, SR, Math.PI / 2)
      const short = inspect([oneKShort, oneKShort], { sampleRate: SR })
      const twelveK = sine(12000, 1, n2, SR, Math.PI / 4)
      const high = inspect([twelveK, twelveK], { sampleRate: SR })
      let samplePeak = 0
      for (let i = 0; i < twelveK.length; i++) samplePeak = Math.max(samplePeak, Math.abs(twelveK[i]!))
      return {
        op: action.op,
        lufsKind: long.levels.lufs.kind,
        lufs: long.levels.lufs.value,
        lufsEvidence: long.levels.lufs.evidence,
        rms: long.levels.rmsDbfs.value,
        centroid: short.tone.centroidHz.value,
        shortLufsKind: short.levels.lufs.kind,
        truePeak: high.levels.truePeakDbtp.value,
        truePeakKind: high.levels.truePeakDbtp.kind,
        samplePeakDbfs: 20 * Math.log10(samplePeak),
        highRms: high.levels.rmsDbfs.value,
      }
    }
    if (action.op === "stereo-gain") {
      const n = 4608
      const mono = sine(1000, 0.5, n)
      const inverted = new Float32Array(n)
      for (let i = 0; i < n; i++) inverted[i] = -mono[i]!
      const polarity = inspect([mono, inverted], { sampleRate: SR })
      const a = sine(1000, 0.25, n)
      const b = sine(1000, 0.5, n)
      const raw = diff([a, a], [b, b], { sampleRate: SR })
      const matched = diff([a, a], [b, b], { sampleRate: SR, match: "integrated-loudness" })
      return {
        op: action.op,
        correlationKind: polarity.stereo.correlation.kind,
        correlation: polarity.stereo.correlation.value,
        midSideKind: polarity.stereo.midSideDb.kind,
        rawRmsDelta: raw.delta.rmsDbfs,
        rawGainApplied: raw.applied.gainDb,
        matchedRmsDelta: matched.delta.rmsDbfs,
        matchedGainApplied: matched.applied.gainDb,
        matchedEnvelopeMax: matched.envelope.maxAbsDiffDb,
      }
    }
    // key-tempo
    const srLow = 8000
    const cMajor = chord([261.63, 329.63, 392], srLow, 0.6)
    const cKey = inspect([cMajor, cMajor], { sampleRate: srLow }).chroma.key
    const fMinor = chord([87.31, 174.61, 207.65, 261.63, 311.13], srLow, 0.6)
    const fKey = inspect([fMinor, fMinor], { sampleRate: srLow }).chroma.key
    const clicks = clickTrain(srLow, 2.5, 120)
    const timing = inspect([clicks], { sampleRate: srLow, bpmHint: 120 })
    return {
      op: action.op,
      cKeyKind: cKey.kind,
      cKey: cKey.value,
      fKeyKind: fKey.kind,
      fKey: fKey.value,
      tempoKind: timing.tempo.kind,
      tempo: timing.tempo.value,
      onsetCount: timing.timing.onsetCount,
      onsets: timing.timing.onsetsMs,
      tempoScore: timing.tempo.score,
      tempoEvidence: timing.tempo.evidence,
    }
  },
  observe: () => ({}),
})

export default test<Act, undefined, { app: typeof app }>({
  id: "perception-accuracy-fixtures",
  description: "Model-free perception: unknowns, loudness/true-peak, stereo/gain diff, key and tempo fixtures",
  maxSteps: 2,
  hosts: { app },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "unknowns" }, 2),
      choice<Act>({ op: "tone-level" }, 2),
      choice<Act>({ op: "stereo-gain" }, 2),
      choice<Act>({ op: "key-tempo" }, 2),
    ]
  },
  act(w, action) {
    w.hosts.app.send(action)
  },
  reply(_w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    if (a.op === "unknowns") {
      assert(r.silenceLufsKind === "unknown", "silence-lufs-unknown", `kind=${r.silenceLufsKind}`)
      assert(r.silencePeakKind === "unknown", "silence-truepeak-unknown", `kind=${r.silencePeakKind}`)
      assert(r.silenceCentroidKind === "unknown", "silence-centroid-unknown", `kind=${r.silenceCentroidKind}`)
      assert(r.silenceKeyKind === "unknown", "silence-key-unknown", `kind=${r.silenceKeyKind}`)
      assert(r.silenceCorrelationKind === "unknown", "silence-correlation-unknown", `kind=${r.silenceCorrelationKind}`)
      const verdicts = r.verdicts as { check: string; status: string; reason?: string }[]
      assert(verdicts.length === 1 && verdicts[0]!.check === "lufsMin" && verdicts[0]!.status === "unknown",
        "verify-unknown-not-pass", `verdicts=${JSON.stringify(verdicts)}`)
      assert(r.shortLufsKind === "unknown" && r.shortLufsReason === "too_short", "short-clip-lufs-unknown",
        `kind=${r.shortLufsKind} reason=${r.shortLufsReason}`)
      assert(r.shortCentroidKind === "measured", "short-clip-centroid-measured", `kind=${r.shortCentroidKind}`)
      return
    }
    if (a.op === "tone-level") {
      assert(r.lufsKind === "measured", "tone-lufs-measured", `kind=${r.lufsKind}`)
      const lufs = r.lufs as number
      assert(Math.abs(lufs - -6.012) < 0.05, "tone-lufs-accuracy", `lufs=${lufs}`)
      assert((r.lufsEvidence as number) >= 1, "tone-lufs-evidence", `evidence=${r.lufsEvidence}`)
      const rms = r.rms as number
      assert(Math.abs(rms - -9.031) < 0.02, "tone-rms-accuracy", `rms=${rms}`)
      const centroid = r.centroid as number
      assert(Math.abs(centroid - 1000) < 5, "tone-centroid-accuracy", `centroid=${centroid}`)
      assert(r.shortLufsKind === "unknown", "tone-short-lufs-unknown", `kind=${r.shortLufsKind}`)
      assert(r.truePeakKind === "measured", "truepeak-measured", `kind=${r.truePeakKind}`)
      const tp = r.truePeak as number
      const samplePeak = r.samplePeakDbfs as number
      assert(Math.abs(tp - 0.104) < 0.1, "truepeak-oversampled-value", `tp=${tp}`)
      assert(tp - samplePeak > 2.5, "truepeak-detects-intersample-peak",
        `tp=${tp} samplePeak=${samplePeak}`)
      assert(Math.abs((r.highRms as number) - -3.01) < 0.03, "truepeak-fixture-rms",
        `rms=${r.highRms}`)
      return
    }
    if (a.op === "stereo-gain") {
      assert(r.correlationKind === "measured", "polarity-correlation-measured", `kind=${r.correlationKind}`)
      const corr = r.correlation as number
      assert(Math.abs(corr - -1) < 0.001, "polarity-correlation-minus-one", `corr=${corr}`)
      assert(r.midSideKind === "unknown", "polarity-midside-unknown", `kind=${r.midSideKind}`)
      const rawRms = r.rawRmsDelta as number
      assert(Math.abs(rawRms - 6.02) < 0.05, "gain-diff-raw-positive", `rawRmsDelta=${rawRms}`)
      assert(r.rawGainApplied === null, "gain-diff-no-match-by-default", `applied=${r.rawGainApplied}`)
      const matchedRms = r.matchedRmsDelta as number
      assert(Math.abs(matchedRms) < 0.05, "gain-diff-matched-zero", `matchedRmsDelta=${matchedRms}`)
      const gain = r.matchedGainApplied as number
      assert(Math.abs(gain - -6.02) < 0.05, "gain-diff-match-applies-gain", `gain=${gain}`)
      const env = r.matchedEnvelopeMax as number
      assert(env < 0.05, "gain-diff-envelope-flat", `maxAbsDiffDb=${env}`)
      return
    }
    // key-tempo
    assert(r.cKeyKind === "estimate" && r.cKey === "C major", "key-c-major-triad",
      `kind=${r.cKeyKind} key=${r.cKey}`)
    assert(r.fKeyKind === "estimate" && r.fKey === "F minor", "key-f-minor-seven",
      `kind=${r.fKeyKind} key=${r.fKey}`)
    assert(r.tempoKind === "estimate", "tempo-estimated", `kind=${r.tempoKind}`)
    const bpm = r.tempo as number
    assert(Math.abs(bpm - 120) < 5, "tempo-120-with-hint", `bpm=${bpm}`)
    assert((r.onsetCount as number) >= 4, "tempo-enough-onsets", `onsets=${r.onsetCount}`)
    assert((r.tempoEvidence as number) >= 4 && (r.tempoScore as number) > 0.5, "tempo-evidence-score",
      `evidence=${r.tempoEvidence} score=${r.tempoScore}`)
    const onsets = r.onsets as number[]
    for (let i = 1; i < onsets.length; i++) {
      const gap = onsets[i]! - onsets[i - 1]!
      assert(gap > 450 && gap < 550, "tempo-onset-spacing-500ms", `gap=${gap} onsets=${JSON.stringify(onsets)}`)
    }
  },
})
