// studio/clap-transport-midi-presets.property.test.ts — verification: musical transport,
// pitch bend / CC forwarding and native preset discovery + load, end to end
// on Windows (MSVC-built clap-host + testsynth).
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { Soundloop } from "./host.ts"
import { buildPlugins, hasPluginCompiler, HOST_BINARY_NAME, type BuildResult } from "./plugins/build.ts"
import { createPluginDevice, PluginWorker } from "./plugins/client.ts"
import { describePresets, loadPluginPreset } from "./plugins/describe.ts"
import { scanPlugins } from "./plugins/scan.ts"

const SR = 48000

let shared: { dir: string; built: BuildResult } | null = null
let sharedDir = "" // recorded before building so a failed build still gets cleaned up
function built(): { dir: string; built: BuildResult } {
  if (!shared) {
    if (!sharedDir) sharedDir = mkdtempSync(join(tmpdir(), "soundloop-p04-"))
    shared = { dir: sharedDir, built: buildPlugins({ cacheDir: join(sharedDir, "build") }) }
  }
  return shared
}
afterAll(() => {
  if (!sharedDir) return
  try { rmSync(sharedDir, { recursive: true, force: true }) } catch { /* temp cleanup best-effort */ }
})

/** testsynth state v2: magic, version, 4 param doubles, then 7 transport
 *  doubles (tempo, songPosBeats, songPosSeconds, barStart, barNumber, tsigNum, tsigDenom). */
function decodeSynthState(b64: string): { version: number; vals: number[]; tr: number[] } {
  const buf = Buffer.from(b64, "base64")
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  expect(dv.getUint32(0, true)).toBe(0x534c5453)
  return {
    version: dv.getUint32(4, true),
    vals: Array.from({ length: 4 }, (_, i) => dv.getFloat64(8 + i * 8, true)),
    tr: Array.from({ length: 7 }, (_, i) => dv.getFloat64(40 + i * 8, true)),
  }
}

const rms = (buf: Float32Array, from: number, until: number): number => {
  let s = 0
  for (let i = from; i < until; i++) s += buf[i]! * buf[i]!
  return Math.sqrt(s / Math.max(1, until - from))
}

/** Sign changes of a bipolar waveform: proportional to frequency for saws. */
function crossings(buf: Float32Array): number {
  let c = 0
  let prev = buf[0]! >= 0
  for (let i = 1; i < buf.length; i++) {
    const cur = buf[i]! >= 0
    if (cur !== prev) c++
    prev = cur
  }
  return c
}

