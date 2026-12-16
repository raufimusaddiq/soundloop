// Post-codec delivery verification: encode the requested lossy deliverable,
// decode those exact bytes back to PCM, measure integrated loudness, true peak
// and timing/padding on the decoded audio, and retry with gain correction when
// a requested limit is missed. Unmet limits throw a recoverable error and never
// return bytes. ffmpeg comes only from SOUNDLOOP_FFMPEG or PATH; callers cannot
// supply a binary, paths or extra arguments.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { recoverable } from "./errors.ts"
import { lufsOf, truePeakAmplitude } from "./perception.ts"
import { decodeWav, encodeWav } from "./wav.ts"

export type CodecFormat = "aac" | "mp3"

export interface EncodeVerifiedOptions {
  format: CodecFormat
  /** Maximum decoded true peak in dBTP. */
  ceilingDbtp: number
  /** Requested decoded integrated loudness in LUFS (±LUFS_TOLERANCE). */
  targetLufs?: number
  bitrateKbps?: number
}

export interface CodecAttempt {
  attempt: number
  gainDb: number
  decodedFrames: number
  integratedLufs: number | null
  truePeakDbtp: number | null
  timingOk: boolean
  alignmentOk: boolean
  loudnessOk: boolean
  truePeakOk: boolean
}

export interface CodecTiming {
  expectedFrames: number
  decodedFrames: number
  /** decoded - expected; positive is codec padding, negative is truncation. */
  deltaFrames: number
  paddingFrames: number
  deltaMs: number
  maxPaddingFrames: number
  expectedSampleRate: number
  decodedSampleRate: number
  expectedChannels: number
  decodedChannels: number
  sampleRateOk: boolean
  channelsOk: boolean
  ok: boolean
}

export interface CodecAlignment {
  status: "measured" | "ambiguous"
  measurable: boolean
  ambiguous: boolean
  aligned: boolean | null
  /** True when no reliable shift was measured; ambiguous material is not a failure. */
  ok: boolean
  /** Measured decoded-vs-source delay in samples; positive means decoded is delayed. */
  lagFrames: number | null
  lagMs: number | null
  /** Normalized correlation peak (0..1) at lagFrames; null when ambiguous. */
  confidence: number | null
  zeroLagCorrelation: number | null
  runnerUpCorrelation: number | null
  maxLagFrames: number
  windowFrames: number
  windowsAnalyzed: number
  reason: string | null
  method: string
}

export interface CodecReport {
  format: CodecFormat
  extension: "m4a" | "mp3"
  bitrateKbps: number
  sampleRate: number
  channels: number
  byteLength: number
  passed: boolean
  attempts: number
  gainDb: number
  integratedLufs: number | null
  targetLufs: number | null
  lufsDelta: number | null
  lufsToleranceLu: number
  truePeakDbtp: number | null
  ceilingDbtp: number
  truePeakHeadroomDb: number | null
  timing: CodecTiming
  alignment: CodecAlignment
  checks: { truePeak: boolean; loudness: boolean; timing: boolean }
  history: CodecAttempt[]
}

export interface VerifiedDelivery {
  bytes: Uint8Array
  extension: "m4a" | "mp3"
  report: CodecReport
}

export const LUFS_TOLERANCE = 0.5
const PRIMARY_ATTEMPTS = 4
const MAX_ALTERNATES = 2
export const MAX_CODEC_ATTEMPTS = PRIMARY_ATTEMPTS + MAX_ALTERNATES
export const FFMPEG_TIMEOUT_MS = 15_000
export const AAC_SAMPLE_RATES: readonly number[] = [
  7350, 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000,
]
export const MP3_SAMPLE_RATES: readonly number[] = [
  8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000,
]
export const SUPPORTED_SAMPLE_RATES: Record<CodecFormat, readonly number[]> = {
  aac: AAC_SAMPLE_RATES,
  mp3: MP3_SAMPLE_RATES,
}
const DEFAULT_BITRATE_KBPS = 192
const PEAK_RETRY_MARGIN_DB = 0.1
const MAX_PEAK_RETRY_MARGIN_DB = 1
const PEAK_RETRY_MARGIN_GROWTH = 4
const LOUDNESS_ABSOLUTE_GATE_LUFS = -70
const MIN_GAIN_DB = -120
const MAX_GAIN_DB = 60
const MAX_PADDING_FRAMES: Record<CodecFormat, number> = { aac: 2048, mp3: 2304 }
const MAX_STDERR_CHARS = 8192
const MAX_REPORTED_STDERR_CHARS = 500
export const MAX_ALIGNMENT_LAG_FRAMES = 4096
export const ALIGNMENT_WINDOW_FRAMES = 4096
export const ALIGNMENT_MAX_WINDOWS = 4
export const ALIGNMENT_MIN_CORRELATION = 0.5
/** Minimum advantage over zero lag required to report a non-zero lag. */
export const ALIGNMENT_MIN_ZERO_MARGIN = 0.001
const ALIGNMENT_AMBIGUITY_TOLERANCE = 0.03
const ALIGNMENT_MIN_RMS = 1e-4
const ALIGNMENT_METHOD =
  "FFT normalized cross-correlation of up to 4 active source windows against decoded PCM over ±lag; ambiguous on silence, weak correlation, competing periodic peaks or near-zero correlation margins"

const round3 = (x: number): number => +x.toFixed(3)
const round4 = (x: number): number => +x.toFixed(4)
const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x)

