import { capabilities } from "./capabilities.ts"
import { pluginReadiness } from "./plugins/readiness.ts"
import { BUILTIN_PRESETS } from "./sfz.ts"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, join, resolve } from "node:path"
import { analyzeEachTap, analyzeTapMetrics, assertMultiPassDeterministic, bounce, bounceDetailed, bouncePlan, bouncePremaster, bounceToWav, masterCacheUnsupported, masterFinish, type BounceOptions, type NonFiniteFinding } from "./bounce.ts"
import { StemCache } from "./cache.ts"
import { BlockCache } from "./block-cache.ts"
import { resolveKernelMode } from "./dsp/kernels.ts"
import { diagnoseAudio, denoiseAudio } from "./restoration.ts"
import { encodeVerified } from "./codec.ts"
import { readScore, script } from "./compose.ts"
import { compileDsl, describeDsl, normalizeNewlines, MAX_SAMPLE_OPS } from "./dsp/compiler.ts"
import { modeling } from "./dsp/modeling.ts"
import { resolveDeviceSource } from "./dsp/device.ts"
import { contribution, integrity, preview, probe, type Probe } from "./lab.ts"
import { MUSIC_HELP } from "./music.ts"
import { prepare } from "./live.ts"
import { NativeTransport } from "./transport.ts"
import { generateAsset } from "./dsp/generate.ts"
import { getPatch, listPatches } from "./dsp/patches.ts"
import { detectTools } from "./engine.ts"
import { Jobs, invalidate } from "./jobs.ts"
import { convolverInputs, importAsset, instrumentInputs, library, liveChainDevices, renderInputs as resolveRenderInputs, samplerInputs, type RenderInputs } from "./library.ts"
import { AudioPreview, ImagePreview, type McpTool } from "./mcp.ts"
import * as listening from "./listening.ts"
import { encodeMidi } from "./midi.ts"
import { compileGraph, describe, deviceKind, paramError, resolveParams, validateMixReport, STOCK_TYPES } from "./mixer.ts"
import { Packages, type Registry } from "./packages.ts"
import { buildPlugins, hasPluginCompiler, hostPathFor, PLUGIN_SOURCE_DIR } from "./plugins/build.ts"
import { createPluginDevice } from "./plugins/client.ts"
import { describePlugin, describePluginAll, describePresets, loadPluginPreset } from "./plugins/describe.ts"
import { applyPreset, listPresets, savePreset } from "./plugins/presets.ts"
import { inventoryForHome, loadInventorySafe, readStateObjectSync, resolveVerified, type PluginRuntimeOptions } from "./plugins/resolve.ts"
import { listPlugins, scanPlugins as scanHostPlugins, type Inventory } from "./plugins/scan.ts"
import { captureState, storeStateObject } from "./plugins/state.ts"
import * as perception from "./perception.ts"
import { dynamicsReport, withoutWindows } from "./dynamics.ts"
import { defaultMaskingTracks, MASKING_MAX_TRACKS } from "./capacity.ts"
import { canonical, FIELD, patchPins, pinScore, withTimeline, type EditInput, type Project, type UnsetKey } from "./project.ts"
import { Sessions, exportDawproject, exportProject } from "./session.ts"
import { stemOf, writeZip, type Stem } from "./dawproject.ts"
import { filmManifest } from "./film.ts"
import { expandScore, isQuietSection, isTrackControl, MAX_TRACKS, meterAtTick, normalizeSectionBars, PPQ, SECTION_ROLE_PATTERN, SECTION_ROLES, scoreBarStartAtOrAfter, scoreBarStartFrames, scoreFrameToTick, scoreTickToFrame, sectionBarsOf, timingKey } from "./score.ts"
import { decodeWav, encodeWav } from "./wav.ts"
import { renderSheet } from "./visual.ts"
import { Progress, stages, productionLoop } from "./workflow.ts"
import { guide } from "./guide.ts"
import { findings, rankFindings } from "./findings.ts"
import { compareReference } from "./reference.ts"
import { analyzeVocal } from "./vocal.ts"
import { harmonicProfile } from "./spectral.ts"
import { hearing } from "./hearing.ts"
import { vocalSpace } from "./space.ts"
import { critiqueScore, critiqueSectionRoles } from "./critique.ts"
import { MONO_TONE_METHOD } from "./mono-tones.ts"
import { masteringEvidence } from "./mastering.ts"
import { closest, recoverable } from "./errors.ts"
import { disclose, INTENT_ALIASES, INTENT_HELP, INTENTS, parseSectionIntents, rulesFor } from "./rules.ts"
import { paletteReport, timbreFingerprint, type TimbreFingerprint } from "./timbre.ts"
import { audioKey, renderAudioTrack, type AudioPcm } from "./audioclip.ts"
import type { AudioClip, Device, FrozenTrack, Score } from "./types.ts"

type Args = Record<string, unknown>
type Schema = Record<string, string>
const session = { session: "string" }
const revision = { ...session, "revision?": "string" }
const range = { ...revision, "tap?": "string", "fromFrame?": "integer", "untilFrame?": "integer" }
const input = { ...session, audio: "string" }
const bars = { ...revision, fromBar: "integer", untilBar: "integer" }
const audioBars = { ...bars, audio: "string", "audioStartBar?": "integer" }
const playback = Object.keys(listening.profiles).join("|")
const change = { ...session, base: "string", requestId: "string" }
const INTENT_NAMES = [...INTENTS, ...Object.keys(INTENT_ALIASES)].join("|")

function tool(description: string, fields: Schema = {}): McpTool {
  const properties = Object.fromEntries(Object.entries(fields).map(([k, type]) =>
    [k.replace(/\?$/, ""), type === "integers" ? { type: "array", items: { type: "integer", minimum: 1 } }
      : k === "sectionBars?" ? sectionBarsSchema
      : type === "array" ? { type, items: { type: "object" } }
      : type === "strings" ? { type: "array", items: { type: "string" } } : { type }]))
  const required = Object.keys(fields).filter(k => !k.endsWith("?"))
  return { description, inputSchema: { type: "object", properties, required, additionalProperties: false } }
}

// ---- JSON Schema for the score and script return value ---------------------
// Derived from score.ts / mixer.ts / project.ts validation. additionalProperties
// is false everywhere: unknown fields are rejected (the validator workstream
// enforces this; schema documents it now).

const MAX_TICK = 0x0fffffff
const sectionBarsSchema = {
  type: "array", minItems: 1, maxItems: 1024,
  description: "Ordered section starts including bar 1; entries can be integers or {bar, role}.",
  items: { anyOf: [
    { type: "integer", minimum: 1 },
    { type: "object", required: ["bar"], additionalProperties: false,
      properties: { bar: { type: "integer", minimum: 1 }, role: { type: "string", pattern: SECTION_ROLE_PATTERN, description: `Free-form role name; known roles with defaults: ${SECTION_ROLES.join(", ")}` } } },
  ] },
}

/** Length of the one-note frozen pattern: the smallest tick count whose tempoMap-aware frame position
 *  covers every captured frame, so ramps/steps in tempo never truncate the baked audio (a constant-bpm
 *  formula under-counts after any speed-up). Values past MAX_TICK are returned for the caller to reject. */
export function frozenPatternTicks(frames: number, score: Pick<Score, "bpm" | "tempoMap">, sr: number): number {
  let ticks = Math.max(1, scoreFrameToTick(frames, score, sr))
  while (ticks <= MAX_TICK && scoreTickToFrame(ticks, score, sr) < frames) ticks++
  while (ticks > 1 && ticks <= MAX_TICK && scoreTickToFrame(ticks - 1, score, sr) >= frames) ticks--
  return ticks
}
const idString = { type: "string", minLength: 1, description: "non-empty unique id" }
const nodeId = { type: "string", description: "track, bus or return id, or \"premaster\" or \"master\"" }
const curveSchema = (key: string, lo: number, hi: number) => ({
  type: "array", maxItems: 256, description: "points relative to the note start, offsetTick increasing in 0..duration",
  items: {
    type: "object", additionalProperties: false, required: ["offsetTick", key],
    properties: { offsetTick: { type: "integer", minimum: 0 }, [key]: { type: "number", minimum: lo, maximum: hi } },
  },
})
const noteRamp = (description: string, minimum: number, maximum: number) => ({
  type: "object", description, required: ["from", "to", "ticks"], additionalProperties: false,
  properties: {
    from: { type: "number", minimum, maximum }, to: { type: "number", minimum, maximum },
    at: { type: "integer", minimum: 0, maximum: MAX_TICK, description: "Ticks after note onset; default zero" },
    ticks: { type: "integer", minimum: 1, maximum: MAX_TICK, description: "Ramp length in ticks; endpoints hold" },
  },
})
const noteSchema = {
  type: "object", additionalProperties: false, required: ["id", "at", "duration", "pitch", "velocity"],
  properties: {
    id: idString,
    at: { type: "integer", minimum: 0, description: "pattern-relative tick; 0..pattern.length-1" },
    duration: { type: "integer", minimum: 1, description: "ticks; 1..pattern.length-at" },
    pitch: { type: "integer", minimum: 0, maximum: 127, description: "MIDI note, C4 = 60" },
    velocity: { type: "integer", minimum: 1, maximum: 127 },
    articulation: { type: "string", minLength: 1, maxLength: 64, description: "instrument articulation / SFZ keyswitch name" },
    legato: { type: "boolean", description: "glide into this note without a hard re-attack" },
    detuneCents: { type: "number", minimum: -1200, maximum: 1200, description: "micro-pitch offset in cents" },
    pan: { type: "number", minimum: -1, maximum: 1, description: "per-note stereo placement" },
    bendCents: noteRamp("Linear per-voice pitch bend in cents for DSP and stock pitched sources", -4800, 4800),
    expression: {
      description: "either per-note curves {bend semitones, pressure, brightness}, or a linear per-voice amplitude ramp {from,to,ticks,at?} (0..1, including release; applied automatically)",
      anyOf: [
        { type: "object", additionalProperties: false, description: "per-note curves (bend semitones, pressure, brightness)",
          properties: { bend: curveSchema("semitones", -48, 48), pressure: curveSchema("value", 0, 1), brightness: curveSchema("value", 0, 1) } },
        noteRamp("Linear per-voice amplitude multiplier including release; applied automatically", 0, 1),
      ],
    },
  },
}
const patternSchema = {
  type: "object", additionalProperties: false, required: ["id", "length", "notes"],
  properties: {
    id: idString,
    length: { type: "integer", minimum: 1, maximum: MAX_TICK },
    notes: { type: "array", items: noteSchema },
    allowOverlap: { type: "boolean", description: "permit same-pitch overlap (polyphonic layering); default strict" },
  },
}
const clipSchema = {
  type: "object", additionalProperties: false, required: ["pattern", "at", "repeats", "transpose"],
  properties: {
    pattern: { type: "string", description: "id of a pattern in score.patterns" },
    at: { type: "integer", minimum: 0, maximum: MAX_TICK, description: "timeline start in ticks" },
    repeats: { type: "integer", minimum: 1, description: "positive repeats; depends on pattern length and at" },
    transpose: { type: "integer", minimum: -127, maximum: 127, description: "semitones added to every note pitch" },
  },
}
const audioClipSchema = {
  type: "object", additionalProperties: false, required: ["id", "asset", "anchor"],
  description: "timeline audio region; the track needs no instrument. Same-lane/overlapping takes crossfade; higher lane wins over a contained take; muted takes are skipped",
  properties: {
    id: idString,
    asset: { type: "string", pattern: "^[a-f0-9]{64}$", description: "sha256 id of a WAV (8/16/24/32/float) or FLAC asset; converted to the session rate" },
    anchor: {
      type: "object", additionalProperties: false, minProperties: 1, maxProperties: 1,
      description: "{tick} follows tempoMap/meterMap; {frame} is a session-rate frame that survives tempo changes",
      properties: { tick: { type: "integer", minimum: 0, maximum: MAX_TICK }, frame: { type: "integer", minimum: 0 } },
    },
    sourceStartFrame: { type: "integer", minimum: 0, description: "trim start in the asset's native frames" },
    sourceEndFrame: { type: "integer", minimum: 1, description: "trim end (exclusive) in the asset's native frames" },
    gainDb: { type: "number", minimum: -120, maximum: 60 },
    fadeInFrames: { type: "integer", minimum: 0 },
    fadeOutFrames: { type: "integer", minimum: 0 },
    fadeCurve: { enum: ["linear", "equalPower", "exp"], description: "explicit fades and overlap crossfades; default equalPower" },
    reverse: { type: "boolean" },
    warp: {
      type: "object", additionalProperties: false, required: ["mode"],
      description: "none | repitch (varispeed) | beats (transient preserving) | vocal (formant preserving) | poly (stereo-coherent phase vocoder)",
      properties: {
        mode: { enum: ["none", "repitch", "beats", "vocal", "poly"] },
        targetTicks: { type: "integer", minimum: 1, maximum: MAX_TICK, description: "stretch the selection to exactly this many ticks (tempoMap aware)" },
        pitchSt: { type: "number", minimum: -24, maximum: 24 },
        formantPreserve: { type: "boolean", description: "vocal defaults true; poly false; ignored by repitch/beats" },
        warpMarkers: {
          type: "array", maxItems: 4096,
          description: "tempo-locked anchors: sourceSec (from selection start) lands on beat (quarter notes from clip start); beats derived from tempoMap when omitted and targetTicks crosses a tempo change",
          items: {
            type: "object", additionalProperties: false, required: ["sourceSec", "beat"],
            properties: {
              sourceSec: { type: "number", minimum: 0 },
              beat: { type: "number", minimum: 0 },
            },
          },
        },
      },
    },
    lane: { type: "integer", minimum: 0, maximum: 255, description: "comping take lane (default 0)" },
    muted: { type: "boolean" },
  },
}
const trackSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "clips"],
  properties: {
    id: idString,
    name: { type: "string", minLength: 1, maxLength: 256 },
    clips: { type: "array", items: clipSchema },
    audioClips: { type: "array", maxItems: 10000, items: audioClipSchema },
    output: { ...nodeId, description: "output node; default premaster" },
    gainDb: { type: "number" },
    pan: { type: "number", minimum: -1, maximum: 1 },
    mute: { type: "boolean" },
    solo: { type: "boolean" },
    allowOverlap: { type: "boolean", description: "permit same-pitch overlap on this track (implied by a cc64 sustain lane)" },
    frozen: { type: "object", description: "frozen track record written by freeze and consumed by thaw" },
  },
}
const tablesSchema = {
  type: "object", maxProperties: 16, description: "dsl const-tables bindings by table name: builtin:<analog_morph|vocal_formant|glass_bell>, an imported WAV/FLAC asset sha256 (optionally asset:-prefixed), a literal sample array (up to 8192), or { ref | data, frames } (frames = wavetable frame count)",
  additionalProperties: { anyOf: [
    { type: "string" },
    { type: "array", items: { type: "number" }, maxItems: 8192 },
    { type: "object", additionalProperties: false, properties: { ref: { type: "string" }, data: { type: "array", items: { type: "number" }, maxItems: 8192 }, frames: { type: "integer", minimum: 1, maximum: 1024 } } },
  ] },
}
const deviceSchema = {
  type: "object", additionalProperties: false, required: ["id", "type"],
  description: "type \"dsl\" requires source or patch; type \"plugin\" requires plugin (optionally binaryDigest to pin the exact binary); type \"stock.multisampler\" needs exactly one of preset, pack, sfz or asset (an SFZ text asset); stock devices require params.",
  allOf: [
    { if: { properties: { type: { const: "dsl" } }, required: ["type"] }, then: { anyOf: [{ required: ["source"] }, { required: ["patch"] }] } },
    { if: { properties: { type: { const: "plugin" } }, required: ["type"] }, then: { required: ["plugin"] } },
    { if: { properties: { type: { not: { enum: ["dsl", "plugin"] } } }, required: ["type"] }, then: { required: ["params"] } },
  ],
  properties: {
    id: idString,
    type: { type: "string", description: "Stock device, dsl (PsychoScript), or plugin (CLAP or VST3). Use device and plugins.list for available IDs." },
    asset: { type: "string", description: "asset id/hash for stock.sampler, stock.convolver IR, or stock.multisampler SFZ text (use sfz.import)" },
    preset: { type: "string", description: "stock.multisampler built-in SFZ preset ID. See capabilities or device stock.multisampler." },
    pack: { type: "string", description: "stock.multisampler: id of an installed instrument-pack that is locked in score.packages (SHA-256 pinned)" },
    sfz: { type: "string", maxLength: 262144, description: "stock.multisampler: inline SFZ text; custom material must reference project/imported samples (asset hashes), while inline SFZ using only built-in gen/ names is a stock placeholder" },
    source: { type: "string", description: "PsychoScript DSP source for type \"dsl\" (instrument or effect chosen by source); or \"patch:<name>\" / a bare patch name for a built-in (committed as that patch's exact source)" },
    patch: { type: "string", description: "built-in patch name from patches (e.g. \"rhodes_tine\") for type \"dsl\"; alternative to inline source. Committing replaces it with the patch's exact source in source, so the revision keeps its sound when the library changes" },
    plugin: { type: "string", pattern: "^(clap|vst3|lv2):\\S+$", description: "\"<format>:<plugin id>\" for type \"plugin\" (e.g. clap:soundloop.testsynth)" },
    version: { type: "string", description: "optional plugin version recorded with the device" },
    state: { type: "string", pattern: "^[a-f0-9]{64}$", description: "optional sha256 digest of a plugin state object in the project object store" },
    binaryDigest: { type: "string", pattern: "^[a-f0-9]{64}$", description: "optional sha256 hex digest pinning the plugin binary (record from plugins.list/plugins.describe)" },
    tables: tablesSchema,
    params: {
      type: "object", description: "device-specific params; dsl params come from dsl {source}, plugin params are param ID strings from plugins.describe",
      additionalProperties: { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }] },
    },
    key: {
      type: "object", additionalProperties: false, required: ["tap"],
      oneOf: [{ required: ["track"] }, { required: ["bus"] }, { required: ["return"] }],
      properties: {
        track: { type: "string", description: "track id to tap" },
        bus: { type: "string", description: "bus id to tap" },
        return: { type: "string", description: "return id to tap" },
        tap: { type: "string", enum: ["postInsert", "postFader"] },
      },
    },
  },
}
const chainSchema = {
  type: "object", additionalProperties: false, required: ["id", "owner", "order"],
  properties: {
    id: idString,
    owner: { ...nodeId, description: "track or return id, \"premaster\", or \"master\" for the master rack" },
    order: { type: "array", items: { type: "string" }, description: "ordered device ids" },
  },
}
const sendSchema = {
  type: "object", additionalProperties: false, required: ["id", "from", "to", "tap", "gainDb"],
  properties: {
    id: idString, from: nodeId, to: nodeId,
    tap: { type: "string", enum: ["postFader", "postInsert"] },
    gainDb: { type: "number" },
  },
}
const returnSchema = {
  type: "object", additionalProperties: false, required: ["id", "output"],
  properties: { id: idString, output: nodeId, gainDb: { type: "number" }, pan: { type: "number", minimum: -1, maximum: 1 } },
}
const busSchema = {
  type: "object", additionalProperties: false, required: ["id", "output"],
  properties: {
    id: idString,
    name: { type: "string", minLength: 1, maxLength: 256 },
    output: { type: "string", description: "\"premaster\" or another bus id (cycles rejected)" },
    gainDb: { type: "number" },
    pan: { type: "number", minimum: -1, maximum: 1 },
  },
}
const automationTargetSchema = {
  type: "object", additionalProperties: false, required: ["kind", "id", "parameter"],
  allOf: [{
    if: { properties: { kind: { const: "send" } }, required: ["kind"] },
    then: { properties: { parameter: { const: "gainDb" } } },
  }, {
    if: { properties: { kind: { enum: ["bus", "return"] } }, required: ["kind"] },
    then: { properties: { parameter: { enum: ["gainDb", "pan"] } } },
  }],
  properties: {
    kind: { type: "string", enum: ["track", "bus", "return", "send"] },
    id: idString,
    parameter: { type: "string", enum: ["gainDb", "pan", "cc1", "cc11", "cc64", "pitchBend"], description: "sends support gainDb only; cc1 (mod), cc11 (expression), cc64 (sustain, unit \"cc\" 0..127) and pitchBend (unit \"semitones\" ±12) target tracks only. Build curves with music.modulate" },
  },
}
const automationSchema = {
  type: "object", additionalProperties: false, required: ["id", "unit", "curve", "points"],
  oneOf: [
    { required: ["device", "parameter"], not: { required: ["target"] } },
    { required: ["target"], not: { anyOf: [{ required: ["device"] }, { required: ["parameter"] }] } },
  ],
  properties: {
    id: idString,
    device: { type: "string", description: "device id (device-parameter lane; mutually exclusive with target)" },
    parameter: { type: "string", description: "param name from device {type}" },
    target: automationTargetSchema,
    unit: { type: "string", description: "\"normalized\" (0..1); \"dB\" for gainDb or \"pan\" (-1..1) for target lanes; the param's unit from device {type}; dsl params use their declared unit; plugin params \"normalized\" or \"native\"" },
    curve: { type: "string", enum: ["linear", "step", "exp", "log", "scurve", "hold"], description: "step is required for bool/choice params" },
    points: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["tick", "value"],
        properties: {
          tick: { type: "integer", minimum: 0, maximum: MAX_TICK, description: "ascending, strictly increasing" },
          value: { type: "number" },
        },
      },
    },
  },
}
const assetSchema = {
  type: "object", additionalProperties: false, required: ["id", "hash"],
  properties: {
    id: idString,
    hash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "sha256 hex of the asset bytes" },
    meta: {
      type: "object", additionalProperties: false,
      properties: {
        source: { type: "string" }, tags: { type: "array", items: { type: "string" } },
        bpm: { type: "number" }, key: { type: "string" }, role: { type: "string" },
        engine: { type: "string" }, sourceDigest: { type: "string" }, kind: { type: "string" },
        sampleRate: { type: "number" }, channels: { type: "number" }, frames: { type: "number" },
        wavetable: { type: "object" },
        features: {
          type: "object", additionalProperties: false,
          properties: { attackMs: { type: "number" }, centroidHz: { type: "number" }, decayMs: { type: "number" } },
        },
      },
    },
  },
}
const packageSchema = {
  type: "object", additionalProperties: false, required: ["id", "version", "hash"],
  properties: { id: idString, version: { type: "string" }, hash: { type: "string", pattern: "^sha256-[0-9a-f]{64}$" } },
}

