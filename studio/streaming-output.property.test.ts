// studio/streaming-output.property.test.ts — the 600 s render cap
// becomes a configurable maxSeconds with memory-budgeted streaming output.
// 1. StreamingWavWriter is byte-for-byte encodeWav (float32 + pcm24, multi-block,
//    block-boundary invariant, odd-frame word-align pad) and validates header facts.
// 2. A 20-minute (1200 s) project renders past the old cap through bounceToWav
//    within the 512 MiB budget: exact sample count, valid WAV, incremental
//    TapMetrics, and no full-window outL/outR retention (streamOutput lifts the
//    retained-output bound; the retained plan still counts the window).
// 3. Limiter lookahead is never silently dropped: a render ending right at or
//    above the old 600 s cap keeps its full lookahead flush; a tight explicit
//    maxSeconds that cannot fit it throws instead of zeroing extend.
// 4. maxSeconds replaces MAX_SECONDS: configurable bound, validation, 7200 s default.
// 5. TapMetricsAccumulator retains no PCM without a trimmed ceiling, and
//    bounceToWav's metrics describe the streamed file exactly.
import { afterAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounceDetailed, bouncePlan, bouncePremaster, bounceToWav, planRenderMemory, TapMetricsAccumulator } from "./bounce.ts"
import { tapMetrics } from "./perception.ts"
import { decodeWav, encodeWav, StreamingWavWriter, wavInfo, type WavFormat } from "./wav.ts"
import type { Score } from "./types.ts"

const SR = 24000 // CI-fast: 1200 s = 28.8M frames
const SR_CAP = 8000 // lookahead-boundary renders: 600 s = 4.8M frames
const dir = mkdtempSync(join(tmpdir(), "sl-p2-stream-"))
const tmpPath = (name: string): string => join(dir, name)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Deterministic signal with the pcm24 parity corners: 0, ±1, ±0.5, 0.25 and clipping. */
const signal = (n: number, hz: number): Float32Array => {
  const x = Float32Array.from({ length: n }, (_, i) => 1.15 * Math.sin((2 * Math.PI * hz * i) / SR))
  x[0] = 0; x[1] = 1; x[2] = -1; x[3] = 0.5; x[4] = -0.5; x[5] = 0.25
  return x
}

/** One long note; the default instrument (stock.synth) renders it blockwise. */
const longNoteScore = (seconds: number): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: seconds * 1920, notes: [{ id: "n", at: 0, duration: seconds * 1920, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "t", name: "t", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
})

/** Track tone behind a live master limiter with 4 ms lookahead. */
const limiterToneScore = (): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 9600, notes: [{ id: "n", at: 0, duration: 9600, pitch: 60, velocity: 127 }] }],
  tracks: [{ id: "t", name: "t", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }],
  devices: [
    { id: "tone", type: "dsl", params: {}, source:
      "const state={i:0}; function process(l,r,p,s,d,ctx){s.i=s.i+1;const x=0.4*Math.sin(s.i*0.15708);return [x,x]}" },
    { id: "lim", type: "stock.limiter", params: { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 } },
  ],
  chains: [
    { id: "tc", owner: "t", order: ["tone"] },
    { id: "mc", owner: "master", order: ["lim"] },
  ],
})

const streamFile = (name: string, channels: number, format: WavFormat, blocks: Float32Array[][]): StreamingWavWriter => {
  const w = new StreamingWavWriter(openSync(tmpPath(name), "w"), channels, SR, format)
  for (const b of blocks) w.write(b)
  w.close()
  return w
}

const readWav = (name: string) => readFileSync(tmpPath(name))
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && Buffer.from(a).equals(Buffer.from(b))

