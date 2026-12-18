// studio/plugins/presets.ts — content-addressed user preset library on disk.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pinPatchRef } from "../dsp/device.ts"
import { convolverInputs, instrumentInputs, samplerInputs, tableInputs } from "../library.ts"
import { validateMix } from "../mixer.ts"
import { canonical, type EditInput, type Project } from "../project.ts"
import type { Device, Score } from "../types.ts"
import { PluginError } from "./protocol.ts"
import { defaultInventoryPath, readInventory, type Inventory } from "./scan.ts"
import { resolveVerified } from "./resolve.ts"

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const sha256Bytes = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export interface PresetDevice {
  type: string
  params: Record<string, unknown>
  asset?: string
  source?: string
  patch?: string
  preset?: string
  pack?: string
  sfz?: string
  tables?: Device["tables"]
  plugin?: string
  version?: string
  state?: string
  stateBlob?: string   // base64 native plugin state bytes, verified against state
  binaryDigest?: string // sha256 pin of the plugin binary
}

export interface PresetRecord {
  format: 1
  name: string
  digest: string
  device: PresetDevice
}

export function validPresetName(name: string): void {
  if (typeof name !== "string" || !NAME_RE.test(name))
    throw new Error(`preset name must be 1..64 chars of letters, digits, . _ - and start alphanumeric, got ${JSON.stringify(name)}`)
}

function fileFor(dir: string, name: string): string {
  validPresetName(name)
  return join(dir, `${name}.json`)
}

/** The project cache stores its content-addressed objects under <project>/objects. */
function projectObjectsDir(project: Project): string {
  return join((project as unknown as { dir: string }).dir, "objects")
}

function extractDevice(project: Project, device: Device): PresetDevice {
  // A built-in reference is saved as the exact source it renders now, like a committed device.
  const d = pinPatchRef(device)
  const out: PresetDevice = { type: d.type, params: structuredClone(d.params ?? {}) }
  if (d.asset !== undefined) out.asset = d.asset
  if (d.preset !== undefined) out.preset = d.preset
  if (d.pack !== undefined) out.pack = d.pack
  if (d.sfz !== undefined) out.sfz = d.sfz
  if (d.tables !== undefined) out.tables = structuredClone(d.tables)
  if (d.type === "dsl") {
    if (typeof d.source === "string") out.source = d.source
    else if (typeof d.patch === "string") out.patch = d.patch
    else throw new Error(`device ${d.id}: dsl source missing`)
  }
  if (d.type === "plugin") {
    out.plugin = d.plugin
    if (d.version !== undefined) out.version = d.version
    if (d.binaryDigest !== undefined) {
      if (typeof d.binaryDigest !== "string" || !SHA256_RE.test(d.binaryDigest))
        throw new Error(`device ${d.id}: invalid plugin binaryDigest ${JSON.stringify(d.binaryDigest)}`)
      out.binaryDigest = d.binaryDigest
    }
    if (d.state !== undefined) {
      if (typeof d.state !== "string" || !SHA256_RE.test(d.state))
        throw new Error(`device ${d.id}: invalid plugin state digest ${JSON.stringify(d.state)}`)
      const file = join(projectObjectsDir(project), d.state)
      let raw: Buffer
      try { raw = readFileSync(file) } catch {
        throw new Error(`device ${d.id}: plugin state object ${d.state} is missing`)
      }
      if (raw.length === 0) throw new Error(`device ${d.id}: plugin state object ${d.state} is empty`)
      if (sha256Bytes(raw) !== d.state)
        throw new Error(`device ${d.id}: plugin state object ${d.state} is corrupted`)
      out.state = d.state
      // Carry the actual bytes so the preset can be applied in a fresh project.
      out.stateBlob = raw.toString("base64")
    }
  }
  return out
}

export interface SavePresetOptions {
  validateScore?: (score: Score) => void
}

export function savePreset(
  project: Project,
  dir: string,
  deviceId: string,
  name: string,
  opts: SavePresetOptions = {},
): PresetRecord {
  validPresetName(name)
  const score = project.read()
  const device = (score.devices ?? []).find((d) => d.id === deviceId)
  if (!device) throw new Error(`no device ${deviceId}`)
  opts.validateScore?.(score)
  const payload = extractDevice(project, device)
  const digest = sha256(canonical(payload))
  const record: PresetRecord = { format: 1, name, digest, device: payload }
  mkdirSync(dir, { recursive: true })
  const file = fileFor(dir, name)
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n")
    renameSync(tmp, file)
  } finally {
    // Always remove a leftover temp: never leave an empty/partial temp file.
    rmSync(tmp, { force: true })
  }
  return record
}

