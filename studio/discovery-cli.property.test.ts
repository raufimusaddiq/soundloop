import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { join } from "node:path"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { encodeWav } from "./wav.ts"

exampleTest("cold CLI: discover from musical intent, import an SFZ, recall the preset and probe it offline", () => {
  const home = mkdtempSync(join(tmpdir(), "sl-first-use-"))
  const cli = (op: string, ...args: (string | object)[]) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), op,
      ...args.map(a => typeof a === "string" ? a : JSON.stringify(a))], {
      env: { ...process.env, SOUNDLOOP_HOME: home, SOUNDLOOP_PLUGIN_PATH: "", SOUNDLOOP_REGISTRY: "" },
    })
    if (result.exitCode) throw Error(result.stderr.toString())
    return JSON.parse(result.stdout.toString())
  }
  try {
    const guide = cli("guide", "instruments")
    expect(guide.tools).toContain("capabilities")
    expect(guide.tools).toContain("dsl")
    const actions = guide.actions.join("\n")
    expect(actions.indexOf("function voice")).toBeGreaterThan(-1)
    expect(actions.indexOf("function voice")).toBeLessThan(actions.indexOf("stock.multisampler"))
    expect(cli("guide", "design").tools).toContain("dsl")
    const bassDrum = cli("capabilities", "bass drum")
    expect(bassDrum.probe.chain[0].patch).toBe("808")
    expect(bassDrum.probe.notes[0].pitch).toBe(36)
    const kick = cli("capabilities", "kick")
    expect(kick.probe.chain[0].patch).toBe("808")
    expect(kick.probe.notes[0].pitch).toBe(36)
    for (const query of ["cymbal", "hi-hat", "hihat", "metallic hat"]) {
      const hat = cli("capabilities", query)
      expect(hat.probe.chain[0].patch, query).toBe("metallic_hat")
      expect(hat.probe.notes[0].pitch, query).toBe(42)
    }
    const compressor = cli("capabilities", "drum compressor")
    expect(compressor.probe.chain[0].type).toBe("stock.compressor")
    expect(compressor.probe.notes).toBeUndefined()
    const gated = cli("capabilities", "drum reverb")
    expect(gated.probe.chain[0].patch).toBe("gated_reverb")
    expect(gated.probe.notes).toBeUndefined()
    expect(cli("capabilities", "warm, mellow pad").probe.chain[0].patch).toMatch(/pad/)
    expect(cli("capabilities", "singer's voice").probe.chain[0].patch).toBe("formant_vox")
    const inventory = cli("capabilities", "classical")
    expect(Object.keys(inventory.builtins)[0]).toBe("patches")
    expect(inventory.tools.instruments).toEqual(expect.arrayContaining(["dsl", "lab", "generate"]))
    expect(inventory.builtins.presets.length).toBeGreaterThan(0)
    const { session } = cli("create")
    const wave = Float32Array.from({ length: 32000 }, (_, i) => .15 * Math.sin(2 * Math.PI * 440 * i / 48000))
    writeFileSync(join(home, "a4.wav"), encodeWav([wave], 48000))
    writeFileSync(join(home, "instrument.sfz"), "<region> sample=a4.wav pitch_keycenter=69")
    cli("import", session, join(home, "instrument.sfz"))
    const caps = cli("capabilities", { session })
    const asset = caps.project.sfz[0].id
    const inst = { type: "stock.multisampler", id: "inst", params: {}, asset }
    const { revision } = cli("edit", { session, base: caps.project.revision, requestId: "add", replace: [
      { kind: "device", ...inst },
      { kind: "chain", id: "rack", owner: "main", order: ["inst"] },
    ] })
    cli("preset.save", { session, device: "inst", name: "violin" })
    const changed = cli("edit", { session, base: revision, requestId: "change", replace: [
      { kind: "device", type: inst.type, id: inst.id, params: {}, preset: "stock.keys" },
    ] })
    cli("preset.apply", { session, base: changed.revision, name: "violin", device: "inst", requestId: "restore" })
    const restored = cli("read", { session }).score.devices[0]
    expect(restored.asset).toBe(asset)
    expect(restored.preset).toBeUndefined()
    const probe = cli("probe", { session, chain: [restored], seconds: 1, textOnly: true })
    expect(probe.levels.lufs.value).toBeGreaterThan(-60)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 30000)