export const SCORE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Soundloop Score",
  description: "Full score accepted by create/read/edit/script/bounce. Unknown fields are rejected.",
  type: "object", additionalProperties: false,
  required: ["version", "bpm", "tracks", "patterns"],
  properties: {
    version: { const: 1 },
    bpm: { type: "integer", minimum: 30, maximum: 300 },
    tempoMap: {
      type: "array", maxItems: 1024,
      items: {
        type: "object", additionalProperties: false, required: ["atTick", "bpm"],
        properties: {
          atTick: { type: "integer", minimum: 0, maximum: MAX_TICK },
          bpm: { type: "integer", minimum: 30, maximum: 300 },
          curve: { type: "string", enum: ["step", "linear"], description: "bpm between this point and the next; default step" },
        },
      },
    },
    meterMap: {
      type: "array", maxItems: 1024,
      description: "Changes must land on a bar line of the preceding meter (initially 4/4).",
      items: {
        type: "object", additionalProperties: false, required: ["atTick", "numerator", "denominator"],
        properties: {
          atTick: { type: "integer", minimum: 0, maximum: MAX_TICK },
          numerator: { type: "integer", minimum: 1, maximum: 32 },
          denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32] },
        },
      },
    },
    sections: {
      type: "array", maxItems: 1024,
      items: {
        type: "object", additionalProperties: false, required: ["role", "startBar"],
        properties: {
          id: idString, name: { type: "string", minLength: 1, maxLength: 256 },
          role: { type: "string", pattern: SECTION_ROLE_PATTERN, description: `Free-form role name; known roles with default review expectations: ${SECTION_ROLES.join(", ")}. Other names (hook, build) carry no implicit rules.` },
          startBar: { type: "integer", minimum: 1, maximum: MAX_TICK, description: "1-based; first section should start at 1" },
          energyTarget: { type: "number", minimum: 0, maximum: 1 },
          expectLift: { type: "boolean", description: "false marks an intentional pre-drop pullback: no lift/attack-lift warnings" },
        },
      },
    },
    patterns: { type: "array", maxItems: 1024, items: patternSchema },
    tracks: { type: "array", minItems: 1, maxItems: MAX_TRACKS, items: trackSchema },
    devices: { type: "array", maxItems: 1024, items: deviceSchema },
    chains: { type: "array", maxItems: 1024, items: chainSchema },
    sends: { type: "array", maxItems: 1024, items: sendSchema },
    returns: { type: "array", maxItems: 1024, items: returnSchema },
    buses: { type: "array", maxItems: 1024, items: busSchema },
    automation: { type: "array", maxItems: 1024, items: automationSchema },
    assets: { type: "array", maxItems: 1024, items: assetSchema },
    packages: { type: "array", maxItems: 1024, items: packageSchema },
  },
}

const ENTITY_SCHEMAS = {
  pattern: patternSchema, track: trackSchema, device: deviceSchema, chain: chainSchema,
  send: sendSchema, return: returnSchema, bus: busSchema, automation: automationSchema,
  asset: assetSchema, package: packageSchema,
} as const
const ENTITY_KINDS = Object.keys(ENTITY_SCHEMAS) as (keyof typeof ENTITY_SCHEMAS)[]

export const SCRIPT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Soundloop script return value",
  description: "Return entity changes and/or timeline fields. Supplied maps and sections replace those arrays. Use [] to clear.",
  type: "object", additionalProperties: false,
  properties: {
    replace: {
      type: "array",
      items: {
        anyOf: ENTITY_KINDS.map((kind) => {
          const base = ENTITY_SCHEMAS[kind]
          return {
            ...base,
            required: ["kind", ...base.required],
            properties: { kind: { const: kind }, ...base.properties },
          }
        }),
      },
    },
    remove: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["kind", "id"],
        properties: { kind: { type: "string", enum: ENTITY_KINDS }, id: idString },
      },
    },
    bpm: SCORE_SCHEMA.properties.bpm,
    tempoMap: SCORE_SCHEMA.properties.tempoMap,
    meterMap: SCORE_SCHEMA.properties.meterMap,
    sections: SCORE_SCHEMA.properties.sections,
  },
}

// ---- device catalog --------------------------------------------------------

// mixer.ts owns the stock registry; the catalog follows describe() exactly.
const DEVICE_SUMMARIES: Record<string, string> = {
  "stock.gain": "trim, fadeDb attenuation (automate it for a fade), stereo width, mono fold and polarity",
  "stock.eq": "8-band parametric EQ with M/S routing and per-band dynamic (optionally sidechain-keyed) gain; legacy hp/lp/bell params still work",
  "stock.convolver": "partitioned FFT impulse-response reverb (built-in presets or WAV IR asset)",
  "stock.compressor": "soft-knee compressor with sidechain key and mix",
  "stock.delay": "tempo-map-synced delay with feedback, alternating ping-pong echoes and tone filters",
  "stock.reverb": "modulated 8x8 Hadamard FDN reverb (room/plate) with independent early-reflection level (erMix), pre-delay, damping, wet high cut (highCutHz) and width",
  "stock.saturation": "tape/tube/soft/hard waveshaper with drive, tone, DC blocking and 1x/2x/4x half-band oversampling",
  "stock.limiter": "lookahead limiter with ceiling; allow at least 31 frames for full true-peak support (1 ms at 48 kHz); zero lookahead is sample-only",
  "stock.synth": "monophonic subtractive synth voice (waveform, filter, ADSR, glide)",
  "stock.drum": "Pitched/noise percussion. MIDI 36 uses pitchHz at full velocity. Velocity scales hit amplitude; stacked hits add. See guide drums.",
  "stock.sampler": "sample player with tuning, attack/release and choke group",
  "stock.multisampler": "native SFZ v1/v2 multisampler: generated instruments, locked pack, SFZ asset or inline sfz; velocity layers/crossfades, deterministic round-robin, keyswitches, release triggers, choke groups (across tracks too), WAV/FLAC at any rate, hermite or sinc interpolation",
  "stock.gate": "noise gate / chopper",
  "stock.filter": "standalone resonant filter",
  "stock.chorus": "chorus / ensemble modulation",
  "stock.tape": "tape saturation, wow/flutter, tone and optional continuous white hiss (off by default)",
  "stock.bitcrusher": "bit-depth and sample-rate reduction",
  "stock.flanger": "modulated comb flanger",
  "stock.phaser": "all-pass phaser",
  "stock.multiband": "3/4-band Linkwitz-Riley LR4 multiband compressor with per-band dynamics and parallel mix",
  "stock.deesser": "split-band or wideband sibilance reducer with listen mode",
  "stock.transient": "dual-envelope transient shaper (attack/sustain gain)",
}

export function deviceCatalog() {
  const catalog: { type: string; kind: string; summary: string; params: string[] }[] = STOCK_TYPES.flatMap((type) => {
    const d = describe(type)
    if (!d) return []
    return [{
      type, kind: d.kind,
      summary: DEVICE_SUMMARIES[type] ?? `${d.kind}, ${d.channels} channel`,
      params: d.params.map((p) => p.name),
    }]
  })
  catalog.push({
    type: "dsl", kind: "instrument|effect",
    summary: "PsychoScript DSP patch compiled to sandboxed WASM; function voice = instrument, function process = effect (see dsl op)",
    params: [],
  })
  catalog.push({
    type: "plugin", kind: "instrument|effect",
    summary: "Out-of-process CLAP or VST3 device. Check lab for native hosts and plugins.describe for parameter IDs.",
    params: [],
  })
  return catalog
}

const LIMIT_KEYS = [
  "minLufs", "maxLufs", "maxTruePeakDbtp", "maxSamplePeakDbfs",
  "minDurationMs", "maxDurationMs", "maxTailMs", "maxTrailingSilenceMs", "maxEndPeakDbfs", "lufsTolerance",
]
const verifyTool: McpTool = {
  description: "Check WAV duration and level limits. limits keys: " + LIMIT_KEYS.join(", ") +
    " (LUFS, dBTP, dBFS, ms, LU tolerance); every checked limit is reported pass/fail/unknown",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      session: { type: "string" },
      audio: { type: "string" },
      limits: {
        type: "object", additionalProperties: false,
        description: "valid keys: " + LIMIT_KEYS.join(", "),
        properties: {
          ...Object.fromEntries(LIMIT_KEYS.map((k) => [k, { type: "number" }])),
          maxTailMs: { type: "number", description: "Legacy name for maxTrailingSilenceMs. Zero disallows any trailing silence." },
          maxTrailingSilenceMs: { type: "number", description: "Maximum consecutive time at or below -60 dBFS on all channels at EOF" },
          maxEndPeakDbfs: { type: "number", description: "Maximum sample peak over the last 20 ms. Use this to check a quiet ending." },
        },
      },
    },
    required: ["session", "audio", "limits"],
  },
}

const mixTool: McpTool = {
  description: "Measure levels, clipping, dynamics and band leaders by track in a frame range. Set monoTones:true for persistent narrow peaks per node and master with timeline frame positions. dynamics lists compressor/limiter gain reduction per bounded, latency-aligned window with trigger times and master peak clusters. Check simultaneous overlap with masking, then actual master change with contribution. Sidechains can act during rests.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      monoTones: { type: "boolean" },
      verifyTails: { type: "boolean" },
      session: { type: "string" }, revision: { type: "string" },
      fromFrame: { type: "integer", minimum: 0 }, untilFrame: { type: "integer", minimum: 0 },
    },
    required: ["session"],
  },
}
const timbreTool: McpTool = {
  description: "Post-fader peaks, ERB timbre motion, stereo coherence, envelope and early/late partials for isolated score notes. Compare pitches and velocities. Use probe for overlapping parts.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      session: { type: "string" }, revision: { type: "string" },
      tracks: { type: "array", items: { type: "string" }, description: "optional track ids; default all tracks" },
    },
    required: ["session"],
  },
}
const paletteTool: McpTool = {
  description: "Compare timbre across tracks and optional sessions. Pass intentionalPairs as [{a,b}] to identify deliberate doublings. Confirm possible redundancy with layers and contribution.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      session: { type: "string" }, revision: { type: "string" },
      compareSessions: { type: "array", items: { type: "string" }, description: "other session ids to include" },
      intentionalPairs: { type: "array", items: { type: "object", required: ["a", "b"], properties: { a: idString, b: idString } } },
    },
    required: ["session"],
  },
}
const critiqueTool: McpTool = {
  description: "The same craft checklist as preflight.checks (velocity, humanization, voicing, arrangement, register, transitions, repetition, signature sound). The signature-sound check counts authored dsl, custom sampled/SFZ material (stock.sampler asset, custom stock.multisampler sfz referencing project/imported samples/pack/asset), adapted library patches, or plugin state/non-default params; stock presets, inline gen/ SFZ placeholders and stock parameter tweaks only warn. Use preflight with source for a brief-specific rubric.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: { session: { type: "string" }, revision: { type: "string" },
      sectionBars: sectionBarsSchema,
      sectionIntents: { type: "object", additionalProperties: { type: "string" }, description: `Bar → intent (${INTENT_NAMES}), e.g. {"21":"breakdown"}` } },
    required: ["session"],
  },
}
const masterTool: McpTool = {
  description: "Loudness assist: ensures the master chain ends with stock.limiter, solves limiter inputGainDb over multiple measurement passes for targetLufs within ±0.3 LU, commits one revision and reports lraLu (EBU Tech 3342), GR (gainReduction.dynamics: per-window reduction, trigger times, peak clusters) and premaster→master centroid shift. Optional midSideEq (stock.eq params, M/S bands) and multiband (\"gentle\"/\"glue\" preset or stock.multiband params) insert pre-limiter stages committed with the master; omitted stages leave the master unchanged. mastering carries advisory evidence from the same render: alignment check, crest and transient loss, monoTones before and after mastering, sustained limiting/compression, each with its rule threshold; warnings never block the commit. Multi-pass renders require every live plugin to be certified deterministic — scanning alone does not certify. On NONDETERMINISTIC_MULTIPASS, freeze the affected tracks (including keyed compression) or retry with maxIterations: 1 for a single measurement.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      session: { type: "string" }, base: { type: "string" }, requestId: { type: "string" },
      targetLufs: { type: "number", description: "target integrated LUFS" },
      ceilingDbtp: { type: "number", default: -1, description: "limiter ceiling dBTP (-12..0)" },
      maxIterations: {
        type: "integer", minimum: 1, maximum: 12, default: 4,
        description: "measurement passes; >1 (default) requires deterministic live plugins, 1 renders once and skips that guard",
      },
      midSideEq: {
        type: "object", additionalProperties: false,
        description: "Optional M/S EQ before the limiter (stock.eq band1..8 params, Channel mid/side/stereo); inserted then committed with the master",
        properties: {
          band1Type: { type: "string" }, band1Hz: { type: "number" }, band1GainDb: { type: "number" }, band1Q: { type: "number" }, band1Channel: { type: "string" }, band1Slope: { type: "string" },
          band2Type: { type: "string" }, band2Hz: { type: "number" }, band2GainDb: { type: "number" }, band2Q: { type: "number" }, band2Channel: { type: "string" }, band2Slope: { type: "string" },
          band3Type: { type: "string" }, band3Hz: { type: "number" }, band3GainDb: { type: "number" }, band3Q: { type: "number" }, band3Channel: { type: "string" }, band3Slope: { type: "string" },
          band4Type: { type: "string" }, band4Hz: { type: "number" }, band4GainDb: { type: "number" }, band4Q: { type: "number" }, band4Channel: { type: "string" }, band4Slope: { type: "string" },
          band5Type: { type: "string" }, band5Hz: { type: "number" }, band5GainDb: { type: "number" }, band5Q: { type: "number" }, band5Channel: { type: "string" }, band5Slope: { type: "string" },
          band6Type: { type: "string" }, band6Hz: { type: "number" }, band6GainDb: { type: "number" }, band6Q: { type: "number" }, band6Channel: { type: "string" }, band6Slope: { type: "string" },
          band7Type: { type: "string" }, band7Hz: { type: "number" }, band7GainDb: { type: "number" }, band7Q: { type: "number" }, band7Channel: { type: "string" }, band7Slope: { type: "string" },
          band8Type: { type: "string" }, band8Hz: { type: "number" }, band8GainDb: { type: "number" }, band8Q: { type: "number" }, band8Channel: { type: "string" }, band8Slope: { type: "string" },
        },
      },
      multiband: {
        oneOf: [
          { type: "string", enum: ["gentle", "glue"] },
          { type: "object", additionalProperties: false,
            description: "stock.multiband params (bands/lowHz/midHz/highHz/mix + per-band threshold/ratio/attack/release/makeup/bypass)",
            properties: {
              bands: { type: "string" }, lowHz: { type: "number" }, midHz: { type: "number" }, highHz: { type: "number" }, mix: { type: "number" },
              band1ThresholdDb: { type: "number" }, band1Ratio: { type: "number" }, band1AttackMs: { type: "number" }, band1ReleaseMs: { type: "number" }, band1MakeupDb: { type: "number" }, band1Bypass: { type: "boolean" },
              band2ThresholdDb: { type: "number" }, band2Ratio: { type: "number" }, band2AttackMs: { type: "number" }, band2ReleaseMs: { type: "number" }, band2MakeupDb: { type: "number" }, band2Bypass: { type: "boolean" },
              band3ThresholdDb: { type: "number" }, band3Ratio: { type: "number" }, band3AttackMs: { type: "number" }, band3ReleaseMs: { type: "number" }, band3MakeupDb: { type: "number" }, band3Bypass: { type: "boolean" },
              band4ThresholdDb: { type: "number" }, band4Ratio: { type: "number" }, band4AttackMs: { type: "number" }, band4ReleaseMs: { type: "number" }, band4MakeupDb: { type: "number" }, band4Bypass: { type: "boolean" },
            } },
        ],
        description: "Optional stock.multiband before the limiter: preset \"gentle\"/\"glue\" or full params object; inserted then committed with the master",
      },
    },
    required: ["session", "base", "requestId", "targetLufs"],
  },
}

