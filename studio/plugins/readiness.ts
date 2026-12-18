// studio/plugins/readiness.ts — path-free, read-only plugin readiness summary for discovery.
// Never executes a plugin or host, never writes, and never exposes filesystem paths.
// Keep "verified" distinct from playable; only a real open/activation proves playback.
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs"
import { hostPathFor } from "./build.ts"
import { inventoryForHome, resolveVerified } from "./resolve.ts"
import { readInventory, type Inventory, type PluginInventoryEntry } from "./scan.ts"

export type PluginReadinessStatus =
  | "verified"          // binary matches scanned digest and host looks usable; playback NOT proven
  | "digest-missing"    // scanned ok entry has no 64-hex binary digest
  | "digest-mismatch"   // binary bytes differ from the scanned digest (stale inventory)
  | "binary-missing"    // inventory path missing or unreadable
  | "untrusted"         // binary escapes trusted roots
  | "host-unusable"     // host missing, empty, non-executable, or wrong binary format
  | "detection-only"    // discovered (e.g. LV2 or host-less VST3) but not loadable
  | "unsupported"       // scan recorded an unsupported entry while a usable host exists
  | "unverified"        // verification failed for another reason

export interface PluginReadinessEntry {
  id: string
  name: string
  vendor: string
  format: string
  kind: string
  status: PluginReadinessStatus
  reason?: string
}

export interface PluginReadiness {
  inventoryState: "unscanned" | "invalid" | "scanned"
  scanned: boolean
  scannedAt: string | null
  installed: { clap: boolean; vst3: boolean }
  supportedEntries: number
  inventoryEntries: number
  entries: PluginReadinessEntry[]
}

const SHA256_RE = /^[0-9a-f]{64}$/