export function listPresets(dir: string, query?: string): PresetRecord[] {
  if (!existsSync(dir)) return []
  const q = (query ?? "").trim().toLowerCase()
  const out: PresetRecord[] = []
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const rec = JSON.parse(readFileSync(join(dir, file), "utf8")) as PresetRecord
      if (rec?.format !== 1 || typeof rec.name !== "string" || !rec.device) continue
      if (!NAME_RE.test(rec.name)) continue
      if (rec.device.binaryDigest !== undefined &&
          (typeof rec.device.binaryDigest !== "string" || !SHA256_RE.test(rec.device.binaryDigest))) continue
      if (q && !`${rec.name} ${rec.device.type} ${rec.device.plugin ?? ""}`.toLowerCase().includes(q)) continue
      out.push(rec)
    } catch { /* ignore unreadable/corrupt preset files in listing */ }
  }
  return out
}

export function loadPreset(dir: string, name: string): PresetRecord {
  const file = fileFor(dir, name)
  if (!existsSync(file)) throw new Error(`unknown preset ${JSON.stringify(name)}`)
  const rec = JSON.parse(readFileSync(file, "utf8")) as PresetRecord
  if (rec?.format !== 1 || !rec.device || rec.name !== name)
    throw new Error(`invalid preset file for ${JSON.stringify(name)}`)
  if (rec.device.binaryDigest !== undefined &&
      (typeof rec.device.binaryDigest !== "string" || !SHA256_RE.test(rec.device.binaryDigest)))
    throw new Error(`invalid preset file for ${JSON.stringify(name)}: invalid binaryDigest`)
  return rec
}

