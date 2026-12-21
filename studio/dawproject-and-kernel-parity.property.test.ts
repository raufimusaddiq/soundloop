// Open-standard .dawproject export and compiled WebAssembly hot DSP kernels.
//  1. .dawproject: valid ZIP, every entry decompressed + parsed, tempo/meter/tracks/notes/markers/automation/stems,
//     deterministic bytes, corruption detection, host tool + deliver option.
//  2. kernels: WASM vs pure-TS reference (<1e-5, block-split invariant), integrity, hiss regression, no leaks.
//  3. Windows-real before/after benchmarks incl. a 64-track mixed stress render.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounce } from "./bounce.ts"
import { buildDawproject, crc32, parseXml, readZip, stemOf, verifyDawproject, writeZip, xmlAll, type XNode } from "./dawproject.ts"
import { createDevice, type Device } from "./devices.ts"
import { Heap, Layout, kernelModuleBytes, kernelPoolStats } from "./dsp/kernels.ts"
import { benchDevice, benchFxChain, benchStressBounce, formatRow } from "./dsp/kernel-bench.ts"
import { stressScore } from "./dsp/stress.ts"
import { Soundloop } from "./host.ts"
import { integrity } from "./lab.ts"
import { dispatch } from "./mcp.ts"
import { tools } from "./host.ts"
import { PPQ, validateScore } from "./score.ts"
import { decodeWav } from "./wav.ts"
import type { Score } from "./types.ts"

const SR = 48000

// ---------------------------------------------------------------- .dawproject
const tick = (bar: number): number => (bar - 1) * 3840
const fixture = (): Score => validateScore({
  version: 1, bpm: 100,
  tempoMap: [{ atTick: 0, bpm: 100 }, { atTick: tick(3), bpm: 140, curve: "linear" }, { atTick: tick(5), bpm: 90 }],
  meterMap: [{ atTick: 0, numerator: 4, denominator: 4 }, { atTick: tick(5), numerator: 3, denominator: 4 }],
  sections: [{ id: "a", role: "intro", startBar: 1, name: "Intro <&> \"one\"" }, { role: "chorus", startBar: 3 }, { role: "outro", startBar: 5 }],
  patterns: [
    { id: "lead", length: 3840, notes: [
      { id: "n1", at: 0, duration: 960, pitch: 72, velocity: 100 },
      { id: "n2", at: 960, duration: 480, pitch: 74, velocity: 64 },
      { id: "n3", at: 1920, duration: 1920, pitch: 76, velocity: 127 }] },
    { id: "bass", length: 1920, notes: [{ id: "b1", at: 0, duration: 960, pitch: 36, velocity: 90 }, { id: "b2", at: 960, duration: 960, pitch: 43, velocity: 90 }] },
  ],
  tracks: [
    { id: "lead", name: "Lead <1>", output: "music-bus", gainDb: -3, pan: 0.25, clips: [{ pattern: "lead", at: 0, repeats: 2, transpose: 0 }, { pattern: "lead", at: tick(4), repeats: 1, transpose: 12 }] },
    { id: "bass", name: "Bass", output: "bass-bus", gainDb: -6, pan: -0.5, mute: true, clips: [{ pattern: "bass", at: 0, repeats: 4, transpose: 0 }] },
    { id: "free", name: "Direct", clips: [{ pattern: "bass", at: tick(2), repeats: 1, transpose: 0 }] },
  ],
  buses: [{ id: "bass-bus", name: "Bass Bus", output: "music-bus", gainDb: 1 }, { id: "music-bus", output: "premaster", pan: 0.1 }],
  returns: [{ id: "verb", output: "premaster", gainDb: -2 }],
  devices: [{ id: "rv", type: "stock.reverb", params: {} }, { id: "syn", type: "stock.synth", params: {} }],
  chains: [{ id: "c1", owner: "verb", order: ["rv"] }, { id: "c2", owner: "lead", order: ["syn"] }],
  sends: [{ id: "s1", from: "lead", to: "verb", tap: "postFader", gainDb: -9 }],
  automation: [
    { id: "cc1", target: { kind: "track", id: "lead", parameter: "cc1" }, unit: "cc", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 1920, value: 127 }] },
    { id: "cc11", target: { kind: "track", id: "lead", parameter: "cc11" }, unit: "cc", curve: "scurve", points: [{ tick: 0, value: 127 }, { tick: 960, value: 40 }] },
    { id: "cc64", target: { kind: "track", id: "lead", parameter: "cc64" }, unit: "cc", curve: "step", points: [{ tick: 0, value: 127 }, { tick: 1920, value: 0 }] },
    { id: "pb", target: { kind: "track", id: "lead", parameter: "pitchBend" }, unit: "semitones", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 480, value: 2 }] },
    { id: "gain", target: { kind: "track", id: "bass", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: -6 }, { tick: 3840, value: 0 }] },
    { id: "pan", target: { kind: "bus", id: "music-bus", parameter: "pan" }, unit: "pan", curve: "linear", points: [{ tick: 0, value: -1 }, { tick: 3840, value: 1 }] },
    { id: "send", target: { kind: "send", id: "s1", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [{ tick: 0, value: -20 }, { tick: 960, value: -9 }] },
    { id: "dev", device: "rv", parameter: "mix", unit: "normalized", curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 960, value: 1 }] },
  ],
} as never)