/** Non-executing sanity check: non-empty regular executable with the platform's binary magic. */
// ponytail: header-only check, not a full parser or execution probe; verify deeper only if a corrupt host must be caught before spawn.
function usableExecutable(path: string): boolean {
  let fd: number | undefined
  try {
    const st = statSync(path)
    if (!st.isFile() || st.size < 64) return false
    if (process.platform !== "win32") accessSync(path, constants.X_OK)
    const buf = Buffer.alloc(4)
    fd = openSync(path, "r")
    if (readSync(fd, buf, 0, 4, 0) !== 4) return false
    if (process.platform === "win32") return buf[0] === 0x4d && buf[1] === 0x5a
    if (process.platform === "darwin") {
      const m = buf.readUInt32BE(0)
      return m === 0xfeedface || m === 0xcefaedfe || m === 0xfeedfacf || m === 0xcffaedfe || m === 0xcafebabe || m === 0xbebafeca
    }
    return buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46 // ELF
  } catch {
    return false
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

/** Redact known roots plus any remaining path-like token from a reason string. */
function scrub(text: string, secrets: string[]): string {
  let s = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240)
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
    s = s.split(secret).join("<path>")
  }
  s = s.replace(/(?:[A-Za-z]:[\\/]|\/|\\\\)[^\s"'`)]*/g, "<path>")
  return s.trim() || "unsupported"
}

function entryReason(entry: PluginInventoryEntry, secrets: string[]): string | undefined {
  return typeof entry.reason === "string" && entry.reason ? scrub(entry.reason, secrets) : undefined
}

/**
 * Summarize plugin readiness for a SOUNDLOOP_HOME without any plugin execution or writes.
 * `roots` are optional trusted plugin roots; when omitted the inventory's trustedRoots
 * are used. With no trusted roots verification fails closed.
 */
export function pluginReadiness(home: string, roots: string[] = [], inventory?: Inventory): PluginReadiness {
  const unavailable: PluginReadiness = {
    inventoryState: "unscanned", scanned: false, scannedAt: null, installed: { clap: false, vst3: false },
    supportedEntries: 0, inventoryEntries: 0, entries: [],
  }
  if (typeof home !== "string" || !home || home.includes("\0")) return unavailable

  const pcfg = inventoryForHome(home)
  const installed = {
    clap: usableExecutable(pcfg.hostPath),
    vst3: usableExecutable(hostPathFor("vst3", pcfg.hostPath)),
  }

  let inv: Inventory
  try {
    inv = inventory ?? readInventory(pcfg.inventoryPath)
  } catch (error) {
    return { ...unavailable, installed,
      inventoryState: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unscanned" : "invalid" }
  }

  const trustedRoots = (Array.isArray(roots) ? roots : []).filter((r): r is string => typeof r === "string" && r.length > 0 && !r.includes("\0"))
  const invRoots = Array.isArray(inv.trustedRoots)
    ? inv.trustedRoots.filter((r): r is string => typeof r === "string" && r.length > 0 && !r.includes("\0"))
    : []
  const verifyRoots = trustedRoots.length ? trustedRoots : invRoots
  const homeSecrets = [home, ...trustedRoots, ...invRoots]

  const entries: PluginReadinessEntry[] = inv.plugins.map((entry) => {
    const out: PluginReadinessEntry = {
      id: scrub(entry.id, [entry.path, ...homeSecrets]),
      name: scrub(entry.name, [entry.path, ...homeSecrets]),
      vendor: entry.vendor && scrub(entry.vendor, [entry.path, ...homeSecrets]),
      format: String(entry.format ?? "unknown"),
      kind: String(entry.kind ?? "unknown"),
      status: "unverified",
    }
    const secrets = [entry.path, ...homeSecrets]
    const hostOk = entry.format === "clap" ? installed.clap : entry.format === "vst3" ? installed.vst3 : false

    if (entry.format === "lv2") {
      out.status = "detection-only"
      out.reason = "LV2 is detection only: no LV2 host is available"
    } else if (entry.format !== "clap" && entry.format !== "vst3") {
      out.status = "unsupported"
      out.reason = "unsupported plugin format"
    } else if (entry.status !== "ok") {
      const rawReason = String(entry.reason ?? "")
      const discovery = /discovery only|host not built/i.test(rawReason)
      if (discovery) {
        out.status = "detection-only"
        out.reason = `${entry.format.toUpperCase()} detection only: host is not built`
      } else if (!hostOk) {
        out.status = "host-unusable"
        out.reason = `${entry.format} host is missing, empty, or not a valid executable`
      } else {
        out.status = "unsupported"
        out.reason = entryReason(entry, secrets) ?? "unsupported by scan"
      }
    } else if (!hostOk) {
      out.status = "host-unusable"
      out.reason = `${entry.format} host is missing, empty, or not a valid executable`
    } else if (typeof entry.binaryDigest !== "string" || !SHA256_RE.test(entry.binaryDigest)) {
      out.status = "digest-missing"
      out.reason = "inventory entry has no binary digest to verify; rescan before use"
    } else {
      try {
        resolveVerified(entry, {
          trustedRoots: verifyRoots,
        })
        // A matching digest proves integrity of the scanned bytes, never playback.
        out.status = "verified"
        out.reason = "binary digest verified; playback not tested (readiness never executes plugins)"
      } catch (e) {
        const code = (e as { code?: string } | null)?.code
        if (code === "PLUGIN_MISMATCH") {
          out.status = "digest-mismatch"
          out.reason = "binary digest differs from the scanned inventory digest; rescan before use"
        } else if (code === "PLUGIN_MISSING" || code === "NOT_FOUND") {
          out.status = "binary-missing"
          out.reason = "plugin binary is missing or has no path; rescan or reinstall"
        } else if (code === "PLUGIN_UNTRUSTED") {
          out.status = "untrusted"
          out.reason = "plugin binary is missing or escapes trusted plugin roots"
        } else if (code === "UNSUPPORTED") {
          out.status = "unsupported"
          out.reason = entryReason(entry, secrets) ?? "unsupported by scan"
        } else {
          out.status = "unverified"
          out.reason = "binary verification failed"
        }
      }
    }
    return out
  })

  const updatedAt = inv.updatedAt
  const scannedAt = typeof updatedAt === "string" && updatedAt && !Number.isNaN(Date.parse(updatedAt)) ? new Date(updatedAt).toISOString() : null
  return {
    inventoryState: "scanned", scanned: true,
    scannedAt,
    installed,
    supportedEntries: entries.filter((e) => e.status === "verified").length,
    inventoryEntries: entries.length,
    entries,
  }
}
