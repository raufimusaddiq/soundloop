// studio/plugins/score.ts — score-side contract for plugin devices.
//
// Score device:
//   { id, type: "plugin", plugin: "clap:soundloop.testsynth",
//     version?: string, params?: { "<paramId>": number }, state?: "<sha256>" }
// Params are CLAP native values (min..max from describe). Automation lanes use
//   { device, parameter: "<paramId>", unit: "normalized" | "native", ... }
// where "normalized" maps 0..1 onto [min, max] (stepped params round).
import type { DeviceKey } from "../types.ts"
import type { PluginParamInfo } from "./protocol.ts"

export interface PluginDeviceScore {
  id: string
  type: "plugin"
  plugin: string
  version?: string
  params?: Record<string, number>
  state?: string
  binaryDigest?: string
  key?: DeviceKey // sidechain key into the plugin's second input bus
}

const ALLOWED_KEYS = new Set(["id", "type", "plugin", "version", "params", "state", "binaryDigest", "key"]) // key: sidechain source, validated by mixer.checkKey
const PLUGIN_ID = /^(clap|vst3|lv2):\S+$/
const SHA256 = /^[0-9a-f]{64}$/

export function isPluginDevice(dev: unknown): dev is PluginDeviceScore {
  return validatePluginDevice(dev).length === 0
}

/**
 * Validate the score-side plugin device contract. Returns a list of human
 * readable errors; empty array means valid.
 */
export function validatePluginDevice(dev: unknown): string[] {
  const errors: string[] = []
  if (!dev || typeof dev !== "object" || Array.isArray(dev)) return ["plugin device must be an object"]
  const d = dev as Record<string, unknown>
  const label = typeof d.id === "string" && d.id.trim() ? `device ${d.id}` : "plugin device"
  if (typeof d.id !== "string" || d.id.trim().length === 0) errors.push(`${label}: id must be a non-empty string`)
  if (d.type !== "plugin") errors.push(`${label}: type must be "plugin"`)
  if (typeof d.plugin !== "string" || !PLUGIN_ID.test(d.plugin))
    errors.push(`${label}: plugin must be "<format>:<plugin id>" (clap/vst3/lv2), got ${JSON.stringify(d.plugin)}`)
  if (d.version !== undefined && (typeof d.version !== "string" || d.version.length === 0))
    errors.push(`${label}: version must be a non-empty string when present`)
  if (d.params !== undefined) {
    if (!d.params || typeof d.params !== "object" || Array.isArray(d.params)) {
      errors.push(`${label}: params must be an object mapping param IDs to numbers`)
    } else {
      for (const [k, v] of Object.entries(d.params as Record<string, unknown>)) {
        if (!k) errors.push(`${label}: params contains an empty parameter ID`)
        if (typeof v !== "number" || !Number.isFinite(v))
          errors.push(`${label}: param ${JSON.stringify(k)} must be a finite number`)
      }
    }
  }
  if (d.state !== undefined) {
    if (typeof d.state !== "string" || !SHA256.test(d.state))
      errors.push(`${label}: state must be a sha256 hex digest (64 lowercase hex chars)`)
  }
  if (d.binaryDigest !== undefined) {
    if (typeof d.binaryDigest !== "string" || !SHA256.test(d.binaryDigest))
      errors.push(`${label}: binaryDigest must be a sha256 hex digest (64 lowercase hex chars)`)
  }
  for (const k of Object.keys(d)) {
    if (!ALLOWED_KEYS.has(k)) errors.push(`${label}: unknown field ${JSON.stringify(k)}`)
  }
  return errors
}

/** Validate automation lane parameter references against a device's described params. */
export function validatePluginAutomation(
  lane: { device: string; parameter: string; unit?: string },
  params: PluginParamInfo[],
): string[] {
  const errors: string[] = []
  if (lane.unit !== undefined && lane.unit !== "normalized" && lane.unit !== "native") {
    errors.push(`automation ${lane.device}/${lane.parameter}: unit must be "normalized" or "native", got ${JSON.stringify(lane.unit)}`)
  }
  const spec = params.find((p) => p.id === lane.parameter)
  if (!spec) {
    errors.push(`automation ${lane.device}: unknown parameter ${JSON.stringify(lane.parameter)}`)
  } else if (!spec.automatable) {
    errors.push(`automation ${lane.device}: parameter ${lane.parameter} is not automatable`)
  }
  return errors
}

/** Convert an automation value to the plugin native value for a param spec. */
export function automationToNative(value: number, spec: Pick<PluginParamInfo, "min" | "max" | "stepped">, unit: string): number {
  if (!Number.isFinite(value)) throw new RangeError(`automation value must be finite, got ${value}`)
  let v: number
  if (unit === "normalized") {
    const t = Math.min(1, Math.max(0, value))
    v = spec.min + t * (spec.max - spec.min)
  } else if (unit === "native") {
    v = value
  } else {
    throw new RangeError(`unsupported automation unit: ${unit}`)
  }
  v = Math.min(spec.max, Math.max(spec.min, v))
  if (spec.stepped) v = Math.min(spec.max, Math.max(spec.min, Math.round(v)))
  return v
}