describe("musical transport, MIDI CC/bend and native presets", () => {
  exampleTest("transport metadata reaches the plugin and round-trips through state", () => {
    if (!hasPluginCompiler()) return
    const { built: b } = built()
    const w = new PluginWorker({ hostPath: b.host })
    w.open(b.plugins.testsynth, "soundloop.testsynth")
    w.activate(SR, 256)
    const L = new Float32Array(256), R = new Float32Array(256)
    const bpm = 140
    const songPosBeats = 8.5
    w.process(L, R, 256, [], [], [], {
      bpm,
      songPosBeats,
      songPosSeconds: (songPosBeats * 60) / bpm,
      barStartBeats: 8,
      barNumber: 2,
      tsigNum: 4,
      tsigDenom: 4,
      playing: true,
    })
    const st = decodeSynthState(w.saveState())
    expect(st.version).toBe(2)
    expect(st.tr[0]).toBeCloseTo(bpm, 6)                    // tempo
    expect(st.tr[1]).toBeCloseTo(songPosBeats, 2)           // song position in beats
    expect(st.tr[2]).toBeCloseTo((songPosBeats * 60) / bpm, 2) // song position in seconds
    expect(st.tr[3]).toBeCloseTo(8, 2)                      // bar start
    expect(st.tr[4]).toBe(2)                                // bar number
    expect(st.tr[5]).toBe(4)                                // tsig numerator
    expect(st.tr[6]).toBe(4)                                // tsig denominator
    w.dispose()
  })

  exampleTest("DeviceContext.transport flows through the plugin device", () => {
    if (!hasPluginCompiler()) return
    const { built: b } = built()
    const dev = createPluginDevice(
      { id: "clap:soundloop.testsynth", path: b.plugins.testsynth }, {}, SR, { hostPath: b.host },
    )
    const L = new Float32Array(256), R = new Float32Array(256)
    dev.process(L, R, {
      transport: {
        bpm: 128, songPosBeats: 4, songPosSeconds: (4 * 60) / 128,
        barStartBeats: 4, barNumber: 1, tsigNum: 4, tsigDenom: 4, playing: true,
      },
    })
    const st = decodeSynthState(dev.saveState())
    expect(st.tr[0]).toBeCloseTo(128, 6)
    expect(st.tr[4]).toBe(1)
    dev.dispose()
  })

  exampleTest("CC64 sustain holds notes past note-off until the pedal releases", () => {
    if (!hasPluginCompiler()) return
    const { built: b } = built()
    const w = new PluginWorker({ hostPath: b.host })
    w.open(b.plugins.testsynth, "soundloop.testsynth")
    w.activate(SR, 256)
    w.setParam(4, 0.001) // fast release (48 samples) so post-pedal decay is measurable
    const L = new Float32Array(256), R = new Float32Array(256)
    const note = { offset: 0, pitch: 60, velocity: 100, durationFrames: 120 }
    // Pedal down before the note-off: the voice must keep ringing.
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [note, { offset: 100, cc: 64, value: 127 }], [], [])
    const held = rms(L, 200, 256)
    // Same note without the pedal: released at frame 120, silent by frame 168.
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [{ offset: 0, cc: 64, value: 0 }, note], [], [])
    const released = rms(L, 200, 256)
    expect(held).toBeGreaterThan(0.001)
    expect(released).toBe(0)
    w.dispose()
  })

  exampleTest("pitch bend retunes voices and CC11 scales output proportionally", () => {
    if (!hasPluginCompiler()) return
    const { built: b } = built()
    const w = new PluginWorker({ hostPath: b.host })
    w.open(b.plugins.testsynth, "soundloop.testsynth")
    w.activate(SR, 256)
    const L = new Float32Array(256), R = new Float32Array(256)
    const note = { offset: 1, pitch: 60, velocity: 100, durationFrames: 200 }
    // +12 semitones: the note plays an octave up -> roughly double the crossings.
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [{ offset: 0, type: "pitch_bend", pitchBend: 12 }, note], [], [])
    const bent = crossings(L)
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [note], [], [])
    const flat = crossings(L)
    expect(bent).toBeGreaterThan(flat)
    // CC11 expression: identical render except scale -> exact proportionality.
    const full = new Float32Array(256)
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [{ offset: 0, cc: 11, value: 127 }, note], [], [])
    full.set(L)
    const half = new Float32Array(256)
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [{ offset: 0, cc: 11, value: 64 }, note], [], [])
    half.set(L)
    for (let i = 0; i < 256; i++)
      expect(Math.abs(full[i]! - (127 / 64) * half[i]!)).toBeLessThan(1e-5)
    // CC1 mod wheel drives cutoff (20 * 1000^(v/127) -> 20000 at full).
    w.reset()
    L.fill(0); R.fill(0)
    w.process(L, R, 256, [{ offset: 0, cc: 1, value: 127 }, note], [], [])
    expect(w.getParam(1)).toBeCloseTo(20000, 0)
    w.dispose()
  })

  exampleTest("native preset discovery and load end to end (describe + host tools)", async () => {
    if (!hasPluginCompiler()) return
    const { dir, built: b } = built()
    const entry = { id: "clap:soundloop.testsynth", path: b.plugins.testsynth }
    const res = describePresets(entry, { hostPath: b.host })
    expect(res.supported).toBe(true)
    expect(res.presets.map((p) => p.name)).toEqual(["Init", "Bright Lead", "Deep Bass"])
    expect(res.presets.map((p) => p.loadKey)).toEqual(["init", "bright-lead", "deep-bass"])
    const loaded = loadPluginPreset(entry, "bright-lead", { hostPath: b.host })
    expect(loaded.params.find((p) => p.name === "Cutoff")?.current).toBe(8000)
    // Plugins without a discovery factory report an empty, unsupported list.
    const gain = describePresets({ id: "clap:soundloop.testgain", path: b.plugins.testgain }, { hostPath: b.host })
    expect(gain.supported).toBe(false)
    expect(gain.presets).toEqual([])
    // Full host/CLI path: scan -> plugins.presets / plugins.presetLoad tools.
    const root = mkdtempSync(join(tmpdir(), "soundloop-p04-host-"))
    try {
      mkdirSync(join(root, "plugins-build"), { recursive: true })
      cpSync(b.host, join(root, "plugins-build", HOST_BINARY_NAME))
      await scanPlugins({
        hostPath: b.host,
        clapDirs: [join(b.dir, "test-plugins")],
        vst3Dirs: [], lv2Dirs: [],
        includeDefaults: false,
        inventoryPath: join(root, "plugins", "inventory.json"),
        timeoutMs: 4000,
      })
      const host = new Soundloop(root)
      const out = await host.call("plugins.presets", { id: "clap:soundloop.testsynth" }) as
        { supported: boolean; presets: { name: string }[] }
      expect(out.supported).toBe(true)
      expect(out.presets).toHaveLength(3)
      const filtered = await host.call("plugins.presets", { id: "clap:soundloop.testsynth", query: "bass" }) as
        { presets: { name: string }[] }
      expect(filtered.presets.map((p) => p.name)).toEqual(["Deep Bass"])
      const load = await host.call("plugins.presetLoad", { id: "clap:soundloop.testsynth", loadKey: "deep-bass" }) as
        { params: { name: string; current: number }[] }
      expect(load.params.find((p) => p.name === "Cutoff")?.current).toBe(300)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