const one = (n: XNode, name: string): XNode => { const k = n.kids.find((c) => c.name === name); if (!k) throw Error(`no <${name}>`); return k }
const projectOf = (zip: Uint8Array): XNode => parseXml(new TextDecoder().decode(readZip(zip).find((e) => e.name === "project.xml")!.data))

describe(".dawproject export", () => {
  exampleTest("ZIP: every entry decompresses, CRC-checks and parses; root files are well-formed XML", () => {
    const { archive, summary } = buildDawproject(fixture(), { title: "T & <title>", artist: "Me", revision: "r1", comment: "CC BY" })
    const entries = readZip(archive)
    expect(entries.map((e) => e.name)).toEqual(["metadata.xml", "project.xml"])
    for (const e of entries) { expect(new TextDecoder().decode(e.data).startsWith("<?xml")).toBe(true); parseXml(new TextDecoder().decode(e.data)) }
    const meta = parseXml(new TextDecoder().decode(entries[0]!.data))
    expect(meta.name).toBe("MetaData")
    expect(one(meta, "Title").text).toBe("T & <title>")
    expect(one(meta, "Artist").text).toBe("Me")
    expect(one(meta, "Comment").text).toContain("Soundloop")
    expect(one(meta, "Comment").text).toContain("revision r1")
    expect(one(meta, "Comment").text).toContain("CC BY")
    const verdict = verifyDawproject(archive)
    expect(verdict.errors).toEqual([])
    expect(verdict.valid).toBe(true)
    expect(summary.bytes).toBe(archive.length)
  })

  exampleTest("project.xml: application, tempo, time signature, tracks, buses, returns, master, sends and routing", () => {
    const project = projectOf(buildDawproject(fixture()).archive)
    expect(one(project, "Application").attrs.name).toBe("Soundloop")
    const transport = one(project, "Transport")
    expect(one(transport, "Tempo").attrs).toMatchObject({ unit: "bpm", value: "100" })
    expect(one(transport, "TimeSignature").attrs).toMatchObject({ numerator: "4", denominator: "4" })
    const tracks = xmlAll(project, "Track")
    expect(tracks.map((t) => t.attrs.name).sort()).toEqual(["Bass", "Bass Bus", "Direct", "Lead <1>", "Master", "music-bus", "verb"].sort())
    const channels = xmlAll(project, "Channel")
    const chanOf = (name: string) => channels.find((c) => tracks.find((t) => t.attrs.name === name)!.kids.includes(c))!
    expect(chanOf("Master").attrs.role).toBe("master")
    expect(chanOf("verb").attrs.role).toBe("effect")
    expect(chanOf("Bass Bus").attrs.role).toBe("submix")
    expect(chanOf("Lead <1>").attrs.role).toBe("regular")
    const idOf = (name: string) => chanOf(name).attrs.id
    expect(chanOf("Lead <1>").attrs.destination).toBe(idOf("music-bus"))
    expect(chanOf("Bass").attrs.destination).toBe(idOf("Bass Bus"))
    expect(chanOf("Bass Bus").attrs.destination).toBe(idOf("music-bus"))
    expect(chanOf("music-bus").attrs.destination).toBe(idOf("Master"))
    expect(chanOf("Direct").attrs.destination).toBe(idOf("Master")) // no output = premaster = master
    expect(chanOf("verb").attrs.destination).toBe(idOf("Master"))
    // nesting mirrors the bus hierarchy
    const music = tracks.find((t) => t.attrs.name === "music-bus")!
    expect(music.kids.filter((k) => k.name === "Track").map((k) => k.attrs.name).sort()).toEqual(["Bass Bus", "Lead <1>"])
    // gain / pan / mute / sends
    const lead = chanOf("Lead <1>")
    expect(Number(one(lead, "Volume").attrs.value)).toBeCloseTo(10 ** (-3 / 20), 6)
    expect(Number(one(lead, "Pan").attrs.value)).toBeCloseTo(0.625, 9)
    expect(one(chanOf("Bass"), "Mute").attrs.value).toBe("true")
    const send = one(one(lead, "Sends"), "Send")
    expect(send.attrs.destination).toBe(idOf("verb"))
    expect(send.attrs.type).toBe("post")
    expect(Number(send.attrs.value)).toBeCloseTo(10 ** (-9 / 20), 6)
    // device chains
    expect(xmlAll(chanOf("verb"), "BuiltinDevice").map((d) => [d.attrs.deviceName, d.attrs.deviceRole])).toEqual([["stock.reverb", "audioFX"]])
    expect(xmlAll(lead, "BuiltinDevice").map((d) => d.attrs.deviceRole)).toEqual(["instrument"])
  })

  exampleTest("arrangement: tempo/meter automation, section markers, note clips in beats, controller lanes", () => {
    const { archive, summary } = buildDawproject(fixture())
    const project = projectOf(archive)
    const arr = one(project, "Arrangement")
    expect(one(arr, "TempoAutomation").kids.map((p) => [p.attrs.time, p.attrs.value, p.attrs.interpolation])).toEqual([
      ["0", "100", "hold"], ["8", "140", "linear"], ["16", "90", "hold"]])
    expect(one(arr, "TimeSignatureAutomation").kids.map((p) => [p.attrs.time, p.attrs.numerator, p.attrs.denominator])).toEqual([["0", "4", "4"], ["16", "3", "4"]])
    expect(one(arr, "Markers").kids.map((m) => [m.attrs.time, m.attrs.name])).toEqual([["0", "Intro <&> \"one\""], ["8", "chorus 2"], ["16", "outro 3"]])
    // notes: 2 + 4 repeats... lead: 3 notes x2 + 3 (transposed) ; bass: 2 x4 ; free: 2
    const notes = xmlAll(arr, "Note")
    expect(notes.length).toBe(6 + 3 + 8 + 2)
    expect(summary.notes).toBe(notes.length)
    expect(summary.clips).toBe(4)
    expect(summary.markers).toBe(3)
    expect(summary.tempoPoints).toBe(3)
    const leadLanes = arr.kids.find((k) => k.name === "Lanes")!.kids.find((l) => l.attrs.track === xmlAll(project, "Track").find((t) => t.attrs.name === "Lead <1>")!.attrs.id)!
    const clip0 = one(one(leadLanes, "Clips"), "Clip")
    expect(clip0.attrs).toMatchObject({ time: "0", duration: "8" })
    const first = one(one(clip0, "Notes"), "Note")
    expect(first.attrs).toMatchObject({ time: "0", duration: "1", key: "72", channel: "0" })
    expect(Number(first.attrs.vel)).toBeCloseTo(100 / 127, 8)
    expect(first.attrs.rel).toBeDefined()
    const transposed = xmlAll(leadLanes, "Clip")[1]!
    expect(one(one(transposed, "Notes"), "Note").attrs.key).toBe("84")
    expect(transposed.attrs.time).toBe("12")
    // CC1/CC11/CC64/pitchBend lanes target the standard expressions
    const targets = xmlAll(leadLanes, "Points").map((p) => one(p, "Target").attrs)
    expect(targets).toContainEqual({ expression: "channelController", controller: "1" })
    expect(targets).toContainEqual({ expression: "channelController", controller: "11" })
    expect(targets).toContainEqual({ expression: "channelController", controller: "64" })
    expect(targets).toContainEqual({ expression: "pitchBend" })
    const cc1 = xmlAll(leadLanes, "Points").find((p) => one(p, "Target").attrs.controller === "1")!
    expect(cc1.kids.filter((k) => k.name === "RealPoint").map((k) => [k.attrs.time, Number(k.attrs.value).toFixed(3)])).toEqual([["0", "0.000"], ["2", "1.000"]])
    const cc64 = xmlAll(leadLanes, "Points").find((p) => one(p, "Target").attrs.controller === "64")!
    expect(cc64.kids.filter((k) => k.name === "RealPoint").every((k) => k.attrs.interpolation === "hold")).toBe(true)
    const cc11 = xmlAll(leadLanes, "Points").find((p) => one(p, "Target").attrs.controller === "11")!
    expect(cc11.kids.filter((k) => k.name === "RealPoint").length).toBeGreaterThan(2) // eased curve is sampled
    const pb = xmlAll(leadLanes, "Points").find((p) => one(p, "Target").attrs.expression === "pitchBend")!
    expect(pb.attrs.unit).toBe("semitones")
    expect(pb.kids.filter((k) => k.name === "RealPoint").map((k) => k.attrs.value)).toEqual(["0", "2"])
    // mixer lanes target the Volume / Pan / Send parameter ids that exist in the structure
    const ids = new Set<string>(); const walk = (x: XNode): void => { if (x.attrs.id) ids.add(x.attrs.id); x.kids.forEach(walk) }; walk(project)
    const mixer = xmlAll(arr, "Target").filter((t) => t.attrs.parameter)
    expect(mixer.length).toBe(3)
    for (const t of mixer) expect(ids.has(t.attrs.parameter!)).toBe(true)
    expect(summary.automationLanes).toBe(7)
    expect(summary.skippedLanes).toEqual(["dev"]) // device-parameter lanes have no portable target
  })

  exampleTest("deterministic bytes, independent of build count; reader rejects corruption", () => {
    const a = buildDawproject(fixture(), { revision: "r" }).archive, b = buildDawproject(fixture(), { revision: "r" }).archive
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true)
    const bad = a.slice(); bad[bad.length >> 1]! ^= 0xff
    const verdict = verifyDawproject(bad)
    expect(verdict.valid).toBe(false)
    expect(verdict.errors.length).toBeGreaterThan(0)
    expect(verifyDawproject(new Uint8Array(10)).valid).toBe(false)
  })

  propTest("ZIP writer/reader round-trip arbitrary entries; CRC matches an independent implementation", { maxRuns: 40 }, property(
    gen.array(gen.array(gen.int({ min: 0, max: 255 }), { maxLength: 300 }), { minLength: 1, maxLength: 5 }),
    gen.int({ min: 0, max: 1 }),
    (blobs, store) => {
      const entries = blobs.map((b, i) => ({ name: `d/${i}.bin`, data: Uint8Array.from(b), store: !!store }))
      const back = readZip(writeZip(entries))
      expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name))
      back.forEach((e, i) => { expect(Array.from(e.data)).toEqual(blobs[i]!); expect(crc32(e.data)).toBe(Bun.hash.crc32(e.data)) })
    }))

  exampleTest("independent unzip (bsdtar, when present) lists the same entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "daw-"))
    try {
      const { archive } = buildDawproject(fixture())
      const file = join(dir, "x.dawproject")
      writeFileSync(file, archive)
      const probe = spawnSync("tar", ["--version"], { encoding: "utf8" })
      if (probe.status !== 0 || !/bsdtar/.test(probe.stdout)) return // GNU tar cannot read zip
      const ls = spawnSync("tar", ["-tf", file], { encoding: "utf8" })
      expect(ls.status).toBe(0)
      expect(ls.stdout.split(/\r?\n/).filter(Boolean).sort()).toEqual(["metadata.xml", "project.xml"])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  exampleTest("embedded stems: 32-bit float WAV per track, aligned to bounce taps, referenced from project.xml", async () => {
    const score = validateScore({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 1920, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "a", name: "A", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }, { id: "b", name: "B", pan: -0.5, clips: [{ pattern: "p", at: 480, repeats: 1, transpose: 7 }] }],
    } as never)
    const frames = 24000
    const stems = []
    for (const t of score.tracks) stems.push(stemOf(t.id, await bounce(score, { tap: t.id, untilFrame: frames }), SR))
    const { archive, summary } = buildDawproject(score, { stems })
    expect(summary.stems).toBe(2)
    expect(summary.entries).toEqual(["metadata.xml", "project.xml", "audio/a.wav", "audio/b.wav"])
    const verdict = verifyDawproject(archive)
    expect(verdict.errors).toEqual([])
    expect(verdict.stems).toBe(2)
    const entries = readZip(archive)
    for (const t of score.tracks) {
      const wav = decodeWav(entries.find((e) => e.name === `audio/${t.id}.wav`)!.data)
      expect(wav.sampleRate).toBe(SR)
      expect(wav.channels).toHaveLength(2)
      expect(wav.channels[0]!.length).toBe(frames)
      const tap = await bounce(score, { tap: t.id, untilFrame: frames })
      expect(Math.max(...wav.channels[0]!.map((v, i) => Math.abs(v - tap[0][i]!)))).toBe(0)
      expect(Math.max(...wav.channels[0]!.map(Math.abs))).toBeGreaterThan(0.01)
    }
    const raw = entries.find((e) => e.name === "audio/a.wav")!.data
    expect(new DataView(raw.buffer, raw.byteOffset).getUint16(20, true)).toBe(3) // IEEE float
    expect(new DataView(raw.buffer, raw.byteOffset).getUint16(34, true)).toBe(32)
    const project = projectOf(archive)
    const audio = xmlAll(project, "Audio")
    expect(audio.map((x) => one(x, "File").attrs.path)).toEqual(["audio/a.wav", "audio/b.wav"])
    expect(audio[0]!.attrs).toMatchObject({ sampleRate: "48000", channels: "2", duration: "0.5" })
    // dropping a referenced stem is caught
    const broken = writeZip(entries.filter((e) => e.name !== "audio/b.wav"))
    expect(verifyDawproject(broken).errors.join()).toContain("audio/b.wav")
  })

  exampleTest("host: dawproject tool (+ includeStems) and deliver includeDawproject return the artifact name, size and counts", async () => {
    const root = mkdtempSync(join(tmpdir(), "p3-daw-"))
    try {
      const sl = new Soundloop(root, {})
      const { session } = await sl.call("create", {}) as { session: string }
      const base = (await sl.call("read", { session }) as { revision: string }).revision
      await sl.call("edit", { session, base, requestId: "x", replace: [
        { kind: "pattern", id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 60, velocity: 100, duration: 480 }, { id: "m", at: 960, pitch: 64, velocity: 90, duration: 480 }] },
        { kind: "track", id: "t", name: "T", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 2 }] },
      ] })
      type Out = { revision: string; id: string; name: string; bytes: number; tracks: number; clips: number; notes: number; markers: number; stems: number; verification: { valid: boolean; errors: string[]; tracks: number } }
      const plain = await sl.call("dawproject", { session }) as Out
      expect(plain.name).toBe(`exports/${plain.id}.dawproject`)
      const file = (o: Out): string => join(root, "sessions", session, o.name)
      expect(plain.bytes).toBe(readFileSync(file(plain)).length)
      expect(plain).toMatchObject({ clips: 1, notes: 4, markers: 0, stems: 0 })
      expect(plain.tracks).toBe(plain.verification.tracks)
      expect(plain.tracks).toBeGreaterThanOrEqual(2) // the track + master (+ session defaults)
      expect(plain.verification).toMatchObject({ valid: true, errors: [] })
      expect(((await sl.call("dawproject", { session })) as Out).name).toBe(plain.name) // content-addressed, deterministic
      const withStems = await sl.call("dawproject", { session, includeStems: true, maxSeconds: 1 }) as Out
      expect(withStems.stems).toBe(plain.tracks - 1) // one stem per score track (master excluded)
      expect(withStems.bytes).toBeGreaterThan(plain.bytes + 48000 * 8 * withStems.stems)
      expect(withStems.verification.valid).toBe(true)
      await expect(sl.call("dawproject", { session, bogus: 1 })).rejects.toThrow()
      // MCP schema exposes the tool and the deliver option
      expect(Object.keys(tools)).toContain("dawproject")
      expect((tools.deliver!.inputSchema as { properties: Record<string, unknown> }).properties.includeDawproject).toBeDefined()
      await sl.call("preflight", { session })
      const audio = (await sl.call("bounce", { session, format: "pcm24" }) as { id: string }).id
      await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "review", arguments: { session, audio, source: "return {pass:true}" } } }), tools, sl.call.bind(sl))
      await sl.call("verify", { session, audio, limits: { maxTruePeakDbtp: 0 } })
      const delivered = await sl.call("deliver", { session, audio, includeDawproject: true }) as { ready: boolean; blockers?: string[]; dawproject?: Out }
      expect(delivered.blockers ?? []).toEqual([])
      expect(delivered.ready).toBe(true)
      expect(delivered.dawproject?.name).toBe(plain.name)
      expect(delivered.dawproject?.verification.valid).toBe(true)
      const noDaw = await sl.call("deliver", { session, audio }) as { dawproject?: unknown }
      expect(noDaw.dawproject).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 120000)
})

