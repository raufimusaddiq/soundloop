import { expect, test } from "bun:test"
import {
  applyArgs, appArgs, classifyApply, classifyScan, detectTools, parsePluginCache,
  remoteScannerArgs, scanArgs, PLUGIN_FORMATS_LINUX, SCANNER_MESSAGES, SCANNER_PROTOCOL_VERSION,
} from "./engine.ts"
import type { ApplyOptions } from "./engine.ts"

const apply = (o: Partial<ApplyOptions> = {}): ApplyOptions => ({ project: "song.uapmdz", ...o })

test("applyArgs emits only the documented uapmd-apply options", () => {
  expect(applyArgs({ project: "song.uapmdz" })).toEqual(["song.uapmdz"])
  expect(applyArgs(apply({ out: "out/mix.wav", sampleRate: 96000, bufferSize: 512, durationSeconds: 30 })))
    .toEqual(["song.uapmdz", "--out", "out/mix.wav", "--sample-rate", "96000", "--buffer-size", "512", "--duration", "30"])
})

test("applyArgs rejects empty paths and bad numbers", () => {
  expect(() => applyArgs({ project: "" })).toThrow()
  expect(() => applyArgs(apply({ out: "" }))).toThrow()
  expect(() => applyArgs(apply({ sampleRate: 0 }))).toThrow(RangeError)
  expect(() => applyArgs(apply({ bufferSize: 1.5 }))).toThrow(RangeError)
  expect(() => applyArgs(apply({ durationSeconds: -1 }))).toThrow(RangeError)
  expect(() => applyArgs(apply({ durationSeconds: Number.POSITIVE_INFINITY }))).toThrow(RangeError)
})

test("scanArgs mirrors uapmd-scan --timeout with upstream validation", () => {
  expect(scanArgs()).toEqual([])
  expect(scanArgs(30)).toEqual(["--timeout", "30"])
  expect(scanArgs(0)).toEqual(["--timeout", "0"])
  expect(() => scanArgs(-1)).toThrow(RangeError)
  expect(() => scanArgs(Number.NaN)).toThrow(RangeError)
})

test("appArgs enforces --full requiring --scan-only and validates the MCP port", () => {
  expect(appArgs()).toEqual([])
  expect(() => appArgs({ full: true })).toThrow("--full requires --scan-only")
  expect(appArgs({ scanOnly: true, forceRescan: true, full: true })).toEqual(["--scan-only", "--force-rescan", "--full"])
  expect(appArgs({ mcpPort: 37373 })).toEqual(["--mcp-server", "37373"])
  expect(() => appArgs({ mcpPort: 70000 })).toThrow(RangeError)
  expect(() => appArgs({ mcpPort: 1.5 })).toThrow(RangeError)
})

test("remoteScannerArgs reproduces the isolated worker command", () => {
  expect(remoteScannerArgs("uapmd-app", 51234, "tok"))
    .toEqual(["uapmd-app", "--scan-only", "--ipc-client", "--ipc-host", "127.0.0.1", "--ipc-port", "51234", "--ipc-token", "tok"])
  expect(() => remoteScannerArgs("", 1, "t")).toThrow()
  expect(() => remoteScannerArgs("uapmd-app", -1, "t")).toThrow(RangeError)
  expect(() => remoteScannerArgs("uapmd-app", 1, "")).toThrow()
})

test("classifyApply maps the stderr contract and parses the Done line", () => {
  const ok = classifyApply({ exitCode: 0, stdout: "", stderr: "Loading project: s.uapmdz\nDone. Output written to: /abs/mix.wav (12.5 s)\n" })
  expect(ok.ok).toBe(true)
  expect(ok.output).toBe("/abs/mix.wav")
  expect(ok.seconds).toBe(12.5)
  expect(classifyApply({ exitCode: 0, stdout: "", stderr: "" }).ok).toBe(true)
  const err = (stderr: string, exitCode = 1) => classifyApply({ exitCode, stdout: "", stderr })
  expect(err("Project file not found: s.uapmdz").error).toBe("NOT_FOUND")
  expect(err("Failed to load project: bad plugin").error).toBe("LOAD_FAILED")
  expect(err("Cannot determine project duration. Use --duration to specify it.").error).toBe("NO_DURATION")
  expect(err("Render canceled.").error).toBe("CANCELED")
  expect(err("Rendering failed. boom").error).toBe("RENDER_FAILED")
  expect(err("Exception: kaboom").error).toBe("RENDER_FAILED")
  expect(err("Project file not found: s.uapmdz").message).toBe("Project file not found: s.uapmdz")
})

test("classifyScan separates argument errors from scan failures", () => {
  const ok = classifyScan({ exitCode: 0, stdout: "Slow scanning catalog\nAll plugin bundles were handled locally.\n", stderr: "" })
  expect(ok.ok).toBe(true)
  expect(ok.report).toContain("Slow scanning catalog")
  const bad = (stderr: string) => classifyScan({ exitCode: 1, stdout: "", stderr })
  expect(bad("Invalid timeout value: x").error).toBe("BAD_ARGS")
  expect(bad("Unknown argument: --nope").error).toBe("BAD_ARGS")
  expect(bad("--timeout requires a value").error).toBe("BAD_ARGS")
  expect(bad("Full verification reported failures").error).toBe("SCAN_FAILED")
})

test("parsePluginCache reads the remidy catalog cache and rejects malformed entries", () => {
  const plugins = parsePluginCache(JSON.stringify({ plugins: [
    { format: "VST3", id: "ABC123", bundle: "/vst/Inst.vst3", name: "Inst", vendor: "Acme", url: "" },
    { format: "CLAP", id: "clap-x" },
  ] }))
  expect(plugins[0]).toEqual({ format: "VST3", id: "ABC123", bundle: "/vst/Inst.vst3", name: "Inst", vendor: "Acme", url: "" })
  expect(plugins[1]).toEqual({ format: "CLAP", id: "clap-x", bundle: undefined, name: undefined, vendor: undefined, url: undefined })
  expect(() => parsePluginCache(JSON.stringify({ plugins: [{ name: "no format" }] }))).toThrow(TypeError)
  expect(() => parsePluginCache(JSON.stringify({ plugins: {} }))).toThrow(TypeError)
})

test("tool detection and static capability metadata stay metadata-only", () => {
  const tools = detectTools()
  for (const v of Object.values(tools)) expect(v === null || typeof v === "string").toBe(true)
  expect(PLUGIN_FORMATS_LINUX).toEqual(["VST3", "LV2", "CLAP"])
  expect(SCANNER_PROTOCOL_VERSION).toBe(1)
  expect(SCANNER_MESSAGES).toContain("scanResult")
})