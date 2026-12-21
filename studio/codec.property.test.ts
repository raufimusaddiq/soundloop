import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  encodeVerified, LUFS_TOLERANCE, MAX_CODEC_ATTEMPTS, measureAlignment, SUPPORTED_SAMPLE_RATES,
  type EncodeVerifiedOptions,
} from "./codec.ts"

const configured = process.env.SOUNDLOOP_FFMPEG?.trim()
const external = !!configured && (configured.includes("/") || configured.includes("\\") || configured.includes(":"))
const ffmpegAvailable = configured
  ? (external ? existsSync(configured) : Bun.which(configured) !== null)
  : Bun.which("ffmpeg") !== null
const realTest = ffmpegAvailable ? exampleTest : exampleTest.skip
const realProp: typeof propTest = ffmpegAvailable ? propTest : (propTest.skip as typeof propTest)
const posixTest = process.platform === "win32" ? exampleTest.skip : exampleTest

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

function nonPeriodic(frames: number, amp = 0.2, seed = 0x5a17): Float32Array[] {
  const left = new Float32Array(frames), right = new Float32Array(frames)
  let s = seed >>> 0
  const next = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return (s / 0x1_0000_0000) * 2 - 1
  }
  for (let i = 0; i < frames; i++) {
    left[i] = amp * (0.7 * next() + 0.3 * Math.sin((2 * Math.PI * 180 * i) / SR) * (0.5 + 0.5 * Math.sin((2 * Math.PI * 3 * i) / SR)))
    right[i] = amp * (0.7 * next() + 0.3 * Math.sin((2 * Math.PI * 270 * i) / SR) * (0.5 + 0.5 * Math.sin((2 * Math.PI * 2 * i) / SR)))
  }
  return [left, right]
}

function musicalLoop(frames: number, amp = 1, divisor = 1): Float32Array[] {
  let seed = 12345
  const rnd = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed / 2 ** 32) * 2 - 1
  }
  const left = new Float32Array(frames), right = new Float32Array(frames)
  const beat = Math.round(SR / 2)
  for (let i = 0; i < frames; i++) {
    const t = (i % beat) / SR
    const kick = Math.sin(2 * Math.PI * (50 + 120 * Math.exp(-t * 30)) * t) * Math.exp(-t * 8)
    const bass = 0.4 * Math.sin((2 * Math.PI * 55 * i) / SR)
    const hat = ((i + beat / 2) % beat) < SR * 0.03 ? 0.2 * rnd() : 0
    left[i] = amp * (0.6 * kick + bass + hat) / divisor
    right[i] = amp * (0.6 * kick + 0.9 * bass - hat) / divisor
  }
  return [left, right]
}

function scaled(channels: Float32Array[], gain: number): Float32Array[] {
  return channels.map((channel) => {
    const out = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i++) out[i] = channel[i]! * gain
    return out
  })
}

function peakNormalized(channels: Float32Array[], dbfs: number): Float32Array[] {
  let peak = 0
  for (const channel of channels) for (const v of channel) peak = Math.max(peak, Math.abs(v))
  return scaled(channels, 10 ** (dbfs / 20) / peak)
}

function lagged(source: Float32Array[], lag: number, tailFrames = 0): Float32Array[] {
  return source.map((channel) => {
    const out = new Float32Array(channel.length + tailFrames)
    for (let i = 0; i < out.length; i++) {
      const j = i - lag
      out[i] = j >= 0 && j < channel.length ? channel[j]! : 0
    }
    return out
  })
}

function gainReversals(history: { gainDb: number }[]): number {
  let reversals = 0, direction = 0
  for (let i = 1; i < history.length; i++) {
    const delta = history[i]!.gainDb - history[i - 1]!.gainDb
    if (delta === 0) continue
    const next = Math.sign(delta)
    if (direction !== 0 && next !== direction) reversals++
    direction = next
  }
  return reversals
}

function expectNoFalseTiming(report: Record<string, any>): void {
  expect(report.timing.ok).toBe(true)
  expect(report.alignment.ok).toBe(true)
  if (report.alignment.status === "measured") {
    expect(report.alignment.lagFrames).toBe(0)
    expect(report.alignment.aligned).toBe(true)
    expect(report.alignment.reason).toBeNull()
  } else {
    expect(report.alignment).toMatchObject({ status: "ambiguous", ambiguous: true, lagFrames: null, confidence: null })
  }
}

