import { expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  encodeVerified, LUFS_TOLERANCE, MAX_CODEC_ATTEMPTS, SUPPORTED_SAMPLE_RATES,
  type EncodeVerifiedOptions,
} from "./codec.ts"

const configured = process.env.SOUNDLOOP_FFMPEG?.trim()
const external = !!configured && (configured.includes("/") || configured.includes("\\") || configured.includes(":"))
const ffmpegAvailable = configured
  ? (external ? existsSync(configured) : Bun.which(configured) !== null)
  : Bun.which("ffmpeg") !== null
const realTest = ffmpegAvailable ? test : test.skip
const realProp: typeof propTest = ffmpegAvailable ? propTest : (propTest.skip as typeof propTest)
const posixTest = process.platform === "win32" ? test.skip : test

const SR = 48000
const opts = (over: Partial<EncodeVerifiedOptions> = {}): EncodeVerifiedOptions =>
  ({ format: "aac", ceilingDbtp: -1, ...over })

function stereo(frames: number, amp = 0.2): Float32Array[] {
  const left = new Float32Array(frames), right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    left[i] = amp * Math.sin((2 * Math.PI * 440 * i) / SR)
    right[i] = amp * Math.sin((2 * Math.PI * 660 * i) / SR)
  }
  return [left, right]
}

function mono(frames: number, amp: number, hz = 997): Float32Array {
  const ch = new Float32Array(frames)
  for (let i = 0; i < frames; i++) ch[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR)
  return ch
}

const codecTemps = (): string[] =>
  readdirSync(tmpdir()).filter((name) => name.startsWith("soundloop-codec-")).sort()

async function rejection(p: Promise<unknown>): Promise<{ code?: string; details?: Record<string, any> }> {
  try {
    await p
  } catch (e) {
    return e as { code?: string; details?: Record<string, any> }
  }
  throw new Error("expected encodeVerified to reject")
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

test("validates inputs and options without ffmpeg", async () => {
  const ok = mono(128, 0.1)
  expect((await rejection(encodeVerified([], SR, opts()))).code).toBe("BAD_CHANNELS")
  expect((await rejection(encodeVerified([ok, new Float32Array(127)], SR, opts()))).code).toBe("BAD_CHANNELS")
  expect((await rejection(encodeVerified([new Float32Array(0)], SR, opts()))).code).toBe("BAD_CHANNELS")
  expect((await rejection(encodeVerified([ok, ok, ok], SR, opts()))).code).toBe("BAD_CHANNELS")
  const bad = new Float32Array(128)
  bad[7] = Number.NaN
  expect((await rejection(encodeVerified([bad], SR, opts()))).code).toBe("BAD_AUDIO_SAMPLES")
  const inf = new Float32Array(128)
  inf[3] = Number.POSITIVE_INFINITY
  expect((await rejection(encodeVerified([inf], SR, opts()))).code).toBe("BAD_AUDIO_SAMPLES")
  expect((await rejection(encodeVerified([ok], 0, opts()))).code).toBe("BAD_SAMPLE_RATE")
  expect((await rejection(encodeVerified([ok], SR + 0.5, opts()))).code).toBe("BAD_SAMPLE_RATE")
  expect((await rejection(encodeVerified([ok], 1, opts()))).code).toBe("BAD_SAMPLE_RATE")
  expect((await rejection(encodeVerified([ok], 192000, opts()))).code).toBe("BAD_SAMPLE_RATE")
  expect((await rejection(encodeVerified([ok], 96000, opts({ format: "mp3" })))).code).toBe("BAD_SAMPLE_RATE")
  expect((await rejection(encodeVerified([ok], 7350, opts({ format: "mp3" })))).code).toBe("BAD_SAMPLE_RATE")
  expect(SUPPORTED_SAMPLE_RATES.aac).toContain(7350)
  expect(SUPPORTED_SAMPLE_RATES.aac).toContain(96000)
  expect(SUPPORTED_SAMPLE_RATES.aac).not.toContain(192000)
  expect(SUPPORTED_SAMPLE_RATES.mp3).toContain(8000)
  expect(SUPPORTED_SAMPLE_RATES.mp3).toContain(48000)
  expect(SUPPORTED_SAMPLE_RATES.mp3).not.toContain(7350)
  expect(SUPPORTED_SAMPLE_RATES.mp3).not.toContain(96000)
  expect((await rejection(encodeVerified([ok], SR, null as unknown as EncodeVerifiedOptions))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ format: "ogg" as "aac" })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ ceilingDbtp: Number.NaN })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ ceilingDbtp: 30 })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ targetLufs: 1 })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ targetLufs: Number.NEGATIVE_INFINITY })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ bitrateKbps: 4 })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ bitrateKbps: 128.5 })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ bitrateKbps: 513 })))).code).toBe("BAD_CODEC_OPTIONS")
  expect((await rejection(encodeVerified([ok], SR, opts({ format: "mp3", bitrateKbps: 321 })))).code).toBe("BAD_CODEC_OPTIONS")
})