function nextPowerOfTwo(n: number): number {
  let p = 1
  while (p < n) p <<= 1
  return p
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len
    const wRe = Math.cos(angle), wIm = Math.sin(angle)
    const half = len >> 1
    for (let i = 0; i < n; i += len) {
      let curRe = 1, curIm = 0
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half
        const vRe = re[b]! * curRe - im[b]! * curIm
        const vIm = re[b]! * curIm + im[b]! * curRe
        re[b] = re[a]! - vRe; im[b] = im[a]! - vIm
        re[a] = re[a]! + vRe; im[a] = im[a]! + vIm
        const nextRe = curRe * wRe - curIm * wIm
        curIm = curRe * wIm + curIm * wRe
        curRe = nextRe
      }
    }
  }
}

function ifft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 0; i < n; i++) im[i] = -im[i]!
  fft(re, im)
  for (let i = 0; i < n; i++) { re[i] = re[i]! / n; im[i] = -im[i]! / n }
}

function ambiguousAlignment(args: {
  reason: string
  maxLagFrames: number
  windowFrames?: number
  windowsAnalyzed?: number
  zeroLagCorrelation?: number | null
}): CodecAlignment {
  return {
    status: "ambiguous",
    measurable: false,
    ambiguous: true,
    aligned: null,
    ok: true,
    lagFrames: null,
    lagMs: null,
    confidence: null,
    zeroLagCorrelation: args.zeroLagCorrelation === undefined || args.zeroLagCorrelation === null
      ? null : round4(args.zeroLagCorrelation),
    runnerUpCorrelation: null,
    maxLagFrames: args.maxLagFrames,
    windowFrames: args.windowFrames ?? 0,
    windowsAnalyzed: args.windowsAnalyzed ?? 0,
    reason: args.reason,
    method: ALIGNMENT_METHOD,
  }
}

/**
 * Measure decoded signal lag against the original source. Bounded to
 * ±MAX_ALIGNMENT_LAG_FRAMES, 4 active windows and FFT-sized working memory.
 * Pure sine/silence and competing periodic peaks are reported ambiguous, not
 * aligned. A reliably measured non-zero lag fails (ok:false).
 */