function writeStateObjectSync(objectsDir: string, hash: string, raw: Buffer): void {
  mkdirSync(objectsDir, { recursive: true })
  const target = join(objectsDir, hash)
  if (existsSync(target)) {
    const existing = readFileSync(target)
    if (sha256Bytes(existing) === hash) return
    throw new Error(`state object ${hash} exists but is corrupted`)
  }
  const tmp = join(objectsDir, `.state-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, raw)
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function verifyAndStorePresetState(project: Project, name: string, device: PresetDevice): void {
  if (device.state === undefined) {
    if (device.stateBlob !== undefined) throw new Error(`preset ${JSON.stringify(name)}: state bytes without a state digest`)
    return
  }
  if (typeof device.state !== "string" || !SHA256_RE.test(device.state))
    throw new Error(`preset ${JSON.stringify(name)}: invalid state digest`)
  if (typeof device.stateBlob !== "string" || device.stateBlob.length === 0)
    throw new Error(`preset ${JSON.stringify(name)}: missing plugin state bytes for ${device.state}`)
  const raw = Buffer.from(device.stateBlob, "base64")
  if (raw.length === 0) throw new Error(`preset ${JSON.stringify(name)}: empty plugin state bytes`)
  const actual = sha256Bytes(raw)
  if (actual !== device.state)
    throw new Error(`preset ${JSON.stringify(name)}: state hash mismatch (expected ${device.state}, got ${actual})`)
  writeStateObjectSync(projectObjectsDir(project), device.state, raw)
}

export interface ApplyPresetOptions {
  inventory?: Inventory
  inventoryPath?: string
  trustedRoots?: string[]
  validateCandidate?: (score: Score) => void
  /** Verified artifact bytes for a locked instrument pack (host package cache). */
  sampleRate?: number
  readPack?: (lock: { id: string; version: string; hash: string }) => Uint8Array
}

function verifyAppliedDependencies(
  project: Project,
  base: string,
  score: Score,
  device: Device,
  readPack: ApplyPresetOptions["readPack"],
  rate: number,
): void {
  if (device.type === "stock.multisampler") {
    instrumentInputs(project, base, rate, readPack, [device], score.packages)
  } else if (device.type === "stock.sampler") {
    samplerInputs(project, base, rate, [device])
  } else if (device.type === "stock.convolver") {
    convolverInputs(project, base, rate, undefined, [device])
  } else if (device.type === "dsl") {
    tableInputs(project, base, [device])
  }
}

function verifyPresetBinaryPin(
  existing: Device,
  rec: PresetRecord,
  opts: ApplyPresetOptions,
): string | undefined {
  const pin = rec.device.binaryDigest
  if (pin !== undefined && (typeof pin !== "string" || !SHA256_RE.test(pin)))
    throw new PluginError("PLUGIN_MISMATCH", `preset ${JSON.stringify(rec.name)}: invalid binaryDigest ${JSON.stringify(pin)}`, {
      plugin: rec.device.plugin, expected: String(pin), actual: null,
    })
  if (rec.device.type !== "plugin") return undefined
  const pluginId = rec.device.plugin ?? existing.plugin
  const existingPin = existing.type === "plugin" ? existing.binaryDigest : undefined
  if (existingPin !== undefined && pin !== undefined && existingPin !== pin) {
    const plugin = rec.device.plugin ?? existing.plugin
    throw new PluginError(
      "PLUGIN_MISMATCH",
      `[device ${existing.id}, plugin ${plugin}] plugin binary mismatch: expected ${pin}, actual ${existingPin}`,
      { device: existing.id, plugin, expected: pin, actual: existingPin },
    )
  }
  let effectivePin = pin
  if (pin === undefined && existingPin !== undefined) {
    const samePlugin = rec.device.plugin === undefined || existing.plugin === undefined ||
      rec.device.plugin === existing.plugin
    if (!samePlugin) {
      throw new PluginError(
        "PLUGIN_MISMATCH",
        `[device ${existing.id}, plugin ${rec.device.plugin}] preset changes plugin without a binaryDigest and would drop pin ${existingPin}`,
        { device: existing.id, plugin: rec.device.plugin, expected: existingPin, actual: null },
      )
    }
    effectivePin = existingPin
  }
  let inv = opts.inventory
  if (!inv) {
    try {
      const invPath = opts.inventoryPath ?? defaultInventoryPath()
      if (existsSync(invPath)) inv = readInventory(invPath)
    } catch { /* no inventory available */ }
  }
  if (!pluginId) return effectivePin
  if (inv) {
    const entry = inv.plugins.find((p) => p.id === pluginId)
    if (entry) {
      resolveVerified(entry, {
        inventory: inv,
        pinnedDigest: effectivePin,
        deviceId: existing.id,
        trustedRoots: opts.trustedRoots,
      })
      return effectivePin
    }
  }
  // Without an inventory entry we cannot hash the actual binary. If the target
  // device or preset pins a binary, keep that pin in the score so later
  // load-time verification still enforces it.
  return effectivePin
}

export function applyPreset(
  project: Project,
  dir: string,
  input: { base: string; requestId: string; device: string; name: string },
  opts: ApplyPresetOptions = {},
): { revision: string; name: string; digest: string; device: string } {
  const rec = loadPreset(dir, input.name)
  const score = project.read(input.base)
  const existing = (score.devices ?? []).find((d) => d.id === input.device)
  if (!existing) throw new Error(`no device ${input.device}`)
  const effectivePin = verifyPresetBinaryPin(existing, rec, opts)
  const merged: Device = {
    id: existing.id,
    type: rec.device.type,
    params: structuredClone(rec.device.params) as Device["params"],
    ...(rec.device.asset !== undefined ? { asset: rec.device.asset } : {}),
    ...(rec.device.source !== undefined ? { source: rec.device.source } : {}),
    ...(rec.device.patch !== undefined ? { patch: rec.device.patch } : {}),
    ...(rec.device.preset !== undefined ? { preset: rec.device.preset } : {}),
    ...(rec.device.pack !== undefined ? { pack: rec.device.pack } : {}),
    ...(rec.device.sfz !== undefined ? { sfz: rec.device.sfz } : {}),
    ...(rec.device.tables !== undefined ? { tables: structuredClone(rec.device.tables) } : {}),
    ...(rec.device.plugin !== undefined ? { plugin: rec.device.plugin } : {}),
    ...(rec.device.version !== undefined ? { version: rec.device.version } : {}),
    ...(effectivePin !== undefined ? { binaryDigest: effectivePin } : {}),
    ...(rec.device.state !== undefined ? { state: rec.device.state } : {}),
    ...(existing.key ? { key: existing.key } : {}),
  }
  const candidate: Score = {
    ...score,
    devices: (score.devices ?? []).map((d) => (d.id === existing.id ? merged : d)),
  }
  const errors = validateMix(candidate)
  if (errors.length) throw Object.assign(Error(errors.join("; ")), { code: "INVALID_MIX" })
  verifyAppliedDependencies(project, input.base, score, merged, opts.readPack, opts.sampleRate ?? 48000)
  opts.validateCandidate?.(candidate)
  verifyAndStorePresetState(project, rec.name, rec.device)
  const revision = project.edit({
    base: input.base, requestId: input.requestId,
    replace: [{ kind: "device", ...merged }],
  } as EditInput)
  return { revision, name: rec.name, digest: rec.digest, device: existing.id }
}