test("missing configured ffmpeg is a recoverable error and leaves no temp files", async () => {
  const previous = process.env.SOUNDLOOP_FFMPEG
  const before = codecTemps()
  process.env.SOUNDLOOP_FFMPEG = join(tmpdir(), `soundloop-codec-missing-${process.pid}`)
  try {
    const err = await rejection(encodeVerified([mono(480, 0.1)], SR, opts()))
    expect(err.code).toBe("FFMPEG_UNAVAILABLE")
    expect(Array.isArray(err.details?.suggestions)).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.SOUNDLOOP_FFMPEG
    else process.env.SOUNDLOOP_FFMPEG = previous
  }
  expect(codecTemps()).toEqual(before)
})

posixTest("ffmpeg timeout kills and reaps the child, bounding retained stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soundloop-fake-ffmpeg-"))
  const script = join(dir, "slow-ffmpeg")
  const pidFile = join(dir, "pid")
  const spam = "x".repeat(4096)
  const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`
  writeFileSync(script, [
    "#!/bin/sh",
    `printf "%s" "$$" > ${quote(pidFile)}`,
    "i=0",
    'while [ "$i" -lt 64 ]; do',
    `  printf '%s' '${spam}' >&2`,
    "  i=$((i+1))",
    "done",
    "exec sleep 60",
    "",
  ].join("\n"))
  chmodSync(script, 0o755)
  const previousFfmpeg = process.env.SOUNDLOOP_FFMPEG
  const previousTimeout = process.env.SOUNDLOOP_FFMPEG_TIMEOUT_MS
  const before = codecTemps()
  process.env.SOUNDLOOP_FFMPEG = script
  process.env.SOUNDLOOP_FFMPEG_TIMEOUT_MS = "500"
  const started = Date.now()
  try {
    const err = await rejection(encodeVerified([mono(SR, 0.1)], SR, opts()))
    expect(err.code).toBe("FFMPEG_TIMEOUT")
    expect(err.details?.stage).toBe("encode")
    expect(err.details?.timeoutMs).toBe(500)
    expect(typeof err.details?.stderr).toBe("string")
    expect(err.details!.stderr.length).toBeLessThanOrEqual(500)
    expect(Date.now() - started).toBeLessThan(5000)
    const pid = Number(readFileSync(pidFile, "utf8"))
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    expect(pidAlive(pid)).toBe(false)
  } finally {
    if (previousFfmpeg === undefined) delete process.env.SOUNDLOOP_FFMPEG
    else process.env.SOUNDLOOP_FFMPEG = previousFfmpeg
    if (previousTimeout === undefined) delete process.env.SOUNDLOOP_FFMPEG_TIMEOUT_MS
    else process.env.SOUNDLOOP_FFMPEG_TIMEOUT_MS = previousTimeout
    rmSync(dir, { recursive: true, force: true })
  }
  expect(codecTemps()).toEqual(before)
})

realTest("AAC deliverable decodes back to verified LUFS, true peak and timing", async () => {
  const frames = SR * 2 + 137
  const before = codecTemps()
  const result = await encodeVerified(stereo(frames), SR, {
    format: "aac", ceilingDbtp: -1, targetLufs: -18, bitrateKbps: 192,
  })
  const r = result.report
  expect(result.extension).toBe("m4a")
  expect(result.bytes).toBeInstanceOf(Uint8Array)
  expect(result.bytes.length).toBeGreaterThan(2000)
  expect(Buffer.from(result.bytes.subarray(4, 8)).toString("latin1")).toBe("ftyp")
  expect(r.passed).toBe(true)
  expect(r.format).toBe("aac")
  expect(r.extension).toBe("m4a")
  expect(r.bitrateKbps).toBe(192)
  expect(r.channels).toBe(2)
  expect(r.byteLength).toBe(result.bytes.length)
  expect(r.attempts).toBeGreaterThanOrEqual(1)
  expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(r.history).toHaveLength(r.attempts)
  expect(r.integratedLufs).not.toBeNull()
  expect(Math.abs(r.integratedLufs! - (-18))).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
  expect(r.targetLufs).toBe(-18)
  expect(Math.abs(r.lufsDelta!)).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
  expect(r.truePeakDbtp).not.toBeNull()
  expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
  expect(r.truePeakHeadroomDb!).toBeGreaterThanOrEqual(0)
  expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  expect(r.timing.ok).toBe(true)
  expect(r.timing.expectedFrames).toBe(frames)
  expect(r.timing.decodedFrames).toBeGreaterThanOrEqual(frames)
  expect(r.timing.deltaFrames).toBeLessThanOrEqual(r.timing.maxPaddingFrames)
  expect(r.timing.paddingFrames).toBe(r.timing.deltaFrames)
  expect(r.timing.sampleRateOk).toBe(true)
  expect(r.timing.channelsOk).toBe(true)
  expect(r.timing.decodedSampleRate).toBe(SR)
  expect(r.timing.decodedChannels).toBe(2)
  expect(codecTemps()).toEqual(before)
})

realTest("MP3 deliverable decodes back to verified LUFS, true peak and timing", async () => {
  const frames = SR * 2 + 500
  const before = codecTemps()
  const result = await encodeVerified(stereo(frames), SR, {
    format: "mp3", ceilingDbtp: -1.5, targetLufs: -16, bitrateKbps: 192,
  })
  const r = result.report
  expect(result.extension).toBe("mp3")
  expect(result.bytes.length).toBeGreaterThan(2000)
  const b = result.bytes
  const id3 = b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33
  const sync = b[0] === 0xff && (b[1]! & 0xe0) === 0xe0
  expect(id3 || sync).toBe(true)
  expect(r.passed).toBe(true)
  expect(r.format).toBe("mp3")
  expect(r.extension).toBe("mp3")
  expect(r.bitrateKbps).toBe(192)
  expect(r.attempts).toBeGreaterThanOrEqual(1)
  expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(r.integratedLufs).not.toBeNull()
  expect(Math.abs(r.integratedLufs! - (-16))).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
  expect(r.truePeakDbtp).not.toBeNull()
  expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1.5)
  expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  expect(r.timing.ok).toBe(true)
  expect(r.timing.expectedFrames).toBe(frames)
  expect(r.timing.decodedFrames).toBeGreaterThanOrEqual(frames)
  expect(r.timing.deltaFrames).toBeLessThanOrEqual(r.timing.maxPaddingFrames)
  expect(r.timing.decodedSampleRate).toBe(SR)
  expect(r.timing.decodedChannels).toBe(2)
  expect(codecTemps()).toEqual(before)
})

realTest("true-peak overshoot retries with attenuation and returns only passing bytes", async () => {
  const frames = SR * 2
  const before = codecTemps()
  const result = await encodeVerified([mono(frames, 0.99)], SR, {
    format: "aac", ceilingDbtp: -2, bitrateKbps: 192,
  })
  const r = result.report
  expect(r.passed).toBe(true)
  expect(r.attempts).toBeGreaterThanOrEqual(2)
  expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(r.history[0]!.truePeakOk).toBe(false)
  expect(r.history[0]!.truePeakDbtp!).toBeGreaterThan(-2)
  expect(r.gainDb).toBeLessThan(0)
  expect(r.truePeakDbtp!).toBeLessThanOrEqual(-2)
  expect(r.truePeakHeadroomDb!).toBeGreaterThanOrEqual(0)
  expect(r.targetLufs).toBeNull()
  expect(r.lufsDelta).toBeNull()
  expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  expect(r.timing.ok).toBe(true)
  expect(r.timing.decodedChannels).toBe(1)
  expect(codecTemps()).toEqual(before)
})

realTest("conflicting requested limits throw CODEC_LIMITS_UNMET and publish nothing", async () => {
  const before = codecTemps()
  let err: { code?: string; details?: Record<string, any> } | undefined
  try {
    await encodeVerified([mono(SR * 2, 0.5, 440)], SR, {
      format: "aac", ceilingDbtp: -20, targetLufs: -6, bitrateKbps: 192,
    })
  } catch (e) {
    err = e as typeof err
  }
  expect(err?.code).toBe("CODEC_LIMITS_UNMET")
  expect(Array.isArray(err?.details?.suggestions)).toBe(true)
  const report = err?.details?.report
  expect(report.passed).toBe(false)
  expect(report.attempts).toBe(MAX_CODEC_ATTEMPTS)
  expect(report.history).toHaveLength(MAX_CODEC_ATTEMPTS)
  expect(report.checks.truePeak && report.checks.loudness).toBe(false)
  expect(report.byteLength).toBeGreaterThan(0)
  expect(err?.details?.expected?.maxTruePeakDbtp).toBe(-20)
  expect(err?.details?.expected?.targetLufs).toBe(-6)
  expect(codecTemps()).toEqual(before)
})

realTest("unmeasurable loudness with targetLufs is recoverable and cleans up", async () => {
  const before = codecTemps()
  const silence = [new Float32Array(SR), new Float32Array(SR)]
  let err: { code?: string; details?: Record<string, any> } | undefined
  try {
    await encodeVerified(silence, SR, { format: "mp3", ceilingDbtp: -1, targetLufs: -14, bitrateKbps: 128 })
  } catch (e) {
    err = e as typeof err
  }
  expect(err?.code).toBe("CODEC_LUFS_UNMEASURABLE")
  expect(err?.details?.report?.passed).toBe(false)
  expect(err?.details?.report?.integratedLufs).toBeNull()
  expect(codecTemps()).toEqual(before)
})

propTest("unsupported rates, channel counts and nonfinite samples are rejected before ffmpeg", { maxRuns: 25 }, property(
  gen.int({ min: 0, max: 1 }), gen.int({ min: 1, max: 7000 }), gen.int({ min: 3, max: 8 }), gen.int({ min: 0, max: 99_999 }),
  async (formatIdx, badRate, badChannels, sampleIdx) => {
    const format = formatIdx === 0 ? "aac" as const : "mp3" as const
    const rateErr = await rejection(encodeVerified([new Float32Array(64)], badRate, { format, ceilingDbtp: -1 }))
    expect(rateErr.code).toBe("BAD_SAMPLE_RATE")
    expect(String(rateErr.details?.expected)).toContain(format)
    const many = Array.from({ length: badChannels }, () => new Float32Array(64))
    expect((await rejection(encodeVerified(many, SR, { format, ceilingDbtp: -1 }))).code).toBe("BAD_CHANNELS")
    const bad = new Float32Array(128)
    bad[sampleIdx % bad.length] = sampleIdx % 2 === 0 ? Number.NaN : Number.POSITIVE_INFINITY
    expect((await rejection(encodeVerified([bad], SR, { format, ceilingDbtp: -1 }))).code).toBe("BAD_AUDIO_SAMPLES")
  }))

realProp("generated AAC and MP3 deliveries satisfy verified loudness, peak and timing limits", { maxRuns: 2, timeout: 60_000 }, property(
  gen.int({ min: 0, max: 1 }), gen.int({ min: 1, max: 2 }), gen.int({ min: 0, max: 2000 }),
  gen.int({ min: 10, max: 25 }), gen.int({ min: -20, max: -16 }),
  async (formatIdx, channelCount, extraFrames, ampPct, targetLufs) => {
    const format = formatIdx === 0 ? "aac" as const : "mp3" as const
    const frames = SR + 137 + extraFrames
    const amp = ampPct / 100
    const channels = Array.from({ length: channelCount }, (_, c) =>
      Float32Array.from({ length: frames }, (_, i) => amp * Math.sin((2 * Math.PI * (330 + 110 * c) * i) / SR)))
    const before = codecTemps()
    const result = await encodeVerified(channels, SR, {
      format, ceilingDbtp: -1, targetLufs, bitrateKbps: 128,
    })
    const r = result.report
    expect(result.extension).toBe(format === "aac" ? "m4a" : "mp3")
    expect(result.bytes.length).toBe(r.byteLength)
    expect(r.passed).toBe(true)
    expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(r.attempts).toBeGreaterThanOrEqual(1)
    expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
    expect(r.history.length).toBe(r.attempts)
    expect(r.integratedLufs).not.toBeNull()
    expect(Math.abs(r.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
    expect(r.truePeakDbtp).not.toBeNull()
    expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
    expect(r.timing.ok).toBe(true)
    expect(r.timing.expectedFrames).toBe(frames)
    expect(r.timing.decodedFrames).toBeGreaterThanOrEqual(frames)
    expect(r.timing.deltaFrames).toBeLessThanOrEqual(r.timing.maxPaddingFrames)
    expect(r.timing.decodedSampleRate).toBe(SR)
    expect(r.timing.decodedChannels).toBe(channelCount)
    expect(codecTemps()).toEqual(before)
  }))
