// studio/sfz-packs.property.test.ts — coverage:
// 1. SFZ parser: headers/inheritance, #define, comments, note names, warnings, errors.
// 2. Selection: velocity layers + crossfades, deterministic round-robin, release triggers, keyswitches.
// 3. stock.multisampler DSP: hermite/sinc determinism, block-split invariance, auto-SRC (22.05/44.1/96 kHz),
//    WAV 16/24/32 + float and FLAC decode, gain staging (~-18 dBFS), DC-free, choke groups (incl. across tracks).
// 4. lab.probe + listening.layers recognise multisampler identity; lab.integrity passes.
// 5. packages: code vs audio-asset licenses, CC-BY attribution, SHA-256 pinned packs, attributions in deliver/pack.
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDevice, type DeviceEvent } from "./devices.ts"
import { createDslDevice } from "./dsp/device.ts"
import { getPatch } from "./dsp/patches.ts"
import { bounce } from "./bounce.ts"
import { integrity, probe } from "./lab.ts"
import { layers } from "./listening.ts"
import { validateScore } from "./score.ts"
import { validateMixReport, describe as describeStock } from "./mixer.ts"
import { Packages, type Registry } from "./packages.ts"
import { Soundloop } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { tools } from "./host.ts"
import { exportProject } from "./session.ts"
import { encodeWav } from "./wav.ts"
import {
  BUILTIN_PRESETS, SFZ_OPCODES, SfzTrigger, builtinInstrument, builtinSample, decodeAudio, decodeFlac, decodePack, encodePack,
  loadInstrument, noteNumber, parseSfz, planTriggers, replayTriggers, resample,
} from "./sfz.ts"
import { FLAC_M24, FLAC_ST16, flacMono24, flacSignal } from "./p1-sfz-packs.fixtures.ts"
import type { Score } from "./types.ts"

const SR = 48000
const dbfs = (x: number) => 20 * Math.log10(Math.max(x, 1e-9))
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, b - a)) }
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"))

interface Hit { at: number; pitch: number; velocity: number; dur: number }
/** Render a device over `frames`, feeding events at absolute frames; block sizes cycle through `blocks`. */
function render(type: string, params: Record<string, number | string>, hits: Hit[], frames: number, blocks: number[] = [256],
    options: Parameters<typeof createDevice>[3] = { preset: "stock.keys", id: "ms" }): [Float32Array, Float32Array] {
  const dev = createDevice(type, params, SR, options)
  const L = new Float32Array(frames), R = new Float32Array(frames)
  let o = 0, k = 0
  while (o < frames) {
    const n = Math.min(blocks[k++ % blocks.length]!, frames - o)
    const events: DeviceEvent[] = hits.filter(h => h.at >= o && h.at < o + n)
      .map(h => ({ offset: h.at - o, pitch: h.pitch, velocity: h.velocity, durationFrames: h.dur }))
    dev.process(L.subarray(o, o + n), R.subarray(o, o + n), { events })
    o += n
  }
  return [L, R]
}
const maxDiff = (a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]) => {
  let m = 0
  for (let c = 0; c < 2; c++) for (let i = 0; i < a[c]!.length; i++) m = Math.max(m, Math.abs(a[c]![i]! - b[c]![i]!))
  return m
}

/** 16-bit PCM WAV writer (encodeWav only does pcm24/float32). */
function wav16(ch: Int16Array[], rate: number): Uint8Array {
  const n = ch[0]!.length, nc = ch.length, data = n * nc * 2
  const b = new DataView(new ArrayBuffer(44 + data))
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) b.setUint8(o + i, s.charCodeAt(i)) }
  tag(0, "RIFF"); b.setUint32(4, 36 + data, true); tag(8, "WAVE"); tag(12, "fmt "); b.setUint32(16, 16, true)
  b.setUint16(20, 1, true); b.setUint16(22, nc, true); b.setUint32(24, rate, true); b.setUint32(28, rate * nc * 2, true)
  b.setUint16(32, nc * 2, true); b.setUint16(34, 16, true); tag(36, "data"); b.setUint32(40, data, true)
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) b.setInt16(44 + (i * nc + c) * 2, ch[c]![i]!, true)
  return new Uint8Array(b.buffer)
}
const sine = (hz: number, rate: number, seconds: number, amp = 0.5) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / rate))
/** Frequency by zero-crossing count over the interior of a mono buffer. */
function hzOf(x: Float32Array, rate: number, from: number, until: number): number {
  let crossings = 0, first = -1, last = -1
  for (let i = from + 1; i < until; i++) if (x[i - 1]! <= 0 && x[i]! > 0) { crossings++; if (first < 0) first = i; last = i }
  return crossings > 1 ? ((crossings - 1) * rate) / (last - first) : 0
}

// ---- 1. parser -------------------------------------------------------------------