const contributionArgs = { ...bars, "node?": "string", "effect?": "string", "profile?": "string" }
export const tools: Record<string, McpTool> = {
  capabilities: tool("Discover stock instruments, SFZ, DSP patches and effects, installed packages, plugin readiness and engineering tools. Optional project inventory. No rendering or scans.", { "query?": "string", "session?": "string", "revision?": "string" }),
  guide: tool("Start here for production decisions. Omit topic to discover all topics, including timeline, plugins, vocals and delivery. Use textOnly:true on media tools to omit MCP attachments.", { "topic?": "string" }),
  lab: tool("Instrument lab: physical modeling, expression, spatial DSP, scoring helpers, plugin availability, audition tools and host-lifetime block-cache stats."),
  probe: {
    description: "Read-only device test at the session base BPM. Use capabilities for SFZ and modeled instrument examples. PsychoScript source + params or ordered stock/DSL/CLAP/VST3 chain. Compare isolated notes (ticks) or default A4. Effects alone get an impulse with arrival, C80 clarity, D50 and decay estimates. Returns audio, timbre, partials and DC.",
    inputSchema: { type: "object", additionalProperties: false, required: ["session"], properties: {
      session: idString, revision: idString, source: { type: "string" }, params: deviceSchema.properties.params, tables: tablesSchema, textOnly: { type: "boolean" },
      seconds: { type: "number", minimum: 0.05, maximum: 8 },
      chain: { type: "array", items: deviceSchema, maxItems: 16 },
      notes: { type: "array", items: noteSchema, minItems: 1, maxItems: 128 },
      packages: { type: "array", items: packageSchema, maxItems: 16, description: "lock entries for stock.multisampler chain devices that name a pack" },
    } },
  },
  layers: tool(`Written register, shared DSP, pan, onset alignment and melodic motion. Optional [fromBar,untilBar) and up to ${MAX_TRACKS} tracks. Lists the top 128 matching pairs.`, {
    ...revision, "fromBar?": "integer", "untilBar?": "integer", "tracks?": "strings",
  }),
  contribution: tool("A/B the original master with and without one node or effect ID. Includes audibility; profile applies to that estimate only. Up to 8 seconds. Deterministic plugins only.", {
    ...contributionArgs, "textOnly?": "boolean",
  }),
  audibility: tool(`Estimate when a track, bus, return (node) or insert (effect) changes the master above masking. Select one ID and up to 8 seconds in bars. No WAV needed. Profile: ${playback}.`, contributionArgs),
  vocalSpace: tool("Measure center occupancy of an instrumental WAV in [fromBar,untilBar), up to 32 seconds. Band defaults to 250–4000 Hz. Optional vocalAudio is a separate aligned vocal WAV ID at its actual mix level.", {
    ...audioBars, "lowHz?": "number", "highHz?": "number", "vocalAudio?": "string",
  }),
  workflow: tool("Start here: ordered production stages, required checks and optional diagnostics"),
  status: tool("Progress for the current revision and WAV (default: latest full master). Includes next tool and missing checks.", { ...session, "audio?": "string" }),
  review: tool(`After bounce: prioritized findings with evidence and next tools, numeric and PNG log spectra, dynamics, translation, score critique and section-role checks (explicit sectionIntents, expectLift and energyTarget override role defaults; setup sections judged on headroom with the ending described, lift sections on level, brightness or width, prechorus/bridge on preparation before a lift; findings carry rule ids, thresholds and measured values). Set detailed:true for per-profile peaks and stereo-channel tone analysis. Optional sectionBars starts with 1. Optional sectionIntents maps a bar to ${INTENT_NAMES}, e.g. {"21":"breakdown"}, so deliberate quiet sections are judged against their intent. Optional reference (WAV/asset ID) adds mix-vs-reference findings; optional vocal (vocal stem WAV ID) with bed adds vocal findings. Optional PsychoScript source assesses score and review against the brief; advisory.`, { ...input, "detailed?": "boolean", "sectionBars?": "array", "sectionIntents?": "object", "source?": "string", "textOnly?": "boolean", "reference?": "string", "vocal?": "string", "bed?": "string" }),
  deliver: tool("Check current revision and exact master ID. Returns an artifact only after preflight, full bounce, review and successful peak-inclusive verify. includeDawproject also exports the revision as an open .dawproject. Does not score taste.", { ...input, "includeDawproject?": "boolean" }),
  dawproject: tool("Export the revision as an open-standard .dawproject (ZIP: metadata.xml, project.xml, optional audio stems). Tracks, buses/returns/master with gain, pan, sends and routing, tempo/meter automation, section markers, note clips with CC1/CC11/CC64/pitchBend lanes. includeStems adds aligned float32 per-track stems (post-fader; maxSeconds caps the length). Returns the artifact, size, counts and a decompress-and-parse verification.", { ...revision, "includeStems?": "boolean", "title?": "string", "artist?": "string", "maxSeconds?": "number" }),
  rules: tool("Measurement rules: metric, comparison, threshold, unit, reason and next check, plus section intents. Optional tool filters include impact, master, translation, masking, audibility, contribution, vocalSpace, reference, vocal, section and review.", { "tool?": "string" }),
  schema: tool("JSON Schema for the full score and script's edit result, including timeline maps. Unknown fields are rejected. Plugin devices accept binaryDigest (sha256 hex) to pin the plugin binary."),
  create: tool("Create a session from PsychoScript returning a score, or start empty. Run preflight before rendering.", { "source?": "string" }),
  list: tool("List persisted session IDs"),
  "transport.status": tool("Native monitor transport: frame, playing, underruns, loop, active revision, swap count. {open:false} until transport.swap starts it.", session),
  "transport.play": tool("Play or pause the native monitor (start it with transport.swap first).", { ...session, playing: "boolean" }),
  "transport.seek": tool("Seek the native monitor to one of: bar, tick or audio frame (frame 0 = swap fromBar).", { ...session, "bar?": "integer", "tick?": "integer", "frame?": "integer" }),
  "transport.loop": tool("Loop bars [startBar,endBar) on the native monitor, or clear:true.", { ...session, "startBar?": "integer", "endBar?": "integer", "clear?": "boolean" }),
  "transport.swap": tool("Render [fromBar,untilBar) of a revision and hot-swap it into the native monitor: click-free crossfade, on the next bar boundary unless atBar:false. Bars, ticks and frames follow tempoMap/meterMap. When bars in the window differ in length (tempo or meter change) a quantized swap waits for the loop wrap (swapQuantum \"loop\"); without a loop it is rejected (TRANSPORT_SWAP_UNQUANTIZABLE). A new tempo/meter map restarts the transport. Starts the transport (device default|null|offline) on first use; offline bounce stays hardware-free.", { ...bars, "atBar?": "boolean", "device?": "string" }),
  close: tool("Release a warm session. The project stays on disk and remains in list.", session),
  read: tool("Inspect the head, a revision or a named snapshot without restoring it", { ...revision, "snapshot?": "string" }),
  edit: {
    description: "Apply entities and timeline in one commit. Supplied tempoMap, meterMap and sections replace those arrays; [] clears. Track gainDb is absolute. Booleans require true/false.",
    inputSchema: { type: "object", required: Object.keys(change), additionalProperties: false,
      properties: { session: idString, base: idString, requestId: idString, ...SCRIPT_SCHEMA.properties } },
  },
  script: tool("PsychoScript receives score and music; return an edit object with replace, remove, bpm, tempoMap, meterMap or sections.", { ...change, source: "string" }),
  snapshot: tool("Name the current revision", { ...session, name: "string" }),
  restore: tool("Restore a named snapshot", { ...change, name: "string" }),
  diff: tool("Compare revisions and list affected mixer nodes", { ...session, before: "string", after: "string" }),
  graph: tool("Inspect signal paths and latency", revision),
  device: tool("List stock devices or inspect one with its params, defaults and selectors (stock instruments, effects, stock.multisampler presets/SFZ, stock.sampler, stock.convolver, stock.synth, stock.drum)", { "type?": "string" }),
  engine: tool("Check for installed UAPMD executables without launching them"),
  plan: tool("Calculate timing and routing without rendering", range),
  midi: tool("Export type-1 MIDI, up to 16 tracks. Linear tempo segments become up to 128 steps each (8192 total tempo events); use dawproject to retain ramps. Use pack or bounce to preserve independent note expression.", revision),
  pack: tool("Export project history and assets", session),
  "sfz.import": tool("Save SFZ text referencing existing project sample IDs or generated names. No file paths.", { ...change, sfz: "string" }),
  samples: tool("Search imported WAV/FLAC by metadata. Use capabilities with session for SFZ mappings", { ...revision, "query?": "object" }),
  packages: tool("Search configured host registry; capabilities lists installed packages separately", { "query?": "string" }),
  install: tool("Install a pinned artifact from the host registry", { id: "string", version: "string" }),
  ensure: tool("Install locked project packages and report missing live plugin dependencies separately from frozen-track dependencies", revision),
  preflight: tool(`Score first, without rendering or editing. Optional PsychoScript source assesses score, music, review.checks and review.layers.density. The signature-sound check counts authored dsl, custom sampled/SFZ material (stock.sampler asset, custom stock.multisampler sfz referencing project/imported samples/pack/asset), adapted library patches, or plugin state/non-default params; stock presets, inline gen/ SFZ placeholders and stock parameter tweaks only warn. review.arrangement requires all three: fromBar, untilBar (exclusive), againstBar. Optional sectionIntents {"bar":"${INTENT_NAMES}"} informs transition and arrangement checks.`, {
    ...revision, "source?": "string", "fromBar?": "integer", "untilBar?": "integer", "againstBar?": "integer", "sectionBars?": "array", "sectionIntents?": "object",
  }),
  arrangement: tool("Compare expanded parts in [fromBar,untilBar) against the same length starting at againstBar. Use intent sustain for deliberate continuation.", { ...bars, againstBar: "integer", "intent?": "string" }),
  bounce: tool("Render after preflight. Default length includes tails. For exact duration set untilFrame (seconds × 48000 from frame zero). Default float32; optionally pcm24. onNonFinite \"abort\" (default) throws on any NaN/Infinity; \"contain\" zeroes the offending block, resets the device, keeps rendering and reports nonFinite findings. verifyCache:true checks the output bytes against an independent render with no scheduler, stem or block cache before publishing (deterministic devices only). blockCache reports cumulative host-lifetime block-cache stats, not per-render counts. Next run review.", { ...range, "format?": "string", "maxSeconds?": "number", "verifyCache?": "boolean", "onNonFinite?": "string" }),
  diagnose: tool("Inspect a WAV or asset ID for clipping, DC, noise floor and tonal interference. Includes evidence, thresholds and Welch metadata by default; raw Welch psdDbfs bins are omitted unless includeSpectrum:true. Evidence is advisory: sustained musical notes may resemble hum.", { ...input, "includeSpectrum?": "boolean" }),
  denoise: tool("Adaptive spectral noise reduction on a mono/stereo WAV or asset. Returns a new float32 WAV ID; the source and score stay intact. strength 0..1 (0 bypasses); floorDb limits attenuation. Diagnosis fields concern the INPUT and processing reports changes; run diagnose on the new output for after diagnostics. Raw Welch psdDbfs bins require includeSpectrum:true. Compare before adopting.", { ...input, "strength?": "number", "floorDb?": "number", "includeSpectrum?": "boolean" }),
  "asset.adopt": tool("Add an exported WAV ID from this session to its sample library as a new asset. Use after comparing a denoised take. Existing clips are not replaced. Idempotent for the same base and requestId.", { ...change, audio: "string" }),
  encode: tool("Encode a WAV or asset ID as AAC (M4A) or MP3 with local FFmpeg (SOUNDLOOP_FFMPEG or PATH; optional, timeout SOUNDLOOP_FFMPEG_TIMEOUT_MS default 15000ms). Verify decoded ceilingDbtp, optional targetLufs within ±0.5 LU, sample rate/channels, alignment and codec padding (AAC <=2048, MP3 <=2304 frames). Up to 4 attempts plus at most 2 alternate gains after a loudness boost overshoots. Publishes only verified bytes and returns source, artifact id/name and report. This does not complete the WAV delivery workflow.", { ...input, format: "string", ceilingDbtp: "number", "targetLufs?": "number", "bitrateKbps?": "integer" }),
  film: tool("Create a self-contained film audio handoff ZIP: aligned 48 kHz stereo float32 WAV stems and a cues.json timeline manifest. Default master; supply tracks for aligned post-fader track taps instead (no downstream buses, returns or master). fps is a rational string such as 24000/1001 (default 24/1); drop-frame ; is only valid at fractional 29.97 (30000/1001) or 59.94 (60000/1001). startTimecode is the absolute timeline timecode of sample zero. roles maps selected IDs to arbitrary non-empty role labels (default music). Each stem carries a verified sha256 and a content-digest sl-<index>-<sha256>.wav filename shared by cues.json files and stem metadata, so older extracted files are not overwritten. The ZIP contains only the WAV stems and cues.json.", {
    ...revision, "tracks?": "strings", "roles?": "object", "fps?": "string", "startTimecode?": "string", "maxSeconds?": "number",
  }),
  impact: tool(`Bar vs previous bar, raw attack and active build baseline excluding the trailing gap. baselineBars defaults to 1, total range <=32s. audioStartBar defaults to 1. quietSection/role breakdown|outro|intro suppresses lift warnings when no intent is given. Profile: ${playback}. Optional intent (${INTENT_NAMES}) evaluates the boundary against that expectation and reports suppressed rules; rules lists every metric, threshold and status.`, { ...revision, audio: "string", bar: "integer", "baselineBars?": "integer", "profile?": "string", "audioStartBar?": "integer", "intent?": "string", "quietSection?": "boolean", "role?": "string" }),
  transients: tool(`Supply a WAV ID (audio), a score track ID (track), fromBar and exclusive untilBar. Measures the mix 55 ms before vs 30 ms after track onsets. Set audioStartBar for excerpts. excludeEntry omits first bar, skipGaps omits hits after quiet gaps. Range <=32s. Profile: ${playback}.`, { ...audioBars, track: "string", "profile?": "string", "excludeEntry?": "boolean", "skipGaps?": "boolean", "summaryOnly?": "boolean" }),
  phase: tool("Render two aligned tracks directly from the score. Pass track IDs a and b plus one 1-based bar (no WAV). Check sub-120 Hz cancellation and tails 100 ms before/after that downbeat.", { ...revision, a: "string", b: "string", bar: "integer" }),
  masking: tool(`Render 2–${MASKING_MAX_TRACKS} aligned track taps from the score (no WAV ID). Estimate directional simultaneous and forward masking in ERB bands. Inspect aMaskedByB and bMaskedByA. [fromBar,untilBar), up to 16 s. Above ${MASKING_MAX_TRACKS} tracks the default selects tracks whose notes or audio clips sound in range (tempo/meter aware); name tracks explicitly to check tails or reduce a crowded selection.`, { ...bars, "tracks?": "strings" }),
  translation: tool("Measure unmatched RMS loss under mono and simulated speakers, plus persistent mono tones with WAV timestamps. Set detailed:true for sample peak position, true peak, crest and channel tone measurements by profile; device behavior is unknown. Whole WAV by default, or [fromBar,untilBar).", { ...revision, "detailed?": "boolean", audio: "string", "audioStartBar?": "integer", "fromBar?": "integer", "untilBar?": "integer" }),
  audition: tool(`Extract a listening clip from a timeline-aligned WAV, bars [fromBar,untilBar), up to 12 s. Returns levels, bands and WAV ID; MCP attaches audio unless textOnly. Profile: ${playback}.`, { ...audioBars, "profile?": "string", "textOnly?": "boolean" }),
  inspect: tool("Analyze WAV artifact or asset by SHA-256. file reports header facts: encoding, format (e.g. pcm24, float32), bitDepth, channels, sampleRate, exact frames and durationMs.", input),
  sheet: tool("Waveform, log spectrogram, stereo scope and section energy. SVG/PNG IDs plus numeric band timeline and peak/RMS envelope. Also included in review.", { ...input, "textOnly?": "boolean" }),
  fingerprint: tool("Analyze a WAV. Optional sectionBars: ordered 1-based section starts including 1 (numbers or {bar,role}); otherwise inferred. summaryOnly omits per-bar detail.", { ...input, "sectionBars?": "array", "summaryOnly?": "boolean" }),
  verify: verifyTool,
  compare: tool("Compare two WAV IDs at matched loudness. a/b alias audio/other. summaryOnly omits envelope frames. mode \"reference\" treats other as a reference track and runs reference.", { ...input, "a?": "string", "b?": "string", "other?": "string", "alignMs?": "number", "summaryOnly?": "boolean", "mode?": "string" }),
  reference: tool("Match a mix to a reference WAV or imported asset (same session audio or library digest): 28-band 1/3-octave tilt at matched loudness with EQ hints, PLR/LRA, sub/low-mid/presence/air stereo width and mono-ness, loudness arc, ranked findings. summaryOnly omits per-band and arc series. A comparison, not a target.", { ...input, reference: "string", "summaryOnly?": "boolean" }),
  vocal: tool("Analyze a vocal stem WAV ID: pitch contour (voiced ratio, median F0, stability, drift, vibrato), sibilance events with a stock.deesser suggestion, and with optional bed (backing WAV ID) 1-5 kHz masking and carve suggestions. Relative cues.", { ...input, "bed?": "string", "sibilanceThresholdDb?": "number" }),
  // ---- I1: dsl / patches / generate / plugins / freeze / presets -------------
  dsl: tool("Author or adapt custom PsychoScript instruments or effects for a brief-specific signature sound. Use patches and patch as references to adapt; don't ship library patches at defaults. Compile-check here, then probe to audition. Compile-check numeric PsychoScript DSP (CRLF tolerated). voice(v,p,s,d) returns mono or stereo [outL,outR]; per-voice state s, v.freq, v.vel (velocity/127, 0–1), v.age (seconds), v.duration, v.releaseAge, v.voiceId (slot index), v.pitch (scheduled MIDI note number, not Hz), v.bendCents (per-note bend ramp; already applied to v.freq), v.expression (per-note gain ramp; applied to the output automatically), v.sr, v.gate, v.bpm, and expression v.bend (semitones), v.expr (CC11, default 1), v.mod (CC1), v.pressure, v.bright (CC74, default 0.5), v.sustain (CC64 pedal 0/1; holds notes past note-off), v.legato, v.pan (-1..1). Effect process(inL,inR,p,s,d,ctx) returns [L,R]; ctx.sr, ctx.bpm, ctx.sidechainL, ctx.sidechainR. No frame counter; automate fades. Optional const params (each {default,min,max,unit?}), state (numbers or fixed numeric arrays: s.bank[i], 1..256 entries, integer indices), delays (sizes), polyphony, tables (read-only wavetables: \"builtin:analog_morph\" | \"asset:<sha256>\" | {asset|builtin,frames}; add t as the last voice/process parameter, then readTable(t.wt, phase) / readTable2D(t.wt, morph, phase), 4-point Hermite, phase wraps, morph clamps). Math, whiteNoise(), noise(), pinkNoise(), fract, clamp, adsr(v,a,d,s,r), expAdsr(v,a,d,s,r), svf(d.line,x,hz,res,mode), ladder(d.line,x,hz,res,drive), resonate, waveguide, reflect, coupledBody. See lab for modeling. source may be a built-in patch name (\"rhodes_tine\") or \"patch:rhodes_tine\".", { source: "string" }),
  patches: tool("Search built-in DSP patches as reference material by instrument, genre or character, e.g. bass, pluck, pad or strings. Adapt or copy a patch to author a project-specific voice rather than using it verbatim at defaults; use patch to read its source.", { "query?": "string" }),
  patch: tool("Return the PsychoScript source of one built-in DSP patch", { name: "string" }),
  generate: tool("Run confined generator code to a WAV and import it as a project asset with provenance metadata. Use for custom source material when built-in samples or patches do not fit the brief. kind: oneshot (default, pitched/percussive hit), wavetable (frames for readTable), or ir (impulse response for stock.convolver).", { ...change, source: "string", kind: "string", "seconds?": "number" }),
  "plugins.scan": tool("Scan configured CLAP, VST3 and LV2 roots. Check lab for native hosts and plugins.list for supported entries. LV2 is discovery-only. Paths stay host-side."),
  "plugins.list": tool("List scanned plugins by query, format or kind, paged", { "query?": "string", "kind?": "string", "format?": "string", "offset?": "integer", "limit?": "integer" }),
  "plugins.describe": tool("Describe a plugin's parameters by plugin ID; query filters param id/name/module", { id: "string", "query?": "string", "offset?": "integer", "limit?": "integer" }),
  "plugins.presets": tool("List native CLAP presets of a plugin by plugin ID via CLAP preset discovery; query filters preset names", { id: "string", "query?": "string" }),
  "plugins.presetLoad": tool("Load a native preset (loadKey from plugins.presets) into a fresh plugin instance and report the resulting params", { id: "string", loadKey: "string" }),
  "plugins.state": tool("Instantiate a plugin device from the score and capture its state into the project object store (returns sha256 digest)", { ...session, device: "string" }),
  freeze: tool("Render a track tap through its chain to an asset, replace the track with a stock.sampler playing it, and keep the original chain in track.frozen", { ...change, track: "string" }),
  consolidate: tool("Bounce a track's AudioClip layer (comp lanes, crossfades, warp, reverse, gain, fades) into one content-addressed float32 WAV asset and replace its audioClips with a single frame-anchored clip. Inserts and fader are untouched; the baked clip no longer follows tempo. MIDI tracks: use freeze", { ...change, track: "string" }),
  thaw: tool("Restore a frozen track's original clips, chain and device wiring", { ...change, track: "string" }),
  "preset.save": tool("Save a device's type/params (plus dsl source or plugin state/binaryDigest) as a named user preset; plugin binaryDigest pins the exact binary", { ...session, device: "string", name: "string" }),
  "preset.list": tool("List user presets, optionally filtered by query", { "query?": "string" }),
  "preset.apply": tool("Apply a named user preset to an existing device ID", { ...change, device: "string", name: "string" }),
  mix: mixTool,
  timbre: timbreTool,
  palette: paletteTool,
  critique: critiqueTool,
  master: masterTool,
}

// A schema-validating MCP client must also be able to use the short aliases.
tools.compare.inputSchema.required = ["session"]
tools.compare.inputSchema.allOf = [
  { anyOf: [{ required: ["audio"] }, { required: ["a"] }] },
  { anyOf: [{ required: ["other"] }, { required: ["b"] }] },
]

const DSL_EXAMPLE = "function voice(v,p,s,d){ return 0.2 * Math.sin(2 * Math.PI * v.freq * v.age) * v.gate }"

// Shared examples appear in CLI help, describe and MCP tools/list.
for (const [name, example] of Object.entries({
  phase: { session: "ID", a: "kick", b: "sub", bar: 5 },
  transients: { session: "ID", audio: "WAV_ID", track: "snare", fromBar: 5, untilBar: 7, summaryOnly: true },
  audibility: { session: "ID", node: "hall", fromBar: 5, untilBar: 7, profile: "phone" },
  contribution: { session: "ID", effect: "echo", fromBar: 5, untilBar: 7 },
  vocalSpace: { session: "ID", audio: "WAV_ID", fromBar: 1, untilBar: 5, lowHz: 250, highHz: 4000 },
  vocal: { session: "ID", audio: "VOCAL_ID", bed: "INSTRUMENTAL_ID" },
  reference: { session: "ID", audio: "WAV_ID", reference: "REFERENCE_ID", summaryOnly: true },
  dawproject: { session: "ID", includeStems: true },
  diagnose: { session: "ID", audio: "WAV_ID" },
  denoise: { session: "ID", audio: "WAV_ID", strength: 0.5, floorDb: -12 },
  "asset.adopt": { session: "ID", audio: "WAV_ID", base: "REVISION", requestId: "keep-take-1" },
  encode: { session: "ID", audio: "WAV_ID", format: "aac", ceilingDbtp: -1.5 },
  film: { session: "ID", tracks: ["MUSIC_ID", "DIALOGUE_ID"], roles: { DIALOGUE_ID: "dialogue" }, fps: "24000/1001", startTimecode: "00:00:05:00" },
  "transport.swap": { session: "ID", fromBar: 1, untilBar: 5, device: "offline" },
  probe: { session: "ID", chain: [{ id: "drum", type: "stock.drum", params: { mode: "kick" } }],
    notes: [{ id: "hit", pitch: 36, velocity: 100, at: 0, duration: 240 }] },
  dsl: { source: DSL_EXAMPLE },
  edit: { session: "ID", base: "REVISION", requestId: "custom-voice", replace: [
    { kind: "device", id: "lead", type: "dsl", source: DSL_EXAMPLE, params: {} },
  ] },
})) tools[name].inputSchema.examples = [example]

const typeOf = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array"
  : typeof v === "number" && !Number.isSafeInteger(v) ? "number" : typeof v === "number" ? "integer" : typeof v

function argumentShape(name: string) {
  const schema = tools[name].inputSchema
  const properties = schema.properties as Record<string, { type: string; description?: string }>
  const required = name === "compare" ? ["session", "audio", "other"] : schema.required as string[]
  return { properties, required, optional: Object.keys(properties).filter(k => !required.includes(k)) }
}

function check(name: string, args: Args) {
  if (!Object.hasOwn(tools, name)) {
    const hint = closest(name, Object.keys(tools))
    throw recoverable("UNKNOWN_COMMAND", `Unknown command ${name}`, {
      entity: { kind: "command", id: name }, expected: "a session tool or local command (run help)",
      suggestions: [hint ? `Did you mean ${hint}?` : "Run help (CLI) or tools/list (MCP) for tool names."] })
  }
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw recoverable("BAD_ARGUMENTS", "Expected a JSON object", { expected: "JSON object", actual: typeOf(args) })
  // compare aliases: a->audio, b->other (both spellings keep working).
  if (name === "compare") {
    if (args.a !== undefined && args.audio === undefined) args.audio = args.a
    if (args.b !== undefined && args.other === undefined) args.other = args.b
    delete args.a; delete args.b
  }
  const { properties, required, optional } = argumentShape(name)
  const missing = required.filter(key => !Object.hasOwn(args, key))
  if (missing.length)
    throw recoverable("MISSING_ARGUMENT", `Missing ${missing[0]}`, {
      entity: { kind: "argument", id: missing[0], tool: name }, entities: missing,
      expected: Object.fromEntries(missing.map(k => [k, properties[k]?.type ?? "value"])),
      suggestions: [`${name} requires ${required.join(", ")}${optional.length ? `; optional: ${optional.join(", ")}` : ""}. Run help ${name} for the schema.`] })
  for (const [k, v] of Object.entries(args)) {
    if (k === "audio" && (name === "masking" || name === "phase"))
      throw recoverable("INVALID_ARGUMENT", `${name} requires separate track taps, not a WAV ID. Omit audio; supply session and track IDs.`, {
        entity: { kind: "argument", id: k, tool: name }, suggestions: ["Remove audio; pass tracks (masking) or a and b (phase)."] })
    if (!Object.hasOwn(properties, k)) {
      const hint = closest(k, Object.keys(properties))
      throw recoverable("UNKNOWN_ARGUMENT", `Invalid argument ${k}`, {
        entity: { kind: "argument", id: k, tool: name }, expected: Object.keys(properties),
        suggestions: [hint ? `Rename ${k} to ${hint}.` : `Remove ${k}; ${name} accepts ${Object.keys(properties).join(", ") || "no arguments"}.`] })
    }
    const t = properties[k]?.type
    if (!(t === "integer" ? Number.isSafeInteger(v)
      : t === "array" ? Array.isArray(v)
      : t === "object" ? (typeof v === "object" && v !== null && !Array.isArray(v))
      : t === undefined ? (typeof v === "string" || (typeof v === "object" && v !== null && !Array.isArray(v)))
      : v !== null && !Array.isArray(v) && typeof v === t))
      throw recoverable("INVALID_ARGUMENT", `Invalid argument ${k}`, {
        entity: { kind: "argument", id: k, tool: name }, expected: t, actual: typeOf(v),
        ...(properties[k]?.description ? { description: properties[k].description } : {}),
        suggestions: [t === "integer" && typeof v === "string" && /^-?\d+$/.test(v) ? `Send ${k} as a number: ${v}, not "${v}".`
          : t === "integer" && typeof v === "number" ? `Use a whole number for ${k}, e.g. ${Math.round(v)}.`
          : t === "array" && typeof v === "string" ? `Wrap ${k} in an array: [${JSON.stringify(v)}].`
          : `Send ${k} as ${t === "integer" ? "an integer" : `a ${t}`}.`] })
    if (name === "edit" && (k === "replace" || k === "remove") && Array.isArray(v)) {
      for (const [i, row] of v.entries()) {
        if (!row || typeof row.kind !== "string" || !Object.hasOwn(FIELD, row.kind)) {
          throw Object.assign(Error(`${k}[${i}] id=${JSON.stringify(row?.id)}: expected explicit kind (${ENTITY_KINDS.join(", ")})`),
            { code: "BAD_KIND" })
        }
      }
    }
  }
}

// Public responses never carry absolute host paths. Build replacements from
// the known roots (longest first) so roots containing spaces are handled
// literally; no path-shaped regex is used for redaction.
function safeRealpath(p: string): string {
  try { return realpathSync(p) } catch { return p }
}
function rootReplacements(root?: string): [string, string][] {
  const map = new Map<string, string>()
  const add = (p: string | undefined, label: string) => {
    if (!p) return
    const abs = resolve(p)
    const variants = new Set<string>([abs, safeRealpath(abs)])
    if (process.platform === "win32") {
      for (const v of [...variants]) variants.add(v.replaceAll("\\", "/"))
    }
    for (const v of variants) {
      if (!v || v === "/" || v.length < 2) continue
      if (!map.has(v)) map.set(v, label)
    }
  }
  add(root, "<home>")
  add(process.env.SOUNDLOOP_HOME, "<home>")
  add(process.cwd(), "<repo>")
  add(resolve(import.meta.dir, ".."), "<repo>")
  add(tmpdir(), "<tmp>")
  return [...map.entries()].sort((a, b) => b[0].length - a[0].length)
}
export function sanitizeText(text: string, roots: [string, string][]): string {
  let out = text
  const ci = process.platform === "win32"
  for (const [root, label] of roots) {
    if (!ci) {
      if (out.includes(root)) out = out.replaceAll(root, label)
      continue
    }
    const needle = root.toLowerCase()
    let lower = out.toLowerCase()
    let idx = lower.indexOf(needle)
    while (idx >= 0) {
      out = out.slice(0, idx) + label + out.slice(idx + root.length)
      lower = out.toLowerCase()
      idx = lower.indexOf(needle, idx + label.length)
    }
  }
  return out
}
// ponytail: cache root replacements per (root, cwd); redaction runs per
// string leaf, and realpathSync per leaf was a 157x MCP slowdown.
const rootCache = new Map<string, [string, string][]>()
function cachedRootReplacements(root?: string): [string, string][] {
  const key = `${root ?? ""}\0${process.cwd()}\0${process.env.SOUNDLOOP_HOME ?? ""}`
  let hit = rootCache.get(key)
  if (!hit) {
    hit = rootReplacements(root)
    if (rootCache.size > 8) rootCache.clear()
    rootCache.set(key, hit)
  }
  return hit
}
export function sanitizePluginText(text: string): string {
  return sanitizeText(text, cachedRootReplacements())
}

const PUBLIC_ERROR_MESSAGES: Record<string, string> = {
  PLUGIN_MISSING: "plugin is not available in the inventory; scan or install it, or use frozen audio",
  PLUGIN_MISMATCH: "plugin binary does not match the pinned digest",
  PLUGIN_CRASHED: "plugin crashed",
  PLUGIN_TIMEOUT: "plugin timed out",
  UNSUPPORTED: "plugin is not supported",
  NOT_FOUND: "not found",
  BAD_REQUEST: "invalid request",
  LOAD_FAILED: "plugin failed to load",
  STATE_FAILED: "plugin state failed",
  NOT_LOADED: "plugin not loaded",
  NOT_ACTIVE: "plugin not active",
  ACTIVATE_FAILED: "plugin failed to activate",
  PROCESS_FAILED: "plugin failed while processing",
  IO: "I/O error",
  DISK_FULL: "disk full",
}