// ---------------------------------------------------------------- kernels
const maxDiff = (a: Float32Array, b: Float32Array): number => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!)); return m }
const music = (n: number, seed = 0): [Float32Array, Float32Array] => {
  const l = new Float32Array(n), r = new Float32Array(n)
  let s = 1234567 + seed
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const noise = s / 2147483648 - 1
    l[i] = 0.4 * Math.sin((2 * Math.PI * (110 + seed) * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 2500 * i) / SR) * (i % 24000 < 12000 ? 1 : 0.15) + 0.05 * noise + (i % 9000 === 0 ? 0.8 : 0)
    r[i] = 0.7 * l[i]! + 0.1 * Math.sin((2 * Math.PI * 330 * i) / SR)
  }
  return [l, r]
}
const render = (type: string, params: Record<string, number | string | boolean>, kernels: "wasm" | "ts", blocks: number[], n: number, seed = 0): [Float32Array, Float32Array] => {
  const dev = createDevice(type, params, SR, { kernels })
  const [l, r] = music(n, seed)
  for (let o = 0, k = 0; o < n; k++) {
    const len = Math.min(blocks[k % blocks.length]!, n - o)
    dev.process(l.subarray(o, o + len), r.subarray(o, o + len))
    o += len
  }
  dev.dispose?.()
  return [l, r]
}