describe("SFZ parser", () => {
  const text = `
// a comment
#define $LO 36
#define $VEL_SPLIT 64
<control> default_path=samples\\
<global> loop_mode=one_shot ampeg_release=0.2 /* block comment */
<master> volume=-3
<group> lokey=$LO hikey=c#3 pitch_keycenter=c3 lovel=1 hivel=$VEL_SPLIT
  <region> sample=a b.wav
  <region> sample=hi.wav lovel=65 hivel=127 tune=-12 pan=-50 seq_length=2 seq_position=2 foo_bar=1
<group> key=g4 trigger=release rt_decay=3
<region> sample=rel.wav loop_mode=loop_sustain loop_start=100 loop_end=900 cutoff=2000 resonance=6 fil_type=hpf_2p
`
  exampleTest("headers, inheritance, defines, comments, note names, aliases", () => {
    const { regions, warnings } = parseSfz(text)
    expect(regions).toHaveLength(3)
    const [a, b, c] = regions as [typeof regions[0], typeof regions[0], typeof regions[0]]
    expect(a.sample).toBe("samples/a b.wav")           // default_path, backslash normalised, spaces kept
    expect([a.lokey, a.hikey, a.keycenter, a.lovel, a.hivel]).toEqual([36, 49, 48, 1, 64])
    expect(a.loopMode).toBe("one_shot")
    expect(a.volumeDb).toBe(-3)
    expect(a.ampeg.release).toBe(0.2)
    expect([b.lovel, b.hivel, b.tune, b.pan, b.seqLength, b.seqPosition]).toEqual([65, 127, -12, -50, 2, 2])
    expect([c.lokey, c.hikey, c.keycenter, c.trigger, c.rtDecay]).toEqual([67, 67, 67, "release", 3]) // key=g4
    expect([c.loopMode, c.loopStart, c.loopEnd, c.cutoff, c.resonanceDb, c.filType]).toEqual(["loop_sustain", 100, 900, 2000, 6, "hpf_2p"])
    expect(warnings).toEqual(["unsupported opcode foo_bar"])
  })
  exampleTest("note names", () => {
    expect([noteNumber("c4"), noteNumber("C#4"), noteNumber("db4"), noteNumber("a-1"), noteNumber("g9"), noteNumber("60")]).toEqual([60, 61, 61, 9, 127, 60])
    expect(() => noteNumber("c10")).toThrow()
    expect(() => noteNumber("128")).toThrow()
  })
  exampleTest("rejects bad input deterministically", () => {
    expect(() => parseSfz("<region> sample=a.wav lokey=70 hikey=60")).toThrow(/lokey 70 > hikey 60/)
    expect(() => parseSfz("<region> sample=a.wav seq_length=2 seq_position=3")).toThrow(/seq_position/)
    expect(() => parseSfz("<region> sample=a.wav loop_mode=bounce")).toThrow(/loop_mode/)
    expect(() => parseSfz("#include \"x.sfz\"\n<region> sample=a.wav")).toThrow(/#include/)
    expect(() => parseSfz("<group> volume=1")).toThrow(/no playable/)
    expect(() => parseSfz("<region> sample=a.wav lovel=abc")).toThrow(/lovel/)
    expect(parseSfz("<region> sample=a.wav lorand=0.5").warnings).toEqual(["unsupported opcode lorand"]) // RNG selection is refused, not guessed
  })
  exampleTest("every documented opcode parses", () => {
    const sfz = `<region> sample=x.wav key=60 lokey=0 hikey=127 pitch_keycenter=60 pitch_keytrack=100 tune=1 transpose=1
      lovel=1 hivel=127 xfin_lovel=1 xfin_hivel=10 xfout_lovel=100 xfout_hivel=127 amp_veltrack=50 volume=-1 pan=10
      seq_length=2 seq_position=1 trigger=attack group=1 off_by=2 sw_lokey=0 sw_hikey=10 sw_last=3 sw_default=3
      offset=0 end=100 loop_mode=no_loop loop_start=1 loop_end=50 ampeg_attack=0.1 ampeg_decay=0.1 ampeg_sustain=50 ampeg_release=0.1
      cutoff=1000 resonance=2 fil_type=lpf_2p off_time=0.01 rt_decay=1 ampeg_hold=0.1 ampeg_delay=0.1 xf_velcurve=gain`
    expect(parseSfz(sfz).warnings).toEqual([])
    expect(SFZ_OPCODES.length).toBeGreaterThan(45)
  })
})

// ---- 2. selection ------------------------------------------------------------------

describe("selection", () => {
  const keys = builtinInstrument("stock.keys", SR)
  const kit = builtinInstrument("stock.kit", SR)
  const names = (hits: { region: { sample: string } }[]) => hits.map(h => h.region.sample.replace("gen/", "").replace(".wav", ""))

  exampleTest("velocity layers and power-complementary crossfades", () => {
    const t = new SfzTrigger(keys.regions)
    expect(names(t.noteOn(60, 20))).toEqual(["key_60_soft"])
    expect(names(t.noteOn(60, 120))).toEqual(["key_60_hard"])
    const mid = t.noteOn(60, 45) // inside the soft→mid crossover (40..60), nearer the soft layer
    expect(names(mid)).toEqual(["key_60_soft", "key_60_mid"])
    expect(mid[0]!.gain ** 2 + mid[1]!.gain ** 2).toBeCloseTo(1, 6) // equal-power
    expect(mid[0]!.gain).toBeGreaterThan(mid[1]!.gain)
  })
  exampleTest("deterministic round-robin: per-key counters, alternating positions, replay-identical", () => {
    const seq = (t: SfzTrigger<typeof kit.regions[0]>, key: number) => names(t.noteOn(key, 100)).map(n => n.slice(-3))
    const t = new SfzTrigger(kit.regions)
    expect([seq(t, 38), seq(t, 38), seq(t, 38), seq(t, 38)]).toEqual([["rr1"], ["rr2"], ["rr1"], ["rr2"]])
    expect(seq(t, 36)).toEqual(["rr1"]) // kick has its own counter
    expect(seq(t, 38)).toEqual(["rr1"]) // snare continues independently of kick
  })
  propTest("replaying any note list gives identical selections (no RNG)", { maxRuns: 25 }, property(
    gen.array(gen.int({ min: 0, max: 1 }), { minLength: 1, maxLength: 40 }),
    gen.int({ min: 1, max: 127 }),
    (picks, vel, cx) => {
      cx.collect(`n=${picks.length}`)
      const notes = picks.map((p, i) => ({ start: i * 100, dur: 50, pitch: p ? 38 : 42, velocity: vel }))
      const a = replayTriggers(kit.regions, notes, SR), b = replayTriggers(kit.regions, notes, SR)
      expect(a.map(e => e.hits.map(h => h.index))).toEqual(b.map(e => e.hits.map(h => h.index)))
      const snares = a.filter(e => e.on && e.pitch === 38).map(e => e.hits[0]!.region.seqPosition)
      snares.forEach((pos, i) => expect(pos).toBe((i % 2) + 1))
    }))
  exampleTest("release triggers fire on note-off with rt_decay attenuation", () => {
    const t = new SfzTrigger(keys.regions)
    const quick = t.noteOff(60, 100, 0.1), long = t.noteOff(60, 100, 4)
    expect(names(quick)).toEqual(["key_release"])
    expect(long[0]!.gain).toBeLessThan(quick[0]!.gain)
    expect(long[0]!.gain / quick[0]!.gain).toBeCloseTo(10 ** (-6 * 3.9 / 20), 6)
    expect(t.noteOn(60, 100).every(h => h.region.trigger === "attack")).toBe(true)
  })
  exampleTest("keyswitches choose the articulation; sw_default applies from the start", () => {
    const t = new SfzTrigger(keys.regions)
    expect(t.swLast).toBe(24)
    expect(t.noteOn(60, 100).every(h => h.region.swLast === 24)).toBe(true)
    expect(t.noteOn(25, 100)).toEqual([]) // the switch key itself makes no sound
    expect(t.swLast).toBe(25)
    const staccato = t.noteOn(60, 100)
    expect(staccato.length).toBeGreaterThan(0)
    expect(staccato.every(h => h.region.swLast === 25 && h.region.ampeg.sustain === 0)).toBe(true)
    t.noteOn(24, 100)
    expect(t.noteOn(60, 100)[0]!.region.swLast).toBe(24)
  })
  exampleTest("choke groups plan: closed hat group 2 chokes open hat off_by=2", () => {
    const plan = planTriggers(kit.regions, [{ start: 0, dur: 100, pitch: 46, velocity: 100 }, { start: 5000, dur: 10, pitch: 42, velocity: 100 }], SR)
    expect(plan).toEqual([{ frame: 0, group: 1 }, { frame: 5000, group: 2 }])
  })
})

// ---- 3. voices, interpolation, SRC, codecs ----------------------------------------------

describe("stock.multisampler DSP", () => {
  const note: Hit[] = [{ at: 100, pitch: 62, velocity: 100, dur: 24000 }, { at: 9000, pitch: 71, velocity: 40, dur: 6000 }]

  exampleTest("registered everywhere; params and defaults", () => {
    const spec = describeStock("stock.multisampler")!
    expect(spec.kind).toBe("instrument")
    expect(spec.params.map(p => p.name)).toEqual(["velCurve", "releaseVolDb", "roomMicDb", "width", "outputGainDb", "quality", "maxVoices"])
    expect(Object.keys(BUILTIN_PRESETS)).toEqual(["stock.keys", "stock.kit", "stock.strings", "stock.winds", "stock.brass"])
  })
  exampleTest("bit-deterministic for hermite and sinc", () => {
    for (const quality of ["hermite", "sinc"]) {
      const a = render("stock.multisampler", { quality }, note, 30000), b = render("stock.multisampler", { quality }, note, 30000)
      expect(maxDiff(a, b)).toBe(0)
      expect(rms(a[0]!)).toBeGreaterThan(0.01)
    }
  })
  propTest("output is invariant to how the host splits blocks", { maxRuns: 12 }, property(
    gen.array(gen.int({ min: 1, max: 700 }), { minLength: 1, maxLength: 6 }),
    gen.int({ min: 0, max: 1 }),
    gen.int({ min: 0, max: 40 }),
    (blocks, sinc, roomDb, cx) => {
      cx.collect(sinc ? "sinc" : "hermite")
      const p = { quality: sinc ? "sinc" : "hermite", roomMicDb: -roomDb, width: 1.5 }
      const hits: Hit[] = [...note, { at: 5000, pitch: 62, velocity: 100, dur: 3000 }, { at: 5000, pitch: 25, velocity: 100, dur: 10 }]
      expect(maxDiff(render("stock.multisampler", p, hits, 24000, [256]), render("stock.multisampler", p, hits, 24000, blocks))).toBe(0)
    }))
  exampleTest("sinc quality rejects transposition aliasing that hermite passes", () => {
    // 10 kHz source played two octaves up would be 40 kHz: it folds to 8 kHz unless band-limited first
    const files = new Map([["s.wav", encodeWav([sine(10000, SR, 0.5, 0.5)], SR, "float32")]])
    const inst = loadInstrument({ name: "t", sfz: "<region> sample=s.wav pitch_keycenter=60 loop_mode=one_shot ampeg_release=0.01", files }, SR)
    const run = (quality: string, pitch: number) => {
      const dev = createDevice("stock.multisampler", { quality }, SR, { instrument: inst, id: "t" })
      const L = new Float32Array(5000), R = new Float32Array(5000)
      dev.process(L, R, { events: [{ offset: 0, pitch, velocity: 127, durationFrames: 5000 }] })
      return L
    }
    expect(rms(run("hermite", 84), 500, 4500)).toBeGreaterThan(0.1)
    expect(rms(run("sinc", 84), 500, 4500)).toBeLessThan(0.2 * rms(run("hermite", 84), 500, 4500)) // >= 14 dB of alias rejection with 16 taps
    // in-band transposition is untouched by the anti-alias filter: +2 semitones, 10 kHz → 11.22 kHz
    for (const q of ["hermite", "sinc"]) expect(Math.abs(hzOf(run(q, 62), SR, 500, 4500) - 11224.6)).toBeLessThan(150)
  })
  exampleTest("automatic SRC: 22.05/44.1/96 kHz WAV and FLAC load at the session rate and play at the right pitch", () => {
    for (const rate of [22050, 44100, 96000]) {
      const n = Math.round(rate * 0.6)
      const pcm = Int16Array.from({ length: n }, (_, i) => Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / rate)))
      const inst = loadInstrument({ name: "t", sfz: "<region> sample=a.wav pitch_keycenter=69 loop_mode=one_shot", files: new Map([["a.wav", wav16([pcm], rate)]]) }, SR)
      expect(inst.regions[0]!.data[0].length).toBe(Math.floor(n * SR / rate))
      const [L] = render("stock.multisampler", {}, [{ at: 0, pitch: 69, velocity: 127, dur: 20000 }], 20000, [256], { instrument: inst, id: "t" })
      expect(Math.abs(hzOf(L, SR, 2000, 18000) - 440)).toBeLessThan(3)
      // interior matches an ideal 440 Hz sine at the session rate (band-limited resampler: > 60 dB SNR)
      let err = 0, sig = 0
      const r = inst.regions[0]!.data[0]
      for (let i = 4000; i < 20000; i++) { const ideal = (12000 / 32768) * Math.sin(2 * Math.PI * 440 * i / SR); err += (r[i]! - ideal) ** 2; sig += ideal * ideal }
      expect(10 * Math.log10(err / sig)).toBeLessThan(-60)
    }
    expect(resample(new Float32Array(10), 48000, 48000)).toHaveLength(10)
  })
  exampleTest("WAV 16/24/32-bit PCM and float32, mono and stereo, decode through decodeAudio", () => {
    const x = sine(1000, SR, 0.05, 0.4)
    const pcm24 = decodeAudio(encodeWav([x, x], SR, "pcm24")), f32 = decodeAudio(encodeWav([x], SR, "float32"))
    const w16 = decodeAudio(wav16([Int16Array.from(x, v => Math.round(v * 32767))], SR))
    expect(pcm24.channels).toHaveLength(2)
    for (const w of [pcm24, f32, w16]) { expect(w.sampleRate).toBe(SR); for (let i = 0; i < x.length; i += 97) expect(Math.abs(w.channels[0]![i]! - x[i]!)).toBeLessThan(1e-4) }
    expect(() => decodeAudio(new Uint8Array(100))).toThrow(/unsupported audio container/)
  })
  exampleTest("FLAC: stereo 16-bit (ffmpeg LPC + decorrelation) and mono 24-bit decode bit-exactly", () => {
    const st = decodeFlac(b64(FLAC_ST16)), [L, R] = flacSignal(600)
    expect([st.sampleRate, st.channels.length, st.channels[0]!.length]).toEqual([22050, 2, 600])
    for (let i = 0; i < 600; i++) { expect(st.channels[0]![i]! * 32768).toBe(L[i]!); expect(st.channels[1]![i]! * 32768).toBe(R[i]!) }
    const m = decodeAudio(b64(FLAC_M24)), want = flacMono24()
    expect([m.sampleRate, m.channels.length]).toEqual([48000, 1])
    for (let i = 0; i < 500; i++) expect(m.channels[0]![i]! * 8388608).toBe(want[i]!)
    expect(() => decodeFlac(b64(FLAC_ST16).subarray(0, 300))).toThrow()
    // end to end: a 22.05 kHz stereo FLAC region plays through the engine after SRC
    const inst = loadInstrument({ name: "f", sfz: "<region> sample=drum.flac loop_mode=one_shot pitch_keycenter=60", files: new Map([["drum.flac", b64(FLAC_ST16)]]) }, SR)
    expect(inst.regions[0]!.data[0].length).toBe(Math.floor(600 * SR / 22050))
    const [out] = render("stock.multisampler", {}, [{ at: 0, pitch: 60, velocity: 127, dur: 2000 }], 2000, [256], { instrument: inst, id: "f" })
    expect(rms(out)).toBeGreaterThan(0.01)
  })
  exampleTest("gain staging: ~-18 dBFS RMS at velocity 100, DC-free, no rails (lab.integrity)", () => {
    for (const [preset, pitch] of [["stock.keys", 60], ["stock.keys", 48], ["stock.keys", 80], ["stock.kit", 36], ["stock.kit", 38]] as const) {
      const [L, R] = render("stock.multisampler", {}, [{ at: 0, pitch, velocity: 100, dur: 48000 }], 96000, [256], { preset, id: "g" })
      const win = preset === "stock.keys" ? 24000 : 6000
      const level = dbfs(Math.sqrt((rms(L, 0, win) ** 2 + rms(R, 0, win) ** 2) / 2))
      expect(level, `${preset}@${pitch}`).toBeGreaterThan(-21.5)
      expect(level, `${preset}@${pitch}`).toBeLessThan(-14.5)
      const sig = integrity([L, R], SR)
      expect(sig.railWindows).toBe(0)
      expect(Math.max(...sig.dc.map(Math.abs))).toBeLessThan(0.002)
      expect(Math.max(...L.map(Math.abs))).toBeLessThan(1)
    }
  })
  exampleTest("velocity layers sound different; velCurve, width and outputGainDb act; release trigger adds the key-off noise", () => {
    const soft = render("stock.multisampler", {}, [{ at: 0, pitch: 60, velocity: 20, dur: 20000 }], 24000)
    const hard = render("stock.multisampler", {}, [{ at: 0, pitch: 60, velocity: 127, dur: 20000 }], 24000)
    expect(rms(hard[0]!)).toBeGreaterThan(rms(soft[0]!) * 3)
    const lo = render("stock.multisampler", { velCurve: 0.3 }, [{ at: 0, pitch: 60, velocity: 20, dur: 20000 }], 24000)
    expect(rms(lo[0]!)).toBeGreaterThan(rms(soft[0]!))
    const g = render("stock.multisampler", { outputGainDb: -6 }, [{ at: 0, pitch: 60, velocity: 127, dur: 20000 }], 24000)
    expect(rms(g[0]!) / rms(hard[0]!)).toBeCloseTo(10 ** (-6 / 20), 2)
    const stereo = loadInstrument({ name: "st", sfz: "<region> sample=d.flac pitch_keycenter=60 loop_mode=one_shot", files: new Map([["d.flac", b64(FLAC_ST16)]]) }, SR)
    const side = (width: number, roomMicDb = -60) => {
      const [l, r] = render("stock.multisampler", { width, roomMicDb }, [{ at: 0, pitch: 60, velocity: 127, dur: 1500 }], 1500, [256], { instrument: stereo, id: "st" })
      let s = 0; for (let i = 0; i < 1500; i++) s += (l[i]! - r[i]!) ** 2
      return s
    }
    expect(side(0)).toBeLessThan(1e-12)           // width 0 folds to mono
    expect(side(2)).toBeCloseTo(4 * side(1), 6)   // width scales the side signal linearly
    const room = (db: number) => { const [l] = render("stock.multisampler", { roomMicDb: db }, [{ at: 0, pitch: 60, velocity: 100, dur: 3000 }], 12000); return rms(l, 3000, 12000) }
    expect(room(-6)).toBeGreaterThan(room(-60) * 1.0001) // the room mic adds decorrelated early reflections
    const tail = (p: Record<string, number>) => rms(render("stock.multisampler", p, [{ at: 0, pitch: 60, velocity: 100, dur: 6000 }], 24000)[0]!, 6100, 7500)
    expect(tail({ releaseVolDb: 6 })).toBeGreaterThan(tail({ releaseVolDb: -24 }))
  })
  exampleTest("choke group inside one device: closed hat cuts the open hat within off_time", () => {
    const open = render("stock.multisampler", {}, [{ at: 0, pitch: 46, velocity: 110, dur: 100 }], 20000, [256], { preset: "stock.kit", id: "k" })
    const cut = render("stock.multisampler", {}, [{ at: 0, pitch: 46, velocity: 110, dur: 100 }, { at: 4800, pitch: 42, velocity: 1, dur: 10 }], 20000, [256], { preset: "stock.kit", id: "k" })
    expect(rms(open[0]!, 6000, 10000)).toBeGreaterThan(0.002) // open hat rings
    expect(rms(cut[0]!, 6000, 10000)).toBeLessThan(rms(open[0]!, 6000, 10000) * 0.1)
  })
  exampleTest("loop modes: loop_continuous sustains past the sample, no_loop ends, one_shot ignores note-off", () => {
    const files = new Map([["l.wav", encodeWav([sine(480, SR, 0.1, 0.5)], SR, "float32")]])
    const play = (mode: string, extra = "") => {
      const inst = loadInstrument({ name: "l", sfz: `<region> sample=l.wav pitch_keycenter=60 loop_mode=${mode} ${extra} ampeg_release=0.01`, files }, SR)
      return render("stock.multisampler", {}, [{ at: 0, pitch: 60, velocity: 127, dur: 24000 }], 30000, [256], { instrument: inst, id: "l" })[0]!
    }
    expect(rms(play("loop_continuous", "loop_start=0 loop_end=4799"), 10000, 20000)).toBeGreaterThan(0.1)
    expect(rms(play("no_loop"), 10000, 20000)).toBeLessThan(1e-6)
    expect(rms(play("one_shot"), 1000, 4000)).toBeGreaterThan(0.1)
    // the loop wraps without a click: no jump larger than a slow sine slope
    const x = play("loop_continuous", "loop_start=0 loop_end=4799")
    let jump = 0; for (let i = 6000; i < 20000; i++) jump = Math.max(jump, Math.abs(x[i]! - x[i - 1]!))
    expect(jump).toBeLessThan(0.15)
  })

  // cross-track choke through the whole bounce
  const kitScore = (withB: boolean): Score => validateScore({
    version: 1, bpm: 120,
    patterns: [{ id: "a", length: 3840, notes: [{ id: "n", at: 0, pitch: 46, velocity: 110, duration: 100 }] },
      { id: "b", length: 3840, notes: [{ id: "n", at: 960, pitch: 42, velocity: 90, duration: 50 }] }],
    tracks: [{ id: "A", name: "A", clips: [{ pattern: "a", at: 0, repeats: 1, transpose: 0 }] },
      { id: "B", name: "B", clips: withB ? [{ pattern: "b", at: 0, repeats: 1, transpose: 0 }] : [] }],
    devices: [{ id: "kitA", type: "stock.multisampler", preset: "stock.kit", params: {} }, { id: "kitB", type: "stock.multisampler", preset: "stock.kit", params: {} }],
    chains: [{ id: "cA", owner: "A", order: ["kitA"] }, { id: "cB", owner: "B", order: ["kitB"] }],
  })
  exampleTest("cross-track choke bus: a hat on track B cuts track A's open hat, independent of block layout", async () => {
    const free = await bounce(kitScore(false), { tap: "A", untilFrame: 40000 })
    const choked = await bounce(kitScore(true), { tap: "A", untilFrame: 40000 })
    expect(rms(free[0], 26000, 36000)).toBeGreaterThan(0.002)               // open hat still ringing at 0.55..0.75 s
    expect(rms(choked[0], 26000, 36000)).toBeLessThan(rms(free[0], 26000, 36000) * 0.05)
    expect(rms(choked[0], 0, 20000)).toBeCloseTo(rms(free[0], 0, 20000), 6) // before the choke, identical
    const again = await bounce(kitScore(true), { tap: "A", untilFrame: 40000 })
    expect(Array.from(again[0].subarray(0, 40000))).toEqual(Array.from(choked[0].subarray(0, 40000)))
  })
  exampleTest("mixer validation: exactly one source, known preset, parsable sfz, locked pack", () => {
    const base = kitScore(false)
    const bad = (d: Record<string, unknown>) => validateMixReport({ ...base, devices: [{ id: "kitA", type: "stock.multisampler", params: {}, ...d }, base.devices![1]!] } as Score).errors.join(";")
    expect(bad({ preset: "stock.kit", sfz: "<region> sample=gen/kick_v0_rr1.wav" })).toMatch(/exactly one of/)
    expect(bad({ preset: "nope" })).toMatch(/unknown preset/)
    expect(bad({ sfz: "<region> sample=a.wav lokey=9 hikey=1" })).toMatch(/lokey/)
    expect(bad({ pack: "x" })).toMatch(/not in score.packages/)
    expect(bad({ preset: "stock.kit" })).toBe("")
  })
})