function projectError(error: unknown, roots: [string, string][]): Error {
  const src = error instanceof Error ? error : new Error(String(error))
  const meta = src as unknown as Record<string, unknown>
  const code = typeof meta.code === "string" ? meta.code : undefined
  const device = typeof meta.device === "string" ? meta.device : undefined
  const plugin = typeof meta.plugin === "string" ? meta.plugin : undefined
  const mapped = code !== undefined ? PUBLIC_ERROR_MESSAGES[code] : undefined
  let message: string
  if (mapped !== undefined) {
    let body = mapped
    if (code === "PLUGIN_MISMATCH" && typeof meta.expected === "string") {
      const actual = typeof meta.actual === "string" ? meta.actual : "unknown"
      body = `plugin binary mismatch: expected ${meta.expected}, actual ${actual}`
    }
    const tag = [device ? `device ${device}` : "", plugin ? `plugin ${plugin}` : ""].filter(Boolean).join(", ")
    message = tag ? `[${tag}] ${body}` : body
  } else {
    message = sanitizeText(src.message, roots)
  }
  const out = Object.assign(new Error(message), {
    name: src.name,
    ...(code !== undefined ? { code } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(plugin !== undefined ? { plugin } : {}),
    ...(typeof meta.expected === "string" ? { expected: meta.expected } : {}),
    ...(typeof meta.actual === "string" || meta.actual === null ? { actual: meta.actual } : {}),
    ...(typeof meta.head === "string" ? { head: meta.head } : {}),
    // Recovery details are public by design; scrub host roots like every other string.
    ...(meta.details && typeof meta.details === "object" && !Array.isArray(meta.details)
      ? { details: sanitizeValue(meta.details, roots) } : {}),
  })
  if (src.stack) out.stack = sanitizeText(src.stack, roots)
  return out
}
function sanitizeValue(value: unknown, roots: [string, string][]): unknown {
  if (typeof value === "string") return sanitizeText(value, roots)
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, roots))
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = sanitizeValue(v, roots)
    return out
  }
  return value
}
type PublicScanReason = { code: string; message: string }

function safeLayoutReason(raw: string): string | null {
  if (raw === "unsupported audio port layout: missing audio-ports metadata" ||
      raw === "unsupported audio port layout: malformed audio-ports metadata" ||
      raw === "unsupported audio port layout: no audio output port" ||
      raw === "unsupported audio port layout: failed to read port info") return raw
  if (/^unsupported audio port layout: [0-9]+ (input|output) ports \(at most [0-9]+ supported\)$/.test(raw))
    return raw
  if (/^unsupported audio port layout: (input|output) port has [0-9]+ channels \(only mono\/stereo supported\)$/.test(raw))
    return raw
  return null
}

/** Public plugin reasons are classified codes with fixed safe text, never sanitized raw loader output. */
export function projectPluginReason(raw: unknown, kind: "scan" | "plugin"): PublicScanReason {
  const text = typeof raw === "string" ? raw.trim() : ""
  if (!text) {
    return kind === "plugin"
      ? { code: "UNSUPPORTED", message: "plugin is not supported" }
      : { code: "SCAN_FAILED", message: "plugin scan failed" }
  }
  if (text.startsWith("unsupported audio port layout")) {
    return { code: "UNSUPPORTED_LAYOUT", message: safeLayoutReason(text) ?? "unsupported audio port layout" }
  }
  if (text.startsWith("VST3 host not built:") || text.startsWith("VST3 (C++) host not compiled:")) {
    return { code: "UNSUPPORTED_FORMAT", message: "VST3 discovery only: vst3-host is not built. Build it (buildPlugins) to process VST3 plugins." }
  }
  if (text.startsWith("LV2 host not built:")) {
    return { code: "UNSUPPORTED_FORMAT", message: "LV2 discovery only. Use a supported CLAP or VST3 device." }
  }
  switch (text) {
    case "plugin binary is a broken symlink":
      return { code: "BROKEN_SYMLINK", message: text }
    case "plugin binary escapes trusted plugin roots":
    case "plugin directory escapes trusted plugin roots":
      return { code: "UNTRUSTED_PATH", message: text }
    case "path contains '..'":
    case "empty plugin binary path":
    case "invalid plugin binary path":
      return { code: "INVALID_PATH", message: text }
    case "no trusted plugin roots configured":
    case "no valid trusted plugin roots":
      return { code: "NO_TRUSTED_ROOTS", message: text }
    case "plugin binary not found or inaccessible":
      return { code: "NOT_ACCESSIBLE", message: text }
    case "no plugin descriptors in binary":
      return { code: "NO_PLUGIN_DESCRIPTORS", message: text }
    case "scan timed out":
      return { code: "SCAN_TIMEOUT", message: "plugin scan timed out" }
  }
  if (text.startsWith("scan crashed (signal ")) {
    const m = /^scan crashed \(signal ([A-Za-z0-9]+)\)$/.exec(text)
    return { code: "SCAN_CRASHED", message: m ? `plugin scan crashed (signal ${m[1]})` : "plugin scan crashed" }
  }
  if (/^scan crashed \(exit -?[0-9]+\)$/.test(text)) {
    return { code: "SCAN_CRASHED", message: text.replace(/^scan crashed/, "plugin scan crashed") }
  }
  if (text === "scan crashed" || text.startsWith("scan crashed (")) {
    return { code: "SCAN_CRASHED", message: "plugin scan crashed" }
  }
  if (text.startsWith("dlopen failed:") || text.startsWith("LoadLibrary failed:") || text === "clap_entry.init failed" || text === "InitDll failed" || text === "ModuleEntry failed" ||
      text === "missing GetPluginFactory symbol" ||
      // macOS VST3 bundle entry (vst3_host.rs); raw text may contain paths.
      text === "bundleEntry failed" || text === "invalid CFBundleRef" ||
      text === "missing bundleEntry symbol (required on macOS)" || text === "missing bundleExit symbol (required on macOS)" ||
      text.startsWith("CFBundleCreate failed for ") || /^bundle .* has no executable$/.test(text) ||
      /^bundle executable .* does not match module binary /.test(text) ||
      text === "macOS VST3 module must be a .vst3 bundle or its Contents/MacOS/<executable>" ||
      text === "create_plugin failed" || text === "plugin init failed") {
    return { code: "LOAD_FAILED", message: "plugin failed to load" }
  }
  if (text === "plugin activate failed" || text === "start_processing failed") {
    return { code: "ACTIVATE_FAILED", message: "plugin failed to activate" }
  }
  return kind === "plugin"
    ? { code: "UNSUPPORTED", message: "plugin is not supported" }
    : { code: "SCAN_FAILED", message: "plugin scan failed" }
}

function projectPluginRecord<T extends object>(row: T, kind: "scan" | "plugin" = "plugin"): Record<string, unknown> {
  const { path: _path, ...rest } = row as Record<string, unknown>
  const out: Record<string, unknown> = { ...rest }
  if (row && Object.hasOwn(row, "reason") && (row as Record<string, unknown>).reason !== undefined)
    out.reason = projectPluginReason((row as Record<string, unknown>).reason, kind)
  return out
}

function previewEdit(score: Score, edit: EditInput): Score {
  let next = score
  for (const rem of edit.remove ?? []) {
    if (!Object.hasOwn(FIELD, rem.kind)) continue
    const field = FIELD[rem.kind]
    const rows = ((next as unknown as Record<string, { id: string }[]>)[field]) ?? []
    const kept = rows.filter((r) => r.id !== rem.id)
    if (kept.length !== rows.length) next = { ...next, [field]: kept } as Score
  }
  for (const raw of edit.replace ?? []) {
    const { kind, ...entity } = raw as unknown as { kind: string } & Record<string, unknown>
    if (!Object.hasOwn(FIELD, kind)) continue
    const field = FIELD[kind as keyof typeof FIELD]
    const rows = [...((((next as unknown as Record<string, { id: string }[]>)[field]) ?? []))]
    const copy = structuredClone(entity) as { id: string }
    const at = rows.findIndex((r) => r.id === copy.id)
    if (at >= 0) rows[at] = copy
    else rows.push(copy)
    next = { ...next, [field]: rows } as Score
  }
  return withTimeline(next, edit)
}

/** Bump when the shape of a cached inspect/compare report changes. v3: 128-tap true-peak meter (TRUE_PEAK_VERSION 2); v5:
 *  per-rate K-weighting (K_WEIGHTING_VERSION 2). Meter versions are folded in so any future change invalidates cached reports. */
export const INSPECT_VERSION = 1 + perception.TRUE_PEAK_VERSION + perception.K_WEIGHTING_VERSION
const digest = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
function publish(p: Project, bytes: Uint8Array, extension: string) {
  if (!/^[a-z0-9]+$/.test(extension)) throw Error(`Invalid artifact extension: ${extension}`)
  const id = digest(bytes)
  const dir = join(p.dir, "exports")
  const path = join(dir, `${id}.${extension}`)
  const name = `exports/${id}.${extension}`
  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmp, bytes, { flag: "wx" })
    renameSync(tmp, path)
  } catch (e) {
    const cause = e as NodeJS.ErrnoException
    const code = cause.code === "ENOSPC" || cause.code === "EDQUOT" ? "DISK_FULL" : "IO"
    throw Object.assign(new Error(`${code} writing ${name}: ${cause.message}`), { code, path, cause })
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
  }
  return { id, name }
}

/** Resolve bounce options incl. maxSeconds cap and the long-default-tail warning. */
export function planBounce(score: Parameters<typeof bouncePlan>[0], options: BounceOptions, maxSeconds?: number) {
  if (maxSeconds !== undefined
    && (typeof maxSeconds !== "number" || !Number.isFinite(maxSeconds) || maxSeconds <= 0))
    throw new RangeError(`maxSeconds must be a finite number > 0, got ${String(maxSeconds)}`)
  let plan = bouncePlan(score, options)
  if (maxSeconds !== undefined) {
    const cap = Math.floor(plan.fromFrame + maxSeconds * plan.sampleRate)
    if (cap < plan.untilFrame) plan = bouncePlan(score, { ...options, untilFrame: cap })
  }
  // First bar start at/after the last note under the score's tempoMap + meterMap (not a 4/4 constant grid).
  const lastBarEnd = scoreBarStartAtOrAfter(plan.scoreEndFrame, score, plan.sampleRate)
  const extraFrames = plan.untilFrame - lastBarEnd
  const warning = options.untilFrame === undefined && extraFrames > 0
    ? `default tail extends the render ${(extraFrames / plan.sampleRate).toFixed(3)}s beyond the last bar; pass maxSeconds or untilFrame to trim`
    : undefined
  return { plan, warning }
}

const badAudio = (id: unknown, field = "audio") => recoverable("BAD_AUDIO_ID", "Expected audio digest", {
  entity: { kind: "argument", id: field }, expected: "64-character lowercase sha256 hex of a WAV export or asset", actual: id,
  suggestions: ["Use the id returned by bounce, audition or contribution (not a path or file name)."] })

function restorationReport<T extends object>(report: T, includeSpectrum: boolean): T {
  if (includeSpectrum) return report
  const welch = (report as { welch?: unknown }).welch
  if (!welch || typeof welch !== "object" || Array.isArray(welch)) return report
  const { psdDbfs: _psdDbfs, ...metadata } = welch as Record<string, unknown>
  return { ...report, welch: metadata } as T
}

// The delivery gate (verify/review/deliver) reads the full master, including
// long renders past the 128 MiB analysis limit.
// ponytail: full decode; a streaming verify is the upgrade path if it hurts.
const DELIVER_MAX_BYTES = 1024 * 1024 ** 2

async function wavBytes(p: Project, id: string, exportedOnly = false, maxBytes = 128 * 1024 ** 2) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw badAudio(id)
  const wav = Bun.file(join(p.dir, "exports", `${id}.wav`))
  const file = exportedOnly || await wav.exists() ? wav : Bun.file(join(p.dir, "assets", id))
  if (file.size > maxBytes) throw Error(`Analyze a shorter range (${maxBytes / 1024 ** 2} MiB limit)`)
  const bytes = await file.bytes()
  if (digest(bytes) !== id) throw Error("Audio digest mismatch")
  return bytes
}

async function audio(p: Project, id: string, maxBytes?: number) {
  return decodeWav(await wavBytes(p, id, false, maxBytes))
}

function trackError(message: string, score: Score, ids: string[]) {
  const known = score.tracks.map(t => t.id)
  const sample = ids.slice(0, 20)
  const unknown = sample.filter(id => !known.includes(id))
  const dupes = sample.filter((id, i) => sample.indexOf(id) !== i)
  return recoverable("BAD_TRACKS", message, {
    entities: [...unknown.map(id => ({ kind: "track", id, problem: "unknown" })), ...dupes.map(id => ({ kind: "track", id, problem: "duplicate" }))],
    expected: known.slice(0, 32), total: known.length,
    suggestions: unknown.map(id => { const h = closest(id, known); return h ? `Use track ${h} instead of ${id}.` : `Track ${id} does not exist.` })
      .concat(dupes.length ? ["List each track once."] : []).slice(0, 8),
  })
}

let freezeIoHook: ((tmp: string, dest: string) => void) | undefined
export function setFreezeIoHookForTests(hook: typeof freezeIoHook): void { freezeIoHook = hook }

export class Soundloop {
  readonly sessions: Sessions
  readonly packages: Packages
  readonly jobs = new Jobs({ maxConcurrent: 1, maxBytes: 64 * 1024 ** 2 })
  private readonly stems = new StemCache()
  private readonly blocks = new BlockCache(16 * 1024 * 1024)
  private readonly transports = new Map<string, { t: NativeTransport; timing: string; fromBar: number; untilBar: number; rev: string }>()
  // ponytail: bounded LRU (64); values are also persisted under exports/.
  private readonly analyses = new Map<string, unknown>()
  private analysesSet(key: string, value: unknown): void {
    this.analyses.delete(key); this.analyses.set(key, value)
    if (this.analyses.size > 64) this.analyses.delete(this.analyses.keys().next().value!)
  }
  private analysesGet(key: string): unknown {
    const v = this.analyses.get(key)
    if (v !== undefined) { this.analyses.delete(key); this.analyses.set(key, v) }
    return v
  }
  private purgeAnalysesForSession(sessionId: string): void {
    let found = false
    try { found = existsSync(join(this.root, "sessions", sessionId)) } catch { /* ignore */ }
    // Keys are `${p.dir}:${...}`; p.dir ends with the session id.
    for (const k of [...this.analyses.keys()])
      if (k.startsWith(join(this.root, "sessions", sessionId) + ":") || k.includes(`:${sessionId}:`)) this.analyses.delete(k)
    void found
  }
  /** Cached root replacements for this host (invalidates if cwd changes). */
  private cachedRoots: [string, string][] | undefined
  private cachedRootsCwd = ""
  replacements(): [string, string][] {
    if (!this.cachedRoots || this.cachedRootsCwd !== process.cwd()) {
      this.cachedRootsCwd = process.cwd()
      this.cachedRoots = cachedRootReplacements(this.root)
    }
    return this.cachedRoots
  }

  readonly root: string
  private readonly pluginInventoryPath: string
  private readonly pluginBuildDir: string
  private readonly pluginHostPath: string
  private readonly pluginRoots: string[]
  private readonly presetsDir: string

  constructor(root: string, registry: Registry = {}) {
    this.root = root
    const pcfg = inventoryForHome(root)
    this.pluginInventoryPath = pcfg.inventoryPath
    this.pluginBuildDir = pcfg.buildDir
    this.pluginHostPath = pcfg.hostPath
    const envRoots = (process.env.SOUNDLOOP_PLUGIN_PATH ?? "").split(delimiter).map((x) => x.trim()).filter(Boolean)
    this.pluginRoots = envRoots.map((dir) => this.canonicalPluginRoot(dir))
    this.presetsDir = join(root, "presets")
    this.sessions = new Sessions(join(root, "sessions"))
    this.packages = new Packages({ cacheDir: join(root, "packages"), registry })
  }

  /** Host-lifetime cumulative stateful block-cache counters (not per render or per session). */
  private blockCacheStats() {
    return { lifetime: "host" as const, budget: this.blocks.budget, ...this.blocks.stats }
  }

  /** Native length/rate lookup for listening tools; undefined when the asset is not in the library. */
  private assetInfo(p: Project, revision: string): (asset: string) => { frames: number; sampleRate: number } | undefined {
    let lib: ReturnType<typeof library> | undefined
    return (asset) => {
      lib ??= library(p, revision)
      return lib.has(asset) ? lib.get(asset) : undefined
    }
  }

  /** The one render-input resolver every consumer uses (bounce, freeze, analysis, lab, live preview, stems):
   *  decoded sampler/audio-clip PCM, convolver IRs, multisampler packs (digest-verified against the lock),
   *  wavetables and the plugin runtime with trusted roots, pins and the project's objects dir. */
  renderInputs(p: Project, revision: string, rate = 48000): RenderInputs {
    return resolveRenderInputs(p, revision, rate, { readPack: (lock) => this.packages.read(lock), plugins: this.pluginRuntime(p) })
  }

  /** Probes use the same asset and pin checks with their own temporary chain and optional lock entries. */
  private probeInputs(p: Project, revision: string, probe: Probe): RenderInputs {
    const chain = probe.chain ?? []
    const devices: Device[] = [...(probe.source !== undefined ? [{ id: "probe-source", type: "dsl", source: probe.source, params: {}, ...(probe.tables ? { tables: probe.tables } : {}) }] : []), ...chain]
    return resolveRenderInputs(p, revision, 48000, {
      devices, packages: probe.packages, readPack: lock => this.packages.read(lock), plugins: this.pluginRuntime(p),
    })
  }

  /** Export `revision` as a .dawproject artifact; includeStems renders each track's post-fader tap, all from frame 0. */
  private async dawproject(p: Project, revision: string, a: Args) {
    const stems: Stem[] = []
    if (a.includeStems === true) {
      const score = p.read(revision)
      // audio-clip tracks need their decoded assets even to plan the length
      const options: BounceOptions = this.renderInputs(p, revision, 48000)
      const { plan } = planBounce(score, options, a.maxSeconds as number | undefined)
      if (score.tracks.length * plan.frames * 8 > 1024 ** 3) throw Error("dawproject: stems exceed 1 GiB; pass a smaller maxSeconds")
      for (const t of score.tracks) {
        const ch = await bounce(score, { ...options, tap: t.id, untilFrame: plan.untilFrame, cache: this.stems, blockCache: this.blocks })
        stems.push(stemOf(t.id, ch, plan.sampleRate))
      }
    }
    const out = exportDawproject(p, {
      revision, stems, title: a.title as string | undefined, artist: a.artist as string | undefined,
      attributions: this.packages.attributions(p.read(revision).packages ?? []),
    })
    const art = publish(p, out.archive, "dawproject")
    return { revision, ...art, ...out.summary, verification: out.verification }
  }