exampleTest("synthetic silence, periodic and unrelated signals are ambiguous, not shifted", () => {
  const n = SR
  const silent = measureAlignment([new Float32Array(n)], [new Float32Array(n + 500)], SR)
  expect(silent).toMatchObject({
    status: "ambiguous", measurable: false, ambiguous: true, ok: true,
    lagFrames: null, lagMs: null, confidence: null, reason: "silence_or_too_quiet",
  })
  const sine = Float32Array.from({ length: n }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 440 * i) / SR))
  const delayedSine = Float32Array.from({ length: n + 500 }, (_, i) => i < n ? sine[i]! : 0)
  const periodic = measureAlignment([sine], [delayedSine], SR)
  expect(periodic).toMatchObject({
    status: "ambiguous", measurable: false, ambiguous: true, ok: true,
    lagFrames: null, lagMs: null, confidence: null, reason: "periodic_or_competing_peaks",
  })
  const unrelated = nonPeriodic(n, 0.2, 88)[0]!
  const other = nonPeriodic(n + 500, 0.2, 99)[0]!
  const uncorrelated = measureAlignment([unrelated], [other], SR)
  expect(uncorrelated.status).toBe("ambiguous")
  expect(uncorrelated.ok).toBe(true)
  expect(uncorrelated.confidence).toBeNull()
  expect(measureAlignment([unrelated.subarray(0, 32)], [unrelated.subarray(0, 32)], SR).reason).toBe("too_short")
})

exampleTest("confident ±1 and ±2 frame broadband shifts remain detected", () => {
  const frames = SR * 2 + 137
  const source = nonPeriodic(frames, 0.25, 0x1234)
  for (const lag of [-2, -1, 1, 2]) {
    const a = measureAlignment(source, lagged(source, lag, 32), SR)
    expect(a.status).toBe("measured")
    expect(a.measurable).toBe(true)
    expect(a.ambiguous).toBe(false)
    expect(a.lagFrames).toBe(lag)
    expect(a.lagMs).toBe(+((lag * 1000) / SR).toFixed(3))
    expect(a.confidence).not.toBeNull()
    expect(a.confidence!).toBeGreaterThan(0.9)
    expect(a.aligned).toBe(false)
    expect(a.ok).toBe(false)
    expect(a.reason).toBe("signal_shifted")
  }
})

exampleTest("near-tied zero on smooth material is not falsely rejected as shifted", () => {
  const frames = SR * 2 + 137
  let s = 0x5a17
  const next = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return (s / 0x1_0000_0000) * 2 - 1
  }
  const smooth = new Float32Array(frames)
  let state = 0
  for (let i = 0; i < frames; i++) {
    state = 0.9 * state + 0.1 * next()
    smooth[i] = state
  }
  const smoothed = new Float32Array(frames)
  for (let i = 0; i < frames; i++) smoothed[i] = 0.5 * (smooth[i]! + (i > 0 ? smooth[i - 1]! : 0))
  const a = measureAlignment([smooth], [smoothed], SR)
  expect(a.ok).toBe(true)
  if (a.status === "measured") {
    expect(a.lagFrames).toBe(0)
    expect(a.aligned).toBe(true)
    expect(a.reason).toBeNull()
  } else {
    expect(a).toMatchObject({ status: "ambiguous", ambiguous: true, lagFrames: null, confidence: null })
  }
})

propTest("synthetic known lags are measured with confidence and flagged when shifted", { maxRuns: 20 }, property(
  gen.int({ min: -600, max: 600 }), (lag) => {
    const n = SR + 137
    const [source] = nonPeriodic(n, 0.25, 0x1234 + Math.abs(lag))
    const decoded = new Float32Array(n + 700)
    for (let i = 0; i < decoded.length; i++) {
      const j = i - lag
      decoded[i] = j >= 0 && j < n ? source![j]! : 0
    }
    const a = measureAlignment([source!], [decoded], SR)
    expect(a.status).toBe("measured")
    expect(a.measurable).toBe(true)
    expect(a.ambiguous).toBe(false)
    expect(a.lagFrames).toBe(lag)
    expect(a.lagMs).toBe(+((lag * 1000) / SR).toFixed(3))
    expect(a.confidence).not.toBeNull()
    expect(a.confidence!).toBeGreaterThan(0.9)
    expect(a.aligned).toBe(lag === 0)
    expect(a.ok).toBe(lag === 0)
    expect(a.reason).toBe(lag === 0 ? null : "signal_shifted")
  }))

