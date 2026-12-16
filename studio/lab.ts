import { assertMultiPassDeterministic, bounce, type BounceOptions } from "./bounce.ts"
import { describeDsl, normalizeNewlines } from "./dsp/compiler.ts"
import { barRange, barStartTick } from "./listening.ts"
import { scoreTickToFrame } from "./score.ts"
import { deviceKind, validateMixReport } from "./mixer.ts"
import { inspect, truePeakAmplitude } from "./perception.ts"
import { PPQ, validateScore } from "./score.ts"
import type { Device, Note, Params, Score } from "./types.ts"
import { encodeWav } from "./wav.ts"
import { bandDifference, harmonicProfile } from "./spectral.ts"
import { timbreFingerprint } from "./timbre.ts"
import { hearing, impulseResponse } from "./hearing.ts"
import { multisamplerInstrument, replayTriggers } from "./sfz.ts"
import { audibility } from "./space.ts"

const sr = 48000
const db = (amplitude: number) => amplitude > 0 ? +(20 * Math.log10(amplitude)).toFixed(2) : null

// Keep A/B levels relative. Attenuate only when necessary for PCM playback.
export function preview(channels: Float32Array[], sampleRate = sr) {
  const peak = truePeakAmplitude(channels)
  const gain = peak > 0.99 ? 0.99 / peak : 1
  if (gain < 1) for (const c of channels) for (let i = 0; i < c.length; i++) c[i] *= gain
  return { wav: encodeWav(channels, sampleRate, "pcm24"), gainDb: 20 * Math.log10(gain) }
}

// An audible-level DC rail can look like a loud passage on a peak meter.
export function integrity(channels: Float32Array[], sampleRate: number) {
  const size = Math.max(1, Math.round(sampleRate / 10))
  const rails: { channel: number; fromFrame: number; untilFrame: number }[] = []
  let count = 0
  const dc = channels.map((x, channel) => {
    let sum = 0
    for (let i = 0; i < x.length; i += size) {
      const end = Math.min(i + size, x.length)
      let total = 0, power = 0
      for (let j = i; j < end; j++) { total += x[j]; power += x[j] * x[j] }
      sum += total
      const mean = total / (end - i)
      if (end - i === size && Math.abs(mean) > 0.01 && mean * mean >= 0.9999 * power / size) {
        count++
        const prev = rails.at(-1)
        if (prev?.channel === channel && prev.untilFrame === i) prev.untilFrame = end
        else if (rails.length < 16) rails.push({ channel, fromFrame: i, untilFrame: end })
      }
    }
    return x.length ? +(sum / x.length).toFixed(7) : 0
  })
  const warnings: string[] = []
  if (dc.some(x => Math.abs(x) > 0.005)) warnings.push("DC offset exceeds 0.005. Inspect asymmetric processing and voice releases.")
  if (count) warnings.push("Near-constant nonzero samples for at least 100 ms. Check feedback, held voices and envelope bounds.")
  return { dc, rails, railWindows: count, warnings }
}

export interface Probe {
  source?: string
  params?: Params
  /** const-tables bindings for `source` ("builtin:<name>", asset sha256, literal samples); chain devices carry their own. */
  tables?: Device["tables"]
  chain?: Device[]
  notes?: Note[]
  seconds?: number
  /** Pack lock entries for stock.multisampler chain devices that name a pack (bytes come from options.instruments). */
  packages?: Score["packages"]
}