describe("compiled kernels", () => {
  exampleTest("module is deterministic, valid WebAssembly, and instantiates; wasm mode is the default", () => {
    const a = kernelModuleBytes(), b = kernelModuleBytes()
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true)
    expect(WebAssembly.validate(a as BufferSource)).toBe(true)
    const heap = new Heap(new Layout().reserve(64) ? (() => { const l = new Layout(); l.reserve(64); return l })() : new Layout())
    expect(heap.mode).toBe("wasm")
    expect(Object.keys(heap.k!).sort()).toEqual(["comp", "fdn", "fft", "lim", "mac", "mb3", "mb4", "synth"])
    heap.dispose()
    expect(new Heap(new Layout(), "ts").k).toBeNull()
  })

  propTest("convolver: wasm == TS reference (<1e-5) and block-split invariant", { maxRuns: 6 }, property(
    gen.array(gen.int({ min: 1, max: 1500 }), { minLength: 1, maxLength: 5 }),
    gen.int({ min: 0, max: 2 }),
    gen.int({ min: 0, max: 100 }),
    (blocks, presetIdx, seed, cx) => {
      const preset = ["tight_chamber", "warm_plate", "studio_room"][presetIdx]!
      cx.collect(preset)
      const params = { preset, mix: 0.8, width: 1.3, preDelayMs: 7, hpHz: 60 }
      const n = 20000
      const ref = render("stock.convolver", params, "ts", [1000], n, seed)
      const wasm = render("stock.convolver", params, "wasm", blocks, n, seed)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThan(1e-5)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThan(1e-5)
      const other = render("stock.convolver", params, "wasm", [512], n, seed)
      expect(maxDiff(other[0], wasm[0])).toBe(0) // partition processing is independent of host block layout
    }))

  propTest("reverb FDN: wasm == TS reference (<1e-5) across block splits", { maxRuns: 6 }, property(
    gen.array(gen.int({ min: 1, max: 1400 }), { minLength: 1, maxLength: 5 }),
    gen.int({ min: 5, max: 60 }),
    gen.int({ min: 0, max: 1 }),
    gen.int({ min: 0, max: 4 }),
    (blocks, decay10, plate, modMs, cx) => {
      cx.collect(plate ? "plate" : "room")
      const params = { decayS: decay10 / 10, algorithm: plate ? "plate" : "room", modDepthMs: modMs, mix: 0.7, roomSize: 1.2, erMix: 0.4 }
      const n = 30000
      const ref = render("stock.reverb", params, "ts", [700], n)
      const wasm = render("stock.reverb", params, "wasm", blocks, n)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThan(1e-5)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThan(1e-5)
      expect(maxDiff(render("stock.reverb", params, "wasm", [256], n)[0], wasm[0])).toBeLessThan(1e-6) // block-split invariance
    }))

  propTest("multiband: wasm == TS reference (<1e-5) across block splits, 3 and 4 bands, bypass, meters", { maxRuns: 6 }, property(
    gen.array(gen.int({ min: 1, max: 1200 }), { minLength: 1, maxLength: 5 }),
    gen.int({ min: 0, max: 1 }),
    gen.int({ min: -50, max: -10 }),
    gen.int({ min: 1, max: 8 }),
    (blocks, four, thr, ratio, cx) => {
      cx.collect(four ? "4 bands" : "3 bands")
      const params = { bands: four ? "4" : "3", band1ThresholdDb: thr, band2ThresholdDb: thr + 5, band3ThresholdDb: thr, band4ThresholdDb: thr - 5, band1Ratio: ratio, band2Bypass: ratio === 3, band1MakeupDb: 2, mix: 0.9 }
      const n = 24000
      const ref = render("stock.multiband", params, "ts", [900], n)
      const wasm = render("stock.multiband", params, "wasm", blocks, n)
      expect(maxDiff(ref[0], wasm[0])).toBeLessThan(1e-5)
      expect(maxDiff(ref[1], wasm[1])).toBeLessThan(1e-5)
    }))

  exampleTest("multiband meters and telemetry agree between wasm and TS", () => {
    const run = (kernels: "wasm" | "ts") => {
      const dev = createDevice("stock.multiband", { band1ThresholdDb: -40, band2ThresholdDb: -40 }, SR, { kernels })
      const [l, r] = music(4000)
      const meter = { from: 500, until: 3500, values: {} as Record<string, number> }
      dev.process(l, r, { meter })
      return { meter: meter.values.gainReductionDb, tele: dev.telemetry() }
    }
    const a = run("ts"), b = run("wasm")
    expect(b.meter).toBeCloseTo(a.meter!, 9)
    expect(a.meter).toBeGreaterThan(0)
    for (const k of Object.keys(a.tele)) expect(b.tele[k]!).toBeCloseTo(a.tele[k]!, 9)
  })

  exampleTest("lab.integrity: no NaN, no rails, no DC on wasm convolver / reverb / multiband tails", () => {
    for (const [type, params] of [["stock.convolver", { preset: "concert_hall", mix: 1 }], ["stock.reverb", { mix: 1, decayS: 4 }], ["stock.multiband", { band1ThresholdDb: -45 }]] as const) {
      const n = SR * 3
      const [l, r] = render(type, params, "wasm", [333, 1024], n)
      for (const ch of [l, r]) for (let i = 0; i < n; i += 7) expect(Number.isFinite(ch[i]!)).toBe(true)
      const sig = integrity([l, r], SR)
      expect(sig.railWindows, type).toBe(0)
      expect(Math.max(...sig.dc.map(Math.abs)), type).toBeLessThanOrEqual(0.005)
    }
  })

  /** RMS (dBFS) above `hz` from one Hann-windowed DFT of the tail (same measure as hiss-regression). */
  const highBandDbfs = (x: Float32Array, hz: number): number => {
    const n = 1 << Math.floor(Math.log2(x.length))
    const re = new Float64Array(n), im = new Float64Array(n)
    let w2 = 0
    for (let i = 0; i < n; i++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); re[i] = x[x.length - n + i]! * w; w2 += w * w }
    for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!] } }
    for (let len = 2; len <= n; len <<= 1) {
      const a = (-2 * Math.PI) / len
      for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) {
        const c = Math.cos(a * k), sn = Math.sin(a * k), u = i + k, v = u + len / 2
        const xr = re[v]! * c - im[v]! * sn, xi = re[v]! * sn + im[v]! * c
        re[v] = re[u]! - xr; im[v] = im[u]! - xi; re[u] = re[u]! + xr; im[u] = im[u]! + xi
      }
    }
    let p = 0
    for (let k = Math.ceil((hz * n) / SR); k <= n / 2; k++) p += re[k]! ** 2 + im[k]! ** 2
    return 10 * Math.log10(Math.max((2 * p) / (n * w2), 1e-20))
  }
  exampleTest("hiss-regression on wasm stock.convolver: 440 Hz sine keeps >9 kHz below -80 dBFS (odd block size)", () => {
    for (const preset of ["tight_chamber", "warm_plate", "concert_hall"]) {
      const dev = createDevice("stock.convolver", { preset, mix: 1, preDelayMs: 10 }, SR, { kernels: "wasm" })
      const n = SR * 3
      const l = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR))
      const r = l.slice()
      for (let o = 0; o < n; o += 1000) dev.process(l.subarray(o, o + 1000), r.subarray(o, o + 1000))
      expect(highBandDbfs(l.subarray(SR), 9000), preset).toBeLessThan(-80)
      dev.dispose?.()
    }
  })

  exampleTest("convolver seam continuity: one impulse reproduces the IR with no block-boundary discontinuity", () => {
    const ir = Float32Array.from({ length: 3000 }, (_, i) => Math.exp(-i / 700) * Math.cos(i * 0.05))
    const dev = (k: "wasm" | "ts") => createDevice("stock.convolver", { mix: 1, hpHz: 20, lpHz: 20000, preDelayMs: 0, outputGainDb: 0, width: 1 }, SR, { kernels: k, irChannels: [ir, ir] })
    const run = (k: "wasm" | "ts") => {
      const d = dev(k)
      const l = new Float32Array(8192), r = new Float32Array(8192)
      l[0] = 1; r[0] = 1
      for (let o = 0; o < 8192; o += 777) d.process(l.subarray(o, o + 777), r.subarray(o, o + 777))
      d.dispose?.()
      return l
    }
    const w = run("wasm"), t = run("ts")
    expect(maxDiff(w, t)).toBeLessThan(1e-5)
    // sample-to-sample step across every 512-frame partition seam stays within the IR's own local slope
    let worst = 0
    for (let s = 512; s < 4096; s += 512) worst = Math.max(worst, Math.abs(Math.abs(w[s + 512]! - w[s + 511]!) - Math.abs(t[s + 512]! - t[s + 511]!)))
    expect(worst).toBeLessThan(1e-6)
  })

  exampleTest("no leaks: repeated instantiate/dispose returns every region; abandoned devices are reclaimed by GC", async () => {
    const cycle = (): void => {
      const devs: Device[] = [
        createDevice("stock.convolver", { preset: "tight_chamber" }, SR, { kernels: "wasm" }),
        createDevice("stock.reverb", {}, SR, { kernels: "wasm" }),
        createDevice("stock.multiband", {}, SR, { kernels: "wasm" }),
      ]
      const l = new Float32Array(512).fill(0.1), r = l.slice()
      for (const d of devs) { d.process(l, r); d.dispose?.(); d.dispose?.() } // double dispose is harmless
    }
    for (let i = 0; i < 30; i++) cycle() // warm-up: slab + JIT
    Bun.gc(true)
    const before = kernelPoolStats()
    const rss0 = process.memoryUsage().rss
    for (let i = 0; i < 150; i++) cycle()
    Bun.gc(true)
    const after = kernelPoolStats()
    expect(after.usedBytes).toBe(before.usedBytes)
    expect(after.slabs).toBeLessThanOrEqual(Math.max(before.slabs, 1))
    expect(process.memoryUsage().rss - rss0).toBeLessThan(120 * 1024 ** 2)
    // a freed region is zeroed on reuse: a fresh reverb tail is silent
    const [l, r] = render("stock.reverb", { mix: 1 }, "wasm", [256], 2000)
    expect(Math.max(...l.slice(0, 40).map(Math.abs))).toBeLessThan(1e-3)
    void r
    // GC backstop for devices nobody disposed
    ;(() => { for (let i = 0; i < 40; i++) createDevice("stock.multiband", {}, SR, { kernels: "wasm" }) })()
    const peak = kernelPoolStats().usedBytes
    expect(peak).toBeGreaterThan(after.usedBytes)
    for (let attempt = 0; attempt < 20 && kernelPoolStats().usedBytes > after.usedBytes; attempt++) { Bun.gc(true); await Bun.sleep(25) }
    expect(kernelPoolStats().usedBytes).toBeLessThan(peak)
  }, 60000)

  exampleTest("SOUNDLOOP_KERNELS=ts selects the reference at build time (no heap, same output)", () => {
    const prior = process.env.SOUNDLOOP_KERNELS
    try {
      process.env.SOUNDLOOP_KERNELS = "ts"
      const viaEnv = (() => { const d = createDevice("stock.reverb", { mix: 1 }, SR); const [l, r] = music(3000); d.process(l, r); return l })()
      const explicit = render("stock.reverb", { mix: 1 }, "ts", [3000], 3000)[0]
      expect(maxDiff(viaEnv, explicit)).toBe(0)
    } finally { if (prior === undefined) delete process.env.SOUNDLOOP_KERNELS; else process.env.SOUNDLOOP_KERNELS = prior }
  })
})