  /** Render aligned film stems and package WAVs + cues.json. */
  private async filmArchive(p: Project, revision: string, a: Args) {
    const score = p.read(revision)
    const tracks = a.tracks as string[] | undefined
    if (tracks && (!tracks.length || tracks.length > MAX_TRACKS || new Set(tracks).size !== tracks.length ||
        !tracks.every(id => typeof id === "string" && score.tracks.some(t => t.id === id))))
      throw trackError("film requires distinct track IDs, or omit tracks for the master", score, tracks.map(String))
    const ids = tracks ?? ["master"]
    const options = { ...this.renderInputs(p, revision, 48000), tap: ids[0] }
    const { plan } = planBounce(score, options, a.maxSeconds as number | undefined)
    if (!plan.frames || plan.frames * ids.length * 8 > 256 * 1024 ** 2)
      throw Error("film needs nonempty audio up to 256 MiB; select fewer tracks or reduce maxSeconds")
    const manifestIn = filmManifest(score, revision, ids, plan.frames, {
      ...(a.fps !== undefined ? { fps: a.fps } : {}),
      ...(a.startTimecode !== undefined ? { startTimecode: a.startTimecode } : {}),
      ...(a.roles !== undefined ? { roles: a.roles } : {}),
    })
    // One render keeps all stems in sync, even for a live plugin. The
    // renderer also enforces its own aggregate retained-tap memory budget.
    const { taps } = await bounceDetailed(score, { ...options, untilFrame: plan.untilFrame, cache: this.stems, blockCache: this.blocks }, ids)
    const built = ids.map((id, i) => {
      const channels = taps.get(id)
      if (!channels) throw Error(`film: renderer did not return stem ${id}`)
      if (channels[0].length !== plan.frames || channels[1].length !== plan.frames)
        throw Error(`film: stem ${id} length differs from the planned window`)
      const data = encodeWav(channels, 48000, "float32")
      const sha256 = digest(data)
      return { tap: id, data, sha256, name: `sl-${i}-${sha256}.wav` }
    })
    const manifestStems = manifestIn.stems.map((stem, i) => ({
      ...stem,
      source: built[i]!.name,
      filename: built[i]!.name,
      sha256: built[i]!.sha256,
    }))
    const manifestFiles = built.map((f) => f.name)
    const manifest = {
      ...manifestIn, files: manifestFiles, stems: manifestStems,
      attributions: this.packages.attributions(score.packages ?? []),
    }
    const json = (name: string, value: unknown) => ({ name, data: new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n") })
    const files = built.map((f) => ({ name: f.name, data: f.data, store: true }))
    const entries = [...files, json("cues.json", manifest)]
    const entryNames = new Set<string>()
    for (const entry of entries) {
      const parts = entry.name.split("/")
      if (!entry.name || entry.name.length > 512 || entry.name.includes("\\") ||
          /[\x00-\x1f\x7f]/.test(entry.name) || entry.name.startsWith("/") || /^[A-Za-z]:/.test(entry.name) ||
          parts.some((part) => !part || part === "." || part === "..") || entryNames.has(entry.name))
        throw Error(`film: unsafe or duplicate archive path ${JSON.stringify(entry.name)}`)
      entryNames.add(entry.name)
    }
    const archive = writeZip(entries)
    return {
      revision, ...publish(p, archive, "zip"), size: archive.length, stems: manifestStems, files: manifestFiles,
      frames: plan.frames, sampleRate: 48000,
      next: "Extract the WAV stems and cues.json; place each stem and marker using the timeline metadata, filenames and sha256 digests.",
    }
  }

  private pluginRuntime(p?: Project): PluginRuntimeOptions {
    const inventory = loadInventorySafe(this.pluginInventoryPath)
    return {
      inventory,
      trustedRoots: this.pluginRoots.length ? this.pluginRoots : inventory.trustedRoots,
      hostPath: this.pluginHostPath,
      objectsDir: p ? join(p.dir, "objects") : undefined,
    }
  }

  private pluginInventory(): Inventory {
    if (!existsSync(this.pluginInventoryPath))
      throw new Error(`no plugin inventory at ${this.pluginInventoryPath}; run plugins.scan first`)
    return loadInventorySafe(this.pluginInventoryPath)
  }

  private canonicalPluginRoot(dir: string): string {
    if (typeof dir !== "string" || !dir.trim()) throw new Error("plugin root must be a non-empty directory")
    const abs = resolve(dir)
    let real: string
    try { real = realpathSync(abs) } catch { throw new Error(`plugin root not found: ${basename(abs)}`) }
    if (!statSync(real).isDirectory()) throw new Error(`plugin root is not a directory: ${basename(real)}`)
    return real
  }

  /** Local-only plugin scan. Trusted roots come from SOUNDLOOP_PLUGIN_PATH or the CLI. */
  async scanPluginsLocal(dirs?: string[]): Promise<unknown> {
    try {
      const canBuild = existsSync(join(PLUGIN_SOURCE_DIR, "host", "clap_host.rs"))
      const missingClap = !existsSync(this.pluginHostPath)
      if (missingClap && !canBuild)
        throw recoverable("MISSING_NATIVE_HOST", "The standalone CLI requires prebuilt plugin hosts.", {
          suggestions: ["Build the hosts from source with buildPlugins and install clap-host and optional vst3-host under SOUNDLOOP_HOME/plugins-build (use .exe on Windows)."],
        })
      if (missingClap || (canBuild && !existsSync(hostPathFor("vst3", this.pluginHostPath)) && hasPluginCompiler())) {
        buildPlugins({ cacheDir: this.pluginBuildDir })
      }
      const roots = dirs !== undefined ? dirs.map((d) => this.canonicalPluginRoot(d))
        : this.pluginRoots.length > 0 ? this.pluginRoots : undefined
      const inv = await scanHostPlugins({
        hostPath: this.pluginHostPath,
        ...(roots !== undefined ? { clapDirs: roots, vst3Dirs: roots, lv2Dirs: roots } : {}),
        inventoryPath: this.pluginInventoryPath,
        timeoutMs: 4000,
      })
      return {
        updatedAt: inv.updatedAt,
        total: inv.plugins.length,
        plugins: inv.plugins.map((entry) => projectPluginRecord(entry, "plugin")),
        blocklist: inv.blocklist.map((entry) => projectPluginRecord(entry, "scan")),
      }
    } catch (error) {
      throw projectError(error, cachedRootReplacements(this.root))
    }
  }

  private async freezeTrack(p: Project, a: Args): Promise<unknown> {
    const trackId = a.track as string
    const base = a.base as string
    const requestId = a.requestId as string
    const score = p.read(base)
    const track = score.tracks.find((t) => t.id === trackId)
    if (!track) throw Error(`no track ${trackId}`)
    if (track.frozen) throw Error(`track ${trackId} is already frozen; thaw it first`)
    const existingChain = score.chains?.find((c) => c.owner === trackId)
    const hasEffects = (existingChain?.order ?? []).some((id) => {
      const d = score.devices?.find((x) => x.id === id)
      return d !== undefined && deviceKind(d, this.pluginRuntime(p)) !== "instrument"
    })
    const incomingTracks = score.tracks.filter((t) => t.id !== trackId && t.output === trackId)
    const incomingBuses = (score.buses ?? []).filter((b) => b.output === trackId)
    const incomingReturns = (score.returns ?? []).filter((r) => r.output === trackId)
    const incomingOutputs = [
      ...incomingTracks.map((t) => `track ${t.id}`),
      ...incomingBuses.map((b) => `bus ${b.id}`),
      ...incomingReturns.map((r) => `return ${r.id}`),
    ]
    if (incomingOutputs.length > 0 && hasEffects)
      throw Error(`freeze: track ${trackId} has incoming routing from ${incomingOutputs.join(", ")} through insert effects; route it through a send`)
    const incomingSendIds = new Set((score.sends ?? []).filter((s) => s.to === trackId).map((s) => s.id))
    const incomingSends = (score.sends ?? []).filter((s) => s.to === trackId).map((s) => structuredClone(s))
    const redirectedTrack = new Set(incomingTracks.map((t) => t.id))
    const redirectedBus = new Set(incomingBuses.map((b) => b.id))
    const redirectedReturn = new Set(incomingReturns.map((r) => r.id))
    const sr = 48000
    const options: BounceOptions = { tap: trackId, ...this.renderInputs(p, base, sr) }
    // Freeze at the pre-fader post-insert tap: neutralize this track's static
    // fader/pan and gainDb/pan target automation during the capture, so they stay in the
    // score and apply exactly once to the frozen sampler afterwards. Expressive
    // controller lanes (cc1/cc11/cc64/pitchBend) drive the instrument, so they
    // are rendered into the asset, removed while frozen and restored on thaw. Incoming
    // direct outputs with no insert effects stay routed and are excluded from
    // the capture, so they are added once after thaw/freeze; incoming sends are
    // baked and removed while frozen.
    const otherSolo = score.tracks.some((t) => t.id !== trackId && t.solo)
    const renderScore: Score = {
      ...score,
      tracks: score.tracks.map((t) => t.id === trackId
        ? { ...t, gainDb: 0, pan: 0, mute: false, solo: !!(t.solo || otherSolo) }
        : redirectedTrack.has(t.id) ? { ...t, output: "premaster" } : t),
      buses: score.buses?.map((b) => redirectedBus.has(b.id) ? { ...b, output: "premaster" } : b),
      returns: score.returns?.map((r) => redirectedReturn.has(r.id) ? { ...r, output: "premaster" } : r),
      automation: (score.automation ?? []).filter((l) =>
        !(l.target?.kind === "track" && l.target.id === trackId && !isTrackControl(l.target.parameter))),
    }
    const { tapEndTick: endTick, tapTailMs: bakedTailMs } = bouncePlan(renderScore, options)
    const channels = await bounce(renderScore, { ...options, cache: this.stems, blockCache: this.blocks })
    const wav = encodeWav(channels, sr, "float32")
    const assetHash = digest(wav)
    const frames = channels[0].length
    const ticks = frozenPatternTicks(frames, score, sr)
    if (ticks > 0x0fffffff) throw Error(`frozen track ${trackId} is too long for one pattern (${ticks} ticks)`)
    let patternId = `frozen-${trackId}`
    while (score.patterns.some((x) => x.id === patternId)) patternId += "-x"
    let samplerId = `frozen-${trackId}`
    while ((score.devices ?? []).some((d) => d.id === samplerId)) samplerId += "-x"
    let createdChain: string | undefined
    if (!existingChain) {
      createdChain = `frozen-chain-${trackId}`
      while (score.chains?.some((c) => c.id === createdChain)) createdChain += "-x"
    }
    const chain = existingChain
      ? { id: existingChain.id, owner: trackId, order: [samplerId] }
      : { id: createdChain!, owner: trackId, order: [samplerId] }
    const chainDeviceIds = new Set(existingChain?.order ?? [])
    // Insert device automation is baked into the asset; send automation of
    // baked incoming sends is baked too. Remove those lanes while frozen and
    // restore them on thaw.
    const bakedAutomation = (score.automation ?? []).filter((l) =>
      (l.device !== undefined && chainDeviceIds.has(l.device)) ||
      (l.target?.kind === "track" && l.target.id === trackId && isTrackControl(l.target.parameter)) ||
      (l.target?.kind === "send" && incomingSendIds.has(l.target.id))).map((l) => structuredClone(l))
    const frozenTracks = score.tracks.filter((t): t is typeof t & { frozen: FrozenTrack } => t.frozen !== undefined)
    // Propagate original array existence through overlapping freezes: arrays
    // created only by another still-frozen track must still be unset on thaw.
    let assetsExisted = score.assets !== undefined
    if (assetsExisted && frozenTracks.length > 0 && frozenTracks.every((t) => t.frozen.assetsExisted === false))
      assetsExisted = score.assets!.some((a) =>
        !frozenTracks.some((t) => t.frozen.assetsExisted === false && t.frozen.asset === a.hash))
    let devicesExisted = score.devices !== undefined
    if (devicesExisted && frozenTracks.length > 0 && frozenTracks.every((t) => t.frozen.devicesExisted === false))
      devicesExisted = score.devices!.some((d) =>
        !frozenTracks.some((t) => t.frozen.devicesExisted === false && t.frozen.sampler === d.id))
    let chainsExisted = score.chains !== undefined
    if (chainsExisted && frozenTracks.length > 0 && frozenTracks.every((t) => t.frozen.chainsExisted === false))
      chainsExisted = score.chains!.some((c) =>
        !frozenTracks.some((t) => t.frozen.chainsExisted === false && t.frozen.createdChain === c.id))
    const frozen: FrozenTrack = {
      chain: existingChain ? { id: existingChain.id, owner: existingChain.owner, order: [...existingChain.order] } : null,
      ...(createdChain ? { createdChain } : {}),
      sampler: samplerId,
      asset: assetHash,
      pattern: patternId,
      endTick,
      bakedTailMs,
      clips: structuredClone(track.clips),
      ...(track.audioClips?.length ? { audioClips: structuredClone(track.audioClips) } : {}),
      ...(track.gainDb !== undefined ? { gainDb: track.gainDb } : {}),
      ...(track.pan !== undefined ? { pan: track.pan } : {}),
      ...(bakedAutomation.length
        ? { bakedAutomation, automationOrder: (score.automation ?? []).map((l) => l.id) }
        : {}),
      ...(incomingSends.length
        ? { incomingSends, sendOrder: (score.sends ?? []).map((s) => s.id) }
        : {}),
      assetsExisted,
      devicesExisted,
      chainsExisted,
    }
    const { audioClips: _baked, ...unbaked } = track // the baked sampler already carries the audio layer
    const newTrack = {
      ...unbaked,
      clips: [{ pattern: patternId, at: 0, repeats: 1, transpose: 0 }],
      frozen,
    }
    const remove: NonNullable<EditInput["remove"]> = [
      ...bakedAutomation.map((l) => ({ kind: "automation" as const, id: l.id })),
      ...incomingSends.map((s) => ({ kind: "send" as const, id: s.id })),
    ]
    // Asset publication and revision commit share one project lock/transaction:
    // stale/conflicted/failed freezes never publish orphaned audio.
    const revision = p.editWithAssets({
      base, requestId,
      replace: [
        { kind: "asset", id: assetHash, hash: assetHash, meta: { source: "freeze", role: "frozen", tags: ["frozen"] } },
        { kind: "pattern", id: patternId, length: ticks, notes: [{ id: "frozen-note", at: 0, duration: ticks, pitch: 60, velocity: 127 }] },
        // The baked audio was rendered from the built-in text resolved above: keep that exact text for thaw.
        ...patchPins(score, existingChain?.order ?? []),
        { kind: "device", id: samplerId, type: "stock.sampler", asset: assetHash, params: { rootPitch: 60, attackMs: 0, releaseMs: 0, loop: false, gainDb: 0, velocityCurve: 1 } },
        { kind: "chain", ...chain },
        { kind: "track", ...newTrack },
      ],
      ...(remove.length ? { remove } : {}),
    }, [{ hash: assetHash, bytes: wav }], freezeIoHook ? { onPublish: freezeIoHook } : {})
    return { revision, track: trackId, asset: assetHash, sampler: samplerId, pattern: patternId }
  }

  private async consolidateTrack(p: Project, a: Args): Promise<unknown> {
    const trackId = a.track as string, base = a.base as string, requestId = a.requestId as string
    const score = p.read(base)
    const track = score.tracks.find((t) => t.id === trackId)
    if (!track) throw Error(`no track ${trackId}`)
    if (track.frozen) throw Error(`track ${trackId} is frozen; thaw it first`)
    if (!track.audioClips?.some((c) => !c.muted))
      throw Error(`consolidate: track ${trackId} has no sounding audio clips (MIDI tracks: use freeze)`)
    const sr = 48000
    const samples = samplerInputs(p, base, sr)
    const layer = renderAudioTrack(score, track, sr, (asset) => samples.get(audioKey(asset)))!
    const wav = encodeWav([layer.left, layer.right], sr, "float32")
    const asset = digest(wav)
    let clipId = `consolidated-${trackId}`
    while (track.audioClips.some((c) => c.id === clipId)) clipId += "-x"
    const clip: AudioClip = { id: clipId, asset, anchor: { frame: layer.start } }
    const revision = p.editWithAssets({
      base, requestId,
      replace: [
        { kind: "asset", id: asset, hash: asset, meta: { source: "consolidate", role: "consolidated", tags: ["consolidated"] } },
        { kind: "track", ...track, audioClips: [clip] },
      ],
    }, [{ hash: asset, bytes: wav }])
    return { revision, track: trackId, asset, clip: clipId, startFrame: layer.start, frames: layer.left.length, sampleRate: sr }
  }

  private thawTrack(p: Project, a: Args): unknown {
    const trackId = a.track as string
    const base = a.base as string
    const requestId = a.requestId as string
    const score = p.read(base)
    const track = score.tracks.find((t) => t.id === trackId)
    if (!track) throw Error(`no track ${trackId}`)
    const frozen = track.frozen
    if (!frozen) throw Error(`track ${trackId} is not frozen`)
    const restored: Record<string, unknown> = {
      ...track,
      clips: structuredClone(frozen.clips),
    }
    delete restored.frozen
    if (frozen.audioClips) restored.audioClips = structuredClone(frozen.audioClips)
    delete restored.gainDb
    delete restored.pan
    if (frozen.gainDb !== undefined) restored.gainDb = frozen.gainDb
    if (frozen.pan !== undefined) restored.pan = frozen.pan
    const replace: Record<string, unknown>[] = [{ kind: "track", ...restored }]
    if (frozen.chain) replace.push({ kind: "chain", ...frozen.chain })
    // Chains frozen before devices were pinned still name built-ins: pin them as they go live again.
    replace.push(...patchPins(score, frozen.chain?.order ?? []) as unknown as Record<string, unknown>[])
    for (const lane of frozen.bakedAutomation ?? []) replace.push({ kind: "automation", ...structuredClone(lane) })
    for (const send of frozen.incomingSends ?? []) replace.push({ kind: "send", ...structuredClone(send) })
    const assetStillReferenced = (score.devices ?? []).some((d) => d.id !== frozen.sampler && d.asset === frozen.asset) ||
      score.tracks.some((t) => t.id !== trackId && t.frozen?.asset === frozen.asset)
    const remove = [
      { kind: "device", id: frozen.sampler },
      { kind: "pattern", id: frozen.pattern },
      ...(!assetStillReferenced ? [{ kind: "asset", id: frozen.asset }] : []),
      ...(!frozen.chain && frozen.createdChain ? [{ kind: "chain", id: frozen.createdChain }] : []),
    ]
    const unset: UnsetKey[] = []
    if (frozen.assetsExisted === false) unset.push("assets")
    if (frozen.devicesExisted === false) unset.push("devices")
    if (frozen.chainsExisted === false) unset.push("chains")
    const mergeOrder = (saved: string[] | undefined, kept: { id: string }[], restored: { id: string }[]): string[] | undefined => {
      if (saved === undefined) return undefined
      const pending = new Set([...kept.map((r) => r.id), ...restored.map((r) => r.id)])
      const out: string[] = []
      for (const id of saved) if (pending.delete(id)) out.push(id)
      for (const row of kept) if (pending.delete(row.id)) out.push(row.id)
      for (const row of restored) if (pending.delete(row.id)) out.push(row.id)
      return out
    }
    const order: NonNullable<EditInput["order"]> = {}
    const automationOrder = mergeOrder(frozen.automationOrder, score.automation ?? [], frozen.bakedAutomation ?? [])
    if (automationOrder) order.automation = automationOrder
    const sendOrder = mergeOrder(frozen.sendOrder, score.sends ?? [], frozen.incomingSends ?? [])
    if (sendOrder) order.send = sendOrder
    const revision = p.edit({
      base, requestId, replace: replace as never[], remove: remove as never[],
      ...(unset.length ? { unset } : {}),
      ...(Object.keys(order).length ? { order } : {}),
    })
    return { revision, track: trackId, restored: true }
  }

  private async ensure(score: Score) {
    const pkg = await this.packages.ensure(score.packages ?? [])
    const runtime = this.pluginRuntime()
    const devices = new Map((score.devices ?? []).map((d) => [d.id, d]))
    const liveIds = new Set<string>()
    for (const c of score.chains ?? []) for (const id of c.order) liveIds.add(id)
    const verify = (d: Device) => resolveVerified(d.plugin ?? "", {
      ...runtime, deviceId: d.id, pinnedDigest: d.binaryDigest,
    })
    const missingPlugins: { id: string; plugin: string; device: string; kind: "plugin" }[] = []
    const mismatched: { device: string; plugin: string; expected: string; actual: string | null }[] = []
    for (const id of liveIds) {
      const d = devices.get(id)
      if (d?.type !== "plugin") continue
      try { verify(d) } catch (error) {
        const e = error as { code?: string; expected?: string; actual?: string }
        if (e.code === "PLUGIN_MISMATCH" && e.expected)
          mismatched.push({ device: d.id, plugin: d.plugin ?? "", expected: e.expected, actual: e.actual ?? null })
        else if (e.code === "PLUGIN_MISSING" || e.code === "UNSUPPORTED")
          missingPlugins.push({ id: d.plugin ?? "", plugin: d.plugin ?? "", device: d.id, kind: "plugin" })
        else throw error
      }
    }
    const frozenDependencies: { device: string; plugin: string; track: string; available: boolean }[] = []
    for (const t of score.tracks) {
      for (const id of t.frozen?.chain?.order ?? []) {
        const d = devices.get(id)
        if (d?.type !== "plugin") continue
        let available = false
        try { verify(d); available = true } catch { /* thaw requires this dependency */ }
        frozenDependencies.push({ device: d.id, plugin: d.plugin ?? "", track: t.id, available })
      }
    }
    return {
      ...pkg,
      ok: pkg.ok && missingPlugins.length === 0 && mismatched.length === 0,
      missing: [...pkg.missing, ...missingPlugins],
      mismatched,
      frozenDependencies,
    }
  }

  private async referenceReport(p: Project, revision: string, audioId: string, refId: string, summaryOnly: boolean) {
    if (!/^[a-f0-9]{64}$/.test(refId)) throw Error("Expected reference audio digest")
    const key = digest(canonical({ revision, audioId, refId, summaryOnly, analysisVersion: INSPECT_VERSION }))
    return this.analysis(p, `reference:${key}`, `${key}.reference.json`, async () => {
      const mix = await audio(p, audioId), ref = await audio(p, refId)
      if (mix.sampleRate !== ref.sampleRate) throw Error("Reference comparison requires matching sample rates")
      if (mix.channels.length > 2 || ref.channels.length > 2) throw Error("Reference comparison requires mono or stereo audio")
      const score = p.read(revision), sampleRate = mix.sampleRate
      let sections: ReturnType<typeof perception.fingerprintBars>["sections"] | undefined
      try {
        sections = perception.fingerprintBars(mix.channels, { sampleRate, bpm: score.bpm, bpmHint: score.bpm,
          sectionBars: score.sections?.length ? sectionBarsOf(score) : undefined, sections: score.sections,
          meter: meterAtTick(0, score), barStartFrames: scoreBarStartFrames(score, sampleRate, mix.channels[0].length) }).sections
      } catch { /* inferred sections are optional context */ }
      return compareReference(mix.channels, ref.channels, { sampleRate, sections, summaryOnly })
    })
  }

  private async analysis<T>(p: Project, key: string, file: string, compute: () => T | Promise<T>): Promise<T> {
    const memoKey = `${p.dir}:${key}`
    const hit = this.analysesGet(memoKey)
    if (hit !== undefined) return hit as T
    const dir = join(p.dir, "exports")
    const disk = join(dir, file)
    if (existsSync(disk)) {
      try {
        const value = JSON.parse(readFileSync(disk, "utf8")) as T
        this.analysesSet(memoKey, value)
        return value
      } catch {}
    }
    const value = await compute()
    this.analysesSet(memoKey, value)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(disk, JSON.stringify(value))
    } catch {}
    return value
  }

  private async trackFingerprints(
    p: Project, revision: string, score: Score, trackIds?: string[], analyzeNotes = false,
  ) {
    const byId = new Map(score.tracks.map((t) => [t.id, t]))
    let ids: string[]
    if (trackIds === undefined) ids = score.tracks.map((t) => t.id)
    else {
      ids = [...trackIds]
      for (const id of ids)
        if (!byId.has(id)) throw Error(`timbre: missing track ${id}`)
    }
    if (ids.length === 0) return []
    const notes = new Map(analyzeNotes ? expandScore(score).map(t => [t.id, t.notes] as const) : [])
    const profiles = new Map<string, ReturnType<typeof harmonicProfile>>()
    const cues = new Map<string, ReturnType<typeof hearing>>()
    // One tap at a time: each track's audio is fingerprinted, then released.
    const fingerprints = new Map<string, TimbreFingerprint>()
    await analyzeEachTap(score, { ...this.renderInputs(p, revision, 48000), cache: this.stems, blockCache: this.blocks }, ids,
      (id, channels, plan) => {
        fingerprints.set(id, timbreFingerprint(channels, plan.sampleRate))
        if (analyzeNotes) cues.set(id, hearing(channels, plan.sampleRate))
        if (analyzeNotes && !byId.get(id)?.frozen)
          profiles.set(id, harmonicProfile(channels, plan.sampleRate,
            (tick) => scoreTickToFrame(tick, score, plan.sampleRate), notes.get(id)!, 4))
      })
    return ids.map((id) => ({ id, fingerprint: fingerprints.get(id)!, harmonics: profiles.get(id) ?? null, hearing: cues.get(id) }))
  }

  private async master(p: Project, a: Args): Promise<unknown> {
    const base = a.base as string
    const requestId = a.requestId as string
    const targetLufs = a.targetLufs as number
    if (!Number.isFinite(targetLufs)) throw Error(`master: targetLufs must be finite, got ${String(targetLufs)}`)
    const ceilingDbtp = a.ceilingDbtp === undefined ? -1 : a.ceilingDbtp as number
    if (!Number.isFinite(ceilingDbtp) || ceilingDbtp < -12 || ceilingDbtp > 0)
      throw Error(`master: ceilingDbtp must be in -12..0, got ${String(ceilingDbtp)}`)
    const maxIterations = a.maxIterations === undefined ? 4 : a.maxIterations as number
    if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 12)
      throw Error(`master: maxIterations must be an integer in 1..12, got ${String(maxIterations)}`)
    const MB_PRESETS: Record<string, Record<string, number | string | boolean>> = {
      gentle: { bands: "3", lowHz: 150, highHz: 5000, mix: 1,
        band1ThresholdDb: -24, band1Ratio: 2, band1AttackMs: 20, band1ReleaseMs: 150, band1MakeupDb: 0,
        band2ThresholdDb: -24, band2Ratio: 2, band2AttackMs: 20, band2ReleaseMs: 150, band2MakeupDb: 0,
        band3ThresholdDb: -24, band3Ratio: 2, band3AttackMs: 20, band3ReleaseMs: 150, band3MakeupDb: 0 },
      glue: { bands: "3", lowHz: 120, highHz: 6000, mix: 1,
        band1ThresholdDb: -20, band1Ratio: 3, band1AttackMs: 30, band1ReleaseMs: 200, band1MakeupDb: 0,
        band2ThresholdDb: -20, band2Ratio: 3, band2AttackMs: 30, band2ReleaseMs: 200, band2MakeupDb: 0,
        band3ThresholdDb: -20, band3Ratio: 2, band3AttackMs: 10, band3ReleaseMs: 120, band3MakeupDb: 0 },
    }
    const msEqParams = a.midSideEq === undefined ? undefined : a.midSideEq as Record<string, number | string | boolean>
    if (msEqParams !== undefined && (typeof msEqParams !== "object" || msEqParams === null || Array.isArray(msEqParams)))
      throw Error(`master: midSideEq must be an object of stock.eq band params, got ${String(a.midSideEq)}`)
    const mbRaw = a.multiband
    const mbParams: Record<string, number | string | boolean> | undefined =
      mbRaw === undefined ? undefined
      : typeof mbRaw === "string" ? MB_PRESETS[mbRaw]
      : (typeof mbRaw === "object" && mbRaw !== null && !Array.isArray(mbRaw) ? mbRaw as Record<string, number | string | boolean> : undefined)
    if (mbRaw !== undefined && mbParams === undefined)
      throw Error(`master: multiband must be "gentle", "glue" or a stock.multiband params object, got ${JSON.stringify(mbRaw)}`)
    // resolveParams silently defaults invalid values, so validate stage params first and
    // reject anything describe() would not accept instead of committing silent defaults.
    const validateStage = (type: string, params: Record<string, number | string | boolean> | undefined, arg: string): void => {
      if (params === undefined) return
      const spec = describe(type)?.params ?? []
      const known = new Map(spec.map((s) => [s.name, s]))
      for (const [k, v] of Object.entries(params)) {
        const s = known.get(k)
        const err = s ? paramError(s, v, 120) : `${k} is not a ${type} parameter`
        if (err !== undefined) throw recoverable("INVALID_ARGUMENT", `master: ${arg}.${k}: ${err}`, {
          entity: { kind: "argument", id: arg, tool: "master" }, expected: s ? `${s.name} (${s.min}..${s.max}${s.unit ? ` ${s.unit}` : ""})` : Object.keys(Object.fromEntries(spec.map((x) => [x.name, x]))).join(", "),
          actual: v, suggestions: [`Remove ${arg}.${k} or send a valid ${type} value.`] })
      }
    }
    validateStage("stock.eq", msEqParams, "midSideEq")
    validateStage("stock.multiband", mbParams, "multiband")
    const score = p.read(base)
    const devices = score.devices ?? []
    const chains = score.chains ?? []
    const masterChain = chains.find((c) => c.owner === "master")
    const usedDeviceIds = new Set(devices.map((d) => d.id))
    const usedChainIds = new Set(chains.map((c) => c.id))
    let limiter: Device | undefined
    if (masterChain && masterChain.order.length > 0) {
      const lastId = masterChain.order[masterChain.order.length - 1]
      const last = devices.find((d) => d.id === lastId)
      if (last?.type === "stock.limiter") limiter = last
    }
    let limiterId: string
    if (limiter) limiterId = limiter.id
    else {
      limiterId = "master-limiter"
      for (let i = 2; usedDeviceIds.has(limiterId); i++) limiterId = `master-limiter-${i}`
    }
    let chainId: string
    let chainOrder: string[]
    if (masterChain) {
      chainId = masterChain.id
      chainOrder = [...masterChain.order]
      if (!limiter) chainOrder.push(limiterId)
    } else {
      chainId = "master-rack"
      for (let i = 2; usedChainIds.has(chainId); i++) chainId = `master-rack-${i}`
      chainOrder = [limiterId]
    }
    // Optional pre-limiter stages (default off: the chain stays bit-identical).
    // Re-running master with stages appends fresh IDs (master-ms-eq-2, ...); existing
    // stage devices are left in place rather than replaced.
    // Inserted after any existing master devices except a trailing limiter, so
    // the premaster cache (bouncePremaster strips only the final limiter) still
    // renders them once and the LUFS solver iterates only the limiter stage.
    const stageDevices: Device[] = []
    const stageIds: string[] = []
    const freshId = (baseId: string): string => {
      let id = baseId
      for (let i = 2; usedDeviceIds.has(id) || stageIds.includes(id); i++) id = `${baseId}-${i}`
      return id
    }
    if (msEqParams !== undefined) {
      const id = freshId("master-ms-eq")
      stageDevices.push({ id, type: "stock.eq", params: resolveParams("stock.eq", msEqParams) })
      stageIds.push(id)
    }
    if (mbParams !== undefined) {
      const id = freshId("master-multiband")
      stageDevices.push({ id, type: "stock.multiband", params: resolveParams("stock.multiband", mbParams) })
      stageIds.push(id)
    }
    if (stageIds.length) {
      const limAt = chainOrder.lastIndexOf(limiterId)
      if (limAt === chainOrder.length - 1) chainOrder.splice(limAt, 0, ...stageIds)
      else chainOrder.push(...stageIds)
    }
    const chain = { id: chainId, owner: "master", order: chainOrder }
    const initialParams = resolveParams("stock.limiter", limiter?.params ?? { ceilingDbtp: ceilingDbtp })
    const initialGain = Math.max(-24, Math.min(24, typeof initialParams.inputGainDb === "number" ? initialParams.inputGainDb : 0))
    const limiterAt = (gainDb: number): Device => ({
      id: limiterId, type: "stock.limiter",
      params: { ...(limiter?.params ?? {}), ceilingDbtp, inputGainDb: Math.round(gainDb * 1000) / 1000 },
    })
    const makeScore = (gainDb: number): Score => {
      const nextDevices = [...devices, ...stageDevices]
      const nextChains = [...chains]
      const dev = limiterAt(gainDb)
      const di = nextDevices.findIndex((d) => d.id === limiterId)
      if (di >= 0) nextDevices[di] = dev
      else nextDevices.push(dev)
      const ci = nextChains.findIndex((c) => c.owner === "master")
      if (ci >= 0) nextChains[ci] = chain
      else nextChains.push(chain)
      return { ...score, devices: nextDevices, chains: nextChains }
    }
    const renderOptions: BounceOptions = { ...this.renderInputs(p, base), cache: this.stems, blockCache: this.blocks }
    if (maxIterations > 1) assertMultiPassDeterministic(makeScore(initialGain), renderOptions)
    const toleranceLu = 0.3
    type Measured = { gain: number; lufs: number; truePeak: number | undefined }
    const lufsCompliant = (m: Measured): boolean => Math.abs(m.lufs - targetLufs) <= toleranceLu
    const peakCompliant = (m: Measured): boolean => typeof m.truePeak === "number" && m.truePeak <= ceilingDbtp + 1e-9
    const compliant = (m: Measured): boolean => lufsCompliant(m) && peakCompliant(m)
    const better = (m: Measured, best: Measured | undefined): boolean => best === undefined ||
      (compliant(m) && !compliant(best)) ||
      (compliant(m) === compliant(best) && Math.abs(m.lufs - targetLufs) < Math.abs(best.lufs - targetLufs))
    const round3 = (x: number): number => Math.round(x * 1000) / 1000
    // Secant step on loudness vs limiter input gain; undefined when stalled.
    const nextGain = (hist: { gain: number; lufs: number }[]): number | undefined => {
      const cur = hist[hist.length - 1]!
      let next = cur.gain + (targetLufs - cur.lufs)
      if (hist.length > 1) {
        const prev = hist[hist.length - 2]!
        const slope = (cur.lufs - prev.lufs) / (cur.gain - prev.gain)
        if (Math.abs(slope) > 0.05 && Number.isFinite(slope)) next = cur.gain + (targetLufs - cur.lufs) / slope
      }
      next = round3(Math.max(-24, Math.min(24, next)))
      return !Number.isFinite(next) || Math.abs(next - cur.gain) < 1e-4 ? undefined : next
    }
    // Authoritative measurement: a full bounce of exactly the score that
    // would be committed. Only these decide compliance and feed the report,
    // so the committed audio, meters and telemetry always agree.
    const measure = async (gainDb: number) => {
      const rendered = await bounceDetailed(makeScore(gainDb), renderOptions, ["premaster"])
      const metrics = perception.tapMetrics(rendered.taps.get("master")!, rendered.plan.sampleRate)
      if (metrics.lufs.value === undefined)
        throw Error(`master: cannot measure LUFS (${metrics.lufs.reason ?? "unknown"})`)
      return { gain: gainDb, lufs: metrics.lufs.value, truePeak: metrics.truePeakDbtp.value, rendered, metrics }
    }
    let gain = round3(initialGain)
    // Cached search (multi-pass only, which the determinism guard covers):
    // render the limiter input once and iterate the gain solve on masterFinish.
    // Its result only seeds the authoritative pass.
    const cacheReason = maxIterations === 1
      ? "single pass"
      : masterCacheUnsupported(makeScore(initialGain))
    const predicted: { gain: number; lufs: number; truePeakDbtp: number | null }[] = []
    if (cacheReason === undefined) {
      const cached = await bouncePremaster(makeScore(initialGain), renderOptions)
      if (!cached) throw Error("master: no premaster to cache (master rack empty)")
      const sr = cached.plan.sampleRate
      const lookaheadMs = typeof initialParams.lookaheadMs === "number" ? initialParams.lookaheadMs : 4
      const releaseMs = typeof initialParams.releaseMs === "number" ? initialParams.releaseMs : 100
      let bestPredicted: Measured | undefined
      for (let i = 0; i < maxIterations; i++) {
        const done = masterFinish(cached.channels, sr, { gainDb: gain, ceilingDbtp, lookaheadMs, releaseMs, continuation: cached.continuation })
        const m = perception.tapMetrics(done.channels, sr)
        if (m.lufs.value === undefined) break // the authoritative pass reports why
        const measured = { gain, lufs: m.lufs.value, truePeak: m.truePeakDbtp.value }
        predicted.push({ gain, lufs: measured.lufs, truePeakDbtp: measured.truePeak ?? null })
        if (better(measured, bestPredicted)) bestPredicted = measured
        if (compliant(measured)) { bestPredicted = measured; break }
        const next = nextGain(predicted)
        if (next === undefined) break
        gain = next
      }
      if (bestPredicted) gain = bestPredicted.gain
    }
    const history: { gain: number; lufs: number }[] = []
    let best: Awaited<ReturnType<typeof measure>> | undefined
    for (let i = 0; i < maxIterations; i++) {
      const measured = await measure(gain)
      history.push({ gain, lufs: measured.lufs })
      if (better(measured, best)) best = measured
      if (compliant(measured)) { best = measured; break }
      if (i === maxIterations - 1) break
      const next = nextGain(history)
      if (next === undefined) break
      gain = next
    }
    let final = best!
    const finalGain = round3(final.gain)
    if (finalGain !== final.gain) final = await measure(finalGain)
    const sr = final.rendered.plan.sampleRate
    const finalMetrics = final.metrics
    // history lists authoritative full bounces; predicted lists cached finishes that only seeded them.
    const search = cacheReason === undefined
      ? { cached: true, predicted }
      : { cached: false, reason: cacheReason, predicted }
    const lufs = finalMetrics.lufs.value ?? null
    const lraLu = finalMetrics.lraLu
    const truePeakDbtp = finalMetrics.truePeakDbtp.value ?? null
    const failures: string[] = []
    if (lufs === null || Math.abs(lufs - targetLufs) > toleranceLu)
      failures.push(`LUFS ${lufs ?? "unmeasurable"} outside ${targetLufs} ±${toleranceLu}`)
    if (truePeakDbtp === null || truePeakDbtp > ceilingDbtp + 1e-9)
      failures.push(`true peak ${truePeakDbtp ?? "unmeasurable"} dBTP exceeds ceiling ${ceilingDbtp} dBTP`)
    const t = final.rendered.telemetry[limiterId]
    // Telemetry gainReductionDb is positive dB of reduction for every device.
    const nodeOf = new Map<string, string>()
    for (const c of [...chains.filter(c => c.owner === "premaster"), chain]) for (const id of c.order) nodeOf.set(id, c.owner)
    const dynamics = dynamicsReport(Object.entries(final.rendered.telemetry).filter(([devId]) => nodeOf.has(devId))
      .map(([devId, tel]) => ({ id: devId, node: nodeOf.get(devId), type: tel.type, windows: tel.windows })),
      { focus: new Set(nodeOf.keys()) })
    const gainReduction = {
      maxDb: t?.max.gainReductionDb ?? null,
      meanDb: t?.mean.gainReductionDb ?? null,
      activeShare: t?.activeShare ?? null,
      telemetry: t ? withoutWindows(t) : null,
      ...(dynamics ? { dynamics } : {}),
    }
    const limiterInfo = { id: limiterId, inputGainDb: finalGain, ceilingDbtp, sourceGainDb: initialGain }
    const preCentroid = perception.spectralCentroidHz(final.rendered.taps.get("premaster")!, sr)
    const postCentroid = perception.spectralCentroidHz(final.rendered.taps.get("master")!, sr)
    const ratio = preCentroid !== null && postCentroid !== null && preCentroid > 0 ? postCentroid / preCentroid : null
    const masterDevices = [...chains.filter(c => c.owner === "premaster"), chain].flatMap(c => c.order)
      .map(id => ({ id, type: id === limiterId ? "stock.limiter" : stageDevices.find(d => d.id === id)?.type ?? devices.find(d => d.id === id)?.type ?? "" }))
    const mastering = masteringEvidence(final.rendered.taps.get("premaster")!, final.rendered.taps.get("master")!, sr,
      limiterId, final.rendered.telemetry, masterDevices, ratio)
    if (failures.length > 0) {
      const hint = maxIterations === 1
        ? "; a single pass cannot iterate — retry with a larger maxIterations, freezing nondeterministic live-plugin tracks first"
        : ""
      const message = `master: final render failed compliance: ${failures.join("; ")}${hint}`
      return {
        ok: false, committed: false, code: "MASTER_NOT_COMPLIANT",
        error: message, message,
        revision: null,
        iterations: history.length,
        converged: false,
        targetLufs, ceilingDbtp, toleranceLu,
        lufs, lraLu, truePeakDbtp,
        finalLufs: lufs,
        finalTruePeakDbtp: truePeakDbtp,
        final: { lufs, lraLu, truePeakDbtp, peakDbfs: finalMetrics.samplePeakDbfs, clip: finalMetrics.clip },
        failures,
        limiter: limiterInfo,
        gainReduction,
        history,
        search,
        mastering,
        warnings: mastering.warnings,
      }
    }
    const finalLimiter = limiterAt(finalGain)
    const revision = p.edit({
      base, requestId,
      replace: [
        ...stageDevices.map((d) => ({ kind: "device", ...d })),
        { kind: "device", ...finalLimiter },
        { kind: "chain", ...chain },
      ] as EditInput["replace"],
    })
    const shiftHz = preCentroid !== null && postCentroid !== null ? +(postCentroid - preCentroid).toFixed(3) : null
    const tonalWarning = ratio !== null && mastering.evidence.some(e => e.rule === "master.tonalShift" && e.status === "warn")
      ? `tonal change: master centroid ${postCentroid}Hz vs premaster ${preCentroid}Hz (${ratio.toFixed(2)}x)`
      : null
    return {
      ok: true, committed: true,
      revision,
      iterations: history.length,
      converged: true,
      targetLufs,
      ceilingDbtp,
      lufs,
      lraLu,
      truePeakDbtp,
      finalLufs: lufs,
      finalTruePeakDbtp: truePeakDbtp,
      final: { lufs, lraLu, truePeakDbtp, peakDbfs: finalMetrics.samplePeakDbfs, clip: finalMetrics.clip },
      limiter: limiterInfo,
      gainReduction,
      centroid: {
        premasterHz: preCentroid, masterHz: postCentroid, shiftHz, ratio,
        warning: tonalWarning,
      },
      centroidShift: {
        premasterHz: preCentroid, masterHz: postCentroid, shiftHz, ratio,
        warning: tonalWarning,
      },
      warning: mastering.warnings.find(w => !w.startsWith("[context]")) ?? tonalWarning,
      history,
      search,
      mastering,
      warnings: mastering.warnings,
    }
  }