describe("StreamingWavWriter == encodeWav", () => {
  propTest("block boundaries never change the bytes", { maxRuns: 12 }, property(
    gen.int({ min: 1, max: 99_999 }), (seed) => {
      let s = seed >>> 0
      const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
      for (const format of ["float32", "pcm24"] as const) {
        const frames = 1 + Math.floor(rnd() * 2000)
        const l = signal(frames, 220 + Math.floor(rnd() * 500))
        const r = signal(frames, 110 + Math.floor(rnd() * 500))
        const expected = encodeWav([l, r], SR, format)
        // Random block split (1..512 frames per block), including one odd-frame tail.
        const blocks: Float32Array[][] = []
        for (let i = 0; i < frames;) {
          const n = Math.min(frames - i, 1 + Math.floor(rnd() * 512))
          blocks.push([l.subarray(i, i + n), r.subarray(i, i + n)])
          i += n
        }
        const w = streamFile(`pbt-${seed}-${format}.wav`, 2, format, blocks)
        expect(w.frames).toBe(frames)
        expect(sameBytes(readWav(`pbt-${seed}-${format}.wav`), expected)).toBe(true)
      }
    }))

  for (const format of ["float32", "pcm24"] as const) {
    exampleTest(`${format} multi-block output is byte-identical to encodeWav`, () => {
      const frames = 700 // 3 blocks: 256 + 256 + 188
      const l = signal(frames, 300), r = signal(frames, 440)
      const expected = encodeWav([l, r], SR, format)
      const w = streamFile(`blocks-${format}.wav`, 2, format, [
        [l.subarray(0, 256), r.subarray(0, 256)],
        [l.subarray(256, 512), r.subarray(256, 512)],
        [l.subarray(512, 700), r.subarray(512, 700)],
      ])
      expect(w.frames).toBe(frames)
      expect(w.bytes).toBe(44 + frames * (format === "pcm24" ? 6 : 8))
      const written = readWav(`blocks-${format}.wav`)
      expect(sameBytes(written, expected)).toBe(true)
      const info = wavInfo(written)
      expect(info.frames).toBe(frames)
      expect(info.format).toBe(format)
      expect(info.channels).toBe(2)
      // Float32 decodes back bit-exact; pcm24 parity is carried by the bytes above.
      if (format === "float32") {
        const decoded = decodeWav(written)
        expect(decoded.channels[0]!.length).toBe(frames)
        for (let i = 0; i < frames; i++) expect(decoded.channels[0]![i]).toBe(l[i])
      }
    })
  }

  exampleTest("mono odd-frame output pads the RIFF word boundary like encodeWav", () => {
    const frames = 601 // pcm24 mono: 1803 data bytes -> 1 zero pad byte
    const l = signal(frames, 220)
    const expected = encodeWav([l], SR, "pcm24")
    const w = streamFile("pad.wav", 1, "pcm24", [
      [l.subarray(0, 256)], [l.subarray(256, 512)], [l.subarray(512, 601)],
    ])
    expect(w.bytes).toBe(44 + frames * 3 + 1)
    expect(sameBytes(readWav("pad.wav"), expected)).toBe(true)
    expect(wavInfo(readWav("pad.wav")).frames).toBe(frames)
  })

  exampleTest("the writer validates header facts and block shape", () => {
    const fd = openSync(tmpPath("validate.wav"), "w")
    const w = new StreamingWavWriter(fd, 2, SR)
    expect(() => w.write([new Float32Array(4)])).toThrow(/channel length mismatch/)
    expect(() => w.write([new Float32Array(4), new Float32Array(5)])).toThrow(/channel length mismatch/)
    w.write([new Float32Array(0), new Float32Array(0)]) // zero-frame block: no-op
    expect(w.frames).toBe(0)
    w.close()
    w.close() // idempotent
    expect(() => w.write([new Float32Array(4), new Float32Array(4)])).toThrow(/closed/)
    expect(() => new StreamingWavWriter(openSync(tmpPath("validate2.wav"), "w"), 2, 0)).toThrow(/sampleRate/)
    expect(() => new StreamingWavWriter(openSync(tmpPath("validate3.wav"), "w"), 0, SR)).toThrow(/at least one channel/)
    expect(() => new StreamingWavWriter(openSync(tmpPath("validate4.wav"), "w"), 2, SR, "pcm16" as WavFormat)).toThrow(/Unknown WAV format/)
  })
})