// ---------------------------------------------------------------- benchmarks
describe.if(process.env.SOUNDLOOP_BENCHMARKS === "1")("benchmark: before (pure TS) vs after (WASM)", () => {
  exampleTest("per-kernel wall time", () => {
    const rows = [
      benchDevice("stock.convolver concert_hall (partitioned FFT)", "stock.convolver", { preset: "concert_hall", mix: 1 }),
      benchDevice("stock.reverb v2 (8x8 Hadamard FDN)", "stock.reverb", { mix: 1, decayS: 2.2 }),
      benchDevice("stock.multiband (LR4 tree + envelopes)", "stock.multiband", { band1ThresholdDb: -30, band2ThresholdDb: -30, band3ThresholdDb: -30 }),
    ]
    console.log(`\nplatform ${process.platform} ${process.arch}, bun ${Bun.version}\n${rows.map(formatRow).join("\n")}`)
    for (const r of rows) {
      expect(r.wasmMs, r.name).toBeLessThan(r.tsMs * 1.25) // never meaningfully slower than the reference
      expect(r.wasmRealtime, r.name).toBeGreaterThan(1)
    }
    expect(rows[0]!.speedup).toBeGreaterThan(1.2) // convolver
    expect(rows[2]!.speedup).toBeGreaterThan(1.5) // multiband
  }, 120000)

  exampleTest("64-track mixed stress: FX chain and full bounce, wasm vs TS", async () => {
    const fx = benchFxChain()
    const full = await benchStressBounce(64, 2, 1)
    console.log(`\n${formatRow(fx)}\n${formatRow(full)}\n64-track stress peak ${full.peak.toFixed(3)}`)
    expect(fx.wasmMs).toBeLessThan(fx.tsMs * 1.35) // shared CI/desktop noise; typically 1.5-2x faster
    expect(fx.wasmRealtime).toBeGreaterThan(1) // the accelerated 64-track FX mix runs faster than real time
    expect(Number.isFinite(full.peak)).toBe(true)
    expect(full.wasmMs).toBeLessThan(full.tsMs * 1.35)
  }, 300000)

})

describe("stress parity", () => {
  exampleTest("stress score scales to 64 tracks and a short mix renders identically (<1e-5) with either backend", async () => {
    const score = stressScore(8, 1)
    const prior = process.env.SOUNDLOOP_KERNELS
    try {
      process.env.SOUNDLOOP_KERNELS = "ts"
      const a = await bounce(score, { untilFrame: 24000 })
      process.env.SOUNDLOOP_KERNELS = "wasm"
      const b = await bounce(score, { untilFrame: 24000 })
      expect(maxDiff(a[0], b[0])).toBeLessThan(1e-5)
      expect(maxDiff(a[1], b[1])).toBeLessThan(1e-5)
      expect(Math.max(...a[0].map(Math.abs))).toBeGreaterThan(0.01)
    } finally { if (prior === undefined) delete process.env.SOUNDLOOP_KERNELS; else process.env.SOUNDLOOP_KERNELS = prior }
    expect(stressScore().tracks).toHaveLength(64)
    expect(PPQ).toBe(960)
  }, 120000)
})