// ---- 3b. stock preset regressions ---------------------------------------------------------

describe("stock preset regressions", () => {
  const renderPatch = (name: string, params: Record<string, number>, pitch: number, frames: number, rate = SR) => {
    const L = new Float32Array(frames), R = new Float32Array(frames)
    createDslDevice({ source: `patch:${name}`, params }, rate).process(L, R, {
      events: [{ offset: 0, pitch, velocity: 100, durationFrames: frames }],
    })
    return L
  }
  const mean = (x: Float32Array, a: number, b: number) => {
    let s = 0
    for (let i = a; i < b; i++) s += x[i]!
    return s / Math.max(1, b - a)
  }
  const acRms = (x: Float32Array, a: number, b: number) => {
    const m = mean(x, a, b)
    let s = 0
    for (let i = a; i < b; i++) { const d = x[i]! - m; s += d * d }
    return Math.sqrt(s / Math.max(1, b - a))
  }
  exampleTest("ks_pluck default decay sustains C4 past 0.5 s and 1 s; decay controls tail length", () => {
    const window = (decay: number, from: number, to: number) =>
      acRms(renderPatch("ks_pluck", { decay }, 60, Math.round(to * SR)), Math.round(from * SR), Math.round(to * SR))
    const attack = window(1.1, 0, 0.05)
    const at500 = window(1.1, 0.45, 0.5)
    const at1s = window(1.1, 0.95, 1)
    expect(attack).toBeGreaterThan(0.05)
    expect(at500).toBeGreaterThan(0.01)
    expect(at1s).toBeGreaterThan(0.005)
    expect(at500).toBeGreaterThan(at1s)
    const tail = (decay: number) => window(decay, 0.7, 0.8)
    expect(tail(0.3)).toBeLessThan(tail(1.1))
    expect(tail(1.1)).toBeLessThan(tail(2.5))
  })
  exampleTest("ks_pluck stays bounded and DC-free across pitches and stress params", () => {
    for (const params of [{}, { damping: 0.98, decay: 4, pick: 1 }] as Record<string, number>[]) {
      for (const pitch of [40, 60, 84, 108]) {
        const x = renderPatch("ks_pluck", params, pitch, Math.round(1.2 * SR))
        let peak = 0
        for (let i = 0; i < x.length; i++) {
          expect(Number.isFinite(x[i]!)).toBe(true)
          peak = Math.max(peak, Math.abs(x[i]!))
        }
        const label = `pitch ${pitch} ${JSON.stringify(params)}`
        expect(peak, label).toBeLessThan(0.98)
        const dc = mean(x, Math.round(0.1 * SR), Math.round(0.3 * SR))
        expect(Math.abs(dc), label).toBeLessThan(0.01)
      }
    }
    const c4 = renderPatch("ks_pluck", { decay: 1.1 }, 60, SR)
    let c4Peak = 0
    for (let i = 0; i < c4.length; i++) c4Peak = Math.max(c4Peak, Math.abs(c4[i]!))
    expect(c4Peak).toBeLessThanOrEqual(0.95)
  })
  exampleTest("ks_pluck fundamental stays in tune across sample rates", () => {
    const freq = (x: Float32Array, rate: number, from: number, until: number, expected: number) => {
      const ac = (lag: number) => {
        let s = 0
        for (let i = from; i < until - lag; i++) s += x[i]! * x[i + lag]!
        return s
      }
      const p = rate / expected
      let best = Math.floor(p * 0.9), bestV = -Infinity
      for (let l = best; l <= Math.ceil(p * 1.1); l++) { const v = ac(l); if (v > bestV) { bestV = v; best = l } }
      const a = ac(best - 1), b = bestV, c = ac(best + 1)
      const lag = best + 0.5 * (a - c) / (a - 2 * b + c)
      return rate / lag
    }
    for (const rate of [48000, 96000]) for (const pitch of [28, 40, 60]) {
      const x = renderPatch("ks_pluck", { decay: 4, damping: 0.98, pick: 1 }, pitch, Math.round(1.2 * rate), rate)
      const expected = 440 * 2 ** ((pitch - 69) / 12)
      const cents = 1200 * Math.log2(freq(x, rate, Math.round(0.1 * rate), Math.round(0.4 * rate), expected) / expected)
      expect(Math.abs(cents), `pitch ${pitch}@${rate}`).toBeLessThan(5)
    }
  })
  exampleTest("stock.keys high notes (120/127) render usable durations and stay on pitch without aliasing", () => {
    for (const pitch of [120, 127]) {
      const [L, R] = render("stock.multisampler", { quality: "sinc" }, [{ at: 0, pitch, velocity: 100, dur: Math.round(0.8 * SR) }], Math.round(0.9 * SR), [256], { preset: "stock.keys", id: "k" })
      const body = rms(L, Math.round(0.25 * SR), Math.round(0.45 * SR))
      expect(body, `keys@${pitch} body`).toBeGreaterThan(0.005)
      let peak = 0
      for (let i = 0; i < L.length; i++) {
        expect(Number.isFinite(L[i]) && Number.isFinite(R[i])).toBe(true)
        peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!))
      }
      expect(peak, `keys@${pitch} peak`).toBeGreaterThan(0.01)
      expect(peak, `keys@${pitch} peak`).toBeLessThan(1)
      const expected = 440 * 2 ** ((pitch - 69) / 12)
      expect(Math.abs(hzOf(L, SR, 2048, 12000) - expected), `keys@${pitch} pitch`).toBeLessThan(expected * 0.05)
    }
  })
  exampleTest("stock.kit drum samples and renders stay below 0 dBFS and remain audible", () => {
    for (const kind of ["kick", "snare", "closedhat", "openhat"]) {
      const layers = kind === "kick" || kind === "snare" ? 3 : 2
      for (let l = 0; l < layers; l++) for (let rr = 1; rr <= 2; rr++) {
        const w = builtinSample(`gen/${kind}_v${l}_rr${rr}.wav`)!
        let peak = 0
        for (const v of w.channels[0]!) peak = Math.max(peak, Math.abs(v))
        expect(peak, `${kind}_v${l}_rr${rr} peak`).toBeLessThan(0.98)
        expect(peak, `${kind}_v${l}_rr${rr} level`).toBeGreaterThan(0.05)
      }
    }
    for (const pitch of [36, 38, 42, 46]) {
      const [L, R] = render("stock.multisampler", {}, [{ at: 0, pitch, velocity: 127, dur: Math.round(0.5 * SR) }], Math.round(0.6 * SR), [256], { preset: "stock.kit", id: "d" })
      let peak = 0
      for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!))
      expect(peak, `kit@${pitch} peak`).toBeLessThan(0.98)
      expect(rms(L, 0, Math.round(0.1 * SR)), `kit@${pitch} energy`).toBeGreaterThan(0.01)
    }
  })
})

