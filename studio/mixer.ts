// studio/mixer.ts — §7 mixer and §2 graph compilation. Pure data; no audio.
// premaster and master are implicit nodes; master rack = chain owner "master".
import { keyNodeId, type DeviceKey } from "./types.ts"
import { CONTROL_SPEC, isTrackControl, tempoSegments } from "./score.ts"
const hasAudio = (t: { audioClips?: { muted?: boolean }[] }): boolean => t.audioClips?.some((c) => !c.muted) ?? false
import type { AutomationLane, Device, Params, Score, Track } from "./types.ts"
import { compileDsl, describeDsl, normalizeNewlines } from "./dsp/compiler.ts"
import { resolveDeviceSource } from "./dsp/device.ts"
import { parseTableRef } from "./dsp/tables.ts"
import { validatePluginDevice } from "./plugins/score.ts"
import { resolveVerified, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import { describePluginAll } from "./plugins/describe.ts"
import type { PluginParamInfo } from "./plugins/protocol.ts"
import { BUILTIN_PRESETS, parseSfz } from "./sfz.ts"

// ---- stock rack (§7) -----------------------------------------------------

export interface ParamSpec { name: string; unit: string; min: number; max: number; def: number; auto: boolean | "step"; smooth?: "none" | number }
export interface DeviceDescriptor {
  id: string; kind: "effect" | "instrument"; channels: 1 | 2
  latencyMs: number; tailMs: number; sidechain: boolean
  meters: string[]; params: ParamSpec[]
}

const P = (name: string, unit: string, min: number, max: number, def: number, smooth?: "none" | number): ParamSpec =>
  ({ name, unit, min, max, def, auto: true, ...(smooth !== undefined ? { smooth } : {}) })
const B = (name: string, def = false): ParamSpec =>
  ({ name, unit: "bool", min: 0, max: 1, def: def ? 1 : 0, auto: "step", smooth: "none" })
const S = (name: string, choices: string[]): ParamSpec =>
  ({ name, unit: choices.join("|"), min: 0, max: 0, def: 0, auto: "step", smooth: "none" })

const dev = (
  id: string,
  kind: "effect" | "instrument",
  channels: 1 | 2,
  params: ParamSpec[],
  extra: Partial<DeviceDescriptor> = {},
): DeviceDescriptor =>
  ({ id, kind, channels, latencyMs: 0, tailMs: 0, sidechain: false, meters: [], params, ...extra })

const STOCK: Record<string, DeviceDescriptor> = {
  "stock.gain": dev("stock.gain", "effect", 2,
    [P("trimDb", "dB", -24, 24, 0), P("fadeDb", "dB", -96, 0, 0), P("width", "x", 0, 2, 1), B("mono"), B("invertL"), B("invertR")],
    { meters: ["peak", "correlation"] }),
  "stock.eq": dev("stock.eq", "effect", 2,
    // phaseMode: latency-changing structural switch (item 105); never automatable so static PDC stays valid.
    [{ ...S("phaseMode", ["minimum", "linear"]), auto: false },
      P("hpHz", "Hz", 20, 20000, 20, 5), P("lpHz", "Hz", 20, 20000, 20000, 5),
      P("hpSlope", "dB/oct", 12, 24, 12, "none"), P("lpSlope", "dB/oct", 12, 24, 12, "none"),
      P("bellGainDb", "dB", -24, 24, 0, 5), P("bellHz", "Hz", 20, 20000, 1000, 5), P("bellQ", "", 0.1, 10, 1, 5),
      // mid* are aliases of the legacy bell (kept for scores written against the older naming).
      P("midGainDb", "dB", -24, 24, 0, 5), P("midHz", "Hz", 20, 20000, 1000, 5), P("midQ", "", 0.1, 10, 1, 5),
      ...Array.from({ length: 8 }, (_, i): ParamSpec[] => [
        S(`band${i + 1}Type`, ["off", "hp", "lp", "lowShelf", "highShelf", "bell", "notch", "tilt"]),
        P(`band${i + 1}Hz`, "Hz", 20, 20000, 1000, 5), P(`band${i + 1}GainDb`, "dB", -24, 24, 0, 5),
        P(`band${i + 1}Q`, "", 0.1, 10, 0.707, 5),
        S(`band${i + 1}Slope`, ["12", "24"]),
        S(`band${i + 1}Channel`, ["stereo", "mid", "side"]),
        // Dynamic mode: dynRangeDb > 0 pulls the band down by up to that many dB once its detector exceeds the threshold.
        P(`band${i + 1}DynThresholdDb`, "dBFS", -80, 0, -30, "none"), P(`band${i + 1}DynRangeDb`, "dB", 0, 24, 0, "none"),
        P(`band${i + 1}DynAttackMs`, "ms", 0.1, 500, 10, "none"), P(`band${i + 1}DynReleaseMs`, "ms", 1, 5000, 120, "none"),
        B(`band${i + 1}DynSidechain`),
      ]).flat()],
    { sidechain: true }),
  "stock.convolver": dev("stock.convolver", "effect", 2,
    [S("preset", ["studio_room", "warm_plate", "concert_hall", "tight_chamber"]),
      P("preDelayMs", "ms", 0, 500, 10), P("decayTrimS", "x", 0.1, 4, 1),
      P("hpHz", "Hz", 20, 20000, 20), P("lpHz", "Hz", 20, 20000, 20000),
      P("width", "x", 0, 2, 1), P("mix", "", 0, 1, 1), P("outputGainDb", "dB", -24, 24, 0)],
    { meters: ["tailLength"] }),
  "stock.compressor": dev("stock.compressor", "effect", 2,
    [P("thresholdDbfs", "dBFS", -60, 0, -18, 5), P("ratio", "x", 1, 20, 4, 5), P("kneeDb", "dB", 0, 24, 0, 5),
      P("attackMs", "ms", 0, 200, 10, "none"), P("releaseMs", "ms", 1, 2000, 120, "none"), P("makeupDb", "dB", -24, 24, 0, 5),
      P("detectorHpHz", "Hz", 0, 2000, 0, "none"), P("mix", "", 0, 1, 1, 5)],
    { sidechain: true, meters: ["gainReduction"] }),
  "stock.delay": dev("stock.delay", "effect", 2,
    [P("time", "ms|division", 0, 2000, 250), P("feedback", "x", 0, 0.95, 0.3), B("pingPong"),
      P("hpHz", "Hz", 20, 20000, 20), P("lpHz", "Hz", 200, 20000, 20000), P("mix", "", 0, 1, 1)],
    { meters: ["echoSpacing"] }),
  "stock.reverb": dev("stock.reverb", "effect", 2,
    [S("algorithm", ["room", "plate"]), P("preDelayMs", "ms", 0, 500, 20, "none"), P("decayS", "s", 0.05, 30, 1.5, "none"),
      P("dampingDb", "dB", 0, 24, 6, 5), P("lowCutHz", "Hz", 20, 2000, 200, "none"), P("width", "x", 0, 2, 1, 5),
      P("mix", "", 0, 1, 1, 5),
      // FDN v2: room scale, delay-line modulation, early-reflection level.
      P("roomSize", "x", 0.5, 2, 1, "none"), P("modRateHz", "Hz", 0.05, 5, 0.6, "none"), P("modDepthMs", "ms", 0, 5, 0.4, "none"),
      P("erMix", "", 0, 1, 0.3, 5),
      // Wet-only tone: 12 dB/oct low-pass on the reverb output. 20000 = off (bit-identical to before).
      P("highCutHz", "Hz", 1000, 20000, 20000, 5)],
    { meters: ["tailLength"] }),
  "stock.saturation": dev("stock.saturation", "effect", 2,
    [S("mode", ["soft", "hard", "tape", "tube", "softClip", "hardClip"]), P("driveDb", "dB", -12, 24, 6, 5),
      P("toneHz", "Hz", 100, 20000, 5000, 5),
      { ...P("oversample", "x", 1, 4, 1, "none"), auto: false }, // quantised 1|2|4; latency-changing, not automatable (N4)
      P("outputDb", "dB", -24, 24, 0, 5), P("mix", "", 0, 1, 1, 5)],
    { meters: ["harmonics"] }),
  "stock.limiter": dev("stock.limiter", "effect", 2,
    [P("inputGainDb", "dB", -24, 24, 0), P("ceilingDbtp", "dBTP", -12, 0, -1),
      { ...P("lookaheadMs", "ms", 0, 10, 4, "none"), auto: false }, P("releaseMs", "ms", 10, 1000, 100)],
    { meters: ["reduction", "truePeak"] }),
  "stock.synth": dev("stock.synth", "instrument", 2,
    [S("waveform", ["sine", "saw", "square", "triangle", "pulse"]), P("cutoffHz", "Hz", 20, 20000, 4000, 5),
      P("resonance", "", 0, 1.5, 0.2, 5), S("filterMode", ["lp", "hp", "bp", "lp24"]),
      P("filterDriveDb", "dB", 0, 24, 0, "none"),
      { ...P("filterOversample", "x", 1, 2, 2, "none"), auto: false }, // quantised 1|2 for the filter-drive tanh (item 95); shifts internal group delay, not automatable
      P("attackS", "s", 0, 5, 0.01, "none"), P("decayS", "s", 0, 5, 0.1, "none"),
      P("sustain", "", 0, 1, 0.7, "none"), P("releaseS", "s", 0, 10, 0.3, "none"), P("glideMs", "ms", 0, 500, 0, "none"),
      S("osc2Wave", ["off", "sine", "saw", "square", "triangle", "pulse"]),
      P("osc2DetuneCents", "cents", -2400, 2400, 0, "none"), P("osc2Level", "", 0, 1, 0, "none"),
      P("unisonVoices", "", 1, 7, 1, "none"), P("unisonDetuneCents", "cents", 0, 100, 12, "none"),
      P("unisonSpread", "", 0, 1, 0, "none"), P("unisonPhaseSeed", "", 0, 1000, 0, "none"),
      P("subLevel", "", 0, 1, 0, "none"), P("noiseLevel", "", 0, 1, 0, "none"),
      P("pulseWidth", "", 0.05, 0.95, 0.5, "none"),
      P("filterEnvAmount", "Hz", -8000, 16000, 0, "none"), P("filterAttackS", "s", 0, 5, 0, "none"),
      P("filterDecayS", "s", 0, 5, 0.1, "none"), P("filterSustain", "", 0, 1, 0, "none"),
      P("filterReleaseS", "s", 0, 10, 0.2, "none"),
      P("lfoRate", "Hz|division", 0.05, 40, 5, "none"), S("lfoShape", ["sine", "tri", "square", "s&h"]),
      S("lfoDest", ["off", "pitch", "cutoff", "amp", "pulseWidth"]), P("lfoAmount", "cents", 0, 4800, 0, "none"),
      P("lfo2Rate", "Hz|division", 0.05, 40, 5, "none"), S("lfo2Shape", ["sine", "tri", "square", "s&h"]),
      S("lfo2Dest", ["off", "pitch", "cutoff", "amp", "pulseWidth"]), P("lfo2Depth", "cents", 0, 4800, 0, "none"),
      // Fixed mod matrix (4 slots): src none|lfo1|lfo2|env|velocity|pressure|brightness|modWheel ->
      // dst none|cutoff|resonance|amp|pitch|pan|pulseWidth|lfo1Depth; amt -1..1, 0 = slot off.
      ...Array.from({ length: 4 }, (_, i): ParamSpec[] => [
        S(`mod${i + 1}Src`, ["none", "lfo1", "lfo2", "env", "velocity", "pressure", "brightness", "modWheel"]),
        S(`mod${i + 1}Dst`, ["none", "cutoff", "resonance", "amp", "pitch", "pan", "pulseWidth", "lfo1Depth"]),
        P(`mod${i + 1}Amt`, "", -1, 1, 0, "none"),
      ]).flat(),
      P("velCutoff", "cents", 0, 4800, 0, "none"),
      P("pitchEnvAmount", "st", -48, 48, 0, "none"), P("pitchEnvDecayMs", "ms", 1, 2000, 100, "none"),
      P("maxVoices", "", 1, 256, 64, "none")]),
  "stock.drum": dev("stock.drum", "instrument", 1,
    [P("pitchHz", "Hz", 20, 12000, 60), P("pitchDecayMs", "ms", 0, 500, 40),
      P("bodyDecayMs", "ms", 0, 2000, 80), P("noise", "", 0, 1, 0.3), P("noiseDecayMs", "ms", 0, 500, 80),
      P("toneHz", "Hz", 0, 20000, 0), S("mode", ["kick", "snare", "clap", "hat", "tom"]),
      P("velPitch", "st", 0, 24, 0), P("velDecay", "", 0, 1, 0), P("maxVoices", "", 1, 256, 64, "none")]),
  "stock.sampler": dev("stock.sampler", "instrument", 1,
    [P("tuningSt", "st", -24, 24, 0), P("rootPitch", "note", 0, 127, 60), P("attackMs", "ms", 0, 1000, 0),
      P("releaseMs", "ms", 0, 10000, 200), P("chokeGroup", "", 0, 127, 0),
      P("startMs", "ms", 0, 600000, 0), P("endMs", "ms", 0, 600000, 0), B("loop"),
      P("loopStartMs", "ms", 0, 600000, 0), B("reverse"), P("gainDb", "dB", -24, 24, 0),
      P("velocityCurve", "", 0.1, 4, 1), P("maxVoices", "", 1, 256, 64, "none")]),
  "stock.multisampler": dev("stock.multisampler", "instrument", 2,
    [P("velCurve", "", 0.1, 4, 1), P("releaseVolDb", "dB", -48, 12, 0), P("roomMicDb", "dB", -60, 0, -60),
      P("width", "x", 0, 2, 1), P("outputGainDb", "dB", -24, 24, 0), S("quality", ["hermite", "sinc"]),
      P("maxVoices", "", 1, 256, 128, "none")]),
  "stock.gate": dev("stock.gate", "effect", 2,
    [P("thresholdDbfs", "dBFS", -60, 0, -40), P("attackMs", "ms", 0, 200, 1), P("holdMs", "ms", 0, 1000, 50),
      P("releaseMs", "ms", 1, 2000, 100), P("rangeDb", "dB", -100, 0, -80)],
    { sidechain: true, meters: ["gainReduction"] }),
  "stock.filter": dev("stock.filter", "effect", 2,
    [S("mode", ["lp", "hp", "bp", "notch", "lp24"]), P("cutoffHz", "Hz", 20, 20000, 1000, 5),
      P("q", "", 0.1, 10, 0.707, 5), P("driveDb", "dB", 0, 24, 0, 5),
      P("lfoRateHz", "Hz", 0.05, 40, 1, "none"), P("lfoDepth", "", 0, 1, 0, "none"), P("mix", "", 0, 1, 1, 5)]),
  "stock.chorus": dev("stock.chorus", "effect", 2,
    [P("rateHz", "Hz", 0.05, 10, 0.5), P("depthMs", "ms", 0, 20, 3), P("voices", "", 1, 4, 2),
      P("mix", "", 0, 1, 0.5), B("stereo", true)]),
  "stock.tape": dev("stock.tape", "effect", 2,
    [P("driveDb", "dB", 0, 36, 0), P("wowDepthMs", "ms", 0, 10, 0), P("wowRateHz", "Hz", 0.05, 10, 0.5),
      P("flutterDepthMs", "ms", 0, 3, 0), P("flutterRateHz", "Hz", 1, 20, 8), P("hissLevel", "", 0, 1, 0),
      P("toneHz", "Hz", 500, 20000, 20000)]),
  "stock.bitcrusher": dev("stock.bitcrusher", "effect", 2,
    [P("bits", "bits", 1, 16, 8), P("downsample", "x", 1, 64, 1), P("mix", "", 0, 1, 1)]),
  "stock.flanger": dev("stock.flanger", "effect", 2,
    [P("rateHz", "Hz", 0.05, 10, 0.5), P("depthMs", "ms", 0, 10, 3), P("delayMs", "ms", 0, 20, 5),
      P("feedback", "", 0, 0.95, 0.4), P("stereoPhase", "", 0, 1, 0.25), P("mix", "", 0, 1, 0.5)]),
  "stock.phaser": dev("stock.phaser", "effect", 2,
    [P("rateHz", "Hz", 0.05, 10, 0.5), P("depth", "", 0, 1, 0.5), P("centerHz", "Hz", 20, 20000, 800),
      P("feedback", "", 0, 0.95, 0.4), S("stages", ["4", "6", "8"]), P("stereoPhase", "", 0, 1, 0.25),
      P("mix", "", 0, 1, 0.5)]),
  "stock.multiband": dev("stock.multiband", "effect", 2,
    [S("bands", ["3", "4"]), P("lowHz", "Hz", 20, 2000, 150), P("midHz", "Hz", 100, 8000, 1000),
      P("highHz", "Hz", 500, 20000, 5000), P("mix", "", 0, 1, 1),
      ...Array.from({ length: 4 }, (_, i): ParamSpec[] => [
        P(`band${i + 1}ThresholdDb`, "dBFS", -60, 0, -24), P(`band${i + 1}Ratio`, "x", 1, 20, 2),
        P(`band${i + 1}AttackMs`, "ms", 0, 200, 20), P(`band${i + 1}ReleaseMs`, "ms", 1, 2000, 150),
        P(`band${i + 1}MakeupDb`, "dB", -24, 24, 0), B(`band${i + 1}Bypass`),
      ]).flat()],
    { meters: ["gainReduction"] }),
  "stock.deesser": dev("stock.deesser", "effect", 2,
    [S("mode", ["split", "wide"]), P("freqHz", "Hz", 3000, 12000, 6500), P("bandwidthQ", "", 0.3, 10, 2),
      P("thresholdDb", "dBFS", -60, 0, -30), P("ratio", "x", 1, 20, 4), P("maxReductionDb", "dB", 0, 24, 12),
      P("attackMs", "ms", 0.05, 50, 0.5), P("releaseMs", "ms", 1, 500, 40), B("listen")],
    { meters: ["gainReduction"] }),
  "stock.transient": dev("stock.transient", "effect", 2,
    [P("attackDb", "dB", -12, 12, 0), P("sustainDb", "dB", -12, 12, 0), P("attackMs", "ms", 0.5, 50, 10),
      P("releaseMs", "ms", 10, 1000, 150), P("outputGainDb", "dB", -24, 24, 0), P("mix", "", 0, 1, 1)],
    { meters: ["gainReduction"] }),
}

/** Every stock device type, in catalog order (host catalog + mixer + builders parity). */
export const STOCK_TYPES: string[] = Object.keys(STOCK)

export function describe(id: string): DeviceDescriptor | undefined {
  return Object.hasOwn(STOCK, id) ? STOCK[id] : undefined
}

/** Resolve a dsl device's inline source / patch reference to source text. */
export function dslSourceOf(d: Device): string | undefined {
  try { return resolveDeviceSource(d.source, d.patch) } catch { return undefined }
}

/** Param specs for a device definition (stock, dsl, or plugin when inventory is supplied). */
export function dslParamSpecs(source: string): ParamSpec[] | undefined {
  try {
    return describeDsl(normalizeNewlines(resolveDeviceSource(source) ?? "")).params.map((p): ParamSpec => ({
      name: p.name, unit: p.unit ?? "", min: p.min, max: p.max, def: p.default, auto: true,
    }))
  } catch { return undefined }
}

export function deviceKind(d: Device, plugins?: PluginRuntimeOptions): "effect" | "instrument" | undefined {
  if (d.type === "dsl") {
    try { return describeDsl(dslSourceOf(d) ?? "").kind } catch { return undefined }
  }
  if (d.type === "plugin") {
    const entry = plugins?.inventory?.plugins.find((p) => p.id === d.plugin)
    if (entry?.kind === "instrument") return "instrument"
    if (entry?.kind === "effect") return "effect"
    return undefined
  }
  return describe(d.type)?.kind
}

export function deviceDescriptor(d: Device, plugins?: PluginRuntimeOptions): DeviceDescriptor | undefined {
  const stock = describe(d.type)
  if (stock) return stock
  if (d.type === "dsl") {
    const src = dslSourceOf(d) ?? ""
    let desc
    try { desc = describeDsl(src) } catch { return undefined }
    return {
      id: d.type, kind: desc.kind, channels: 2, latencyMs: 0, tailMs: 0,
      sidechain: desc.kind === "effect", meters: [],
      params: dslParamSpecs(src) ?? [],
    }
  }
  if (d.type === "plugin") {
    const entry = plugins?.inventory?.plugins.find((p) => p.id === d.plugin)
    if (!entry) return undefined
    return {
      id: d.type, kind: entry.kind === "instrument" ? "instrument" : "effect",
      channels: 2, latencyMs: ((entry.latency ?? 0) * 1000) / (plugins?.sampleRate ?? 48000),
      tailMs: 0, sidechain: entry.ports?.audioInBuses?.hasSidechain === true, meters: [], params: [],
    }
  }
  return undefined
}

// Delay time as a note division: "1/8" eighth, "1/8." dotted, "1/8t" triplet.
export function divisionMs(division: string, bpm: number): number {
  const m = /^(\d+)\/(\d+)(\.?)(t?)$/.exec(division.trim())
  if (!m || !Number.isSafeInteger(+m[1]) || !Number.isSafeInteger(+m[2]) ||
      !+m[1] || !+m[2] || +m[1] > +m[2] || (m[3] && m[4])) throw Error(`bad division: ${division}`)
  if (!(bpm > 0)) throw Error(`bad bpm for division: ${bpm}`)
  const base = (60000 / bpm) * (4 * Number(m[1])) / Number(m[2])
  return base * (m[3] ? 1.5 : 1) * (m[4] ? 2 / 3 : 1)
}

/** Error text for one param value against its spec; undefined when usable. */
export function paramError(p: ParamSpec, value: number | string | boolean | undefined, bpm: number): string | undefined {
  if (value === undefined) return undefined
  if (p.name === "oversample" && typeof value === "boolean") return undefined // legacy bool: true -> 2x, false -> 1x
  if (p.unit === "bool")
    return typeof value === "boolean" ? undefined : `${p.name} ${String(value)} is not bool`
  if (p.unit.includes("|") && p.min === 0 && p.max === 0 && !p.unit.endsWith("|division")) {
    const ok = typeof value === "string" && p.unit.split("|").includes(value)
    return ok ? undefined : `${p.name} ${String(value)} not in ${p.unit}`
  }
  if (p.unit.endsWith("|division") && typeof value === "string") {
    try { divisionMs(value, bpm) } catch { return `bad division ${value}` }
    return undefined
  }
  return typeof value === "number" && Number.isFinite(value) && value >= p.min && value <= p.max
    ? undefined
    : `${p.name} ${String(value)} out of ${p.min}..${p.max}`
}

const isChoiceSpec = (p: ParamSpec): boolean => p.unit.includes("|") && p.min === 0 && p.max === 0 && p.unit !== "bool"

/** Spec default: bool → boolean, choice → its name, number → number. */
function defaultOf(p: ParamSpec): number | string | boolean {
  if (p.unit === "bool") return p.def !== 0
  if (isChoiceSpec(p)) return p.unit.split("|")[p.def]
  return p.def
}

/** Fully populate one device's params: missing or invalid values fall back to the
 *  schema default. Delay `time` stays an ms number or a division string ("1/8.").
 *  Unknown keys pass through; unknown type throws like createDevice. */
export function resolveParams(type: string, params: Params): Params {
  const spec = describe(type)
  if (!spec) throw Error(`unknown device type: ${type}`)
  const out: Params = { ...params }
  for (const p of spec.params) {
    const v = params[p.name]
    // Division check is format-only: bpm is not available here and only scales
    // the result; validateMix reports bpm errors.
    out[p.name] = v !== undefined && paramError(p, v, 120) === undefined ? v : defaultOf(p)
  }
  return out
}

const num = (v: number | string | boolean | undefined, def: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : def

/** stock.saturation oversample factor: the schema number quantised to 1 | 2 | 4; legacy booleans: true -> 2, false -> 1. */
export const satOversample = (v: unknown): 1 | 2 | 4 =>
  v === true ? 2 : typeof v !== "number" || !(v >= 1.5) ? 1 : v < 3 ? 2 : 4
/** Half-band FIR half-length M (taps 2M+1). Latency in frames: 2x = M, 4x = 1.5 M (linear phase). */
export const SAT_HALFBAND_M = 24
export const satLatencyFrames = (os: 1 | 2 | 4): number => (os === 1 ? 0 : os === 2 ? SAT_HALFBAND_M : SAT_HALFBAND_M * 1.5)

/** Centre delay of stock.tape in ms, max over initial params and automation; 0 when idle. */
export function tapeLatencyMs(params: Params, automation: readonly AutomationLane[] = []): number {
  const max = (name: string) => automatedMax("stock.tape", name, num(params[name], 0), automation)
  const depth = max("wowDepthMs") + max("flutterDepthMs")
  return depth || max("driveDb") || max("hissLevel") ? 2 + depth : 0
}

function latencyOf(d: Device, plugins?: PluginRuntimeOptions, automation: readonly AutomationLane[] = []): number {
  if (d.type === "stock.limiter") {
    const sr = plugins?.sampleRate ?? 48000
    return Math.round(num(d.params.lookaheadMs, 4) * sr / 1000) * 1000 / sr
  }
  if (d.type === "stock.tape") {
    const sr = plugins?.sampleRate ?? 48000
    return Math.round(tapeLatencyMs(d.params, automation) * sr / 1000) * 1000 / sr
  }
  if (d.type === "stock.saturation")
    return satLatencyFrames(satOversample(d.params.oversample)) * 1000 / (plugins?.sampleRate ?? 48000)
  if (d.type === "stock.convolver")
    return CONVOLVER_PART * 1000 / (plugins?.sampleRate ?? 48000)
  if (d.type === "stock.eq" && eqPhaseMode(d.params.phaseMode) === "linear")
    return EQ_LINPHASE_LATENCY * 1000 / (plugins?.sampleRate ?? 48000)
  if (d.type === "plugin") {
    const entry = plugins?.inventory?.plugins.find((p) => p.id === d.plugin)
    return ((entry?.latency ?? 0) * 1000) / (plugins?.sampleRate ?? 48000)
  }
  return 0
}

const clampNum = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** Automatic parameter value in the device's native unit (normalized lanes map to the schema range,
 *  enum lanes select a choice). */
function laneParamValue(spec: ParamSpec | undefined, lane: AutomationLane, raw: number): number {
  if (spec === undefined) return raw
  const choices = spec.unit.includes("|") && spec.min === 0 && spec.max === 0 ? spec.unit.split("|") : undefined
  if (choices !== undefined) {
    const i = lane.unit === "normalized" ? Math.round(raw * (choices.length - 1)) : Math.round(raw)
    return Number(choices[clampNum(i, 0, choices.length - 1)])
  }
  return lane.unit === "normalized" ? spec.min + raw * (spec.max - spec.min) : raw
}

function automatedRange(type: string, parameter: string, base: number, automation: readonly AutomationLane[]): [number, number] {
  const spec = describe(type)?.params.find((p) => p.name === parameter)
  let lo = base, hi = base
  for (const lane of automation) {
    if (lane.parameter !== parameter) continue
    for (const pt of lane.points ?? []) {
      if (!Number.isFinite(pt.value)) continue
      const v = laneParamValue(spec, lane, pt.value)
      if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
    }
  }
  return [lo, hi]
}

/** Largest value a stock parameter can reach from its base value and automation. */
export function automatedMax(type: string, parameter: string, base: number, automation: readonly AutomationLane[] = []): number {
  return automatedRange(type, parameter, base, automation)[1]
}

/** Slowest tempo in the score (effective tempo segments), for tempo-synced tail sizes. */
export function slowestBpm(score: Pick<Score, "bpm" | "tempoMap">): number {
  return Math.min(...tempoSegments(score).map(p => p.bpm))
}

const feedbackEchoes = (feedback: number): number =>
  feedback > 0 ? Math.ceil(Math.log(0.001) / Math.log(feedback)) : 1

export const CONVOLVER_PART = 512
/** stock.eq linear-phase FIR: 2049 taps, exact centre tap M=1024 (item 105). Latency = M + PART. */
export const EQ_LINPHASE_M = 1024
export const EQ_LINPHASE_LATENCY = EQ_LINPHASE_M + CONVOLVER_PART
const eqPhaseMode = (v: unknown): string => typeof v === "string" ? v : "minimum"

function tailOf(d: Device, bpm: number, automation: readonly AutomationLane[], sr: number, irFrames?: number): number {
  const p = d.params
  const max = (parameter: string, base: number): number => automatedMax(d.type, parameter, base, automation)
  switch (d.type) {
    case "stock.reverb": {
      // Cover the longest FDN line (73.9 ms at room size 1), modulation
      // and the early taps even if the decay is set to just 50 ms.
      const longest = 74 * max("roomSize", num(p.roomSize, 1)) + max("modDepthMs", num(p.modDepthMs, .4)) + 12
      return clampNum(max("preDelayMs", num(p.preDelayMs, 20)), 0, 500) +
        Math.max(longest, clampNum(max("decayS", num(p.decayS, 1.5)), 0.05, 30) * 1000)
    }
    case "stock.convolver": {
      const preset = typeof p.preset === "string" ? p.preset : "studio_room"
      const base = { studio_room: 1800, warm_plate: 2400, concert_hall: 3800, tight_chamber: 700 }[preset] ?? 1800
      const trim = clampNum(max("decayTrimS", num(p.decayTrimS, 1)), 0.1, 4)
      const frames = irFrames === undefined ? Math.round(base * sr / 1000 * trim)
        : Math.min(irFrames, Math.max(16, Math.round(irFrames * trim)))
      // Latency compensation trims the device's PART delay, so only the pre-delay and IR tail
      // remain after the dry/wet output; adding PART here would pad the export with silence.
      return clampNum(max("preDelayMs", num(p.preDelayMs, 10)), 0, 500) +
        frames * 1000 / sr
    }
    case "stock.delay": {
      const baseMs = typeof p.time === "string" ? divisionMs(p.time, bpm) : num(p.time, 250)
      const timeMs = clampNum(max("time", baseMs), 0, 10000)
      const feedback = clampNum(max("feedback", num(p.feedback, 0.3)), 0, 0.95)
      return Math.max(1, Math.round(timeMs * sr / 1000)) * feedbackEchoes(feedback) * 1000 / sr
    }
    case "stock.chorus":
      return 2 + 2 * clampNum(max("depthMs", num(p.depthMs, 3)), 0, 20)
    case "stock.flanger": {
      const feedback = clampNum(max("feedback", num(p.feedback, 0.4)), 0, 0.95)
      const delay = clampNum(max("delayMs", num(p.delayMs, 5)), 0, 20)
      const depth = clampNum(max("depthMs", num(p.depthMs, 3)), 0, 10)
      return feedbackEchoes(feedback) * Math.max(1, Math.ceil((delay + depth) * sr / 1000)) * 1000 / sr
    }
    case "stock.phaser": {
      const feedback = clampNum(max("feedback", num(p.feedback, 0.4)), 0, 0.95)
      const depth = clampNum(max("depth", num(p.depth, 0.5)), 0, 1)
      const center = Math.max(20, automatedRange(d.type, "centerHz", num(p.centerHz, 800), automation)[0])
      const stages = clampNum(max("stages", typeof p.stages === "string" ? Number(p.stages) : num(p.stages, 4)), 1, 8)
      const fMin = Math.max(20, center * 2 ** (-depth))
      // Allpass group delay grows near both DC and Nyquist. Include the
      // pole decay as well as the recirculation of the feedback path.
      const fMax = Math.min(.49 * sr, max("centerHz", num(p.centerHz, 800)) * 2 ** ((stages - 1) / 4 + depth))
      const edge = Math.max(1, Math.min(fMin, sr / 2 - fMax))
      const groupFrames = Math.max(1, 1 / Math.tan(Math.PI * edge / sr))
      const pole = (groupFrames - 1) / (groupFrames + 1)
      return (feedbackEchoes(feedback) * (1 + stages * groupFrames) + stages * feedbackEchoes(pole)) * 1000 / sr
    }
    case "stock.tape": {
      // Reported latency covers the centre delay; the tail is the wow/flutter delay spread.
      const wow = clampNum(max("wowDepthMs", num(p.wowDepthMs, 0)), 0, 10)
      const flutter = clampNum(max("flutterDepthMs", num(p.flutterDepthMs, 0)), 0, 3)
      const tone = automatedRange(d.type, "toneHz", num(p.toneHz, 20000), automation)[0]
      return wow + flutter + (tone < 20000 ? 1000 * Math.log(1000) / (2 * Math.PI * tone) : 0)
    }
    case "stock.synth":
      return max("releaseS", num(p.releaseS, 0.3)) * 1000
    case "stock.drum":
      return 3 * Math.max(max("pitchDecayMs", num(p.pitchDecayMs, 40)),
        max("bodyDecayMs", num(p.bodyDecayMs, 80)), max("noiseDecayMs", num(p.noiseDecayMs, 80)))
    case "stock.sampler":
      return max("releaseMs", num(p.releaseMs, 200))
    case "stock.multisampler":
      return 1500 // longest built-in release; packs with longer tails are measured by the bounce window
    case "stock.eq":
      // Linear-phase FIR (2M+1 taps, centre M): M samples of legitimate ringing
      // remain after the latency-aligned centre tap; declare it so the bounce
      // window and TailVerifier post-tail window start after it (B10).
      return eqPhaseMode(p.phaseMode) === "linear" ? (EQ_LINPHASE_M * 1000) / sr : 0
    default:
      return 0
  }
}

// ---- graph (§2, §6) -------------------------------------------------------

export interface GraphDevice {
  id: string; type: string; params: Params
  asset?: string; source?: string; patch?: string; preset?: string; pack?: string; sfz?: string; tables?: Device["tables"]; plugin?: string; version?: string; state?: string; binaryDigest?: string
  latencyMs: number; tailMs: number
  key?: Device["key"]
  automation: NonNullable<Score["automation"]>
}
export interface GraphNode {
  id: string; kind: "track" | "bus" | "return" | "premaster" | "master"
  inserts: GraphDevice[]; output: string; gainDb: number; pan: number
  latencyMs: number // own insert latency, ms
  pathMs: number    // cumulative latency from source input to this output, ms
  alignmentMs: number // delay to apply so paths merging at this output align
  tailMs: number
  silent: boolean   // own clips silenced by mute or solo-out
  live: boolean     // node carries signal from an audible source
}
export interface GraphEdge {
  from: string; to: string; via: "output" | "send" | "sidechain"
  tap?: "postFader" | "postInsert"; gainDb?: number; device?: string; sendId?: string; active: boolean
  alignmentMs: number // delay applied along this edge so paths merging at `to` align
}
export interface CompiledGraph {
  nodes: GraphNode[]; edges: GraphEdge[]
  /** evaluation order, sources first; premaster before master, master last */
  order: string[]
}

export function compileGraph(score: Score, plugins?: PluginRuntimeOptions,
  irAssets?: ReadonlyMap<string, readonly Float32Array[]>): CompiledGraph {
  const tracks = new Map(score.tracks.map((t): [string, Track] => [t.id, t]))
  const devices = new Map((score.devices ?? []).map((d): [string, Device] => [d.id, d]))
  const chains = new Map<string, NonNullable<Score["chains"]>[number]>()
  for (const c of score.chains ?? []) {
    if (chains.has(c.owner)) throw Error(`duplicate chain owner: ${c.owner}`)
    chains.set(c.owner, c)
  }
  const busIds = new Set((score.buses ?? []).map((b) => b.id))
  const nodeIds = new Set([
    ...tracks.keys(), ...busIds, ...(score.returns ?? []).map((r) => r.id), "premaster", "master",
  ])
  const need = (id: string | undefined, what: string): void => {
    if (id === undefined || !nodeIds.has(id)) throw Error(`${what}: missing node ${id}`)
  }
  for (const t of score.tracks) if (t.output !== undefined) need(t.output, `track ${t.id} output`)
  for (const b of score.buses ?? []) {
    need(b.output, `bus ${b.id} output`)
    if (b.output !== "premaster" && !busIds.has(b.output))
      throw Error(`bus ${b.id} output must be premaster or a bus: ${b.output}`)
  }
  for (const r of score.returns ?? []) need(r.output, `return ${r.id} output`)
  for (const c of score.chains ?? []) {
    need(c.owner, `chain ${c.id} owner`)
    for (const id of c.order)
      if (!devices.has(id)) throw Error(`chain ${c.id}: missing device ${id}`)
  }
  for (const s of score.sends ?? []) {
    need(s.from, `send ${s.id} from`)
    need(s.to, `send ${s.id} to`)
    if (s.from === s.to) throw Error(`send ${s.id}: self-loop`)
  }
  const ownerOf = (deviceId: string): string | undefined => {
    for (const c of chains.values()) if (c.order.includes(deviceId)) return c.owner
    return undefined
  }
  const baked = new Set(score.tracks.flatMap(t => t.frozen?.chain?.order ?? []))
  for (const d of score.devices ?? []) {
    if (d.key && !ownerOf(d.id) && !baked.has(d.id)) throw Error(`keyed device ${d.id} is not in any chain`)
    if (d.key && !nodeIds.has(keyNodeId(d.key))) throw Error(`device ${d.id}: key node missing ${keyNodeId(d.key)}`)
  }
  const anySolo = score.tracks.some((t) => t.solo)

  const bpmForTail = slowestBpm(score)
  const insertsFor = (owner: string): GraphDevice[] =>
    (chains.get(owner)?.order ?? []).map((id): GraphDevice => {
      const d = devices.get(id)!
      const automation = (score.automation ?? []).filter((l) => l.device === id)
      return {
        id, type: d.type, params: d.params,
        ...(d.asset !== undefined ? { asset: d.asset } : {}),
        ...(d.source !== undefined ? { source: d.source } : {}),
        ...(d.patch !== undefined ? { patch: d.patch } : {}),
        ...(d.preset !== undefined ? { preset: d.preset } : {}),
        ...(d.pack !== undefined ? { pack: d.pack } : {}),
        ...(d.sfz !== undefined ? { sfz: d.sfz } : {}),
        ...(d.tables !== undefined ? { tables: d.tables } : {}),
        ...(d.plugin !== undefined ? { plugin: d.plugin } : {}),
        ...(d.binaryDigest !== undefined ? { binaryDigest: d.binaryDigest } : {}),
        ...(d.version !== undefined ? { version: d.version } : {}),
        ...(d.state !== undefined ? { state: d.state } : {}),
        latencyMs: latencyOf(d, plugins, automation), tailMs: tailOf(d, bpmForTail, automation, plugins?.sampleRate ?? 48000, irAssets?.get(id)?.[0]?.length),
        key: d.key,
        automation,
      }
    })

  const nodes: GraphNode[] = []
  const add = (id: string, kind: GraphNode["kind"], output: string, gainDb: number, pan: number, silent: boolean): void => {
    const inserts = insertsFor(id)
    nodes.push({
      id, kind, inserts, output, gainDb, pan,
      latencyMs: inserts.reduce((s, d) => s + d.latencyMs, 0),
      pathMs: 0, alignmentMs: 0,
      tailMs: inserts.reduce((m, d) => m + d.tailMs, 0),
      silent, live: false,
    })
  }
  for (const t of score.tracks)
    add(t.id, "track", t.output ?? "premaster", t.gainDb ?? 0, t.pan ?? 0,
      !!(t.mute || (anySolo && !t.solo)))
  for (const b of score.buses ?? [])
    add(b.id, "bus", b.output, b.gainDb ?? 0, b.pan ?? 0, false)
  for (const r of score.returns ?? [])
    add(r.id, "return", r.output, r.gainDb ?? 0, r.pan ?? 0, false)
  add("premaster", "premaster", "master", 0, 0, false)
  add("master", "master", "export", 0, 0, false)
  const byId = new Map(nodes.map((n): [string, GraphNode] => [n.id, n]))

  const edges: GraphEdge[] = []
  for (const n of nodes)
    if (nodeIds.has(n.output)) edges.push({ from: n.id, to: n.output, via: "output", alignmentMs: 0, active: false })
  for (const s of score.sends ?? [])
    edges.push({ from: s.from, to: s.to, via: "send", tap: s.tap, gainDb: s.gainDb, sendId: s.id, alignmentMs: 0, active: false })
  for (const d of score.devices ?? []) {
    if (!d.key) continue
    const to = ownerOf(d.id)
    if (to) edges.push({ from: keyNodeId(d.key), to, via: "sidechain", tap: d.key.tap, device: d.id, alignmentMs: 0, active: false })
  }

  // Topological order with cycle rejection; sidechains are dependencies too.
  const out = new Map<string, GraphEdge[]>()
  const ins = new Map<string, GraphEdge[]>()
  for (const e of edges) {
    const a = out.get(e.from); if (a) a.push(e); else out.set(e.from, [e])
    const b = ins.get(e.to); if (b) b.push(e); else ins.set(e.to, [e])
  }
  const state = new Map<string, number>()
  const path: string[] = []
  const order: string[] = []
  const visit = (id: string): void => {
    const s = state.get(id) ?? 0
    if (s === 1) throw Error(`routing cycle: ${[...path.slice(path.indexOf(id)), id].join(" → ")}`)
    if (s === 2) return
    state.set(id, 1)
    path.push(id)
    for (const e of out.get(id) ?? []) visit(e.to)
    path.pop()
    state.set(id, 2)
    order.push(id)
  }
  for (const n of nodes) visit(n.id)
  order.reverse() // dependencies first

  // Liveness. A track's own clips are audible only when not mute and not
  // soloed-out; sends and bus outputs carry any live source. Mute kills a
  // track's output and both send taps. Solo preserves the buses, returns and
  // sidechain keys an audible track needs, so they stay live for audition.
  for (const id of order) {
    const n = byId.get(id)!
    if (n.kind === "premaster" || n.kind === "master") {
      n.live = true
      for (const e of ins.get(id) ?? []) {
        if (e.via !== "sidechain" && byId.get(e.from)!.live) e.active = true
      }
      continue
    }
    const t = n.kind === "track" ? tracks.get(n.id)! : undefined
    const passes = !t?.mute
    let live = !!t && !n.silent && (t.clips.length > 0 || hasAudio(t))
    for (const e of ins.get(id) ?? []) {
      if (e.via === "sidechain") continue
      const m = byId.get(e.from)!
      if (!m.live || !passes) continue
      live = true
      e.active = true
    }
    n.live = live
  }
  // Sidechain feeds a detector, never a second audible copy: the key stays
  // routed while its owner is live, even if the key track is soloed out.
  // Signal, not audibility: an empty key carries nothing to detect. Bus and
  // return keys act on `live`; a muted track key is dead even if a parented
  // bus still carries other tracks.
  for (const e of edges) {
    if (e.via !== "sidechain") continue
    const kt = tracks.get(e.from)
    e.active = kt !== undefined
      ? !kt.mute && (kt.clips.length > 0 || hasAudio(kt)) && byId.get(e.to)!.live
      : byId.get(e.from)!.live && byId.get(e.to)!.live
  }

  // Keys meet the main signal at their consuming insert, not the strip input.
  const beforeInsert = new Map<string, number>()
  for (const n of nodes) {
    let delay = 0
    for (const d of n.inserts) {
      beforeInsert.set(d.id, delay)
      delay += d.latencyMs
    }
  }
  for (const id of order) {
    const n = byId.get(id)!
    let up = 0
    for (const e of ins.get(id) ?? []) {
      if (e.via === "sidechain" && !e.active) continue
      const lead = e.device ? beforeInsert.get(e.device)! : 0
      up = Math.max(up, byId.get(e.from)!.pathMs - lead)
    }
    for (const e of ins.get(id) ?? []) {
      const lead = e.device ? beforeInsert.get(e.device)! : 0
      e.alignmentMs = Math.max(0, up + lead - byId.get(e.from)!.pathMs)
    }
    n.pathMs = up + n.latencyMs
  }
  const groups = new Map<string, GraphNode[]>()
  for (const n of nodes) {
    const g = groups.get(n.output)
    if (g) g.push(n)
    else groups.set(n.output, [n])
  }
  for (const g of groups.values()) {
    const slowest = Math.max(...g.map((n) => n.pathMs))
    for (const n of g) n.alignmentMs = slowest - n.pathMs
  }

  return { nodes, edges, order }
}

/** Partition graph nodes into dependency levels (longest path over every
 *  edge, sidechains included). Level 0 = sources with no incoming edge at
 *  all, so their renders cannot depend on any other node's output; nodes
 *  within one level keep `graph.order`. Used by the parallel renderer to
 *  find independently renderable tracks. */
export function graphLevels(graph: CompiledGraph): string[][] {
  const ins = new Map<string, GraphEdge[]>()
  for (const e of graph.edges) {
    const a = ins.get(e.to)
    if (a) a.push(e)
    else ins.set(e.to, [e])
  }
  const level = new Map<string, number>()
  const levels: string[][] = []
  for (const id of graph.order) {
    let l = 0
    for (const e of ins.get(id) ?? []) l = Math.max(l, (level.get(e.from) ?? 0) + 1)
    level.set(id, l)
    const bucket = levels[l] ??= []
    bucket.push(id)
  }
  return levels
}

// ---- validation ------------------------------------------------------------

const pluginMetaCache = new Map<string, PluginParamInfo[]>()
function pluginMetaSet(key: string, v: PluginParamInfo[]): void {
  pluginMetaCache.delete(key); pluginMetaCache.set(key, v)
  if (pluginMetaCache.size > 256) pluginMetaCache.delete(pluginMetaCache.keys().next().value!)
}

/** Scanned/live plugin parameter metadata, or undefined + explicit warning when unresolved. */
function pluginMetadata(
  d: Device,
  plugins: PluginRuntimeOptions | undefined,
  warnings: string[],
  label: string,
  frozenIds: Set<string>,
): PluginParamInfo[] | undefined {
  const entry = plugins?.inventory?.plugins.find((p) => p.id === d.plugin)
  if (frozenIds.has(d.id)) {
    if (!entry || entry.status !== "ok")
      warnings.push(`${label}: plugin ${d.plugin} unresolved; frozen dependency parameter constraints not verified`)
    else
      warnings.push(`${label}: plugin ${d.plugin} is a frozen dependency; live parameter constraints skipped`)
    return undefined
  }
  if (!entry || entry.status !== "ok") {
    warnings.push(`${label}: plugin ${d.plugin} unresolved; parameter constraints not verified`)
    return undefined
  }
  if ((entry.format !== "clap" && entry.format !== "vst3") || !entry.path) {
    warnings.push(`${label}: plugin ${d.plugin} has no live metadata; parameter constraints not verified`)
    return undefined
  }
  const opts = { ...plugins, deviceId: d.id, pinnedDigest: d.binaryDigest }
  const verified = resolveVerified(entry, opts)
  const key = `${plugins?.hostPath ?? ""}|${plugins?.sampleRate ?? ""}|${entry.id}|${verified.binaryDigest}|${verified.path}`
  let meta = pluginMetaCache.get(key)
  if (meta !== undefined) { pluginMetaCache.delete(key); pluginMetaCache.set(key, meta) }
  if (meta === undefined) {
    meta = describePluginAll(verified.entry, opts).params
    pluginMetaSet(key, meta)
  }
  return meta
}

export function validateMixReport(
  score: Score,
  plugins?: PluginRuntimeOptions,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const dup = (ids: string[], what: string): void => {
    const seen = new Set<string>()
    for (const id of ids) {
      if (seen.has(id)) errors.push(`duplicate ${what} id: ${id}`)
      seen.add(id)
    }
  }
  dup(score.tracks.map((t) => t.id), "track")
  dup((score.buses ?? []).map((b) => b.id), "bus")
  dup((score.returns ?? []).map((r) => r.id), "return")
  dup((score.devices ?? []).map((d) => d.id), "device")
  dup((score.sends ?? []).map((s) => s.id), "send")
  dup((score.chains ?? []).map((c) => c.id), "chain")
  dup((score.automation ?? []).map((a) => a.id), "automation")

  // Node namespace: tracks and returns share ids, and "premaster"/"master"
  // are reserved. Cross-collection collisions and reserved reuse are errors.
  const nodeKind = new Map<string, string>()
  const claimNode = (id: string, what: string): void => {
    if (id === "premaster" || id === "master") errors.push(`${what} ${id} is reserved`)
    else if (nodeKind.has(id)) errors.push(`duplicate node id: ${id} (${nodeKind.get(id)} and ${what})`)
    else nodeKind.set(id, what)
  }
  for (const t of score.tracks) claimNode(t.id, "track")
  for (const b of score.buses ?? []) claimNode(b.id, "bus")
  for (const r of score.returns ?? []) claimNode(r.id, "return")
  const nodeIds = new Set([...nodeKind.keys(), "premaster", "master"])
  const checkNode = (id: string | undefined, what: string): void => {
    if (id === undefined || !nodeIds.has(id)) errors.push(`${what}: missing node ${id}`)
  }
  if (!Number.isFinite(score.bpm) || score.bpm <= 0)
    errors.push(`score bpm ${String(score.bpm)} must be a positive number`)
  for (const t of score.tracks) {
    if (t.output !== undefined) checkNode(t.output, `track ${t.id} output`)
    if (t.gainDb !== undefined && !Number.isFinite(t.gainDb)) errors.push(`track ${t.id}: gainDb ${String(t.gainDb)}`)
    if (t.pan !== undefined && (!Number.isFinite(t.pan) || !(t.pan >= -1 && t.pan <= 1))) errors.push(`track ${t.id}: pan ${String(t.pan)} out of -1..1`)
    if ([t.mute, t.solo].some(v => v !== undefined && typeof v !== "boolean")) errors.push(`track ${t.id}: mute/solo must be boolean`)
  }
  for (const b of score.buses ?? []) {
    if (b.name !== undefined && (typeof b.name !== "string" || !b.name.trim())) errors.push(`bus ${b.id}: name must be a non-empty string`)
    checkNode(b.output, `bus ${b.id} output`)
    if (b.output !== "premaster" && !nodeKind.has(b.output)) errors.push(`bus ${b.id}: output must be premaster or a bus, got ${String(b.output)}`)
    else if (b.output !== "premaster" && nodeKind.get(b.output) !== "bus") errors.push(`bus ${b.id}: output must be premaster or a bus, got ${String(b.output)}`)
    if (b.gainDb !== undefined && !Number.isFinite(b.gainDb)) errors.push(`bus ${b.id}: gainDb ${String(b.gainDb)}`)
    if (b.pan !== undefined && (!Number.isFinite(b.pan) || !(b.pan >= -1 && b.pan <= 1))) errors.push(`bus ${b.id}: pan ${String(b.pan)} out of -1..1`)
  }
  for (const r of score.returns ?? []) {
    checkNode(r.output, `return ${r.id} output`)
    if (r.gainDb !== undefined && !Number.isFinite(r.gainDb)) errors.push(`return ${r.id}: gainDb ${String(r.gainDb)}`)
    if (r.pan !== undefined && (!Number.isFinite(r.pan) || !(r.pan >= -1 && r.pan <= 1))) errors.push(`return ${r.id}: pan ${String(r.pan)} out of -1..1`)
  }

  const devices = new Map((score.devices ?? []).map((d): [string, Device] => [d.id, d]))
  const liveIds = new Set<string>()
  for (const c of score.chains ?? []) for (const id of c.order) liveIds.add(id)
  const frozenIds = new Set<string>()
  for (const t of score.tracks) for (const id of t.frozen?.chain?.order ?? []) if (!liveIds.has(id)) frozenIds.add(id)
  const chainOf = new Map<string, number>()
  for (const c of score.chains ?? []) {
    checkNode(c.owner, `chain ${c.id} owner`)
    if ((score.chains ?? []).filter((x) => x.owner === c.owner).length > 1)
      errors.push(`chain ${c.id}: owner ${c.owner} has multiple chains`)
    const seen = new Set<string>()
    for (const id of c.order) {
      const device = devices.get(id)
      if (device && deviceKind(device, plugins) === "instrument" && (seen.size || !score.tracks.some(t => t.id === c.owner)))
        errors.push(`chain ${c.id}: an instrument must be the first insert on a track`)
      if (!devices.has(id)) errors.push(`chain ${c.id}: missing device ${id}`)
      if (seen.has(id)) errors.push(`chain ${c.id}: duplicate device ${id}`)
      seen.add(id)
      chainOf.set(id, (chainOf.get(id) ?? 0) + 1)
    }
  }
  for (const [id, n] of chainOf) if (n > 1) errors.push(`device ${id} is in ${n} chains`)
  for (const s of score.sends ?? []) {
    checkNode(s.from, `send ${s.id} from`)
    checkNode(s.to, `send ${s.id} to`)
    if (s.from === s.to) errors.push(`send ${s.id}: self-loop`)
    if (s.tap !== "postFader" && s.tap !== "postInsert") errors.push(`send ${s.id}: bad tap ${String(s.tap)}`)
    if (!Number.isFinite(s.gainDb)) errors.push(`send ${s.id}: gainDb ${String(s.gainDb)}`)
  }

  const checkKey = (d: Device, allowKey: boolean): void => {
    if (!d.key) return
    if (!allowKey) errors.push(`device ${d.id}: unsupported sidechain`)
    const k: DeviceKey = d.key as DeviceKey
    const fields = ["track", "bus", "return"].filter(f => f in k)
    if (fields.length !== 1) errors.push(`device ${d.id}: key must tap exactly one of track, bus or return`)
    else {
      const field = fields[0] as "track" | "bus" | "return"
      const rows = field === "track" ? score.tracks : field === "bus" ? (score.buses ?? []) : (score.returns ?? [])
      if (!rows.some(r => r.id === (k as Record<string, string>)[field])) errors.push(`device ${d.id}: key ${field} missing ${(k as Record<string, string>)[field]}`)
    }
    if (k.tap !== "postInsert" && k.tap !== "postFader")
      errors.push(`device ${d.id}: bad key tap ${String(k.tap)}`)
  }
  for (const d of score.devices ?? []) {
    if (d.type === "dsl") {
      let src: string | undefined
      try { src = resolveDeviceSource(d.source, d.patch) } catch (e) {
        errors.push(`device ${d.id}: ${e instanceof Error ? e.message : String(e)}`)
        continue
      }
      if (typeof src !== "string" || !src.trim()) {
        errors.push(`device ${d.id}: dsl requires source (non-empty PsychoScript DSP) or patch (built-in patch name, e.g. "rhodes_tine")`)
        continue
      }
      const compiled = compileDsl(normalizeNewlines(src))
      if (!compiled.ok) {
        const e = compiled.error
        errors.push(`device ${d.id}: dsl compile error at ${e.line}:${e.col}: ${e.message}${e.hint ? ` (hint: ${e.hint})` : ""}`)
        continue
      }
      const desc = compiled.compiled.description
      const declared = compiled.compiled.layout.tables
      for (const [name, b] of Object.entries(d.tables ?? {})) {
        const ref = typeof b === "string" ? b : Array.isArray(b) ? undefined : b.ref
        if (!declared.some((t) => t.name === name)) errors.push(`device ${d.id}: unknown table ${name}`)
        else if (ref !== undefined && !parseTableRef(ref)) errors.push(`device ${d.id}: table ${name} ref ${JSON.stringify(ref)} must be builtin:<name>, asset:<sha256> or a sha256`)
      }
      for (const t of declared)
        if (t.kind === "slot" && !Object.hasOwn(d.tables ?? {}, t.name)) errors.push(`device ${d.id}: table ${t.name} is not bound; set device tables: { ${t.name}: "<sha256>" | "builtin:<name>" }`)
      for (const [name, value] of Object.entries(d.params ?? {})) {
        const p = desc.params.find((x) => x.name === name)
        if (!p) { errors.push(`device ${d.id}: unknown param ${name}`); continue }
        if (typeof value !== "number" || !Number.isFinite(value) || value < p.min || value > p.max)
          errors.push(`device ${d.id}: ${name} ${String(value)} out of ${p.min}..${p.max}`)
      }
      checkKey(d, desc.kind === "effect")
      continue
    }
    if (d.type === "plugin") {
      errors.push(...validatePluginDevice(d))
      const known = plugins?.inventory?.plugins.find((p) => p.id === d.plugin)
      checkKey(d, !known || known.ports?.audioInBuses?.hasSidechain === true) // unresolved plugins are reported elsewhere
      const meta = pluginMetadata(d, plugins, warnings, `device ${d.id}`, frozenIds)
      if (meta) {
        for (const [name, value] of Object.entries(d.params ?? {})) {
          const p = meta.find((x) => x.id === name)
          if (!p) { errors.push(`device ${d.id}: unknown param ${name} on ${d.plugin}`); continue }
          if (p.readonly) { errors.push(`device ${d.id}: param ${name} is readonly`); continue }
          if (typeof value !== "number" || !Number.isFinite(value)) continue
          if (value < p.min || value > p.max)
            errors.push(`device ${d.id}: ${name} ${String(value)} out of ${p.min}..${p.max}`)
          else if (p.stepped && !Number.isInteger(value))
            errors.push(`device ${d.id}: ${name} ${String(value)} must be an integer step`)
        }
      }
      continue
    }
    const spec = describe(d.type)
    if (!spec) {
      errors.push(`device ${d.id}: unknown type ${d.type}`)
      continue
    }
    for (const [name, value] of Object.entries(d.params ?? {})) {
      const p = spec.params.find((x) => x.name === name)
      if (!p) {
        errors.push(`device ${d.id}: unknown param ${name}`)
        continue
      }
      const msg = paramError(p, value, score.bpm)
      if (msg) errors.push(`device ${d.id}: ${msg}`)
    }
    checkKey(d, spec.sidechain)
    if (d.type === "stock.multisampler") {
      const given = [d.preset, d.pack, d.sfz, d.asset].filter((x) => x !== undefined)
      if (given.length !== 1) errors.push(`device ${d.id}: stock.multisampler needs exactly one of preset, pack, sfz or asset`)
      else if (d.sfz !== undefined) {
        try { parseSfz(d.sfz) } catch (e) { errors.push(`device ${d.id}: ${e instanceof Error ? e.message : String(e)}`) }
      } else if (d.preset !== undefined && !Object.hasOwn(BUILTIN_PRESETS, d.preset))
        errors.push(`device ${d.id}: unknown preset ${JSON.stringify(d.preset)}; built-ins: ${Object.keys(BUILTIN_PRESETS).join(", ")}`)
      else if (d.pack !== undefined && !(score.packages ?? []).some((k) => k.id === d.pack))
        errors.push(`device ${d.id}: pack ${JSON.stringify(d.pack)} is not in score.packages (install it, then lock it)`)
    }
  }
  const CURVES = ["step", "linear", "exp", "log", "scurve", "hold"]
  const checkPoints = (id: string, l: NonNullable<Score["automation"]>[number], lo: number, hi: number): void => {
    let last = -1
    for (const pt of l.points ?? []) {
      if (!Number.isFinite(pt.tick) || !Number.isFinite(pt.value))
        errors.push(`automation ${id}: non-finite point at ${String(pt.tick)}`)
      else if (!Number.isInteger(pt.tick) || pt.tick <= last || pt.tick > 0x0fffffff)
        errors.push(`automation ${id}: points not ascending at tick ${pt.tick}`)
      last = pt.tick
      if (Number.isFinite(pt.value) && (pt.value < lo || pt.value > hi))
        errors.push(`automation ${id}: value ${pt.value} out of ${lo}..${hi}`)
    }
  }
  for (const l of score.automation ?? []) {
    const curve = l.curve as string
    if (!CURVES.includes(curve)) errors.push(`automation ${l.id}: bad curve`)
    if (l.target !== undefined) {
      if (l.device !== undefined || l.parameter !== undefined)
        errors.push(`automation ${l.id}: use either device or target, not both`)
      const t = l.target
      if (t === null || typeof t !== "object") {
        errors.push(`automation ${l.id}: bad target`)
        continue
      }
      const rows: { id: string }[] | undefined =
        t.kind === "track" ? score.tracks : t.kind === "bus" ? (score.buses ?? [])
          : t.kind === "return" ? (score.returns ?? []) : t.kind === "send" ? (score.sends ?? []) : undefined
      if (rows === undefined) {
        errors.push(`automation ${l.id}: bad target kind ${String(t.kind)}`)
        continue
      }
      if (!rows.some((r) => r.id === t.id)) {
        errors.push(`automation ${l.id}: target ${t.kind} missing ${String(t.id)}`)
        continue
      }
      if (isTrackControl(t.parameter)) {
        if (t.kind !== "track") { errors.push(`automation ${l.id}: ${t.parameter} lanes target tracks`); continue }
        const c = CONTROL_SPEC[t.parameter]
        if (l.unit !== "normalized" && l.unit !== c.unit)
          errors.push(`automation ${l.id}: unit ${l.unit} != ${c.unit}`)
        checkPoints(l.id, l, l.unit === "normalized" ? 0 : c.min, l.unit === "normalized" ? 1 : c.max)
        continue
      }
      if (t.parameter !== "gainDb" && t.parameter !== "pan") {
        errors.push(`automation ${l.id}: unknown target parameter ${String(t.parameter)}`)
        continue
      }
      if (t.kind === "send" && t.parameter === "pan") {
        errors.push(`automation ${l.id}: send cannot automate pan`)
        continue
      }
      const unit = t.parameter === "gainDb" ? "dB" : "pan"
      if (l.unit !== "normalized" && l.unit !== unit)
        errors.push(`automation ${l.id}: unit ${l.unit} != ${unit}`)
      const lo = l.unit === "normalized" ? 0 : t.parameter === "gainDb" ? -96 : -1
      const hi = l.unit === "normalized" ? 1 : t.parameter === "gainDb" ? 24 : 1
      checkPoints(l.id, l, lo, hi)
      continue
    }
    if (l.device === undefined) {
      errors.push(`automation ${l.id}: missing device or target`)
      continue
    }
    const d = devices.get(l.device)
    if (!d) {
      errors.push(`automation ${l.id}: device missing ${l.device}`)
      continue
    }
    if (l.parameter === undefined) {
      errors.push(`automation ${l.id}: missing parameter`)
      continue
    }
    let p: ParamSpec | undefined
    let stepOnly = false
    let lo = 0
    let hi = 1
    if (d.type === "dsl") {
      const specs = dslParamSpecs(dslSourceOf(d) ?? "")
      if (specs === undefined) continue // compile error already reported
      p = specs.find((x) => x.name === l.parameter)
      if (!p) { errors.push(`automation ${l.id}: unknown parameter ${l.parameter} on ${d.type}`); continue }
      if (l.unit !== "normalized" && l.unit !== p.unit)
        errors.push(`automation ${l.id}: unit ${l.unit} != ${p.unit}`)
      if (l.unit !== "normalized") { lo = p.min; hi = p.max }
    } else if (d.type === "plugin") {
      if (!l.parameter.trim()) { errors.push(`automation ${l.id}: unknown parameter on plugin`); continue }
      if (l.unit !== "normalized" && l.unit !== "native")
        errors.push(`automation ${l.id}: unit must be "normalized" or "native", got ${JSON.stringify(l.unit)}`)
      const meta = pluginMetadata(d, plugins, warnings, `automation ${l.id}`, frozenIds)
      if (meta) {
        const spec = meta.find((x) => x.id === l.parameter)
        if (!spec) { errors.push(`automation ${l.id}: unknown parameter ${l.parameter} on ${d.plugin}`); continue }
        if (spec.readonly)
          errors.push(`automation ${l.id}: parameter ${l.parameter} is readonly`)
        if (!spec.automatable)
          errors.push(`automation ${l.id}: parameter ${l.parameter} is not automatable`)
        if (spec.stepped) {
          stepOnly = true
          if (l.unit === "native") for (const pt of l.points ?? [])
            if (Number.isFinite(pt.value) && !Number.isInteger(pt.value))
              errors.push(`automation ${l.id}: ${l.parameter} ${String(pt.value)} must be an integer step`)
        }
        if (l.unit === "native") { lo = spec.min; hi = spec.max }
      } else if (l.unit === "native") { lo = -Infinity; hi = Infinity }
    } else {
      p = describe(d.type)?.params.find((x) => x.name === l.parameter)
      if (!p) { errors.push(`automation ${l.id}: unknown parameter ${l.parameter} on ${d.type}`); continue }
      if (l.unit !== "normalized" && l.unit !== p.unit)
        errors.push(`automation ${l.id}: unit ${l.unit} != ${p.unit}`)
      if (p.auto === false) errors.push(`automation ${l.id}: parameter ${l.parameter} is not automatable (latency-changing)`)
      stepOnly = p.auto === "step"
      if (l.unit !== "normalized") { lo = p.min; hi = p.max }
    }
    if (stepOnly && curve !== "step") errors.push(`automation ${l.id}: requires step curve`)
    checkPoints(l.id, l, lo, hi)
  }
  try { compileGraph(score) } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e))
  }
  return { errors, warnings }
}

export function validateMix(score: Score, plugins?: PluginRuntimeOptions, warnings?: string[]): string[] {
  const report = validateMixReport(score, plugins)
  if (warnings) warnings.push(...report.warnings)
  return report.errors
}