export function measureAlignment(
  source: Float32Array[],
  decoded: Float32Array[],
  sampleRate: number,
): CodecAlignment {
  const channelCount = Math.min(source.length, decoded.length)
  const noLag = { maxLagFrames: 0, windowFrames: 0, windowsAnalyzed: 0 }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || channelCount < 1)
    return ambiguousAlignment({ ...noLag, reason: "invalid_input" })
  let n = Infinity
  for (let c = 0; c < channelCount; c++) {
    const s = source[c], d = decoded[c]
    if (!(s instanceof Float32Array) || !(d instanceof Float32Array))
      return ambiguousAlignment({ ...noLag, reason: "invalid_input" })
    if (s.length < n) n = s.length
    if (d.length < n) n = d.length
  }
  if (!Number.isFinite(n) || n < 64)
    return ambiguousAlignment({ ...noLag, reason: "too_short" })
  const maxLagFrames = Math.min(MAX_ALIGNMENT_LAG_FRAMES, Math.floor((n - 64) / 2))
  const windowFrames = Math.min(ALIGNMENT_WINDOW_FRAMES, n - 2 * maxLagFrames)
  if (maxLagFrames < 1 || windowFrames < 16)
    return ambiguousAlignment({ ...noLag, reason: "too_short", maxLagFrames })
  const minStart = maxLagFrames
  const maxStart = n - maxLagFrames - windowFrames
  const minEnergy = ALIGNMENT_MIN_RMS * ALIGNMENT_MIN_RMS * windowFrames * channelCount

  const candidates: { start: number; energy: number }[] = []
  for (let start = minStart; start <= maxStart; start += windowFrames) {
    let energy = 0
    for (let c = 0; c < channelCount; c++) {
      const ch = source[c]!
      for (let i = start; i < start + windowFrames; i++) energy += ch[i]! * ch[i]!
    }
    candidates.push({ start, energy })
  }
  if (!candidates.length)
    return ambiguousAlignment({ ...noLag, reason: "too_short", maxLagFrames, windowFrames })
  candidates.sort((a, b) => b.energy - a.energy || a.start - b.start)
  let selected = candidates.slice(0, ALIGNMENT_MAX_WINDOWS)
  if (selected.every((w) => w.energy <= minEnergy))
    return ambiguousAlignment({
      ...noLag, reason: "silence_or_too_quiet", maxLagFrames, windowFrames,
      windowsAnalyzed: selected.length, zeroLagCorrelation: null,
    })
  selected = selected.filter((w) => w.energy > minEnergy).sort((a, b) => a.start - b.start)

  const lagCount = 2 * maxLagFrames + 1
  const m = windowFrames + 2 * maxLagFrames
  const fftSize = nextPowerOfTwo(windowFrames + m - 1)
  const sumXY = new Float64Array(lagCount)
  const sumYY = new Float64Array(lagCount)
  let totalXX = 0

  for (const win of selected) {
    const accRe = new Float64Array(fftSize)
    const accIm = new Float64Array(fftSize)
    let windowXX = 0
    for (let c = 0; c < channelCount; c++) {
      const xRe = new Float64Array(fftSize)
      const xIm = new Float64Array(fftSize)
      const zRe = new Float64Array(fftSize)
      const zIm = new Float64Array(fftSize)
      const src = source[c]!
      for (let i = 0; i < windowFrames; i++) {
        const v = src[win.start + i]!
        xRe[i] = v
        windowXX += v * v
      }
      const dec = decoded[c]!
      const zStart = win.start - maxLagFrames
      const prefix = new Float64Array(m + 1)
      for (let j = 0; j < m; j++) {
        const v = dec[zStart + j]!
        zRe[j] = v
        prefix[j + 1] = prefix[j]! + v * v
      }
      for (let li = 0; li < lagCount; li++) {
        const from = li
        sumYY[li] = sumYY[li]! + (prefix[from + windowFrames]! - prefix[from]!)
      }
      fft(xRe, xIm)
      fft(zRe, zIm)
      for (let k = 0; k < fftSize; k++) {
        const xr = xRe[k]!, xi = xIm[k]!, zr = zRe[k]!, zi = zIm[k]!
        accRe[k] = accRe[k]! + (xr * zr + xi * zi)
        accIm[k] = accIm[k]! + (xr * zi - xi * zr)
      }
    }
    totalXX += windowXX
    ifft(accRe, accIm)
    for (let li = 0; li < lagCount; li++) sumXY[li] = sumXY[li]! + accRe[li]!
  }

  const corr = new Float64Array(lagCount)
  for (let li = 0; li < lagCount; li++) {
    const denom = Math.sqrt(totalXX * sumYY[li]!)
    const c = denom > 1e-12 ? sumXY[li]! / denom : 0
    corr[li] = Number.isFinite(c) ? Math.max(-1, Math.min(1, c)) : 0
  }
  let bestIndex = 0
  for (let li = 1; li < lagCount; li++) {
    const c = corr[li]!, best = corr[bestIndex]!
    if (c > best + 1e-12) bestIndex = li
    else if (Math.abs(c - best) <= 1e-12) {
      const lag = li - maxLagFrames, bestLag = bestIndex - maxLagFrames
      if (Math.abs(lag) < Math.abs(bestLag)) bestIndex = li
    }
  }
  const bestCorr = corr[bestIndex]!
  const zeroLag = corr[maxLagFrames]!
  const bestLag = bestIndex - maxLagFrames
  let runnerUp = -Infinity
  for (let li = 0; li < lagCount; li++) {
    const lag = li - maxLagFrames
    if (Math.abs(lag - bestLag) < 2) continue
    const c = corr[li]!
    const prev = li > 0 ? corr[li - 1]! : -Infinity
    const next = li + 1 < lagCount ? corr[li + 1]! : -Infinity
    if (c >= prev && c >= next) runnerUp = Math.max(runnerUp, c)
  }
  const base = { maxLagFrames, windowFrames, windowsAnalyzed: selected.length }
  if (bestCorr < ALIGNMENT_MIN_CORRELATION)
    return ambiguousAlignment({
      ...base, reason: "low_correlation", zeroLagCorrelation: zeroLag,
    })
  if (runnerUp >= bestCorr - ALIGNMENT_AMBIGUITY_TOLERANCE)
    return ambiguousAlignment({
      ...base, reason: "periodic_or_competing_peaks", zeroLagCorrelation: zeroLag,
    })
  if (bestLag !== 0 && bestCorr - zeroLag < ALIGNMENT_MIN_ZERO_MARGIN)
    return ambiguousAlignment({
      ...base, reason: "near_zero_tie", zeroLagCorrelation: zeroLag,
    })
  return {
    status: "measured",
    measurable: true,
    ambiguous: false,
    aligned: bestLag === 0,
    ok: bestLag === 0,
    lagFrames: bestLag,
    lagMs: round3((bestLag / sampleRate) * 1000),
    confidence: round4(bestCorr),
    zeroLagCorrelation: round4(zeroLag),
    runnerUpCorrelation: Number.isFinite(runnerUp) ? round4(runnerUp) : null,
    ...base,
    reason: bestLag === 0 ? null : "signal_shifted",
    method: ALIGNMENT_METHOD,
  }
}

function ffmpegTimeoutMs(): number {
  const raw = process.env.SOUNDLOOP_FFMPEG_TIMEOUT_MS
  if (raw === undefined || raw === "") return FFMPEG_TIMEOUT_MS
  const n = Number(raw)
  return Number.isInteger(n) && n >= 50 && n <= 300_000 ? n : FFMPEG_TIMEOUT_MS
}

function badOptions(message: string, details: Record<string, unknown> = {}): never {
  throw recoverable("BAD_CODEC_OPTIONS", message, {
    expected: "format 'aac'|'mp3', finite ceilingDbtp, optional finite targetLufs/bitrateKbps",
    ...details,
  })
}