// ---- 4. lab.probe + listening.layers -------------------------------------------------------

describe("lab and listening", () => {
  exampleTest("probe reports velocity layers, round-robin slots and keyswitch state without touching a score", async () => {
    const chain = [{ id: "ms", type: "stock.multisampler", preset: "stock.keys", params: {} }]
    const notes = [
      { id: "ks", at: 0, pitch: 25, velocity: 100, duration: 10 },            // keyswitch to staccato
      { id: "soft", at: 240, pitch: 60, velocity: 20, duration: 480 },
      { id: "hard", at: 960, pitch: 60, velocity: 127, duration: 480 },
    ]
    const r = await probe(120, { chain, notes, seconds: 3 }, {})
    const ms = (r.metadata as unknown as { multisampler: { triggers: { note: string; on: boolean; keyswitch: number; regions: { sample: string; seqLength: number }[] }[]; unsupportedOpcodes: string[] } }).multisampler
    expect(ms.unsupportedOpcodes).toEqual([])
    const on = (id: string) => ms.triggers.find(t => t.note === id && t.on)!
    expect(on("ks").regions).toEqual([])
    expect(on("soft").keyswitch).toBe(25)
    expect(on("soft").regions[0]!.sample).toBe("gen/key_60_soft.wav")
    expect(on("hard").regions[0]!.sample).toBe("gen/key_60_hard.wav")
    expect(ms.triggers.find(t => t.note === "hard" && !t.on)!.regions[0]!.sample).toBe("gen/key_release.wav")
    expect(r.metadata.integrity.railWindows).toBe(0)
    expect(Math.abs(r.metadata.integrity.dc[0]!)).toBeLessThan(0.005)
    expect(r.metadata.stimulus).toBe("notes")
    // round-robin through probe
    const rr = await probe(120, { chain: [{ id: "k", type: "stock.multisampler", preset: "stock.kit", params: {} }],
      notes: [0, 1, 2, 3].map(i => ({ id: `s${i}`, at: i * 480, pitch: 38, velocity: 100, duration: 100 })) }, {})
    const slots = (rr.metadata as unknown as { multisampler: { triggers: { on: boolean; regions: { seqPosition: number }[] }[] } }).multisampler.triggers.filter(t => t.on).map(t => t.regions[0]!.seqPosition)
    expect(slots).toEqual([1, 2, 1, 2])
    await expect(probe(120, { chain: [{ id: "x", type: "stock.multisampler", params: {} }], notes }, {})).rejects.toThrow(/exactly one of/)
  })
  exampleTest("layers: commonSource recognises the same pack/preset/asset/sfz, not different ones", () => {
    const mk = (a: Record<string, unknown>, b: Record<string, unknown>): Score => validateScore({
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 1920, notes: [{ id: "n1", at: 0, pitch: 60, velocity: 90, duration: 480 }, { id: "n2", at: 960, pitch: 64, velocity: 90, duration: 480 }] }],
      tracks: ["A", "B"].map(id => ({ id, name: id, clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] })),
      devices: [{ id: "dA", type: "stock.multisampler", params: {}, ...a }, { id: "dB", type: "stock.multisampler", params: {}, ...b }],
      chains: [{ id: "cA", owner: "A", order: ["dA"] }, { id: "cB", owner: "B", order: ["dB"] }],
    })
    const pair = (a: Record<string, unknown>, b: Record<string, unknown>) => layers(mk(a, b)).pairs[0]!.commonSource
    expect(pair({ preset: "stock.keys" }, { preset: "stock.keys" })).toBe(true)
    expect(pair({ preset: "stock.keys" }, { preset: "stock.kit" })).toBe(false)
    expect(pair({ pack: "p1" }, { pack: "p1" })).toBe(true)
    expect(pair({ pack: "p1" }, { pack: "p2" })).toBe(false)
    expect(pair({ sfz: "<region> sample=gen/kick_v0_rr1.wav" }, { sfz: "<region> sample=gen/kick_v0_rr1.wav" })).toBe(true)
    expect(pair({ asset: "a".repeat(64) }, { preset: "stock.keys" })).toBe(false)
    const rows = layers(mk({ preset: "stock.keys" }, { pack: "p1" })).parts
    expect(rows.map(r => (r as { instrument?: unknown }).instrument)).toEqual([{ preset: "stock.keys" }, { pack: "p1" }])
  })
})

