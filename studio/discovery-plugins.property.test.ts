import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { HOST_BINARY_NAME, VST3_HOST_BINARY_NAME } from "./plugins/build.ts"
import type { Inventory, PluginInventoryEntry } from "./plugins/scan.ts"
import { inventoryForHome } from "./plugins/resolve.ts"
import { pluginReadiness } from "./plugins/readiness.ts"

const sha256 = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex")
const header = Buffer.alloc(64)
header.set(process.platform === "darwin" ? [0xcf, 0xfa, 0xed, 0xfe] :
  process.platform === "win32" ? [0x4d, 0x5a] : [0x7f, 0x45, 0x4c, 0x46])

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "soundloop-readiness-"))
  dirs.push(base)
  const home = join(base, ".soundloop")
  const roots = join(base, "plugins")
  const bins = join(base, "bins")
  mkdirSync(home, { recursive: true })
  mkdirSync(roots, { recursive: true })
  mkdirSync(bins, { recursive: true })
  const cfg = inventoryForHome(home)
  const writeExec = (p: string, bytes: Buffer = header) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, bytes)
    if (process.platform !== "win32") chmodSync(p, 0o755)
  }
  const writeInventory = (inv: Inventory) => {
    mkdirSync(dirname(cfg.inventoryPath), { recursive: true })
    writeFileSync(cfg.inventoryPath, JSON.stringify(inv))
  }
  const binary = (name: string, bytes: Buffer = Buffer.from("fake-plugin-binary-" + name)) => {
    const p = join(roots, name)
    writeFileSync(p, bytes)
    return p
  }
  const entry = (over: Partial<PluginInventoryEntry> & Pick<PluginInventoryEntry, "id">): PluginInventoryEntry => {
    const format = over.format ?? "clap"
    const p = over.path ?? binary(`${format}-${over.id.replace(/[^a-z0-9]+/gi, "_")}.bin`)
    return {
      format, status: "ok", name: "Test", vendor: "", version: "1.0.0",
      path: p, kind: "instrument", headless: true, binaryDigest: sha256(readFileSync(p)),
      ...over,
    }
  }
  const invOf = (plugins: PluginInventoryEntry[], updatedAt = "2026-12-19T00:00:00.000Z"): Inventory => ({
    version: 1, trustedRoots: [roots], updatedAt, plugins, blocklist: [],
  })
  return { base, home, roots, bins, cfg, writeExec, writeInventory, binary, entry, invOf }
}