exampleTest("validates inputs and options without ffmpeg", async () => {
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

exampleTest("missing configured ffmpeg is a recoverable error and leaves no temp files", async () => {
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

realTest("overscaled +3.3 dBFS source converges to the requested ceiling for AAC and MP3", async () => {
  const amp = 10 ** (3.3 / 20)
  const frames = SR * 2 + 137
  for (const format of ["aac", "mp3"] as const) {
    const channels = stereo(frames, amp)
    const before = codecTemps()
    const result = await encodeVerified(channels, SR, { format, ceilingDbtp: -1, bitrateKbps: 192 })
    const r = result.report
    expect(r.passed).toBe(true)
    expect(r.attempts).toBeGreaterThanOrEqual(1)
    expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
    expect(r.history[0]!.gainDb).toBeLessThan(-3)
    expect(r.gainDb).toBeLessThan(-3)
    expect(r.truePeakDbtp).not.toBeNull()
    expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
    expect(r.truePeakHeadroomDb!).toBeGreaterThanOrEqual(0)
    expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(codecTemps()).toEqual(before)
  }
})

realTest("overscaled source respects requested LUFS without violating ceiling", async () => {
  const amp = 10 ** (3.3 / 20)
  const frames = SR * 2 + 137
  for (const format of ["aac", "mp3"] as const) {
    const before = codecTemps()
    const result = await encodeVerified([mono(frames, amp, 440)], SR, {
      format, ceilingDbtp: -1, targetLufs: -12, bitrateKbps: 192,
    })
    const r = result.report
    expect(r.passed).toBe(true)
    expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
    expect(r.integratedLufs).not.toBeNull()
    expect(Math.abs(r.integratedLufs! - (-12))).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
    expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(codecTemps()).toEqual(before)
  }
})

realTest("real AAC and MP3 decodes measure zero alignment lag on non-periodic audio", async () => {
  const frames = SR * 2 + 137
  for (const format of ["aac", "mp3"] as const) {
    const before = codecTemps()
    const result = await encodeVerified(nonPeriodic(frames), SR, { format, ceilingDbtp: -1, bitrateKbps: 192 })
    const a = result.report.alignment
    expect(a.status).toBe("measured")
    expect(a.measurable).toBe(true)
    expect(a.ambiguous).toBe(false)
    expect(a.lagFrames).toBe(0)
    expect(a.lagMs).toBe(0)
    expect(a.confidence).not.toBeNull()
    expect(a.confidence!).toBeGreaterThan(0.5)
    expect(a.ok).toBe(true)
    expect(result.report.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(codecTemps()).toEqual(before)
  }
})

realTest("musical 120 bpm loop near full scale delivers with zero lag or honest ambiguity", async () => {
  const frames = SR * 3 + 211
  for (const peakDb of [-0.5, -0.3, -0.1]) {
    const before = codecTemps()
    const channels = peakNormalized(musicalLoop(frames, 1, 1), peakDb)
    const result = await encodeVerified(channels, SR, { format: "aac", ceilingDbtp: -1, bitrateKbps: 192 })
    const r = result.report
    expect(r.passed).toBe(true)
    expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(r.truePeakDbtp).not.toBeNull()
    expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
    expect(r.attempts).toBeGreaterThanOrEqual(1)
    expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
    expect(r.history).toHaveLength(r.attempts)
    expectNoFalseTiming(r)
    expect(codecTemps()).toEqual(before)
  }
})

realTest("untenable -8 LUFS loudness fails CODEC_LIMITS_UNMET without false timing error or gain oscillation", async () => {
  const frames = SR * 3 + 211
  const amp = 10 ** (3.3 / 20)
  for (const format of ["aac", "mp3"] as const) {
    const before = codecTemps()
    let err: { code?: string; details?: Record<string, any> } | undefined
    try {
      await encodeVerified(musicalLoop(frames, amp, 1.2), SR, {
        format, ceilingDbtp: -1, targetLufs: -8, bitrateKbps: 128,
      })
    } catch (e) {
      err = e as typeof err
    }
    expect(err?.code).toBe("CODEC_LIMITS_UNMET")
    expect(Array.isArray(err?.details?.suggestions)).toBe(true)
    const report = err?.details?.report
    expect(report.passed).toBe(false)
    expect(report.attempts).toBeGreaterThanOrEqual(1)
    expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
    expect(report.history).toHaveLength(report.attempts)
    expect(report.history.map((h: any) => h.attempt)).toEqual(report.history.map((_: any, i: number) => i + 1))
    for (const h of report.history) {
      expect(h.attempt).toBeGreaterThanOrEqual(1)
      expect(Number.isFinite(h.gainDb)).toBe(true)
      expect(h.gainDb).toBeGreaterThanOrEqual(-120)
      expect(h.gainDb).toBeLessThanOrEqual(60)
      expect(h.timingOk).toBe(true)
      expect(h.alignmentOk).toBe(true)
    }
    expect(gainReversals(report.history)).toBeLessThanOrEqual(1)
    expect(report.checks.truePeak && report.checks.loudness).toBe(false)
    expectNoFalseTiming(report)
    expect(codecTemps()).toEqual(before)
  }
})

const ffmpegAvailablePosix = ffmpegAvailable && process.platform !== "win32"
const realShiftTest = ffmpegAvailablePosix ? exampleTest : exampleTest.skip

realShiftTest("reliably shifted decoded audio fails timing without publishing for AAC and MP3", async () => {
  const configuredBin = process.env.SOUNDLOOP_FFMPEG?.trim()
  const realFfmpeg = configuredBin
    ? (configuredBin.includes("/") || configuredBin.includes("\\") || configuredBin.includes(":") ? configuredBin : Bun.which(configuredBin))
    : Bun.which("ffmpeg")
  expect(realFfmpeg).not.toBeNull()
  const dir = mkdtempSync(join(tmpdir(), "soundloop-shift-wrapper-"))
  const wrapper = join(dir, "shift-ffmpeg")
  const shifter = join(dir, "shift.ts")
  const shiftLag = 137
  const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`
  const wavModule = join(process.cwd(), "studio", "wav.ts")
  writeFileSync(shifter, [
    `import { readFileSync, writeFileSync } from "node:fs"`,
    `import { decodeWav, encodeWav } from ${JSON.stringify(wavModule)}`,
    `const path = process.argv[2]!`,
    `const lag = Number(process.argv[3])`,
    `const wav = decodeWav(new Uint8Array(readFileSync(path)))`,
    `const out = wav.channels.map((ch) => { const shifted = new Float32Array(ch.length + lag); shifted.set(ch, lag); return shifted })`,
    `writeFileSync(path, encodeWav(out, wav.info!.sampleRate, "float32"))`,
    "",
  ].join("\n"))
  writeFileSync(wrapper, [
    "#!/bin/sh",
    "last=''",
    'for arg in "$@"; do last="$arg"; done',
    'case "$last" in',
    "  *decoded.wav)",
    `    ${quote(realFfmpeg!)} "$@" || exit $?`,
    `    exec ${quote(process.execPath)} ${quote(shifter)} "$last" ${shiftLag}`,
    "    ;;",
    "  *)",
    `    exec ${quote(realFfmpeg!)} "$@"`,
    "    ;;",
    "esac",
    "",
  ].join("\n"))
  chmodSync(wrapper, 0o755)
  const previousFfmpeg = process.env.SOUNDLOOP_FFMPEG
  try {
    for (const format of ["aac", "mp3"] as const) {
      process.env.SOUNDLOOP_FFMPEG = wrapper
      const before = codecTemps()
      const err = await rejection(encodeVerified([nonPeriodic(SR * 2 + 137)[0]!], SR, {
        format, ceilingDbtp: -1, bitrateKbps: 128,
      }))
      expect(err.code).toBe("CODEC_TIMING_MISMATCH")
      expect(err.details?.actual?.lagFrames).toBe(shiftLag)
      expect(err.details?.actual?.confidence).toBeGreaterThan(0.5)
      const report = err.details?.report
      expect(report.passed).toBe(false)
      expect(report.checks.timing).toBe(false)
      expect(report.alignment).toMatchObject({
        status: "measured", lagFrames: shiftLag, ok: false, reason: "signal_shifted",
      })
      expect(codecTemps()).toEqual(before)
    }
  } finally {
    if (previousFfmpeg === undefined) delete process.env.SOUNDLOOP_FFMPEG
    else process.env.SOUNDLOOP_FFMPEG = previousFfmpeg
    rmSync(dir, { recursive: true, force: true })
  }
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
  expect(report.attempts).toBeGreaterThanOrEqual(1)
  expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(report.history).toHaveLength(report.attempts)
  expect(report.history.map((h: any) => h.attempt)).toEqual(report.history.map((_: any, i: number) => i + 1))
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

realTest("feasible positive gain retry succeeds when the ceiling leaves headroom", async () => {
  const source = [mono(SR * 2, 10 ** (-0.5 / 20), 440)]
  const ceilingDbtp = 0
  const before = codecTemps()
  const probe = await encodeVerified(source, SR, { format: "mp3", ceilingDbtp })
  const baseLufs = probe.report.integratedLufs
  const basePeak = probe.report.truePeakDbtp
  expect(baseLufs).not.toBeNull()
  expect(basePeak).not.toBeNull()
  expect(basePeak! + 0.1).toBeLessThanOrEqual(ceilingDbtp)
  // Derive a portable target just outside tolerance so a small positive gain is required.
  const targetLufs = +(baseLufs! + LUFS_TOLERANCE + 0.1).toFixed(3)
  expect(targetLufs).toBeGreaterThan(baseLufs! + LUFS_TOLERANCE)
  expect(targetLufs).toBeLessThanOrEqual(0)
  const result = await encodeVerified(source, SR, { format: "mp3", ceilingDbtp, targetLufs })
  const r = result.report
  expect(r.passed).toBe(true)
  expect(r.gainDb).toBeGreaterThan(0)
  expect(r.attempts).toBeGreaterThanOrEqual(2)
  expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(r.history).toHaveLength(r.attempts)
  expect(r.history.map((h) => h.attempt)).toEqual(r.history.map((_, i) => i + 1))
  expect(r.history[0]!.gainDb).toBe(0)
  expect(r.history[0]!.loudnessOk).toBe(false)
  expect(r.history.some((h) => h.gainDb > 0 && h.integratedLufs !== null && h.loudnessOk)).toBe(true)
  for (const h of r.history) {
    expect(Number.isFinite(h.gainDb)).toBe(true)
    expect(h.gainDb).toBeGreaterThanOrEqual(-120)
    expect(h.gainDb).toBeLessThanOrEqual(60)
  }
  const last = r.history[r.history.length - 1]!
  expect(last.gainDb).toBe(r.gainDb)
  expect(last.integratedLufs).toBe(r.integratedLufs)
  expect(last.truePeakDbtp).toBe(r.truePeakDbtp)
  expect(r.integratedLufs).not.toBeNull()
  expect(Math.abs(r.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
  expect(r.truePeakDbtp).not.toBeNull()
  expect(r.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp)
  expect(r.truePeakHeadroomDb!).toBeGreaterThanOrEqual(0)
  expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  expect(codecTemps()).toEqual(before)
})

for (const [peak, ceilingDbtp, targetLufs, feasibleGain] of [
  [-0.5, -0.612, -3.857, 0.12],
  [-0.4, -1, -4.245, -0.388],
]) {
  realTest(`MP3 uses narrow headroom at ${ceilingDbtp} dBTP without reserving a second margin`, async () => {
    const options = opts({ format: "mp3", ceilingDbtp, targetLufs })
    const signal = (gain: number) => [mono(2 * SR, 10 ** ((peak + gain) / 20), 440)]
    const witness = await encodeVerified(signal(feasibleGain), SR, options)
    expect(witness.report.passed).toBe(true)
    const { report } = await encodeVerified(signal(0), SR, options)
    expect(report.attempts).toBeGreaterThan(1)
    expect(report.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp)
    expect(Math.abs(report.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE)
    expect(report.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  })
}

realTest("a distinct sub-0.01 dB gain is not mistaken for a repeated attempt", async () => {
  const source = [mono(SR * 2, 0.5, 440)]
  const { report: base } = await encodeVerified(source, SR, opts({ format: "mp3" }))
  const ceilingDbtp = base.truePeakDbtp! + 0.009
  const targetLufs = base.integratedLufs! + LUFS_TOLERANCE + 0.003
  const { report } = await encodeVerified(source, SR, opts({ format: "mp3", ceilingDbtp, targetLufs }))
  expect(report.gainDb).toBeGreaterThan(0)
  expect(report.gainDb).toBeLessThan(0.01)
  expect(report.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp)
  expect(Math.abs(report.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE)
})

realTest("AAC padding cannot complete the first 400 ms loudness block", async () => {
  const options = opts({ format: "aac", targetLufs: -14 })
  const err = await rejection(encodeVerified([mono(18720, 0.25, 440)], SR, options))
  expect(err.code).toBe("CODEC_LUFS_UNMEASURABLE")
  expect(err.details?.report).toMatchObject({ integratedLufs: null, attempts: 1, passed: false })
  const full = await encodeVerified([mono(19200, 0.25, 440)], SR, options)
  expect(full.report.integratedLufs).not.toBeNull()
})

function broadbandNoise(peakDb: number, seed = 12345): Float32Array {
  return Float32Array.from({ length: 2 * SR }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed / 2 ** 31 - 1) * 10 ** (peakDb / 20)
  })
}

// The first fixture overshoots at the predicted target gain; the second
// overshoots at a smaller gain but passes at the target itself. The third
// starts both over peak and too quiet on the reference FFmpeg builds.
for (const [seed, peak, ceilingDbtp, targetLufs] of [
  [12345, -12, -7.32, -14.085],
  [999, -8, -3.074, -10.077],
  [877, -16, -11.444, -18.045],
  [54321, -16, -11.044, -18.076],
  [54321, -16, -10.948, -18.076],
  [999, -12, -8.075, -15.238],
  [1234, -16, -11.906, -19.231],
]) {
  realTest(`MP3 handles nonlinear peaks (seed ${seed}, ceiling ${ceilingDbtp} dBTP)`, async () => {
    const x = broadbandNoise(peak, seed)
    const { report } = await encodeVerified([x], SR, opts({ format: "mp3", ceilingDbtp, targetLufs }))
    expect(report.history[0].loudnessOk).toBe(false)
    expect(new Set(report.history.map(h => h.gainDb)).size).toBe(report.attempts)
    expect(report.checks).toEqual({ truePeak: true, loudness: true, timing: true })
    expect(report.integratedLufs).not.toBeNull()
    expect(report.truePeakDbtp).not.toBeNull()
    expect(report.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp)
    expect(Math.abs(report.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE)
    expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  })
}

realTest("AAC can recover loudness after an initial peak cut and a nonlinear rebound", async () => {
  const ceilingDbtp = -7.434, targetLufs = -14.439
  const { report } = await encodeVerified([broadbandNoise(-12, 1234)], SR, opts({ ceilingDbtp, targetLufs }))
  expect(report.truePeakDbtp).not.toBeNull()
  expect(report.integratedLufs).not.toBeNull()
  expect(report.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp)
  expect(Math.abs(report.integratedLufs! - targetLufs)).toBeLessThanOrEqual(LUFS_TOLERANCE)
  expect(report.history).toHaveLength(report.attempts)
  expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
})

realTest("quiet broadband MP3 uses decoded codec loss to clear the absolute loudness gate", async () => {
  const x = broadbandNoise(-70)
  const { report } = await encodeVerified([x], SR, opts({ format: "mp3", targetLufs: -70 }))
  expect(report.history[0].integratedLufs).toBeNull()
  expect(report.integratedLufs).not.toBeNull()
  expect(Math.abs(report.integratedLufs! + 70)).toBeLessThanOrEqual(LUFS_TOLERANCE)
  expect(report.truePeakDbtp!).toBeLessThanOrEqual(-1)
  expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
})

realTest("below-gate quiet audio retries bounded gain and reaches a feasible MP3 target", async () => {
  const source = [mono(SR * 2, 10 ** (-70 / 20), 440)]
  const before = codecTemps()
  const result = await encodeVerified(source, SR, { format: "mp3", ceilingDbtp: -1, targetLufs: -30 })
  const r = result.report
  expect(result.extension).toBe("mp3")
  expect(r.passed).toBe(true)
  expect(r.targetLufs).toBe(-30)
  expect(r.integratedLufs).not.toBeNull()
  expect(Math.abs(r.integratedLufs! - (-30))).toBeLessThanOrEqual(LUFS_TOLERANCE + 1e-6)
  expect(r.truePeakDbtp).not.toBeNull()
  expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
  expect(r.truePeakHeadroomDb!).toBeGreaterThanOrEqual(0)
  expect(r.gainDb).toBeGreaterThan(0)
  expect(r.attempts).toBeGreaterThanOrEqual(2)
  expect(r.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(r.history).toHaveLength(r.attempts)
  expect(r.history.map((h) => h.attempt)).toEqual(r.history.map((_, i) => i + 1))
  expect(r.history[0]!.gainDb).toBe(0)
  expect(r.history[0]!.integratedLufs).toBeNull()
  expect(r.history.some((h) => h.integratedLufs !== null)).toBe(true)
  for (const h of r.history) {
    expect(Number.isFinite(h.gainDb)).toBe(true)
    expect(h.gainDb).toBeGreaterThanOrEqual(-120)
    expect(h.gainDb).toBeLessThanOrEqual(60)
  }
  const last = r.history[r.history.length - 1]!
  expect(last.gainDb).toBe(r.gainDb)
  expect(last.integratedLufs).toBe(r.integratedLufs)
  expect(last.truePeakDbtp).toBe(r.truePeakDbtp)
  expect(r.checks).toEqual({ truePeak: true, loudness: true, timing: true })
  expect(r.timing.ok).toBe(true)
  expect(codecTemps()).toEqual(before)
})

realTest("too-short audio stays CODEC_LUFS_UNMEASURABLE instead of gain-retrying", async () => {
  const before = codecTemps()
  const tooShort = [mono(Math.round(SR * 0.2), 0.25, 440)]
  let err: { code?: string; details?: Record<string, any> } | undefined
  try {
    await encodeVerified(tooShort, SR, { format: "mp3", ceilingDbtp: -1, targetLufs: -14 })
  } catch (e) {
    err = e as typeof err
  }
  expect(err?.code).toBe("CODEC_LUFS_UNMEASURABLE")
  const report = err?.details?.report
  expect(report.passed).toBe(false)
  expect(report.integratedLufs).toBeNull()
  expect(report.attempts).toBeGreaterThanOrEqual(1)
  expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(report.history).toHaveLength(report.attempts)
  expect(codecTemps()).toEqual(before)
})

realTest("below-gate audio with an impossible target reports CODEC_LIMITS_UNMET after bounded retries", async () => {
  const before = codecTemps()
  const source = [mono(SR * 2, 10 ** (-70 / 20), 440)]
  let err: { code?: string; details?: Record<string, any> } | undefined
  try {
    await encodeVerified(source, SR, { format: "mp3", ceilingDbtp: -1, targetLufs: -1 })
  } catch (e) {
    err = e as typeof err
  }
  expect(err?.code).toBe("CODEC_LIMITS_UNMET")
  const report = err?.details?.report
  expect(report.passed).toBe(false)
  expect(report.attempts).toBeGreaterThanOrEqual(1)
  expect(report.attempts).toBeLessThanOrEqual(MAX_CODEC_ATTEMPTS)
  expect(report.history).toHaveLength(report.attempts)
  expect(report.checks.loudness).toBe(false)
  expect(report.integratedLufs).not.toBeNull()
  expect(report.truePeakDbtp).not.toBeNull()
  expect(report.truePeakDbtp!).toBeLessThanOrEqual(-1)
  expect(report.history.some((h: any) => h.integratedLufs !== null)).toBe(true)
  const last = report.history[report.history.length - 1]
  expect(last.gainDb).toBe(report.gainDb)
  expect(last.integratedLufs).toBe(report.integratedLufs)
  expect(last.truePeakDbtp).toBe(report.truePeakDbtp)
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

realTest("ordinary MP3 loudness correction centers feasible positive and negative gains", async () => {
  for (const db of [-35, -8]) {
    const result = await encodeVerified([mono(SR * 2, 10 ** (db / 20), 440)], SR, {
      format: "mp3", ceilingDbtp: -1, targetLufs: -16, bitrateKbps: 192,
    })
    const r = result.report
    const first = r.history[0]!
    expect(r.passed).toBe(true)
    expect(r.attempts).toBe(2)
    expect(r.truePeakDbtp!).toBeLessThanOrEqual(-1)
    expect(r.integratedLufs).not.toBeNull()
    expect(Math.abs(r.integratedLufs! - (-16))).toBeLessThanOrEqual(0.05)
    expect(r.gainDb).toBeCloseTo(-16 - first.integratedLufs!, 2)
  }
})