function validate(channels: Float32Array[], sampleRate: number, options: EncodeVerifiedOptions) {
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 2)
    throw recoverable("BAD_CHANNELS", "encodeVerified supports mono or stereo (1 or 2 channels)", {
      expected: "1 or 2 Float32Array channels", actual: Array.isArray(channels) ? channels.length : typeof channels,
    })
  const frames = channels[0] instanceof Float32Array ? channels[0].length : -1
  if (frames <= 0)
    throw recoverable("BAD_CHANNELS", "Channels must be non-empty Float32Array instances", { actual: frames })
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c]
    if (!(ch instanceof Float32Array))
      throw recoverable("BAD_CHANNELS", `Channel ${c} is not a Float32Array`, { entity: { kind: "channel", id: c } })
    if (ch.length !== frames)
      throw recoverable("BAD_CHANNELS", "Channel length mismatch", {
        entity: { kind: "channel", id: c }, expected: frames, actual: ch.length,
      })
    for (let i = 0; i < ch.length; i++)
      if (!Number.isFinite(ch[i]!))
        throw recoverable("BAD_AUDIO_SAMPLES", `Non-finite sample in channel ${c} at frame ${i}`, {
          entity: { kind: "sample", channel: c, frame: i }, actual: String(ch[i]),
        })
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffff_ffff)
    throw recoverable("BAD_SAMPLE_RATE", "sampleRate must be a positive integer", {
      expected: "positive integer sample rate", actual: sampleRate,
    })
  if (typeof options !== "object" || options === null || Array.isArray(options))
    badOptions("options must be an object")
  const { format, ceilingDbtp, targetLufs, bitrateKbps } = options
  if (format !== "aac" && format !== "mp3")
    badOptions("format must be 'aac' or 'mp3'", { expected: "'aac' or 'mp3'", actual: String(format) })
  const supportedRates = SUPPORTED_SAMPLE_RATES[format]
  if (!supportedRates.includes(sampleRate))
    throw recoverable("BAD_SAMPLE_RATE", `${format} does not support sampleRate ${sampleRate}`, {
      expected: `${format} sample rates: ${supportedRates.join(", ")} Hz`,
      actual: sampleRate,
      suggestions: [`Use a codec-supported ${format} sample rate, such as 44100 or 48000 Hz.`],
    })
  if (!isNumber(ceilingDbtp) || ceilingDbtp < -120 || ceilingDbtp > 24)
    badOptions("ceilingDbtp must be a finite number between -120 and 24", { actual: String(ceilingDbtp) })
  if (targetLufs !== undefined && (!isNumber(targetLufs) || targetLufs < -70 || targetLufs > 0))
    badOptions("targetLufs must be a finite number between -70 and 0", { actual: String(targetLufs) })
  const maxBitrate = format === "mp3" ? 320 : 512
  if (bitrateKbps !== undefined && (!Number.isInteger(bitrateKbps) || bitrateKbps < 8 || bitrateKbps > maxBitrate))
    badOptions(`bitrateKbps must be an integer between 8 and ${maxBitrate}`, { actual: String(bitrateKbps) })
  return {
    format,
    ceilingDbtp,
    targetLufs,
    bitrateKbps: bitrateKbps ?? DEFAULT_BITRATE_KBPS,
    extension: (format === "aac" ? "m4a" : "mp3") as "m4a" | "mp3",
    frames,
  }
}

function findFfmpeg(): string | null {
  const configured = process.env.SOUNDLOOP_FFMPEG?.trim()
  if (configured) {
    if (!configured.includes("/") && !configured.includes("\\") && !configured.includes(":"))
      return Bun.which(configured)
    return existsSync(configured) ? configured : null
  }
  return Bun.which("ffmpeg")
}

function ffmpegOrThrow(): string {
  const bin = findFfmpeg()
  if (!bin)
    throw recoverable("FFMPEG_UNAVAILABLE", "No ffmpeg binary available for codec delivery verification", {
      expected: "executable on PATH or via SOUNDLOOP_FFMPEG",
      suggestions: ["Install ffmpeg with aac and libmp3lame encoders, or set SOUNDLOOP_FFMPEG to an ffmpeg executable."],
    })
  return bin
}

async function readBoundedStderr(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      text += decoder.decode(value, { stream: true })
      if (text.length > MAX_STDERR_CHARS) text = text.slice(-MAX_STDERR_CHARS)
    }
    text += decoder.decode()
    return text.length > MAX_STDERR_CHARS ? text.slice(-MAX_STDERR_CHARS) : text
  } catch {
    return text
  } finally {
    try { reader.releaseLock() } catch { /* already closed */ }
  }
}

async function runFfmpeg(
  ffmpeg: string, args: string[], tempDir: string,
): Promise<{ ok: boolean; stderr: string; timedOut: boolean; timeoutMs: number }> {
  const proc = (() => {
    try {
      return Bun.spawn([ffmpeg, ...args], { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
    } catch {
      throw recoverable("FFMPEG_UNAVAILABLE", "Could not launch ffmpeg for codec delivery verification", {
        expected: "a runnable ffmpeg executable",
        suggestions: ["Check SOUNDLOOP_FFMPEG or install a working ffmpeg on PATH."],
      })
    }
  })()
  const timeoutMs = ffmpegTimeoutMs()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill("SIGKILL") } catch { /* already exited */ }
  }, timeoutMs)
  try {
    const [text, code] = await Promise.all([
      readBoundedStderr(proc.stderr),
      proc.exited, // reap the child even after the timeout kill
    ])
    const stderr = text.replaceAll(tempDir, "<tmp>").trim().slice(0, MAX_REPORTED_STDERR_CHARS)
    return { ok: !timedOut && code === 0, stderr, timedOut, timeoutMs }
  } finally {
    clearTimeout(timer)
  }
}

function measureLufs(channels: Float32Array[], sampleRate: number): number | null {
  const m = lufsOf(channels, sampleRate)
  return isNumber(m.value) ? m.value : null
}

// Estimation is for gain selection only. A below-gate decoded candidate
// includes the codec's spectral losses, which can exceed the LUFS tolerance.
function estimateBelowGateLufs(
  channels: Float32Array[], sampleRate: number, sourcePeakDb: number | null,
): number | null {
  if (sourcePeakDb === null || channels[0].length < Math.ceil(0.4 * sampleRate)) return null
  const boostDb = Math.max(0, -sourcePeakDb)
  if (!(boostDb > 0) || !Number.isFinite(boostDb)) return null
  const gain = 10 ** (boostDb / 20)
  const boosted = channels.map((channel) => {
    const out = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i++) out[i] = Math.fround(channel[i]! * gain)
    return out
  })
  const scaled = lufsOf(boosted, sampleRate)
  return isNumber(scaled.value) ? scaled.value - boostDb : null
}