describe("pluginReadiness", () => {
  exampleTest("unscanned home reports no inventory and path-free defaults", () => {
    const f = fixture()
    const r = pluginReadiness(f.home)
    expect(r).toEqual({
      inventoryState: "unscanned", scanned: false, scannedAt: null, installed: { clap: false, vst3: false },
      supportedEntries: 0, inventoryEntries: 0, entries: [],
    })
    expect(pluginReadiness("")).toEqual(r)
  })

  exampleTest("malformed inventory is distinguished from unscanned", () => {
    const f = fixture()
    mkdirSync(dirname(f.cfg.inventoryPath), { recursive: true })
    writeFileSync(f.cfg.inventoryPath, "{not json")
    const r = pluginReadiness(f.home)
    expect(r.inventoryState).toBe("invalid")
    expect(r.scanned).toBe(false)
    expect(r.scannedAt).toBeNull()
    writeFileSync(f.cfg.inventoryPath, JSON.stringify({ version: 1, plugins: [null] }))
    expect(pluginReadiness(f.home).inventoryState).toBe("invalid")
    expect(r.entries).toEqual([])
  })

  exampleTest("usable hosts vs missing, empty, text, or non-executable hosts", () => {
    const f = fixture()
    f.writeExec(f.cfg.hostPath)
    let r = pluginReadiness(f.home)
    expect(r.installed).toEqual({ clap: true, vst3: false })

    const vst3 = join(dirname(f.cfg.hostPath), VST3_HOST_BINARY_NAME)
    f.writeExec(vst3, Buffer.alloc(0))
    r = pluginReadiness(f.home)
    expect(r.installed).toEqual({ clap: true, vst3: false })

    f.writeExec(vst3, Buffer.from("#!/bin/sh\necho wrong\n"))
    expect(pluginReadiness(f.home).installed.vst3).toBe(false)

    f.writeExec(vst3)
    if (process.platform !== "win32") chmodSync(vst3, 0o644)
    expect(pluginReadiness(f.home).installed.vst3).toBe(process.platform === "win32")
  })

  exampleTest("verified ok entry, unsupported, LV2 detection-only, and counts", () => {
    const f = fixture()
    f.writeExec(f.cfg.hostPath)
    f.writeExec(join(dirname(f.cfg.hostPath), VST3_HOST_BINARY_NAME))
    const good = f.entry({ id: "clap:good" })
    const vst = f.entry({ id: "vst3:good", format: "vst3" })
    const bad = f.entry({ id: "clap:bad", status: "unsupported", reason: "unsupported audio port layout: 3 input ports" })
    const lv2 = f.entry({ id: "lv2:urn:test", format: "lv2", status: "unsupported", reason: "LV2 host not built" })
    const vstNoHost = f.entry({ id: "vst3:discovered", format: "vst3", status: "unsupported", reason: "VST3 host not built: this build supports discovery only" })
    f.writeInventory(f.invOf([good, vst, bad, lv2, vstNoHost]))

    const r = pluginReadiness(f.home, [f.roots])
    expect(r.scanned).toBe(true)
    expect(r.scannedAt).toBe("2026-12-19T00:00:00.000Z")
    expect(r.installed).toEqual({ clap: true, vst3: true })
    expect(r.inventoryEntries).toBe(5)
    expect(r.supportedEntries).toBe(2)
    const byId = Object.fromEntries(r.entries.map((e) => [e.id, e]))
    expect(byId["clap:good"].status).toBe("verified")
    expect(byId["clap:good"].reason).toContain("playback not tested")
    expect(byId["vst3:good"].status).toBe("verified")
    expect(byId["clap:bad"].status).toBe("unsupported")
    expect(byId["clap:bad"].reason).toBe("unsupported audio port layout: 3 input ports")
    expect(byId["lv2:urn:test"].status).toBe("detection-only")
    expect(byId["vst3:discovered"].status).toBe("detection-only")
  })

  exampleTest("host unusable overrides ok entries; missing VST3 host makes VST3 discovery-only", () => {
    const f = fixture()
    f.writeExec(f.cfg.hostPath)
    const clap = f.entry({ id: "clap:one" })
    const vst = f.entry({ id: "vst3:one", format: "vst3" })
    const vstDiscovery = f.entry({ id: "vst3:scan", format: "vst3", status: "unsupported", reason: "VST3 host not built: this build supports discovery only" })
    f.writeInventory(f.invOf([clap, vst, vstDiscovery]))
    let r = pluginReadiness(f.home, [f.roots])
    expect(r.entries.find((e) => e.id === "clap:one")?.status).toBe("verified")
    expect(r.entries.find((e) => e.id === "vst3:one")?.status).toBe("host-unusable")
    expect(r.entries.find((e) => e.id === "vst3:scan")?.status).toBe("detection-only")

    writeFileSync(f.cfg.hostPath, "")
    r = pluginReadiness(f.home, [f.roots])
    expect(r.installed.clap).toBe(false)
    expect(r.entries.find((e) => e.id === "clap:one")?.status).toBe("host-unusable")
    expect(r.supportedEntries).toBe(0)
  })

  exampleTest("missing digest, stale digest, and missing binary are distinct from verified", () => {
    const f = fixture()
    f.writeExec(f.cfg.hostPath)
    const noDigest = f.entry({ id: "clap:no-digest", binaryDigest: undefined })
    const stale = f.entry({ id: "clap:stale" })
    const gone = f.entry({ id: "clap:gone" })
    f.writeInventory(f.invOf([noDigest, stale, gone]))

    let r = pluginReadiness(f.home, [f.roots])
    let byId = Object.fromEntries(r.entries.map((e) => [e.id, e]))
    expect(byId["clap:no-digest"].status).toBe("digest-missing")
    expect(byId["clap:stale"].status).toBe("verified")
    expect(byId["clap:gone"].status).toBe("verified")

    writeFileSync(stale.path, Buffer.from("tampered bytes"))
    unlinkSync(gone.path)
    r = pluginReadiness(f.home, [f.roots])
    byId = Object.fromEntries(r.entries.map((e) => [e.id, e]))
    expect(byId["clap:no-digest"].status).toBe("digest-missing")
    expect(byId["clap:stale"].status).toBe("digest-mismatch")
    expect(byId["clap:gone"].status).toBe("binary-missing")
    expect(r.supportedEntries).toBe(0)
  })

  exampleTest("untrusted paths and invalid digests never verify and reasons leak no paths", () => {
    const f = fixture()
    f.writeExec(f.cfg.hostPath)
    const outside = join(f.base, "outside.bin")
    writeFileSync(outside, Buffer.from("outside"))
    const escaped = f.entry({ id: "clap:escaped", path: outside, binaryDigest: sha256("outside") })
    const badDigest = f.entry({ id: "clap:bad-digest", binaryDigest: "not-a-sha" })
    const leaky = f.entry({
      id: "clap:leaky", status: "unsupported",
      reason: `cannot load ${outside} from ${f.home}/secret and C:\\Users\\me\\plugin.clap`,
    })
    f.writeInventory(f.invOf([escaped, badDigest, leaky]))

    const r = pluginReadiness(f.home, [f.roots])
    const byId = Object.fromEntries(r.entries.map((e) => [e.id, e]))
    expect(byId["clap:escaped"].status).toBe("untrusted")
    expect(byId["clap:bad-digest"].status).toBe("digest-missing")
    expect(byId["clap:leaky"].status).toBe("unsupported")
    const serialized = JSON.stringify(r)
    expect(serialized).not.toContain(f.base)
    expect(serialized).not.toContain(f.home)
    expect(serialized).not.toContain(f.roots)
    expect(serialized).not.toContain(outside)
    expect(serialized).not.toContain("C:\\Users")
    expect(byId["clap:leaky"].reason).toContain("<path>")

    // Inventory trustedRoots are honored when explicit roots are omitted.
    f.writeInventory(f.invOf([f.entry({ id: "clap:in-root" })]))
    const clap = f.entry({ id: "clap:in-root" })
    f.writeInventory(f.invOf([clap], "2026-12-19T01:02:03.000Z"))
    const ok = pluginReadiness(f.home)
    expect(ok.entries[0].status).toBe("verified")
    expect(ok.scannedAt).toBe("2026-12-19T01:02:03.000Z")
  })

  exampleTest("readiness performs no writes and never executes the host or plugin", () => {
    const f = fixture()
    // Executable host that would leave a marker if ever run.
    const marker = join(f.base, "executed.marker")
    const script = join(f.base, "host-script")
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`)
    if (process.platform !== "win32") chmodSync(script, 0o755)
    // No host binary is installed; even if a text host is present it must not run.
    const p = f.entry({ id: "clap:no-write" })
    const inv = f.invOf([p])
    f.writeInventory(inv)
    const before = readFileSync(f.cfg.inventoryPath, "utf8")
    let r = pluginReadiness(f.home, [f.roots])
    expect(r.entries[0].status).toBe("host-unusable")
    expect(readFileSync(f.cfg.inventoryPath, "utf8")).toBe(before)
    expect(() => readFileSync(marker)).toThrow()

    // Install a valid-looking binary (still never executed) and confirm no writes.
    f.writeExec(f.cfg.hostPath)
    r = pluginReadiness(f.home, [f.roots])
    expect(r.entries[0].status).toBe("verified")
    expect(readFileSync(f.cfg.inventoryPath, "utf8")).toBe(before)
    expect(() => readFileSync(marker)).toThrow()
  })
})