  redact(text: string): string {
    return sanitizeText(text, this.replacements())
  }

  async call(name: string, a: Args): Promise<unknown> {
    const roots = this.replacements()
    try {
      const result = await this.callInner(name, a)
      if (result instanceof AudioPreview) return result
      if (result instanceof ImagePreview)
        return new ImagePreview(sanitizeValue(result.metadata, roots) as Args, result.png)
      return sanitizeValue(result, roots)
    } catch (error) {
      throw projectError(error, roots)
    }
  }

  /** Validate live plugin metadata (incl. binary pins) before a host commit.
   *  Skipped when no inventory is installed; unresolved live plugins are warnings. */
  private commitPluginReport(score: Score): { errors: string[]; warnings: string[] } {
    if (!existsSync(this.pluginInventoryPath)) return { errors: [], warnings: [] }
    return validateMixReport(score, this.pluginRuntime())
  }

  private openTransport(id: string): NativeTransport {
    const entry = this.transports.get(id)
    if (!entry) throw Error("No native transport for this session: call transport.swap first")
    return entry.t
  }

  private async closeTransport(id: string): Promise<void> {
    const entry = this.transports.get(id)
    this.transports.delete(id)
    await entry?.t.close()
  }

  private async callInner(name: string, a: Args): Promise<unknown> {
    check(name, a)
    const id = a.session as string
    switch (name) {
      case "guide": return guide(a.topic as string | undefined)
      case "capabilities": {
        if (a.revision !== undefined && a.session === undefined) throw Error("revision requires a session")
        const project = a.session !== undefined ? this.sessions.attach(id) : undefined
        return capabilities((a.query as string | undefined) ?? "", deviceCatalog(),
          pluginReadiness(this.root, this.pluginRoots), this.packages,
          project ? { project, session: id, revision: (a.revision as string | undefined) ?? project.head() } : undefined)
      }
      case "lab": {
        const { entries: _entries, ...availability } = pluginReadiness(this.root, this.pluginRoots)
        const { installed } = availability
        return { modeling, music: MUSIC_HELP, devices: deviceCatalog().map(d => d.type),
          plugins: { ...availability, host: "CLAP+VST3",
            detectionOnly: [...(!installed.clap ? ["CLAP"] : []), ...(!installed.vst3 ? ["VST3"] : []), "LV2"],
            nativeHostInstalled: installed.clap || installed.vst3,
            tools: ["plugins.scan", "plugins.list", "plugins.describe", "plugins.state", "freeze", "thaw"] },
          blockCache: this.blockCacheStats(),
          next: ["capabilities", "device", "patches", "packages", "dsl", "probe", "script", "layers", "mix", "contribution", "review"] }
      }
      case "workflow": return { stages, productionLoop, guide: "Use guide {topic} at any stage. Creative choices are advisory.",
        scope: "New revisions start fresh. Audio evidence is tied to the exact WAV ID. Use status after edits or mastering." }
      case "create": {
        const score = a.source === undefined
          ? { version: 1 as const, bpm: 128, tracks: [{ id: "main", name: "Main", clips: [] }], patterns: [] }
          : await readScore(a.source as string)
        const report = this.commitPluginReport(score)
        if (report.errors.length) throw Error(report.errors.join("; "))
        const session = this.sessions.create(score)
        return {
          session, revision: this.sessions.attach(session).head(),
          ...(a.source !== undefined ? { next: "Run preflight with a PsychoScript check for the brief. Follow workflow; status tracks progress." } : {}),
          ...(report.warnings.length ? { warnings: report.warnings } : {}),
        }
      }
      case "rules": {
        const filter = a.tool as string | undefined
        const list = rulesFor(filter)
        if (filter !== undefined && !list.length) {
          const known = [...new Set(rulesFor().flatMap(r => r.tools))].sort()
          throw recoverable("UNKNOWN_RULE_TOOL", `No rules for tool ${filter}`, { entity: { kind: "tool", id: filter },
            expected: known, suggestions: [closest(filter, known) ? `Use tool ${closest(filter, known)}.` : "Omit tool for every rule."] })
        }
        return { rules: disclose(list), intents: { values: [...INTENTS], aliases: INTENT_ALIASES, expectations: INTENT_HELP },
          comparisons: "A rule warns when measured value <comparison> threshold holds; |x| compares the magnitude. null threshold means the rule fires on missing signal.",
          advisory: "Rules are engineering heuristics, not taste targets. A warning asks for a listen; it never rejects a render." }
      }
      case "list": return this.sessions.list()
      case "close": this.sessions.close(id); this.purgeAnalysesForSession(id); await this.closeTransport(id); return { closed: id }
      case "transport.status": {
        const entry = this.transports.get(id)
        return entry ? { open: true, ...await entry.t.status() } : { open: false }
      }
      case "transport.play": {
        const t = this.openTransport(id)
        if (a.playing) await t.play(); else await t.pause()
        return t.status()
      }
      case "transport.seek": {
        const t = this.openTransport(id)
        const given = ["bar", "tick", "frame"].filter(k => a[k] !== undefined)
        if (given.length !== 1) throw Error("transport.seek needs exactly one of bar, tick, frame")
        await t.seek(a.frame !== undefined ? { frame: a.frame as number } : { tick: a.bar !== undefined ? t.barTick(a.bar as number) : a.tick as number })
        return t.status()
      }
      case "transport.loop": {
        const t = this.openTransport(id)
        if (a.clear) await t.clearLoop()
        else if (typeof a.startBar === "number" && typeof a.endBar === "number") await t.setLoop(a.startBar, a.endBar)
        else throw Error("transport.loop needs startBar and endBar, or clear:true")
        return t.status()
      }
      case "transport.swap": {
        const p = this.sessions.attach(id)
        const rev = (a.revision as string | undefined) ?? p.head()
        const { fromBar, untilBar } = a as { fromBar: number; untilBar: number }
        if (untilBar <= fromBar) throw Error("untilBar must be after fromBar")
        const inputs = (project: Project, revision: string, rate: number) => this.renderInputs(project, revision, rate)
        const audio = await prepare(p, rev, fromBar, untilBar, new AbortController().signal, undefined, inputs)
        const { bpm, tempoMap, meterMap } = p.read(rev)
        const timing = { bpm, ...(tempoMap ? { tempoMap } : {}), ...(meterMap ? { meterMap } : {}) }
        const key = timingKey(timing)
        let entry = this.transports.get(id)
        if (entry && (entry.fromBar !== fromBar || entry.timing !== key)) { await this.closeTransport(id); entry = undefined } // new window/tempo/meter: fresh daemon on the new bar grid
        if (!entry) {
          const device = (a.device ?? process.env.SOUNDLOOP_MONITOR_DEVICE ?? "default") as "default" | "null" | "offline"
          if (!["default", "null", "offline"].includes(device)) throw Error("device must be default, null or offline")
          const created: { t: NativeTransport; timing: string; fromBar: number; untilBar: number; rev: string } = {
            timing: key, fromBar, untilBar, rev, t: await NativeTransport.open({ bpm, timing, fromBar, device,
              render: tracks => prepare(p, created.rev, fromBar, created.untilBar, new AbortController().signal, tracks, inputs) }),
          }
          this.transports.set(id, entry = created)
        }
        const status = await entry.t.hotSwapRevision(audio, { revision: rev, quantizeToBar: a.atBar !== false })
        entry.rev = rev
        entry.untilBar = untilBar
        return status
      }
      case "schema": return {
        description: "JSON Schema for the full score and script's return value. Unknown fields are rejected.",
        score: SCORE_SCHEMA, script: SCRIPT_SCHEMA,
      }
      case "device": {
        if (a.type === undefined) return deviceCatalog()
        if (a.type === "dsl" || a.type === "plugin") {
          const entry = deviceCatalog().find((d) => d.type === a.type)!
          return { id: a.type, kind: "instrument|effect", channels: 2, latencyMs: 0, tailMs: 0, sidechain: a.type === "dsl", meters: [], params: [], summary: entry.summary }
        }
        const desc = describe(a.type as string)
        if (!desc) {
          const valid = deviceCatalog().map((d) => d.type)
          const hint = closest(String(a.type), valid) ?? closest(`stock.${String(a.type)}`, valid)
          throw recoverable("UNKNOWN_DEVICE", `UNKNOWN_DEVICE: unknown device type ${String(a.type)}; valid types: ${valid.join(", ")}`, {
            entity: { kind: "device type", id: a.type }, expected: valid,
            suggestions: [hint ? `Use ${hint}.` : "Run device with no type for the catalog."] })
        }
        const defaults = resolveParams(desc.id, {})
        return { ...desc, summary: DEVICE_SUMMARIES[desc.id],
          ...(desc.id === "stock.multisampler" ? {
            source: "Exactly one of preset, sfz, asset, pack on the device, outside params.",
            note: "A built-in preset, or inline SFZ using only built-in gen/ samples, is a stock placeholder and not an authored signature sound; author custom dsl or custom SFZ referencing project/imported samples for a brief-specific voice.",
            presets: Object.entries(BUILTIN_PRESETS).map(([id, p]) => ({ id, summary: p.summary })),
            example: { id: "keys", type: desc.id, preset: "stock.keys", params: {} },
            examples: {
              preset: { id: "keys", type: desc.id, preset: "stock.keys", params: {} },
              sfz: { id: "custom-keys", type: desc.id, sfz: `<region> sample=${"a".repeat(64)}.wav pitch_keycenter=60`, params: {} },
              dsl: { id: "custom-voice", type: "dsl", source: DSL_EXAMPLE, params: {} },
            },
          } : {}), params: desc.params.map(spec => {
          const value = defaults[spec.name]
          if (typeof value === "string" || typeof value === "boolean") {
            const { min, max, ...rest } = spec
            return { ...rest, type: typeof value, default: value,
              ...(typeof value === "string" ? { choices: spec.unit.split("|") } : {}) }
          }
          return { ...spec, type: spec.unit.endsWith("|division") ? "number|string" : "number", default: value,
            ...(spec.unit.endsWith("|division") ? { description: "Number in the indicated unit, or a musical division such as 1/8, 1/8. (dotted), 1/8t (triplet) or 3/16." } : {}),
            ...(spec.name === "fadeDb" ? { description: "Static dB attenuation; automate 0 to -96 for a fade-out." } : {}),
            ...(spec.name === "hissLevel" ? { description: "Linear peak amplitude of continuous white noise added after tone filtering, even in silence. 0 = off; 0.001 ≈ -65 dBFS RMS, 0.025 ≈ -37 dBFS RMS." } : {}) }
        }) }
      }
      case "engine": {
        const detected = detectTools()
        return {
          apply: detected.apply !== null,
          scan: detected.scan !== null,
          app: detected.app !== null,
        }
      }
      case "packages": return this.packages.search((a.query as string) ?? "")
      case "install": return this.packages.install(a.id as string, a.version as string)
      case "dsl": {
        let source: string
        try { source = normalizeNewlines(resolveDeviceSource(a.source as string) ?? "") }
        catch (e) { return { ok: false, error: { line: 1, col: 1, message: e instanceof Error ? e.message : String(e) } } }
        const compiled = compileDsl(source)
        if (!compiled.ok) return { ok: false, error: compiled.error }
        const { perFrameOps, spawnOps } = compiled.compiled.work
        const usage = perFrameOps / MAX_SAMPLE_OPS
        const warnings = [
          ...(usage >= 0.8 ? [`perFrameOps ${perFrameOps} uses ${(usage * 100).toFixed(1)}% of the ${MAX_SAMPLE_OPS} ops/sample limit`] : []),
          ...(spawnOps > 0 && perFrameOps + spawnOps > MAX_SAMPLE_OPS
            ? [`spawnOps ${spawnOps} can exceed the ${MAX_SAMPLE_OPS} ops/sample limit in short chunks (few frames with note events)`] : []),
        ]
        const warning = warnings.length ? warnings.join("; ") : undefined
        return {
          ok: true, ...compiled.compiled.description,
          work: { perFrameOps, spawnOps, limit: MAX_SAMPLE_OPS, usage, ...(warning ? { warning } : {}) },
          memoryBytes: compiled.compiled.layout.memoryBytes,
        }
      }
      case "patches": return listPatches(a.query as string | undefined)
      case "patch": return getPatch(a.name as string)
      case "plugins.scan": {
        if (Object.hasOwn(a, "dirs")) throw Error("Invalid argument dirs")
        return this.scanPluginsLocal()
      }
      case "plugins.list": {
        const inv = this.pluginInventory()
        const page = listPlugins(inv, {
          query: a.query as string | undefined, kind: a.kind as string | undefined,
          format: a.format as string | undefined,
          offset: a.offset as number | undefined, limit: a.limit as number | undefined,
        })
        // Verify only this page, using the same snapshot as the list.
        const live = pluginReadiness(this.root, this.pluginRoots, { ...inv, plugins: page.plugins })
        return { ...page, scannedAt: live.scannedAt, plugins: page.plugins.map((entry, i) => ({
          ...projectPluginRecord(entry, "plugin"), readiness: live.entries[i],
        })) }
      }
      case "plugins.describe": {
        const inv = this.pluginInventory()
        const res = describePlugin(a.id as string, {
          inventory: inv, hostPath: this.pluginHostPath, trustedRoots: this.pluginRoots.length ? this.pluginRoots : inv.trustedRoots,
          query: a.query as string | undefined,
          offset: a.offset as number | undefined, limit: a.limit as number | undefined,
        })
        return projectPluginRecord(res, "plugin")
      }
      case "plugins.presets": {
        const inv = this.pluginInventory()
        const res = describePresets(a.id as string, {
          inventory: inv, hostPath: this.pluginHostPath, trustedRoots: this.pluginRoots.length ? this.pluginRoots : inv.trustedRoots,
        })
        const q = (a.query as string | undefined)?.trim().toLowerCase()
        const presets = q ? res.presets.filter((p) => p.name.toLowerCase().includes(q)) : res.presets
        return { ...projectPluginRecord(res, "plugin"), presets }
      }
      case "plugins.presetLoad": {
        const inv = this.pluginInventory()
        return projectPluginRecord(loadPluginPreset(a.id as string, a.loadKey as string, {
          inventory: inv, hostPath: this.pluginHostPath, trustedRoots: this.pluginRoots.length ? this.pluginRoots : inv.trustedRoots,
        }), "plugin")
      }
      case "preset.list": return listPresets(this.presetsDir, a.query as string | undefined)
    }
    const p = this.sessions.attach(id)
    if (a.snapshot !== undefined && a.revision !== undefined) throw Error("Choose snapshot or revision, not both")
    const revision = a.snapshot !== undefined ? p.snapshotRevision(a.snapshot as string) : (a.revision as string) ?? p.head()
    const progress = new Progress(p, revision)
    const base = a.base as string
    const requestId = a.requestId as string
    switch (name) {
      case "probe": case "contribution": case "audibility": {
        const score = p.read(revision)
        const result = name === "probe"
          ? await probe(score.bpm, a as Probe, this.probeInputs(p, revision, a as Probe))
          : await contribution(score, this.renderInputs(p, revision, 48000),
            a.fromBar as number, a.untilBar as number, a.node as string | undefined, a.effect as string | undefined,
            a.profile as string | undefined)
        if (name === "audibility") {
          progress.record("audibility", true)
          return { revision, ...result.metadata }
        }
        const { wav, gainDb } = preview(result.channels)
        const artifact = publish(p, wav, "wav")
        if (name === "contribution") {
          progress.record("contribution", true)
          progress.record("audibility", true)
        }
        return new AudioPreview({ revision, ...artifact, ...result.metadata, sampleRate: 48000, gainDb,
          durationMs: result.channels[0].length / 48 }, wav)
      }
      case "layers": {
        const result = listening.layers(p.read(revision), a.fromBar as number | undefined, a.untilBar as number | undefined, a.tracks as string[] | undefined, this.assetInfo(p, revision))
        progress.record("layers", true)
        return { revision, ...result }
      }
      case "status": return progress.status(a.audio as string | undefined)
      case "deliver": {
        const audioId = a.audio as string
        const status = progress.status(audioId)
        if (!status.ready) return status
        const master = progress.read("bounce", audioId)!
        const { channels, sampleRate } = await audio(p, audioId, DELIVER_MAX_BYTES)
        const verdicts = perception.verify(channels, status.verify!.limits, { sampleRate })
        const signal = integrity(channels, sampleRate)
        if (signal.railWindows)
          return { ...status, ready: false, blockers: signal.warnings, next: "review", integrity: signal }
        if (p.head() !== revision) throw Object.assign(Error("Session changed during delivery"), { code: "STALE_REVISION" })
        if (!verdicts.some(v => v.check === "truePeakDbtp" || v.check === "samplePeakDbfs") || verdicts.some(v => v.status !== "pass"))
          return { ...status, ready: false, blockers: ["Verification failed on recheck"], next: "verify", verdicts }
        const daw = a.includeDawproject === true ? await this.dawproject(p, revision, {}) : undefined
        return { ...status, next: null, verdicts, attributions: this.packages.attributions(p.read(revision).packages ?? []),
          ...(daw ? { dawproject: daw } : {}),
          artifact: { id: audioId, name: `exports/${audioId}.wav`, frames: master.frames, format: master.format } }
      }
      case "asset.adopt": {
        const asset = a.audio as string
        const bytes = await wavBytes(p, asset, true)
        if (p.read(base).assets?.some(item => item.hash === asset))
          throw Error("This WAV is already in the library; use its existing asset ID")
        const revision = importAsset(p, bytes, { source: "soundloop-export", tags: ["rendered"] }, base, requestId)
        return { asset, revision }
      }
      case "generate": {
        const kind = a.kind as string
        if (kind !== "oneshot" && kind !== "wavetable" && kind !== "ir")
          throw Error(`kind must be "oneshot", "wavetable" or "ir", got ${JSON.stringify(a.kind)}`)
        const seconds = a.seconds as number | undefined
        if (seconds !== undefined && (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0))
          throw Error(`seconds must be a finite number > 0, got ${String(a.seconds)}`)
        const { wav, meta } = await generateAsset(a.source as string, { kind, sampleRate: 48000, lengthS: seconds })
        const provenance = { ...meta, source: "generated", role: kind, tags: ["generated", kind] }
        const revision = importAsset(p, wav, provenance as never, base, requestId)
        return { revision, asset: digest(wav), digest: digest(wav), meta: provenance }
      }
      case "plugins.state": {
        const deviceId = a.device as string
        const score = p.read(p.head())
        const device = (score.devices ?? []).find((d) => d.id === deviceId)
        if (!device) throw Error(`no device ${deviceId}`)
        if (device.type !== "plugin") throw Error(`device ${deviceId} is not a plugin device`)
        const runtime = this.pluginRuntime(p)
        const opts = { ...runtime, deviceId, pinnedDigest: device.binaryDigest }
        const { entry } = resolveVerified(device.plugin ?? "", opts)
        const params: Record<string, number> = {}
        for (const [k, v] of Object.entries(device.params ?? {})) {
          if (typeof v !== "number" || !Number.isFinite(v)) throw Error(`device ${deviceId}: param ${k} must be finite`)
          params[k] = v
        }
        const initState = device.state !== undefined ? readStateObjectSync(runtime.objectsDir, device.state) : undefined
        const dev = createPluginDevice(entry, params, 48000, {
          ...opts, state: initState,
        })
        let cap
        try { cap = captureState(dev) } finally { dev.dispose() }
        const hash = await storeStateObject(join(p.dir, "objects"), cap)
        return { device: deviceId, plugin: device.plugin, digest: hash, bytes: cap.bytes }
      }
      case "freeze": return this.freezeTrack(p, a)
      case "consolidate": return this.consolidateTrack(p, a)
      case "thaw": return this.thawTrack(p, a)
      case "preset.save": {
        const runtime = this.pluginRuntime(p)
        const offline = !existsSync(this.pluginInventoryPath)
        let warnings: string[] = []
        const rec = savePreset(p, this.presetsDir, a.device as string, a.name as string, {
          validateScore: (score) => {
            const report = validateMixReport(score, runtime)
            if (report.errors.length) throw Error(report.errors.join("; "))
            warnings = report.warnings
          },
        })
        if (offline) warnings = [...warnings, "offline: no plugin inventory; plugin metadata not verified"]
        return {
          name: rec.name, digest: rec.digest, type: rec.device.type, device: a.device as string,
          ...(offline ? { offline: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        }
      }
      case "preset.apply": {
        const runtime = this.pluginRuntime(p)
        const offline = !existsSync(this.pluginInventoryPath)
        let warnings: string[] = []
        const result = applyPreset(p, this.presetsDir, {
          base, requestId, device: a.device as string, name: a.name as string,
        }, {
          ...runtime, readPack: lock => this.packages.read(lock),
          validateCandidate: (candidate) => {
            const report = validateMixReport(candidate, runtime)
            if (report.errors.length) throw Error(report.errors.join("; "))
            warnings = report.warnings
          },
        })
        if (offline) warnings = [...warnings, "offline: no plugin inventory; plugin metadata not verified"]
        return {
          ...result,
          ...(offline ? { offline: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        }
      }
      case "snapshot": return { revision: p.snapshot(a.name as string) }
      case "restore": return { revision: p.restore(a.name as string, base, requestId) }
      case "edit":
      case "script": {
        const op = name === "script" ? await script(a.source as string, p.read(base)) : a
        if (!op || typeof op !== "object" || Array.isArray(op)) throw Error("Expected edit object")
        const edit = { ...op, session: id, base, requestId }
        check("edit", edit)
        const candidate = previewEdit(p.read(base), edit as EditInput)
        const report = this.commitPluginReport(candidate)
        if (report.errors.length) throw Error(report.errors.join("; "))
        const revision = p.edit(edit as EditInput)
        return { revision, ...(report.warnings.length ? { warnings: report.warnings } : {}) }
      }
      case "diff": {
        const before = a.before as string, after = a.after as string
        return { changes: p.diff(before, after), affected: [...invalidate(p.read(before), p.read(after))] }
      }
      case "pack": {
        const attributions = this.packages.attributions(p.read(p.head()).packages ?? [])
        return { ...publish(p, Buffer.from(exportProject(p, attributions)), "json"), attributions }
      }
      case "sfz.import": {
        const sfz = a.sfz as string
        if (Buffer.byteLength(sfz) > 262144) throw Error("SFZ mapping exceeds 256 KiB")
        const instrument = instrumentInputs(p, base, 48000, undefined, [
          { id: "mapping", type: "stock.multisampler", params: {}, sfz },
        ]).get("mapping")
        if (!instrument) throw Error("Could not resolve SFZ mapping")
        const bytes = new TextEncoder().encode(sfz)
        const asset = digest(bytes)
        return { revision: importAsset(p, bytes, { role: "sfz" }, base, requestId), asset,
          regions: instrument.regions.length, warnings: instrument.warnings,
          device: { id: "instrument", type: "stock.multisampler", asset, params: {} } }
      }
      case "samples": return library(p, revision).filter(a.query ?? {})
      case "inspect": case "fingerprint": case "compare": {
        const audioId = a.audio as string
        if (!/^[a-f0-9]{64}$/.test(audioId)) throw badAudio(audioId)
        if (name === "compare") {
          const otherId = a.other as string
          if (!/^[a-f0-9]{64}$/.test(otherId)) throw badAudio(otherId, "other")
          if (a.mode === "reference") return this.referenceReport(p, revision, audioId, otherId, a.summaryOnly === true)
          if (a.mode !== undefined) throw Error("Unknown compare mode (expected reference)")
          const alignMs = a.alignMs as number | undefined
          const compared = await this.analysis(p, `compare:v${INSPECT_VERSION}:${audioId}:${otherId}:${alignMs ?? ""}`,
            `compare-v${INSPECT_VERSION}-${audioId}-${otherId}-${alignMs ?? "default"}.json`, async () => {
              const { channels, sampleRate } = await audio(p, audioId)
              const other = await audio(p, otherId)
              if (sampleRate !== other.sampleRate) throw Error("Comparison requires matching sample rates")
              return perception.diff(channels, other.channels, {
                sampleRate, match: "integrated-loudness", alignMs,
              })
            })
          progress.record("compare", true, audioId)
          progress.record("compare", true, otherId)
          if (!a.summaryOnly) return compared
          const r = compared as unknown as { envelope?: { frames?: unknown[] } }
          const frames = r.envelope?.frames?.length ?? 0
          return { ...compared, envelope: { ...(r.envelope as object), frames: [], frameCount: frames, summaryOnly: true } }
        }
        const sessionScore = p.read(revision)
        const bpm = sessionScore.bpm
        if (name === "fingerprint") {
          const sectionBars = (a.sectionBars as Array<number | { bar: number; role?: string }> | undefined)
            ?? (sessionScore.sections?.length ? sectionBarsOf(sessionScore) : undefined)
          const key = digest(canonical({ revision, audioId, sectionBars, analysisVersion: INSPECT_VERSION }))
          const result = await this.analysis(p, `fingerprint:${key}`, `${key}.fingerprint.json`, async () => {
            const { channels, sampleRate } = await audio(p, audioId)
            const grid = perception.fingerprintBars(channels, { sampleRate, bpm, bpmHint: bpm, sectionBars,
              sections: sessionScore.sections, meter: meterAtTick(0, sessionScore),
              barStartFrames: scoreBarStartFrames(sessionScore, sampleRate, channels[0].length) })
            return {
              revision, bpm: grid.bpm, beatsPerBar: grid.beatsPerBar, barMs: grid.barMs,
              bars: grid.bars, sections: grid.sections, boundaries: sectionBars ? "provided" : "estimated",
            }
          })
          progress.record("fingerprint", true, audioId)
          if (!a.summaryOnly) return result
          const { bars: _bars, ...summary } = result
          return summary
        }
        // v2 adds exact file metadata; the versioned key keeps older cached reports from answering.
        const report = await this.analysis(p, `inspect:v${INSPECT_VERSION}:${audioId}:${bpm}`,
          `${audioId}.${bpm}.inspect-v${INSPECT_VERSION}.json`, async () => {
            const { channels, sampleRate, info } = await audio(p, audioId)
            return { file: info, ...perception.inspect(channels, { sampleRate, bpmHint: bpm }) }
          })
        progress.record("inspect", true, audioId)
        return report
      }
      case "reference": return this.referenceReport(p, revision, a.audio as string, a.reference as string, a.summaryOnly === true)
      case "diagnose": case "denoise": case "encode": {
        const source = a.audio as string
        const includeSpectrum = a.includeSpectrum === true
        const { channels, sampleRate } = await audio(p, source)
        if (name === "diagnose")
          return { source, report: restorationReport(diagnoseAudio(channels, sampleRate), includeSpectrum) }
        if (name === "denoise") {
          if (channels.length * channels[0].length * 4 + 44 > 128 * 1024 ** 2)
            throw Error("Select a shorter input: cleaned float32 WAV would exceed the 128 MiB analysis limit")
          const { channels: cleaned, ...rawReport } = denoiseAudio(channels, sampleRate, {
            strength: a.strength as number | undefined, floorDb: a.floorDb as number | undefined,
          })
          const wav = encodeWav(cleaned, sampleRate, "float32")
          return { source, ...publish(p, wav, "wav"), frames: cleaned[0].length, sampleRate,
            report: restorationReport(rawReport, includeSpectrum) }
        }
        if (a.format !== "aac" && a.format !== "mp3") throw Error("encode: format must be aac or mp3")
        const { bytes, extension: rawExtension, report } = await encodeVerified(channels, sampleRate, {
          format: a.format, ceilingDbtp: a.ceilingDbtp as number,
          targetLufs: a.targetLufs as number | undefined, bitrateKbps: a.bitrateKbps as number | undefined,
        })
        const extension = typeof rawExtension === "string" ? rawExtension.replace(/^\./, "") : ""
        if (extension !== "m4a" && extension !== "mp3")
          throw Error(`encode: unexpected output extension ${JSON.stringify(rawExtension)}`)
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw Error("encode: encoder returned no audio")
        return { source, ...publish(p, bytes, extension), size: bytes.length, report }
      }
      case "vocal": {
        const vocal = await audio(p, a.audio as string)
        const bed = a.bed === undefined ? undefined : await audio(p, a.bed as string)
        if (bed && bed.sampleRate !== vocal.sampleRate) throw Error("Vocal and bed require matching sample rates")
        if (vocal.channels.length > 2 || (bed?.channels.length ?? 0) > 2) throw Error("Vocal requires mono or stereo audio")
        const sibilanceThresholdDb = a.sibilanceThresholdDb as number | undefined
        progress.record("vocal", true, a.audio as string)
        return analyzeVocal(vocal.channels, bed?.channels, vocal.sampleRate, { sibilanceThresholdDb })
      }
      case "verify": {
        const audioId = a.audio as string
        const { channels, sampleRate } = await audio(p, audioId, DELIVER_MAX_BYTES)
        const limits = a.limits as perception.Limits
        const verdicts = perception.verify(channels, limits, { sampleRate })
        progress.record("verify", { limits, verdicts, truePeakVersion: perception.TRUE_PEAK_VERSION }, audioId)
        return verdicts
      }
      case "sheet": case "review": {
        const audioId = a.audio as string
        const { channels, sampleRate } = await audio(p, audioId, DELIVER_MAX_BYTES)
        if (!channels[0].length || channels.length > 2) throw Error("Review requires nonempty mono or stereo audio")
        const reviewScore = p.read(revision)
        const score = reviewScore
        const { bpm } = reviewScore
        const sectionBarsRaw = a.sectionBars as Array<number | { bar: number; role?: string }> | undefined
        const sectionBars = sectionBarsRaw ?? (reviewScore.sections?.length ? sectionBarsOf(reviewScore) : undefined)
        const roles = sectionBarsRaw ? normalizeSectionBars(sectionBarsRaw, 4096) : undefined
        const roleByBar = new Map((roles ?? []).map((s) => [s.bar, s.role]))
        const grid = perception.fingerprintBars(channels, { sampleRate, bpm, sectionBars,
          sections: reviewScore.sections, meter: meterAtTick(0, reviewScore),
          barStartFrames: scoreBarStartFrames(reviewScore, sampleRate, channels[0].length) })
        const { svg, png, waveform, spectrogram } = await renderSheet(channels, sampleRate, grid.sections)
        const vector = publish(p, Buffer.from(svg), "svg")
        const image = publish(p, png, "png")
        const sheet = { ...vector, png: image, waveform, spectrogram, revision, audio: audioId }
        progress.record("sheet", { png: image.id }, audioId)
        if (name === "sheet") return new ImagePreview(sheet, png)
        const report = perception.inspect(channels, { sampleRate, bpmHint: bpm })
        const translation = await listening.translationAsync(channels, sampleRate, 0, channels[0].length, a.detailed === true)
        const intents = parseSectionIntents(a.sectionIntents)
        const checks = await this.callInner("critique", { session: id, revision,
          ...(sectionBarsRaw ? { sectionBars: sectionBarsRaw } : {}),
          ...(a.sectionIntents !== undefined ? { sectionIntents: a.sectionIntents } : {}) }) as ReturnType<typeof critiqueScore>
        checks.push(...critiqueSectionRoles(channels, sampleRate, grid.sections, {
          noLiftBars: new Set((reviewScore.sections ?? []).filter(s => s.expectLift === false).map(s => s.startBar)),
          liftBars: new Set((reviewScore.sections ?? []).filter(s => s.expectLift === true).map(s => s.startBar)),
          ...(intents.size ? { intents } : {}) }))
        const warnings = checks.filter(c => c.status !== "pass").map(c => `${c.id}: ${c.evidence}`)
        const signal = integrity(channels, sampleRate)
        warnings.push(...signal.warnings)
        for (const profile of translation.profiles)
          if (profile.warning) warnings.push(`${profile.name}: ${profile.warning}`)
        const sectionNums = (sectionBars ?? []).map(b => typeof b === "number" ? b : b.bar)
        const transitionBars = [...new Set([...sectionNums.slice(1), ...intents.keys()])].sort((x, y) => x - y)
        const skippedIntents: number[] = []
        const impacts = transitionBars.filter(bar => {
          const fits = listening.barRange(reviewScore, sampleRate, bar, bar + 1).untilFrame <= channels[0].length
          if (!fits && intents.has(bar)) skippedIntents.push(bar)
          return fits
        }).map(bar => {
          const baselineBars = Math.min(3, bar - 1)
          const role = roleByBar.get(bar)
          const intent = intents.get(bar)
          const quietRole = isQuietSection(reviewScore, bar, role)
          const r = listening.impact(channels, sampleRate, reviewScore, bar, "original", 0, baselineBars, intent, quietRole)
          for (const warning of r.warnings) warnings.push(`Bar ${bar}${role ? ` (${role})` : ""}: ${warning}`)
          return { bar, ...(role ? { role } : {}), baselineBars, gapMs: r.gapMs, barLiftDb: r.baseline.full.barLiftDb,
            bassLiftDb: r.baseline.low.barLiftDb, maxBandChangeDb: r.maxBandChangeDb,
            ...(intent ? { intent, expectation: r.expectation } : {}),
            ...(r.suppressed ? { suppressed: r.suppressed.map(x => x.rule) } : {}),
            warnings: r.warnings, rules: r.rules.filter(e => e.status !== "pass") }
        })
        if (skippedIntents.length)
          warnings.push(`sectionIntents bars ${skippedIntents.join(", ")} lie past the end of the WAV and were not measured`)
        let ranked = findings(report, signal, translation, grid.sections, checks)
        const reference = a.reference === undefined ? undefined : await this.referenceReport(p, revision, audioId, a.reference as string, true)
        const vocalStem = a.vocal === undefined ? undefined : await this.callInner("vocal", { session: id, audio: a.vocal, ...(a.bed === undefined ? {} : { bed: a.bed }) }) as ReturnType<typeof analyzeVocal>
        if (reference || vocalStem) ranked = rankFindings(ranked, reference?.findings ?? [], vocalStem?.findings ?? [])
        const review = {
          revision, audio: audioId, findings: ranked, sheet, levels: report.levels, tone: report.tone, stereo: report.stereo,
          hearing: hearing(channels, sampleRate),
          tempo: report.tempo, key: report.chroma.key, onsetCount: report.timing.onsetCount,
          boundaries: sectionBars ? "provided" : "estimated", sections: grid.sections,
          ...(intents.size ? { sectionIntents: Object.fromEntries(intents) } : {}),
          impacts, translation, checks, layers: listening.layers(reviewScore, undefined, undefined, undefined, this.assetInfo(p, revision)), integrity: signal, warnings,
          ...(reference ? { reference } : {}), ...(vocalStem ? { vocal: vocalStem } : {}),
          rules: disclose(rulesFor("review")),
        }
        const assessment = a.source === undefined ? undefined : await script(a.source as string, structuredClone(score), structuredClone(review))
        progress.record("review", { sheet: vector.id, png: image.id, warnings, railWindows: signal.railWindows,
          findingIds: ranked.map(f => f.id), rubricRun: a.source !== undefined }, audioId)
        return new ImagePreview({ ...review, assessment, next: progress.status(audioId).next,
          listening: "Unknown. Use audition if supported; otherwise report measurements and unresolved listening questions." }, png)
      }
    }
    if (name === "arrangement") {
      const result = listening.arrangement(p.read(revision), a.fromBar as number, a.untilBar as number, a.againstBar as number, a.intent as string | undefined)
      progress.record("arrangement", true)
      return { revision, ...result }
    }
    if (name === "phase") {
      const score = p.read(revision)
      const ids = [a.a as string, a.b as string]
      if (ids[0] === ids[1] || !ids.every(id => score.tracks.some(t => t.id === id)))
        throw trackError("phase requires two distinct track IDs", score, ids)
      const bar = a.bar as number
      const sr = 48000
      const at = listening.barRange(score, sr, bar, bar + 1).fromFrame
      const fromFrame = Math.max(0, at - 0.3 * sr)
      const result = await bounceDetailed(score, { fromFrame, untilFrame: at + 0.1 * sr, tap: ids[0],
        ...this.renderInputs(p, revision, sr) }, ids)
      progress.record("phase", true)
      return { revision, bar, a: ids[0], b: ids[1],
        ...listening.phase(result.taps.get(ids[0])!, result.taps.get(ids[1])!, sr, at - fromFrame) }
    }
    if (name === "masking") {
      const score = p.read(revision)
      const all = score.tracks.map(t => t.id)
      const range = listening.barRange(score, 48000, a.fromBar as number, a.untilBar as number)
      if (range.untilFrame - range.fromFrame > 16 * 48000) throw Error("Select at most 16 seconds for masking")
      const inputs = this.renderInputs(p, revision, 48000)
      // Default selection sees notes and audio clips (decoded lengths) through the same tempo/meter mapping as bounce.
      const info = (asset: string) => {
        const pcm = inputs.samples.get(audioKey(asset)) as AudioPcm | undefined
        return pcm ? { frames: pcm[0].length, rate: pcm.sourceRate ?? 48000 } : undefined
      }
      const chosen = a.tracks === undefined ? defaultMaskingTracks(score, range.fromFrame, range.untilFrame, 48000, info) : undefined
      const ids = (chosen?.ids ?? a.tracks) as string[]
      if (ids.length < 2 || ids.length > MASKING_MAX_TRACKS || new Set(ids).size !== ids.length || !ids.every(i => all.includes(i)))
        throw trackError(`masking requires 2–${MASKING_MAX_TRACKS} distinct track IDs`, score, ids)
      const result = await bounceDetailed(score, { ...range, tap: ids[0], ...inputs }, ids)
      const pairs = listening.masking(result.taps, ids, result.plan.sampleRate)
      progress.record("masking", true)
      return { revision, ...range, ...(chosen && chosen.source !== "all" ? { selection: { source: chosen.source, tracks: ids, considered: chosen.considered } } : {}), ...pairs }
    }
    if (name === "impact" || name === "transients" || name === "translation" || name === "audition" || name === "vocalSpace") {
      const score = p.read(revision)
      const audioId = a.audio as string
      const { channels, sampleRate } = await audio(p, audioId)
      const profile = (a.profile ?? "original") as string
      const audioStartBar = (a.audioStartBar ?? 1) as number
      const origin = listening.barRange(score, sampleRate, audioStartBar, audioStartBar + 1).fromFrame
      const meta = { revision, audio: audioId, bpm: score.bpm, sampleRate, audioStartBar }
      if (name === "impact") {
        const role = a.role as string | undefined
        const quiet = a.quietSection === true || isQuietSection(score, a.bar as number, role)
        const result = listening.impact(channels, sampleRate, score, a.bar as number, profile, origin, a.baselineBars as number | undefined,
          a.intent as string | undefined, quiet)
        progress.record("impact", true, audioId)
        return { ...meta, ...(role ? { role } : {}), ...result }
      }
      const from = a.fromBar as number, until = a.untilBar as number
      if (name === "transients") {
        const result = listening.transients(score, channels, sampleRate, a.track as string, from, until, profile, origin, {
          excludeEntry: a.excludeEntry === true, skipGaps: a.skipGaps === true, summaryOnly: a.summaryOnly === true,
        })
        progress.record("transients", true, audioId)
        return { ...meta, ...result }
      }
      const { fromFrame, untilFrame } = name === "translation" && from === undefined && until === undefined
        ? { fromFrame: 0, untilFrame: channels[0].length }
        : listening.barRange(score, sampleRate, from, until, origin)
      if (name === "vocalSpace") {
        const select = (ch: Float32Array[]) => {
          const { signal, offset } = listening.listenWindow(ch, sampleRate, fromFrame, untilFrame, "original")
          return signal.map(c => c.subarray(offset))
        }
        const bed = select(channels)
        let vocal: Float32Array[] | undefined
        if (a.vocalAudio !== undefined) {
          if (a.vocalAudio === audioId) throw Error("Use a separate isolated vocal WAV")
          const stem = await audio(p, a.vocalAudio as string)
          if (stem.sampleRate !== sampleRate) throw Error("Vocal and instrumental WAV sample rates must match")
          vocal = select(stem.channels)
        }
        const result = vocalSpace(bed, sampleRate, a.lowHz as number | undefined, a.highHz as number | undefined, vocal)
        progress.record("vocalSpace", true, audioId)
        return { ...meta, vocalAudio: a.vocalAudio, fromFrame, untilFrame, ...result }
      }
      if (name === "translation") {
        const result = await listening.translationAsync(channels, sampleRate, fromFrame, untilFrame, a.detailed === true)
        progress.record("translation", true, audioId)
        return { ...meta, ...result }
      }
      if (untilFrame - fromFrame > sampleRate * 12) throw Error("Select at most 12 seconds for audition")
      const { signal, offset } = listening.listenWindow(channels, sampleRate, fromFrame, untilFrame, profile)
      const clip = signal.map(c => c.slice(offset))
      const { levels, tone, stereo } = perception.inspect(clip, { sampleRate })
      const cues = hearing(clip, sampleRate)
      const { wav, gainDb } = preview(clip, sampleRate)
      const clipArtifact = publish(p, wav, "wav")
      progress.record("audition", true, audioId)
      return new AudioPreview({ ...meta, ...clipArtifact, profile, fromFrame, untilFrame,
        gainDb, beforePreviewGain: { levels, bands: tone.bands, stereo, hearing: cues },
        durationMs: (untilFrame - fromFrame) * 1000 / sampleRate }, wav)
    }
    if (name === "mix") {
      const score = p.read(revision)
      const graph = compileGraph(score, { ...this.pluginRuntime(p), sampleRate: 48000 })
      const ids = graph.nodes.filter((n) => n.kind === "track" || n.kind === "bus" || n.kind === "return").map((n) => n.id)
      const options: BounceOptions = {
        fromFrame: a.fromFrame as number | undefined,
        untilFrame: a.untilFrame as number | undefined,
        verifyTails: a.verifyTails === true,
        ...this.renderInputs(p, revision, 48000),
        cache: this.stems,
        blockCache: this.blocks,
      }
      // Single streaming pass: per-node metrics accumulate blockwise and no
      // per-node audio is retained, so long sessions stay within the budget.
      const rendered = await analyzeTapMetrics(score, options, ids, a.monoTones === true)
      const sr = rendered.plan.sampleRate
      const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))
      const nodes = ids.map((id) => {
        const m = rendered.taps[id]!
        const node = nodeById.get(id)!
        const devices: Record<string, unknown> = {}
        for (const gd of node.inserts) {
          const t = rendered.telemetry[gd.id]
          if (t !== undefined) devices[gd.id] = withoutWindows(t)
        }
        return {
          id, kind: node.kind,
          bands: rendered.spectra.get(id) ?? [],
          ...(rendered.monoTones ? { monoTones: rendered.monoTones.get(id) } : {}),
          lufs: m.lufs.value ?? null,
          peakDbfs: m.samplePeakDbfs,
          truePeakDbtp: m.truePeakDbtp.value ?? null,
          crestDb: m.crestDb.value ?? null,
          rmsDbfs: m.rmsDbfs.value ?? null,
          clip: m.clip, clipCount: m.clipCount,
          devices,
        }
      })
      const report = validateMixReport(score, options.plugins)
      const bandLeaders = (rendered.spectra.get("master") ?? []).map(({ loHz, hiHz }, i) => ({
        loHz, hiHz,
        tracks: nodes.flatMap(n => {
          const rmsDbfs = n.bands[i]?.rmsDbfs
          return n.kind === "track" && rmsDbfs != null ? [{ id: n.id, rmsDbfs }] : []
        }).sort((a, b) => b.rmsDbfs - a.rmsDbfs).slice(0, 3),
      }))
      progress.record("mix", true)
      const nodeOf = new Map(graph.nodes.flatMap(n => n.inserts.map(gd => [gd.id, n.id] as const)))
      const masterDevices = new Set(graph.nodes.filter(n => n.id === "master" || n.id === "premaster").flatMap(n => n.inserts.map(gd => gd.id)))
      const dynamics = dynamicsReport(Object.entries(rendered.telemetry)
        .map(([devId, t]) => ({ id: devId, node: nodeOf.get(devId), type: t.type, windows: t.windows })), { focus: masterDevices })
      return {
        revision, sampleRate: sr, frames: rendered.plan.frames,
        ...(rendered.monoTones ? { monoTones: rendered.monoTones.get("master"), monoToneMethod: MONO_TONE_METHOD } : {}),
        nodes, bandLeaders, devices: Object.fromEntries(Object.entries(rendered.telemetry).map(([k, t]) => [k, withoutWindows(t)])),
        ...(dynamics ? { dynamics } : {}),
        ...(a.verifyTails === true ? { tailFindings: rendered.tailFindings } : {}),
        bandMethod: "Estimated post-fader band RMS from 4096-sample Hann power shares. Taps are not additive. Check overlap with masking and master impact with contribution.",
        ...(report.warnings.length ? { warnings: report.warnings } : {}),
      }
    }
    if (name === "timbre") {
      const score = p.read(revision)
      const tracksArg = a.tracks as unknown
      const ids = tracksArg === undefined ? undefined : tracksArg as string[]
      const tracks = await this.trackFingerprints(p, revision, score, ids, true)
      return { revision, tracks, guide: "synthesis",
        interpretation: "Fingerprint fundamentalHz is a dominant-bin reference (fallback 200 Hz), not a pitch tracker. Use isolated harmonics for pitch-relative comparisons; frozen tracks have no written gates." }
    }
    if (name === "palette") {
      const score = p.read(revision)
      const current = await this.trackFingerprints(p, revision, score)
      const tracks: { id: string; fingerprint: TimbreFingerprint }[] = [...current]
      const compare = (a.compareSessions as unknown[] | undefined) ?? []
      for (const rawSid of compare) {
        const sid = String(rawSid)
        const otherProject = this.sessions.attach(sid)
        const otherRev = otherProject.head()
        const otherScore = otherProject.read(otherRev)
        const fps = await this.trackFingerprints(otherProject, otherRev, otherScore)
        for (const t of fps) tracks.push({ id: `${sid}:${t.id}`, fingerprint: t.fingerprint })
      }
      const report = paletteReport(tracks)
      const ids = new Set(tracks.map(t => t.id))
      const key = (x: string, y: string) => JSON.stringify([x, y].sort())
      const intended = new Set(((a.intentionalPairs ?? []) as { a: string; b: string }[]).map(pair => {
        if (!pair || !ids.has(pair.a) || !ids.has(pair.b) || pair.a === pair.b) throw Error("Each intentional pair needs two different track IDs")
        return key(pair.a, pair.b)
      }))
      const silent = new Set(tracks.filter(t => !t.fingerprint.centroidHz).map(t => t.id))
      const pairs = report.pairs.map(pair => {
        const intentional = intended.has(key(pair.a, pair.b))
        const unknown = silent.has(pair.a) || silent.has(pair.b)
        return { ...pair, intentional, distance: unknown ? null : pair.distance,
          flag: intentional || unknown ? null : pair.flag, evidence: unknown ? "insufficient signal" : "post-fader timbre" }
      })
      return { revision, threshold: report.threshold, pairs, flagged: pairs.filter(p => p.flag).length,
        tracks: [...ids], interpretation: "Similarity is not redundancy. Check role, overlap and A/B contribution before removing a part." }
    }
    if (name === "critique" || name === "preflight") {
      const score = p.read(revision)
      const lookup = (type: string) => {
        if (!describe(type)) return undefined
        return resolveParams(type, {}) as Record<string, unknown>
      }
      const runtime = this.pluginRuntime(p)
      const defaultsCache = new Map<string, Record<string, unknown> | undefined>()
      const pluginDefaults = (pluginId: string): Record<string, unknown> | undefined => {
        if (defaultsCache.has(pluginId)) return defaultsCache.get(pluginId)
        let defs: Record<string, unknown> | undefined
        try {
          const device = (score.devices ?? []).find((d) => d.type === "plugin" && d.plugin === pluginId)
          if (device) {
            const meta = describePluginAll(pluginId, { ...runtime, deviceId: device.id, pinnedDigest: device.binaryDigest })
            defs = Object.fromEntries(meta.params.map((m) => [m.id, m.default]))
          }
        } catch { defs = undefined }
        defaultsCache.set(pluginId, defs)
        return defs
      }
      const intents = parseSectionIntents(a.sectionIntents)
      const checks = critiqueScore(score, lookup, { pluginDefaults, sectionBars: a.sectionBars as Array<number | { bar: number; role?: string }> | undefined,
        ...(intents.size ? { sectionIntents: intents } : {}) })
      progress.record("critique", true)
      if (name === "critique") return checks
      const compare = [a.fromBar, a.untilBar, a.againstBar].some(x => x !== undefined)
      if (compare && (a.fromBar === undefined || a.untilBar === undefined || a.againstBar === undefined))
        throw Error("Section comparison requires fromBar, untilBar and againstBar together")
      const arrangement = compare ? listening.arrangement(score, a.fromBar as number, a.untilBar as number, a.againstBar as number,
        intents.get(a.fromBar as number)) : null
      const layers = listening.layers(score, a.fromBar as number | undefined, a.untilBar as number | undefined, undefined, this.assetInfo(p, revision))
      const review = { checks, arrangement, layers }
      const assessment = a.source === undefined ? undefined : await script(a.source as string, structuredClone(score), structuredClone(review))
      const rubric = assessment as { ok?: boolean; pass?: boolean } | null | undefined
      const blocked = assessment === false || rubric?.ok === false || rubric?.pass === false
      progress.record("preflight", { blocked })
      progress.record("layers", true)
      if (arrangement) progress.record("arrangement", true)
      return { revision, bpm: score.bpm, ...review, assessment,
        blocked, next: blocked ? "Revise the score and rerun preflight." : "Bounce the master, then run review for the waveform, spectrogram and musical checks." }
    }
    if (name === "master") {
      return this.master(p, a)
    }
    const score = p.read(revision)
    if (name === "ensure") return this.ensure(score)
    if (name === "read") return { revision, score }
    const liveIRs = () => convolverInputs(p, revision, 48000, undefined, liveChainDevices(score))
    if (name === "graph") {
      const runtime = this.pluginRuntime(p)
      const offline = !existsSync(this.pluginInventoryPath)
      const report = validateMixReport(score, runtime)
      if (report.errors.length) throw Error(report.errors.join("; "))
      const graph = compileGraph(score, { ...runtime, sampleRate: 48000 }, liveIRs())
      const warnings = offline
        ? [...report.warnings, "offline: no plugin inventory; plugin metadata not verified"]
        : report.warnings
      return { ...graph, ...(offline ? { offline: true } : {}), ...(warnings.length ? { warnings } : {}) }
    }
    if (name === "midi") return { revision, ...publish(p, encodeMidi(score), "mid") }
    if (name === "film") return this.filmArchive(p, revision, a)
    if (name === "dawproject") return this.dawproject(p, revision, a)
    const onNonFinite = a.onNonFinite
    if (onNonFinite !== undefined && onNonFinite !== "abort" && onNonFinite !== "contain")
      throw Error(`Expected onNonFinite to be abort or contain, got ${String(onNonFinite)}`)
    const options: BounceOptions = {
      tap: a.tap as string, fromFrame: a.fromFrame as number, untilFrame: a.untilFrame as number,
      plugins: this.pluginRuntime(p),
      ...(onNonFinite !== undefined ? { onNonFinite } : {}),
    }
    // Resolve only live chains: frozen originals must not affect planning.
    // A custom impulse can be shorter or longer than its fallback preset.
    if (name === "plan") {
      const planOptions: BounceOptions = { ...options,
        irAssets: liveIRs(),
        ...(score.tracks.some(t => t.audioClips?.length) ? { samples: samplerInputs(p, revision, 48000) } : {}),
      }
      const plan = bouncePlan(score, planOptions)
      const report = validateMixReport(score, options.plugins)
      progress.record("plan", true)
      return {
        revision, ...plan,
        ...(report.warnings.length ? { warnings: report.warnings } : {}),
      }
    }
    if (name !== "bounce") throw Error(`Unknown command ${name}`)
    const format = a.format ?? "float32"
    if (format !== "pcm24" && format !== "float32") throw Error("Expected pcm24 or float32")
    const inputs = this.renderInputs(p, revision, 48000)
    const { plan, warning } = planBounce(score, { ...options, ...inputs }, a.maxSeconds as number | undefined)
    if (a.verifyCache === true) assertMultiPassDeterministic(score, options)
    const checked = progress.read("preflight")?.blocked === false
    const kernels = resolveKernelMode()
    // Older immutable projects can still name library patches. Match the
    // resolved source in the stem cache before reusing an entire WAV.
    const key = digest(canonical({ id, score: pinScore(score), kernels, options, format, maxSeconds: a.maxSeconds, untilFrame: plan.untilFrame }))
    const nonFiniteKey = `nonFinite:${key}`
    // Long renders that overflow the retained-output budget stream straight to
    // a staging file instead of allocating full-window outL/outR arrays.
    const staging = join(p.dir, "exports", `.stream-${crypto.randomUUID()}.wav.tmp`)
    const renderWav = async (extra: BounceOptions, record: boolean): Promise<Uint8Array> => {
      const opts: BounceOptions = { ...options, untilFrame: plan.untilFrame, ...extra }
      try {
        const rendered = await bounceDetailed(score, opts)
        if (record) this.analysesSet(nonFiniteKey, rendered.nonFinite)
        return encodeWav(rendered.channels, plan.sampleRate, format)
      } catch (error) {
        if ((error as { code?: string }).code !== "RENDER_MEMORY") throw error
        // publish() creates exports/ lazily; the staging file needs it now.
        mkdirSync(join(p.dir, "exports"), { recursive: true })
        // bounceToWav inside try/finally: a failed/aborted render must not
        // leak the partial .stream-*.wav.tmp staging file.
        try {
          const streamed = await bounceToWav(score, { ...opts, path: staging, format })
          if (record) this.analysesSet(nonFiniteKey, streamed.nonFinite)
          return await Bun.file(staging).bytes()
        } finally { try { unlinkSync(staging) } catch {} }
      }
    }
    const job = this.jobs.submit({ key, revision, frames: plan.frames, run: () => renderWav({ ...inputs, cache: this.stems, blockCache: this.blocks }, true) })
    const artifact = await job.done
    if (!artifact) throw Error("Cancelled")
    const nonFinite = this.analysesGet(nonFiniteKey) as NonFiniteFinding[] | undefined
    let verification
    if (a.verifyCache === true) {
      // Deliberately bypass the scheduler, stem cache and block cache on every check.
      const cold = await renderWav(this.renderInputs(p, revision, plan.sampleRate), false)
      const coldId = digest(cold)
      const warmId = digest(artifact.data)
      if (coldId !== warmId) throw recoverable("RENDER_MISMATCH", "Cached and fresh WAVs disagree; export withheld.", {
        expected: coldId, actual: warmId, suggestions: ["Retry in a new host and check plugin determinism."],
      })
      verification = { identical: true, coldId, warmId }
    }
    const report = validateMixReport(score, options.plugins)
    const wav = publish(p, artifact.data, "wav")
    const full = plan.tap === "master" && !plan.fromFrame && plan.frames > 0 && plan.untilFrame >= plan.scoreEndFrame
    if (full) progress.master({ audio: wav.id, frames: plan.frames, format, afterPreflight: checked })
    else if (plan.tap === "master" && !plan.fromFrame && plan.frames > 0) progress.record("partialBounce", { audio: wav.id, frames: plan.frames, scoreEndFrame: plan.scoreEndFrame })
    return {
      revision, job: job.id, frames: plan.frames, kernels,
      blockCache: this.blockCacheStats(),
      ...(verification ? { verification } : {}),
      fullMaster: full,
      next: !full ? "sheet" : !checked ? "Run preflight, then bounce again before delivery" : "review",
      durationMs: Math.round((plan.frames / plan.sampleRate) * 1000),
      tailFrames: plan.tailFrames,
      tailNote: "Estimated release/effect allowance after the last scheduled note. frames already includes any rendered tail; untilFrame sets an explicit end.",
      ...(nonFinite?.length ? { nonFinite } : {}),
      ...(warning ? { warning } : {}),
      ...(report.warnings.length ? { warnings: report.warnings } : {}),
      ...wav,
    }
  }
}