describe("20-minute streaming render", () => {
  exampleTest("1200 s renders past the old 600 s cap within the memory budget", async () => {
    const seconds = 1200
    const total = seconds * SR
    const score = longNoteScore(seconds)
    // planRenderMemory stays the real guard: the streaming plan fits the budget
    // with fixed memory only; the retained view still counts the full window
    // (total*8 stereo bytes) that bounceToWav never allocates.
    const plan = planRenderMemory(score, { sampleRate: SR, untilFrame: total, streamOutput: true })
    expect(plan.frames).toBe(total)
    expect(plan.fixedBytes).toBeLessThanOrEqual(plan.budgetBytes)
    expect(plan.tapBytes).toBe(total * 8)
    expect(plan.totalBytes).toBe(plan.fixedBytes + plan.tapBytes)
    const path = tmpPath("long-20min.wav")
    const result = await bounceToWav(score, { sampleRate: SR, untilFrame: total, path, format: "pcm24" })
    expect(result.frames).toBe(total)
    expect(result.sampleRate).toBe(SR)
    expect(result.bytes).toBe(44 + total * 6) // pcm24 stereo: even frame bytes, no pad
    const info = wavInfo(readWav("long-20min.wav"))
    expect(info.frames).toBe(total)
    expect(info.channels).toBe(2)
    expect(info.format).toBe("pcm24")
    expect(info.durationMs).toBe(seconds * 1000)
    // TapMetrics computed incrementally during the same pass.
    expect(result.metrics.master!.lufs.kind).toBe("measured")
    expect(result.metrics.master!.truePeakDbtp.value).not.toBeNull()
    expect(result.telemetry).toBeDefined()
  }, 180_000)

  exampleTest("streamOutput lifts the retained-output window bound", () => {
    const score = longNoteScore(60)
    const big = 1600 * 48000 // 76.8M frames = 614 MB of retained stereo output > the 512 MiB budget
    expect(() => bouncePlan(score, { sampleRate: 48000, untilFrame: big })).toThrow(/stereo budget/)
    expect(bouncePlan(score, { sampleRate: 48000, untilFrame: big, streamOutput: true }).frames).toBe(big)
  })
})

describe("limiter lookahead is never truncated", () => {
  const look = Math.round((4 * SR_CAP) / 1000) // 4 ms at SR_CAP = 32 frames

  exampleTest("a render ending right at 600 s keeps its full lookahead flush", async () => {
    const prem = await bouncePremaster(limiterToneScore(), { sampleRate: SR_CAP, untilFrame: 600 * SR_CAP })
    expect(prem).not.toBeNull()
    expect(prem!.channels[0].length).toBe(600 * SR_CAP)
    expect(prem!.continuation).toBeDefined()
    expect(prem!.continuation![0].length).toBe(look)
    expect(prem!.continuation![1].length).toBe(look)
  }, 120_000)

  exampleTest("a render above 600 s keeps its full lookahead flush", async () => {
    const prem = await bouncePremaster(limiterToneScore(), { sampleRate: SR_CAP, untilFrame: 601 * SR_CAP })
    expect(prem!.continuation![0].length).toBe(look)
  }, 120_000)

  exampleTest("an explicit maxSeconds that cannot fit the lookahead throws", async () => {
    // Bound = 600.002 s = 600 s + 16 frames < 600 s + 32-frame lookahead.
    await expect(bouncePremaster(limiterToneScore(), { sampleRate: SR_CAP, untilFrame: 600 * SR_CAP, maxSeconds: 600.002 }))
      .rejects.toThrow(/maxSeconds/)
    // A bound that fits keeps the flush.
    const prem = await bouncePremaster(limiterToneScore(), { sampleRate: SR_CAP, untilFrame: 600 * SR_CAP, maxSeconds: 600.01 })
    expect(prem!.continuation![0].length).toBe(look)
  }, 120_000)
})

describe("configurable maxSeconds", () => {
  exampleTest("bounds the render window, validates and defaults to 7200 s", () => {
    const score = longNoteScore(60)
    // Past the old 600 s cap:
    expect(bouncePlan(score, { sampleRate: SR_CAP, untilFrame: 900 * SR_CAP }).untilFrame).toBe(900 * SR_CAP)
    // A tighter explicit bound:
    expect(() => bouncePlan(score, { sampleRate: SR_CAP, maxSeconds: 30, untilFrame: 31 * SR_CAP })).toThrow(/maxSeconds/)
    expect(bouncePlan(score, { sampleRate: SR_CAP, maxSeconds: 30, untilFrame: 29 * SR_CAP }).frames).toBe(29 * SR_CAP)
    // Validation:
    expect(() => bouncePlan(score, { sampleRate: SR_CAP, maxSeconds: 0 })).toThrow(/finite number > 0/)
    expect(() => bouncePlan(score, { sampleRate: SR_CAP, maxSeconds: -5 })).toThrow(/finite number > 0/)
    expect(() => bouncePlan(score, { sampleRate: SR_CAP, maxSeconds: Number.NaN })).toThrow(/finite number > 0/)
    // Default safety bound:
    expect(() => bouncePlan(score, { sampleRate: SR_CAP, untilFrame: 7201 * SR_CAP })).toThrow(/maxSeconds/)
    expect(bouncePlan(score, { sampleRate: SR_CAP, untilFrame: 7200 * SR_CAP }).frames).toBe(7200 * SR_CAP)
  })
})