function timingOf(
  sourceFrames: number, sampleRate: number, channelCount: number,
  decoded: ReturnType<typeof decodeWav>, format: CodecFormat,
): CodecTiming {
  const info = decoded.info!
  const decodedFrames = info.frames
  const deltaFrames = decodedFrames - sourceFrames
  const maxPaddingFrames = MAX_PADDING_FRAMES[format]
  const sampleRateOk = info.sampleRate === sampleRate
  const channelsOk = info.channels === channelCount
  const paddingOk = deltaFrames >= 0 && deltaFrames <= maxPaddingFrames
  return {
    expectedFrames: sourceFrames,
    decodedFrames,
    deltaFrames,
    paddingFrames: Math.max(0, deltaFrames),
    deltaMs: round3((deltaFrames / sampleRate) * 1000),
    maxPaddingFrames,
    expectedSampleRate: sampleRate,
    decodedSampleRate: info.sampleRate,
    expectedChannels: channelCount,
    decodedChannels: info.channels,
    sampleRateOk,
    channelsOk,
    ok: sampleRateOk && channelsOk && paddingOk,
  }
}

function buildReport(args: {
  format: CodecFormat
  extension: "m4a" | "mp3"
  bitrateKbps: number
  sampleRate: number
  channels: number
  byteLength: number
  ceilingDbtp: number
  targetLufs?: number
  gainDb: number
  integratedLufs: number | null
  truePeakDbtp: number | null
  timing: CodecTiming
  alignment: CodecAlignment
  history: CodecAttempt[]
}): CodecReport {
  const { integratedLufs, truePeakDbtp, targetLufs } = args
  const last = args.history[args.history.length - 1]!
  const lufsDelta = targetLufs !== undefined && integratedLufs !== null ? round3(integratedLufs - targetLufs) : null
  const checks = {
    truePeak: last.truePeakOk,
    loudness: last.loudnessOk,
    timing: args.timing.ok && args.alignment.ok,
  }
  return {
    format: args.format,
    extension: args.extension,
    bitrateKbps: args.bitrateKbps,
    sampleRate: args.sampleRate,
    channels: args.channels,
    byteLength: args.byteLength,
    passed: checks.truePeak && checks.loudness && checks.timing,
    attempts: args.history.length,
    gainDb: round3(args.gainDb),
    integratedLufs,
    targetLufs: targetLufs ?? null,
    lufsDelta,
    lufsToleranceLu: LUFS_TOLERANCE,
    truePeakDbtp,
    ceilingDbtp: args.ceilingDbtp,
    truePeakHeadroomDb: truePeakDbtp === null ? null : round3(args.ceilingDbtp - truePeakDbtp),
    timing: args.timing,
    alignment: args.alignment,
    checks,
    history: args.history,
  }
}

