// studio/plugins/presets.ts — content-addressed user preset library on disk.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { canonical, type EditInput, type Project } from "../project.ts"
import type { Device } from "../types.ts"

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")

export interface PresetDevice {
  type: string
  params: Record<string, unknown>
  source?: string
  plugin?: string
  version?: string
  state?: string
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

function extractDevice(d: Device): PresetDevice {
  const out: PresetDevice = { type: d.type, params: structuredClone(d.params ?? {}) }
  if (d.type === "dsl") {
    if (typeof d.source !== "string") throw new Error(`device ${d.id}: dsl source missing`)
    out.source = d.source
  }
  if (d.type === "plugin") {
    out.plugin = d.plugin
    if (d.version !== undefined) out.version = d.version
    if (d.state !== undefined) out.state = d.state
  }
  return out
}

export function savePreset(project: Project, dir: string, deviceId: string, name: string): PresetRecord {
  validPresetName(name)
  const score = project.read()
  const device = (score.devices ?? []).find((d) => d.id === deviceId)
  if (!device) throw new Error(`no device ${deviceId}`)
  const payload = extractDevice(device)
  const digest = sha256(canonical(payload))
  const record: PresetRecord = { format: 1, name, digest, device: payload }
  mkdirSync(dir, { recursive: true })
  const file = fileFor(dir, name)
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n")
    renameSync(tmp, file)
  } catch (e) {
    try { if (existsSync(tmp)) writeFileSync(tmp, "") } catch {}
    throw e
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
  return rec
}

export function applyPreset(
  project: Project,
  dir: string,
  input: { base: string; requestId: string; device: string; name: string },
): { revision: string; name: string; digest: string; device: string } {
  const rec = loadPreset(dir, input.name)
  const score = project.read(input.base)
  const existing = (score.devices ?? []).find((d) => d.id === input.device)
  if (!existing) throw new Error(`no device ${input.device}`)
  const merged: Device = {
    id: existing.id,
    type: rec.device.type,
    params: structuredClone(rec.device.params) as Device["params"],
    ...(rec.device.source !== undefined ? { source: rec.device.source } : {}),
    ...(rec.device.plugin !== undefined ? { plugin: rec.device.plugin } : {}),
    ...(rec.device.version !== undefined ? { version: rec.device.version } : {}),
    ...(rec.device.state !== undefined ? { state: rec.device.state } : {}),
    ...(existing.key ? { key: existing.key } : {}),
  }
  const revision = project.edit({
    base: input.base, requestId: input.requestId,
    replace: [{ kind: "device", ...merged }],
  } as EditInput)
  return { revision, name: rec.name, digest: rec.digest, device: existing.id }
}