// ---- 5. packages: licenses, attribution, pinned packs, deliver/pack ---------------------------

describe("packages", () => {
  const sfz = "<global> loop_mode=loop_continuous ampeg_release=0.05\n<region> sample=tone.wav lokey=0 hikey=127 pitch_keycenter=69 loop_start=0 loop_end=4799"
  const artifact = encodePack(sfz, { "tone.wav": encodeWav([sine(440, SR, 0.2, 0.5)], SR, "float32") })
  const integrity = `sha256-${sha(artifact)}`
  const entry = (o: Record<string, unknown>) => ({ version: "1.0.0", integrity, license: "MIT", platform: "any", url: "https://example.test/pack", ...o })
  const mk = (registry: Registry, dir: string, bytes = artifact) => new Packages({ cacheDir: dir, registry, fetch: async () => bytes })

  exampleTest("code packages stay permissive; audio packs also accept CC0/CC-BY/Unlicense; CC-BY needs attribution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p1-pkg-"))
    try {
      const registry: Registry = {
        "code-ccby": [entry({ license: "CC-BY-4.0", attribution: "x" })],
        "code-cc0": [entry({ license: "CC0-1.0", kind: "code" })],
        "code-ok": [entry({ license: "Apache-2.0" })],
        "pack-cc0": [entry({ license: "CC0-1.0", kind: "instrument-pack" })],
        "pack-by4": [entry({ license: "CC-BY-4.0", kind: "instrument-pack", attribution: "Tone Kit by A. Player, CC BY 4.0, https://example.test" })],
        "pack-by3": [entry({ license: "CC-BY-3.0", kind: "sample-pack", attribution: "Hits by B, CC BY 3.0" })],
        "pack-by-noattr": [entry({ license: "CC-BY-4.0", kind: "instrument-pack" })],
        "pack-by-blank": [entry({ license: "CC-BY-4.0", kind: "ir-pack", attribution: "  " })],
        "pack-unl": [entry({ license: "Unlicense", kind: "sample-pack" })],
        "pack-gpl": [entry({ license: "GPL-3.0", kind: "instrument-pack" })],
        "pack-nc": [entry({ license: "CC-BY-NC-4.0", kind: "instrument-pack", attribution: "n" })],
        "pack-badkind": [entry({ license: "MIT", kind: "plugin" })],
      }
      const pkgs = mk(registry, dir)
      await expect(pkgs.install("code-ccby")).rejects.toThrow(/non-permissive license/)
      await expect(pkgs.install("code-cc0")).rejects.toThrow(/non-permissive license/)
      expect((await pkgs.install("code-ok")).kind).toBe("code")
      for (const id of ["pack-cc0", "pack-by4", "pack-by3", "pack-unl"]) expect((await pkgs.install(id)).license).toBeTruthy()
      await expect(pkgs.install("pack-by-noattr")).rejects.toThrow(/requires attribution/)
      await expect(pkgs.install("pack-by-blank")).rejects.toThrow(/requires attribution/)
      await expect(pkgs.install("pack-gpl")).rejects.toThrow(/unsupported asset license/)
      await expect(pkgs.install("pack-nc")).rejects.toThrow(/unsupported asset license/)
      await expect(pkgs.install("pack-badkind")).rejects.toThrow(/unknown package kind/)
      const locks = await pkgs.installed()
      const notices = pkgs.attributions(locks)
      expect(notices.map(n => n.id).sort()).toEqual(["pack-by3", "pack-by4"])
      expect(notices.find(n => n.id === "pack-by4")).toMatchObject({ kind: "instrument-pack", license: "CC-BY-4.0", attribution: expect.stringContaining("A. Player") })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  exampleTest("pinned SFZ packs: digest-verified read, tamper rejected, decode + play", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p1-pin-"))
    try {
      const registry: Registry = { "tone-pack": [entry({ license: "CC0-1.0", kind: "instrument-pack" })] }
      await expect(mk(registry, dir, new Uint8Array([1, 2, 3])).install("tone-pack")).rejects.toThrow(/digest mismatch/)
      const inst = await mk(registry, dir).install("tone-pack")
      const lock = { id: "tone-pack", version: "1.0.0", hash: inst.hash }
      const bytes = mk(registry, dir).read(lock)
      expect(sha(bytes)).toBe(inst.hash.slice(7))
      const src = decodePack(bytes)
      const loaded = loadInstrument({ ...src, name: "tone-pack" }, SR)
      const [L] = render("stock.multisampler", {}, [{ at: 0, pitch: 69, velocity: 127, dur: 20000 }], 24000, [256], { instrument: loaded, id: "t" })
      expect(Math.abs(hzOf(L, SR, 2000, 20000) - 440)).toBeLessThan(2)
      expect(() => mk(registry, dir).read({ ...lock, hash: `sha256-${"0".repeat(64)}` })).toThrow(/pinned digest/)
      expect(() => mk(registry, dir).read({ id: "nope", version: "1", hash: lock.hash })).toThrow(/not installed/)
      expect(() => decodePack(new TextEncoder().encode("{}"))).toThrow(/soundloop-sfz-pack/)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  exampleTest("host: a locked CC-BY pack renders through bounce, and pack + deliver emit attributions", async () => {
    const root = mkdtempSync(join(tmpdir(), "p1-host-"))
    try {
      const registry: Registry = { "tone-pack": [entry({ license: "CC-BY-4.0", kind: "instrument-pack", attribution: "Tone Pack by A. Player, CC BY 4.0" })] }
      const installed = await mk(registry, join(root, "packages")).install("tone-pack")
      const sl = new Soundloop(root, registry)
      const { session } = await sl.call("create", {}) as { session: string }
      const base = (await sl.call("read", { session }) as { revision: string }).revision
      await sl.call("edit", { session, base, requestId: "pack", replace: [
        { kind: "package", id: "tone-pack", version: "1.0.0", hash: installed.hash },
        { kind: "device", id: "ms", type: "stock.multisampler", pack: "tone-pack", params: {} },
        { kind: "track", id: "main", name: "Pack", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 1 }] },
        { kind: "pattern", id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 69, velocity: 100, duration: 960 }] },
        { kind: "chain", id: "c", owner: "main", order: ["ms"] },
      ] })
      const bundle = await sl.call("pack", { session }) as { id: string; attributions: { id: string; attribution: string }[] }
      expect(bundle.attributions).toEqual([expect.objectContaining({ id: "tone-pack", license: "CC-BY-4.0", attribution: "Tone Pack by A. Player, CC BY 4.0" })])
      await sl.call("preflight", { session })
      const audio = (await sl.call("bounce", { session, format: "pcm24" }) as { id: string }).id
      await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "review", arguments: { session, audio, source: "return {pass:true}" } } }), tools, sl.call.bind(sl))
      await sl.call("verify", { session, audio, limits: { maxTruePeakDbtp: 0 } })
      const delivered = await sl.call("deliver", { session, audio }) as { ready: boolean; attributions?: unknown[]; blockers?: string[] }
      expect(delivered.blockers ?? []).toEqual([])
      expect(delivered.ready).toBe(true)
      expect(delivered.attributions).toEqual([expect.objectContaining({ id: "tone-pack", license: "CC-BY-4.0" })])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 60000)
  exampleTest("bundle export carries attributions only when owed", async () => {
    const root = mkdtempSync(join(tmpdir(), "p1-bundle-"))
    try {
      const sl = new Soundloop(root)
      const { session } = await sl.call("create", {}) as { session: string }
      const p = sl.sessions.attach(session)
      expect(JSON.parse(exportProject(p)).attributions).toBeUndefined()
      const owed = [{ id: "x", version: "1", kind: "instrument-pack" as const, license: "CC-BY-4.0", attribution: "A" }]
      expect(JSON.parse(exportProject(p, owed)).attributions).toEqual(owed)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