/** Encode, decode the deliverable, verify delivery limits, and return bytes only when they pass. */
export async function encodeVerified(
  channels: Float32Array[],
  sampleRate: number,
  options: EncodeVerifiedOptions,
): Promise<VerifiedDelivery> {
  const cfg = validate(channels, sampleRate, options)
  const ffmpeg = ffmpegOrThrow()

  let tempDir: string
  try {
    tempDir = mkdtempSync(join(tmpdir(), "soundloop-codec-"))
  } catch {
    throw recoverable("CODEC_TEMP_FAILED", "Could not create a private temporary directory for codec verification", {
      suggestions: ["Check TMPDIR/TEMP/TMP and free disk space, then retry."],
    })
  }

  const inputPath = join(tempDir, "input.wav")
  const outputPath = join(tempDir, `deliverable.${cfg.extension}`)
  const decodedPath = join(tempDir, "decoded.wav")
  const history: CodecAttempt[] = []
  // Preattenuate out-of-range sources before the encoder ever sees them:
  // >0 dBFS input clips inside AAC/MP3 and makes decoded peak/LUFS response
  // nonlinear, wasting retries. Aim just below the stricter of 0 dBFS safety
  // headroom and the requested ceiling. In-range sources keep their scale.
  // Separate that preattenuation from the staged-gain ceiling: out-of-range
  // sources never retry above their preattenuated gain, in-range sources may
  // take positive gain only up to a 0 dBFS source true peak, and digital
  // silence is never boosted. Retries also respect real decoded peak headroom
  // below the requested ceiling and are still decoded and measured each pass.
  const sourcePeakAmp = truePeakAmplitude(channels)
  const sourcePeakDb = sourcePeakAmp > 0 ? 20 * Math.log10(sourcePeakAmp) : null
  const preattenuationFloorDb = Math.min(-1, cfg.ceilingDbtp - PEAK_RETRY_MARGIN_DB)
  const preattenuationGainDb = sourcePeakAmp > 1 && sourcePeakDb !== null
    ? Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, preattenuationFloorDb - sourcePeakDb))
    : 0
  const maxStagedGainDb = sourcePeakDb === null
    ? 0
    : sourcePeakAmp > 1
      ? preattenuationGainDb
      : Math.max(0, Math.min(MAX_GAIN_DB, -sourcePeakDb))
  let gainDb = sourcePeakAmp > 1 ? preattenuationGainDb : 0
  let lastReport: CodecReport | undefined
  const attemptedGains: number[] = []
  // A measured peak cut and a bisection probe are different bets on a
  // nonlinear encoder. Try measured cuts first, keeping the skipped probes
  // for a bounded final pass. Never spend this extra work on peak-only jobs.
  const alternates: number[] = []
  const alreadyTried = (gain: number) => attemptedGains.some(g => round3(g) === round3(gain))
  let peakMissStreak = 0
  let nullLoudnessMissStreak = 0
  const hasLoudnessBlock = cfg.frames >= Math.ceil(0.4 * sampleRate)
  let loudMinGainDb = MIN_GAIN_DB
  let loudMaxGainDb = MAX_GAIN_DB
  let peakFailMaxGainDb = MAX_GAIN_DB
  // Lower end of the predicted loudness band from a peak-safe decode.
  // Keep it across misses: the codec's peak response may not be monotone.
  let boostFloorDb: number | undefined
  let exhaustedGainRange = false

  try {
    for (let attempt = 1; attempt <= MAX_CODEC_ATTEMPTS; attempt++) {
      attemptedGains.push(gainDb)
      let source = channels
      if (gainDb !== 0) {
        const gain = 10 ** (gainDb / 20)
        source = channels.map((c) => {
          const out = new Float32Array(c.length)
          for (let i = 0; i < c.length; i++) out[i] = Math.fround(c[i]! * gain)
          return out
        })
        if (source.some((c) => { for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i]!)) return true; return false }))
          throw recoverable("CODEC_ENCODE_FAILED", "Gain correction produced non-finite samples", {
            actual: round3(gainDb), suggestions: ["Start from finite, moderately scaled audio and retry."],
          })
      }
      try {
        writeFileSync(inputPath, encodeWav(source, sampleRate, "float32"))
      } catch (e) {
        throw recoverable("CODEC_ENCODE_FAILED", "Could not stage input audio for encoding", {
          actual: e instanceof Error ? e.message.slice(0, 200) : "write failed",
        })
      }
      rmSync(outputPath, { force: true })
      rmSync(decodedPath, { force: true })

      const encoded = await runFfmpeg(ffmpeg, [
        "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-f", "wav", "-i", inputPath,
        "-map_metadata", "-1", "-vn", "-sn", "-dn",
        "-c:a", cfg.format === "aac" ? "aac" : "libmp3lame",
        "-b:a", `${cfg.bitrateKbps}k`,
        "-ar", String(sampleRate),
        "-ac", String(channels.length),
        "-f", cfg.format === "aac" ? "ipod" : "mp3",
        outputPath,
      ], tempDir)
      if (encoded.timedOut)
        throw recoverable("FFMPEG_TIMEOUT", `ffmpeg timed out while encoding ${cfg.format} after ${encoded.timeoutMs} ms`, {
          stage: "encode", format: cfg.format, timeoutMs: encoded.timeoutMs, stderr: encoded.stderr,
          suggestions: ["Check ffmpeg health or shorten the audio; increase SOUNDLOOP_FFMPEG_TIMEOUT_MS if genuinely needed."],
        })
      if (!encoded.ok)
        throw recoverable("CODEC_ENCODE_FAILED", `ffmpeg failed to encode ${cfg.format}`, {
          format: cfg.format,
          stderr: encoded.stderr,
          suggestions: ["Verify that ffmpeg includes the aac/libmp3lame encoder and supports the requested bitrate and sample rate."],
        })

      let bytes: Uint8Array
      try {
        bytes = new Uint8Array(readFileSync(outputPath))
      } catch (e) {
        throw recoverable("CODEC_ENCODE_FAILED", "Encoded deliverable could not be read", {
          actual: e instanceof Error ? e.message.slice(0, 200) : "read failed",
        })
      }
      if (bytes.length === 0)
        throw recoverable("CODEC_ENCODE_FAILED", "ffmpeg produced an empty deliverable", { format: cfg.format })

      const decodedProc = await runFfmpeg(ffmpeg, [
        "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-i", outputPath,
        "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-f", "wav", "-c:a", "pcm_f32le",
        decodedPath,
      ], tempDir)
      if (decodedProc.timedOut)
        throw recoverable("FFMPEG_TIMEOUT", `ffmpeg timed out while decoding ${cfg.format} after ${decodedProc.timeoutMs} ms`, {
          stage: "decode", format: cfg.format, timeoutMs: decodedProc.timeoutMs, stderr: decodedProc.stderr,
          suggestions: ["Check ffmpeg health or shorten the audio; increase SOUNDLOOP_FFMPEG_TIMEOUT_MS if genuinely needed."],
        })
      if (!decodedProc.ok)
        throw recoverable("CODEC_DECODE_FAILED", `Could not decode encoded ${cfg.format} for delivery verification`, {
          format: cfg.format, stderr: decodedProc.stderr,
        })

      let decoded: ReturnType<typeof decodeWav>
      try {
        decoded = decodeWav(new Uint8Array(readFileSync(decodedPath)))
      } catch (e) {
        throw recoverable("CODEC_DECODE_FAILED", "Decoded PCM WAV could not be parsed", {
          format: cfg.format, actual: e instanceof Error ? e.message.slice(0, 200) : "parse failed",
        })
      }

      for (let c = 0; c < decoded.channels.length; c++) {
        const channel = decoded.channels[c]!
        for (let i = 0; i < channel.length; i++) {
          if (!Number.isFinite(channel[i]!))
            throw recoverable("CODEC_DECODED_NONFINITE", "Decoded audio contains non-finite samples", {
              format: cfg.format,
              entity: { kind: "sample", channel: c, frame: i },
              actual: String(channel[i]),
              suggestions: ["Check source level and ffmpeg codec/version, then retry with finite, in-range audio."],
            })
        }
      }

      const timing = timingOf(cfg.frames, sampleRate, channels.length, decoded, cfg.format)
      const alignment = measureAlignment(source, decoded.channels, sampleRate)
      // Encoder padding cannot turn a short source into a valid 400 ms block.
      const integratedLufs = hasLoudnessBlock ? measureLufs(decoded.channels, decoded.info!.sampleRate) : null
      const peakAmp = truePeakAmplitude(decoded.channels)
      const truePeakDbtp = peakAmp > 0 ? 20 * Math.log10(peakAmp) : null
      const truePeakOk = truePeakDbtp === null || truePeakDbtp <= cfg.ceilingDbtp
      const loudnessOk = cfg.targetLufs === undefined ||
        (integratedLufs !== null && Math.abs(integratedLufs - cfg.targetLufs) <= LUFS_TOLERANCE)

      history.push({
        attempt,
        gainDb: round3(gainDb),
        decodedFrames: decoded.info!.frames,
        integratedLufs,
        truePeakDbtp: truePeakDbtp === null ? null : round3(truePeakDbtp),
        timingOk: timing.ok,
        alignmentOk: alignment.ok,
        loudnessOk,
        truePeakOk,
      })
      lastReport = buildReport({
        format: cfg.format,
        extension: cfg.extension,
        bitrateKbps: cfg.bitrateKbps,
        sampleRate,
        channels: channels.length,
        byteLength: bytes.length,
        ceilingDbtp: cfg.ceilingDbtp,
        targetLufs: cfg.targetLufs,
        gainDb,
        integratedLufs,
        truePeakDbtp: truePeakDbtp === null ? null : round3(truePeakDbtp),
        timing,
        alignment,
        history,
      })

      if (!timing.ok)
        throw recoverable("CODEC_TIMING_MISMATCH", `Decoded ${cfg.format} timing or padding is outside codec bounds`, {
          expected: { sampleRate, channels: channels.length, frames: [cfg.frames, cfg.frames + timing.maxPaddingFrames] },
          actual: {
            sampleRate: timing.decodedSampleRate, channels: timing.decodedChannels, frames: timing.decodedFrames,
          },
          report: lastReport,
          suggestions: ["Check the codec encoder/decoder version and retry with a supported sample rate and channel layout."],
        })
      let estimatedLufs: number | null = null
      if (cfg.targetLufs !== undefined && integratedLufs === null) {
        // Fall back to the original only if the codec rounded the quiet
        // signal to silence. Both estimates refer to the current gain.
        if (hasLoudnessBlock && sourcePeakDb !== null) {
          estimatedLufs = estimateBelowGateLufs(decoded.channels, sampleRate, truePeakDbtp)
          if (estimatedLufs === null) {
            const original = estimateBelowGateLufs(channels, sampleRate, sourcePeakDb)
            if (original !== null) estimatedLufs = original + gainDb
          }
        }
        if (estimatedLufs === null)
          throw recoverable("CODEC_LUFS_UNMEASURABLE", "Decoded audio loudness is unmeasurable (silent or too short)", {
            expected: `integrated loudness within ±${LUFS_TOLERANCE} LU of ${cfg.targetLufs} LUFS`,
            actual: "unmeasurable",
            report: lastReport,
            suggestions: ["Supply at least one 400 ms block of audible mono/stereo audio or omit targetLufs."],
          })
      }

      if (timing.ok && alignment.ok && truePeakOk && loudnessOk)
        return { bytes, extension: cfg.extension, report: lastReport }
      // A reliably measured shift only fails delivery once peak and loudness
      // pass; otherwise retry gain first so a lossy near-tie or unstable
      // encode at the current gain is not reported as a fatal timing error.
      if (!alignment.ok && truePeakOk && loudnessOk)
        throw recoverable("CODEC_TIMING_MISMATCH", `Decoded ${cfg.format} signal is shifted relative to the source`, {
          expected: { lagFrames: 0 },
          actual: {
            lagFrames: alignment.lagFrames, lagMs: alignment.lagMs, confidence: alignment.confidence,
            maxLagFrames: alignment.maxLagFrames,
          },
          report: lastReport,
          suggestions: ["Check the codec encoder/decoder delay handling; do not publish shifted audio."],
        })

      if (attempt >= PRIMARY_ATTEMPTS) {
        const probe = alternates.find(g => !alreadyTried(g))
        if (probe === undefined || attempt === MAX_CODEC_ATTEMPTS) break
        gainDb = probe
        continue
      }

      if (!truePeakOk) {
        peakMissStreak++
        peakFailMaxGainDb = Math.min(peakFailMaxGainDb, gainDb)
      } else {
        peakMissStreak = 0
      }
      if (cfg.targetLufs !== undefined && integratedLufs === null) {
        nullLoudnessMissStreak++
        loudMinGainDb = Math.max(loudMinGainDb, gainDb)
      } else {
        nullLoudnessMissStreak = 0
      }
      if (cfg.targetLufs !== undefined && integratedLufs !== null && !loudnessOk) {
        if (integratedLufs > cfg.targetLufs + LUFS_TOLERANCE)
          loudMaxGainDb = Math.min(loudMaxGainDb, gainDb)
        else if (integratedLufs < cfg.targetLufs - LUFS_TOLERANCE)
          loudMinGainDb = Math.max(loudMinGainDb, gainDb)
      }

      const retryMargin = Math.min(
        MAX_PEAK_RETRY_MARGIN_DB,
        PEAK_RETRY_MARGIN_DB * PEAK_RETRY_MARGIN_GROWTH ** Math.max(0, peakMissStreak - 1),
      )
      const peakCut = truePeakDbtp !== null && !truePeakOk
        ? (truePeakDbtp - cfg.ceilingDbtp) + retryMargin : 0
      // If the first decode is both too quiet and over peak, every linear
      // gain prediction is infeasible. A further cut only makes it quieter.
      // Probe the target within the staged-input cap, then search downwards
      // within the loudness band. Only a verified decode can pass.
      const conflictBoost = attempt === 1 && peakCut > 0 && cfg.targetLufs !== undefined && integratedLufs !== null
        ? cfg.targetLufs - integratedLufs : 0
      let nextGainDb: number
      if (conflictBoost > LUFS_TOLERANCE && gainDb + conflictBoost - LUFS_TOLERANCE < maxStagedGainDb) {
        boostFloorDb = gainDb + conflictBoost - LUFS_TOLERANCE
        nextGainDb = Math.min(maxStagedGainDb, gainDb + conflictBoost)
      } else if (peakCut > 0) {
        // Peak ceiling is fail-safe: never trade an over-peak deliverable for
        // loudness. When loudness is too loud, the stronger cut satisfies both.
        const loudnessCut = cfg.targetLufs !== undefined && integratedLufs !== null && !loudnessOk
          ? cfg.targetLufs - integratedLufs : 0
        const adjustment = Math.min(loudnessCut, -peakCut)
        nextGainDb = Math.min(gainDb + adjustment, maxStagedGainDb)
        // Use the measured overshoot whenever the cut still fits the
        // loudness band. Bisect only if it would undo too much of a boost.
        if (boostFloorDb !== undefined && gainDb > boostFloorDb) {
          const midpoint = (boostFloorDb + gainDb) / 2
          if (nextGainDb <= boostFloorDb) nextGainDb = midpoint
          else if (alternates.length < MAX_ALTERNATES) alternates.push(midpoint)
        }
      } else {
        // Loudness-only retries stay inside the feasible gain bracket, the
        // staged-input ceiling and real decoded peak headroom, so an
        // unattainable target cannot oscillate or overload the encoder.
        // Use the full headroom to determine feasibility. A fixed reserve
        // here could erase a narrow but attainable gain interval.
        const decodedHeadroomCapDb = truePeakDbtp === null
          ? maxStagedGainDb : gainDb + cfg.ceilingDbtp - truePeakDbtp
        const lo = Math.max(MIN_GAIN_DB, loudMinGainDb)
        const hi = Math.min(maxStagedGainDb, decodedHeadroomCapDb, loudMaxGainDb, peakFailMaxGainDb)
        if (lo > hi + 1e-9) {
          exhaustedGainRange = true
          break
        }
        // Only loudness can still be out of spec here. Aim at the target
        // unless it lies outside the gain bracket or right on the gate.
        const current = integratedLufs ?? estimatedLufs
        if (cfg.targetLufs === undefined || current === null) break
        const center = gainDb + cfg.targetLufs - current
        const low = Math.max(lo, center - LUFS_TOLERANCE,
          gainDb + LOUDNESS_ABSOLUTE_GATE_LUFS - current)
        const high = Math.min(hi, center + LUFS_TOLERANCE)
        let proposed = center
        if (low <= high && (center <= low || center >= high))
          proposed = (low + high) / 2
        // A second gated decode needs a measurable probe, not a repeat of
        // the same estimate. A following pass can then correct any overshoot.
        if (nullLoudnessMissStreak > 1) proposed = Math.max(proposed, gainDb + 1)
        nextGainDb = Math.max(lo, Math.min(hi, proposed))
        boostFloorDb = integratedLufs !== null && nextGainDb > gainDb && low < nextGainDb
          ? low : undefined
      }
      nextGainDb = Math.max(MIN_GAIN_DB, Math.min(maxStagedGainDb, nextGainDb))
      // A few thousandths of a dB can matter where peak and LUFS bounds
      // meet. Reject repeats at the precision used by the attempt history.
      if (!Number.isFinite(nextGainDb) || alreadyTried(nextGainDb)) {
        exhaustedGainRange = true
        break
      }
      gainDb = nextGainDb
    }

    const report = lastReport!
    if (cfg.targetLufs !== undefined && report.integratedLufs === null)
      throw recoverable(
        "CODEC_LUFS_UNMEASURABLE",
        `Decoded ${cfg.format} loudness remained unmeasurable after ${report.attempts} attempt${report.attempts === 1 ? "" : "s"}`,
        {
          expected: `integrated loudness within ±${LUFS_TOLERANCE} LU of ${cfg.targetLufs} LUFS`,
          actual: "unmeasurable",
          report,
          suggestions: [
            "Supply at least one 400 ms block of audible mono/stereo audio or omit targetLufs.",
            "If the source is very quiet, master it louder before encoding or check the codec/bitrate.",
          ],
        },
      )
    throw recoverable(
      "CODEC_LIMITS_UNMET",
      `Encoded ${cfg.format} did not meet requested delivery limits after ${report.attempts} attempt${report.attempts === 1 ? "" : "s"}` +
        (exhaustedGainRange ? " (feasible gain range exhausted)" : ""),
      {
        expected: {
          maxTruePeakDbtp: cfg.ceilingDbtp,
          ...(cfg.targetLufs !== undefined ? { targetLufs: cfg.targetLufs, lufsToleranceLu: LUFS_TOLERANCE } : {}),
        },
        actual: {
          truePeakDbtp: report.truePeakDbtp,
          integratedLufs: report.integratedLufs,
          lufsDelta: report.lufsDelta,
        },
        report,
        suggestions: [
          "Lower the loudness target, loosen ceilingDbtp, or master/limit the source before encoding.",
          "Do not publish the deliverable: no verified bytes were returned.",
        ],
      },
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