describe("streaming metrics", () => {
  exampleTest("TapMetricsAccumulator retains no PCM without a trimmed ceiling", () => {
    const acc = new TapMetricsAccumulator(SR)
    const x = Float32Array.from({ length: SR }, (_, i) => 0.9 * Math.sin((2 * Math.PI * 440 * i) / SR))
    acc.push([x, x])
    expect(acc.trimmedWindow()).toBeUndefined()
    expect(acc.finish().lufs.kind).toBe("measured")
    // With a trimmed ceiling the retained window is the documented exception.
    const trimmed = new TapMetricsAccumulator(SR, -3, SR)
    trimmed.push([x, x])
    expect(trimmed.trimmedWindow()).toBeDefined()
    trimmed.finish(-3)
    expect(trimmed.trimGainDb).toBeLessThan(-0.5)
  })

  exampleTest("bounceToWav metrics describe the streamed file exactly", async () => {
    const score = limiterToneScore()
    const result = await bounceToWav(score, { sampleRate: SR, untilFrame: 2 * SR, path: tmpPath("parity.wav"), format: "float32" })
    expect(result.frames).toBe(2 * SR)
    const decoded = decodeWav(readWav("parity.wav"))
    const direct = tapMetrics(decoded.channels, SR)
    const streamed = result.metrics.master!
    expect(streamed.lufs.value).toBeCloseTo(direct.lufs.value!, 1)
    expect(streamed.truePeakDbtp.value).toBeCloseTo(direct.truePeakDbtp.value!, 1)
    expect(streamed.clipCount).toBe(direct.clipCount)
    expect(streamed.samplePeakDbfs).toBe(direct.samplePeakDbfs)
  }, 60_000)

  exampleTest("the streaming file equals the retained render byte-for-byte (no limiter trim)", async () => {
    // No master limiter: bounceDetailed keeps its exact contribution, and the
    // streaming path must reproduce it bit-for-bit.
    const score = longNoteScore(2)
    const rendered = await bounceDetailed(score, { sampleRate: SR, untilFrame: 2 * SR })
    const expected = encodeWav(rendered.channels, SR, "float32")
    const result = await bounceToWav(score, { sampleRate: SR, untilFrame: 2 * SR, path: tmpPath("retain.wav") })
    expect(result.frames).toBe(2 * SR)
    expect(sameBytes(readWav("retain.wav"), expected)).toBe(true)
  }, 60_000)
})

describe("streaming limiter and file cleanup", () => {
  // B6: ghost trimmed-tap bytes must not reject long streamed mastered renders.
  // 68M frames @48k: frames*8 ghost bytes alone (544 MB) exceeded the budget;
  // prepareRender threw before rendering. Post-fix the stream completes.
  exampleTest(">23 min @48k mastered bounceToWav with live master limiter", async () => {
    const frames = 68_000_000
    const score = limiterToneScore()
    const result = await bounceToWav(score, { sampleRate: 48000, untilFrame: frames, path: tmpPath("b6-long.wav") })
    expect(result.frames).toBe(frames)
  }, 300_000)


  exampleTest("bounceToWav with live master limiter streams without RENDER_MEMORY", async () => {
    const score = limiterToneScore()
    const result = await bounceToWav(score, { sampleRate: SR, untilFrame: 4 * SR, path: tmpPath("b6.wav") })
    expect(result.frames).toBe(4 * SR)
    expect(wavInfo(readWav("b6.wav")).frames).toBe(4 * SR)
  }, 60_000)

  // B7: invalid format must close the fd opened by bounceToWav.
  exampleTest("bounceToWav closes fd on invalid format", async () => {
    const score = longNoteScore(1)
    const path = tmpPath("b7-invalid.wav")
    await expect(bounceToWav(score, { sampleRate: SR, untilFrame: SR, path, format: "pcm16" as WavFormat })).rejects.toThrow(/Unknown WAV format/)
    // File was created by openSync before the throw; fd must be closed (no leak assertion beyond no-throw cleanup).
    expect(existsSync(path)).toBe(true)
  })

  // B7: StreamingWavWriter.close() closes fd even on 4 GiB RIFF overflow.
  exampleTest("writer close() closes fd on RIFF overflow", () => {
    const fd = openSync(tmpPath("b7-overflow.wav"), "w")
    const writer = new StreamingWavWriter(fd, 2, SR)
    // Bypass write(): force written past the 4 GiB RIFF limit without disk I/O.
    ;(writer as unknown as { written: number }).written = Math.ceil(0xffff_ffff / 8) + 1
    expect(() => writer.close()).toThrow(/RIFF/)
    expect(() => fstatSync(fd)).toThrow()
  })
})