/** Which regions each probe note fires (velocity layer, round-robin slot, keyswitch state, release triggers). Pure replay; no audio. */
function multisamplerReport(devices: Device[], notes: Note[], bpm: number, options: BounceOptions) {
  const d = devices.find(x => x.type === "stock.multisampler")
  if (!d) return undefined
  const inst = options.instruments?.get(d.id) ?? multisamplerInstrument({ id: d.id, preset: d.preset, sfz: d.sfz, pack: d.pack, asset: d.asset }, sr)
  const secPerTick = 60 / (bpm * PPQ)
  const ordered = [...notes].sort((a, b) => a.at - b.at)
  const events = replayTriggers(inst.regions, ordered.map(n => ({ start: n.at, dur: n.duration, pitch: n.pitch, velocity: n.velocity, articulation: n.articulation })), 1 / secPerTick)
  return { device: d.id, instrument: inst.name, regions: inst.regions.length, unsupportedOpcodes: inst.warnings,
    triggers: events.map(e => ({ note: ordered[e.note]!.id, at: e.frame, on: e.on, pitch: e.pitch, velocity: e.velocity, keyswitch: e.swLast ?? null,
      regions: e.hits.map(h => ({ sample: h.region.sample, velRange: [h.region.lovel, h.region.hivel], seqPosition: h.region.seqPosition,
        seqLength: h.region.seqLength, trigger: h.region.trigger, gain: round3(h.gain) })) })) }
}
const round3 = (x: number) => Math.round(x * 1000) / 1000

export async function probe(bpm: number, request: Probe, options: BounceOptions) {
  const { seconds = 2, source: rawSource, params, chain = [] } = request
  const source = rawSource === undefined ? undefined : normalizeNewlines(rawSource)
  if (!Number.isFinite(seconds) || seconds < 0.05 || seconds > 8) throw Error("Probe duration must be 0.05..8 seconds")
  if (params && !source) throw Error("params requires source; chain devices have their own params")
  if (request.tables && !source) throw Error("tables requires source; chain devices have their own tables")
  if (!chain.length && !source) throw Error("Supply PsychoScript source or an ordered device chain")
  if (chain.length > 16) throw Error("At most 16 chain devices")
  for (const d of chain) {
    if (!d || typeof d.id !== "string" || typeof d.type !== "string") throw Error("Each chain device needs id and type")
    if (d.type === "stock.sampler" || d.key) throw Error("Use bounce for sample assets or external sidechain tracks")
  }
  const devices = [...chain]
  if (source !== undefined) {
    describeDsl(source)
    devices.unshift({ id: "probe-source", type: "dsl", source, params: params ?? {}, ...(request.tables ? { tables: request.tables } : {}) })
  }
  const impulse = deviceKind(devices[0], options.plugins) === "effect"
  if (impulse) {
    if (request.notes) throw Error("For custom notes, place an instrument before the effects")
    devices.unshift({ id: "probe-impulse", type: "dsl", params: {},
      source: "function voice(v,p,s,d){return v.age < 0.5/v.sr ? 0.5 : 0}" })
  }
  const length = Math.floor(seconds * bpm * PPQ / 60)
  const notes = request.notes ?? [{ id: "test", at: 0, pitch: 69, velocity: 96, duration: Math.max(1, Math.floor(length / 2)) }]
  if (!notes.length || notes.length > 128) throw Error("Use 1..128 probe notes")
  const score = validateScore({
    version: 1, bpm, patterns: [{ id: "probe-pattern", length, notes }],
    tracks: [{ id: "probe-track", name: "Probe", clips: [{ pattern: "probe-pattern", at: 0, repeats: 1, transpose: 0 }] }],
    devices, chains: [{ id: "probe-chain", owner: "probe-track", order: devices.map(d => d.id) }],
    ...(request.packages?.length ? { packages: request.packages } : {}),
  })
  const report = validateMixReport(score, options.plugins)
  if (report.errors.length) throw Error(report.errors.join("; "))
  const sampled = multisamplerReport(devices, notes, bpm, options)
  const channels = await bounce(score, { ...options, sampleRate: sr, untilFrame: Math.round(seconds * sr) })
  const { levels, tone, stereo } = inspect(channels, { sampleRate: sr })
  const harmonics = impulse ? null : harmonicProfile(channels, sr, bpm, notes)
  const signal = integrity(channels, sr)
  const warnings = [...report.warnings, ...signal.warnings]
  if (harmonics && !harmonics.observations.length)
    warnings.push("No isolated notes long enough for partial analysis. Probe one sustained note at a time.")
  if (harmonics?.observations.some(o => (o.early.fundamentalShare ?? 0) > 0.95))
    warnings.push("Over 95% of an early window is near the written fundamental. If you need more texture, compare excitation and body levels before EQ.")
  if ((levels.truePeakDbtp.value ?? -Infinity) > 0) warnings.push("Above full scale before playback trim. Check excitation, body-mode buildup and output gain.")
  return { channels, metadata: { stimulus: impulse ? "impulse" : "notes", bpm, seconds, levels, tone, stereo,
    hearing: hearing(channels, sr), impulseResponse: impulse ? impulseResponse(channels, sr) : null,
    harmonics, peaks: timbreFingerprint(channels, sr).peaks,
    integrity: signal, ...(sampled ? { multisampler: sampled } : {}), warnings, measurements: "Before preview gain", guide: "synthesis" } }
}

/** Measure the difference at the master, including downstream nonlinearities. */
export async function contribution(score: Score, options: BounceOptions, fromBar: number, untilBar: number,
  node?: string, effect?: string, profile = "original") {
  if (!!node === !!effect) throw Error("Supply exactly one node ID or effect device ID")
  const range = barRange(score, sr, fromBar, untilBar)
  const frames = range.untilFrame - range.fromFrame
  if (frames > 8 * sr) throw Error("Select at most 8 seconds for contribution")
  const opts = { ...options, ...range, sampleRate: sr }
  let without = score
  if (node) {
    if (![...score.tracks, ...score.buses ?? [], ...score.returns ?? []].some(t => t.id === node))
      throw Error("Expected a track, bus or return ID")
  } else {
    const device = score.devices?.find(d => d.id === effect)
    if (!device || deviceKind(device, opts.plugins) !== "effect" || !score.chains?.some(c => c.order.includes(device.id)))
      throw Error("Expected an attached effect device ID")
    without = { ...score, chains: score.chains.map(c => ({ ...c, order: c.order.filter(id => id !== effect) })),
      automation: score.automation?.filter(l => l.device !== effect) }
  }
  assertMultiPassDeterministic(score, opts)
  const full = await bounce(score, opts)
  const cut = await bounce(without, { ...opts, omitAudioFrom: node })
  let power = 0, cutPower = 0, residual = 0
  const gap = Math.round(sr / 4)
  const channels = full.map((ch, k) => {
    const ab = new Float32Array(2 * frames + gap)
    for (let i = 0; i < frames; i++) {
      const x = ch[i], y = cut[k][i]
      power += x * x; cutPower += y * y; residual += (x - y) ** 2
      const fade = Math.min(1, i / 240, (frames - 1 - i) / 240)
      ab[i] = x * fade; ab[frames + gap + i] = y * fade
    }
    return ab
  })
  const level = (energy: number) => db(Math.sqrt(energy / (2 * frames)))
  const isReturn = node && score.returns?.some(r => r.id === node)
  return { channels, metadata: { node, effect, ...range, fullRmsDbfs: level(power), withoutRmsDbfs: level(cutPower),
    audibility: audibility(full, cut, sr, profile),
    hearing: { full: hearing(full, sr), without: hearing(cut, sr) },
    ...(isReturn ? { depth: { returnChangeVsRestDb: cutPower ? db(Math.sqrt(residual / cutPower)) : null,
      method: "Master difference relative to mix without this return. Compare with spatial coherence and timbre. Downstream processing is included; not an isolated direct/reverberant ratio." } } : {}),
    bands: bandDifference(full, cut, sr),
    differenceRmsDbfs: level(residual), differenceVsFullDb: power ? db(Math.sqrt(residual / power)) : null,
    identical: residual === 0, secondStartsMs: (frames + gap) / sr * 1000,
    method: "A: full master. B: effect bypassed or outgoing node audio removed (sidechain keys retained). Shared gain. Difference includes downstream processing; it does not prove audibility." } }
}
