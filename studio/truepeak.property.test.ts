import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTapMetricsAccumulator } from "./bounce.ts"
import { createDevice } from "./devices.ts"
import {
  tapMetrics, TruePeakMeter, truePeakAmplitude, TRUE_PEAK_AHEAD, TRUE_PEAK_BEHIND, TRUE_PEAK_PHASES, TRUE_PEAK_TAPS,
} from "./perception.ts"
import { INSPECT_VERSION, Soundloop } from "./host.ts"
import { K_WEIGHTING_VERSION, TRUE_PEAK_VERSION } from "./perception.ts"
import { decodeWav, encodeWav } from "./wav.ts"

const SR = 48000
const dB = (x: number) => 20 * Math.log10(x)

function rng(seed: number): () => number {
  let s = (seed >>> 0) || 1
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 }
}

/** Noise low-passed by a one-pole cascade, scaled so the sample peak is `peak`. */
function noise(seed: number, n: number, smooth: number, peak: number): Float32Array {
  const r = rng(seed)
  const x = new Float64Array(n)
  let a = 0, b = 0
  let m = 0
  for (let i = 0; i < n; i++) {
    a += smooth * ((r() * 2 - 1) - a)
    b += smooth * (a - b)
    x[i] = b
    if (Math.abs(b) > m) m = Math.abs(b)
  }
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.fround((x[i]! / (m || 1)) * peak)
  return out
}

const i0 = (x: number): number => { let s = 1, t = 1; for (let k = 1; k < 60; k++) { t *= (x * x) / (4 * k * k); s += t } return s }

/** Independent reference: 16x oversampling, 64-tap Kaiser(beta 10) sinc, no shared code with the meter. */
function referencePeak(x: Float32Array, L = 16, W = 32): number {
  const n = x.length
  const h = new Float64Array(2 * W * L + 1)
  for (let t = -W * L; t <= W * L; t++) {
    const q = t / L, r = t / (W * L)
    h[t + W * L] = (q === 0 ? 1 : Math.sin(Math.PI * q) / (Math.PI * q)) * i0(10 * Math.sqrt(1 - r * r)) / i0(10)
  }
  let peak = 0
  for (let i = 0; i < n; i++) {
    peak = Math.max(peak, Math.abs(x[i]!))
    for (let p = 1; p < L; p++) {
      let y = 0
      for (let k = -W + 1; k <= W; k++) { const idx = i + k; if (idx >= 0 && idx < n) y += x[idx]! * h[p - k * L + W * L]! }
      peak = Math.max(peak, Math.abs(y))
    }
  }
  return peak
}

/** Brute force through the shared kernels: every centre including the trailing silence segment, no skipping. */
function bruteForce(x: Float32Array, from = 0, until = x.length + 1): number {
  const n = x.length
  let peak = 0
  for (const v of x.subarray(from, until)) peak = Math.max(peak, Math.abs(v))
  for (let c = from; c < until; c++) for (let p = 1; p < 4; p++) {
    let y = 0
    for (let j = 0; j < TRUE_PEAK_TAPS; j++) {
      const idx = c + j - TRUE_PEAK_BEHIND
      if (idx >= 0 && idx < n) y += TRUE_PEAK_PHASES[p]![j]! * x[idx]!
    }
    peak = Math.max(peak, Math.abs(y))
  }
  return peak
}

propTest("true-peak-geometry-is-consistent", { maxRuns: 1 }, property(gen.int({ min: 0, max: 0 }), () => {
  expect(TRUE_PEAK_BEHIND + TRUE_PEAK_AHEAD + 1).toBe(TRUE_PEAK_TAPS)
  for (const h of TRUE_PEAK_PHASES) expect(h.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 12)
  expect(Array.from(TRUE_PEAK_PHASES[0]!).filter((v) => v === 1).length).toBe(1)
  expect(TRUE_PEAK_PHASES[0]![TRUE_PEAK_BEHIND]).toBe(1)
}))

propTest("meter-equals-brute-force-and-is-chunk-invariant", { maxRuns: 40 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 700 }), gen.int({ min: 1, max: 300 }), gen.int({ min: 1, max: 9 }),
  (seed, n, chunk, smoothTenths) => {
    const x = noise(seed, n, smoothTenths / 10, 0.95)
    const direct = bruteForce(x)
    expect(truePeakAmplitude([x])).toBe(direct)
    const m = new TruePeakMeter()
    for (let i = 0, c = chunk; i < n; i += c, c = (c * 5 + 1) % 97 + 1) m.push(x.subarray(i, Math.min(n, i + c)))
    expect(m.finish()).toBe(direct)
    expect(m.finish()).toBe(direct)
  }))

propTest("true-peak-never-below-sample-peak-scales-linearly-and-is-channel-order-free", { maxRuns: 30 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 9 }), gen.int({ min: 1, max: 40 }),
  (seed, smoothTenths, gainTenths) => {
    const l = noise(seed, 2000, smoothTenths / 10, 0.9), r = noise(seed + 7, 2000, smoothTenths / 10, 0.5)
    const sample = Math.max(...Array.from(l, Math.abs), ...Array.from(r, Math.abs))
    const tp = truePeakAmplitude([l, r])
    expect(tp).toBeGreaterThanOrEqual(sample)
    expect(truePeakAmplitude([r, l])).toBe(tp)
    const g = gainTenths / 10
    const gl = l.map((v) => v * g), gr = r.map((v) => v * g)
    expect(truePeakAmplitude([gl, gr]) / (tp * g)).toBeCloseTo(1, 5) // Float32 rounding only
  }))

// The two one-pole filters in noise() still pass energy at Nyquist. For the
// band-limited comparison use a 65-tap Blackman-windowed low-pass at 0.25 fs.
// Keep the full convolution so neither edge is abruptly cut at the WAV boundary.
function bandLimit(x: Float32Array): Float32Array {
  const out = new Float64Array(x.length + 64)
  for (let j = 0; j <= 64; j++) {
    const k = j - 32, t = 2 * Math.PI * j / 64
    const sinc = k === 0 ? 0.5 : Math.sin(0.5 * Math.PI * k) / (Math.PI * k)
    const h = sinc * (0.42 - 0.5 * Math.cos(t) + 0.08 * Math.cos(2 * t))
    for (let i = 0; i < x.length; i++) out[i + j] += x[i] * h
  }
  return Float32Array.from(out)
}

propTest("true-peak-tracks-a-16x-reference-on-band-limited-material", { maxRuns: 24 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 5 }),
  (seed, smoothTenths) => {
    const x = bandLimit(noise(seed, 3000, smoothTenths / 10, 0.98))
    const tp = dB(truePeakAmplitude([x])), ref = dB(referencePeak(x))
    expect(tp).toBeLessThanOrEqual(ref + 0.05) // the truncated reference itself is good to ~0.03 dB
    expect(tp).toBeGreaterThanOrEqual(ref - 0.25)
  }))

propTest("wideband-seed-retains-all-peaks-before-band-limiting", { maxRuns: 1 },
  property(gen.constant(184494), seed => {
    const raw = noise(seed, 3000, 0.4, 0.98)
    expect(truePeakAmplitude([raw])).toBe(bruteForce(raw))
    const filtered = bandLimit(raw)
    expect(Math.abs(dB(truePeakAmplitude([filtered])) - dB(referencePeak(filtered)))).toBeLessThan(0.05)
  }))

propTest("sine-true-peak-error-stays-inside-the-4x-grid-limit", { maxRuns: 40 }, property(
  gen.int({ min: 20, max: 450 }), gen.int({ min: 0, max: 359 }),
  (permille, phaseDeg) => {
    const f = permille / 1000 // cycles per sample, up to 0.45 fs
    const n = 600
    const x = new Float32Array(n)
    // Hann-tapered ends so the start/stop cannot ring; the flat middle holds the continuous peak of 1.0
    for (let i = 0; i < n; i++) {
      const edge = Math.min(i, n - 1 - i)
      const taper = edge >= 150 ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / 150)
      x[i] = Math.fround(taper * Math.sin(2 * Math.PI * f * i + (phaseDeg * Math.PI) / 180))
    }
    const tp = new TruePeakMeter()
    tp.push(x)
    const peakDb = dB(tp.finish())
    // 4x grid worst case: cos(pi f / 4 ... ) loss; slack covers the filter's 0.45 fs droop and the fixed phase
    const gridLossDb = -dB(Math.cos((Math.PI * f) / 4))
    expect(peakDb).toBeLessThanOrEqual(0.02)
    expect(peakDb).toBeGreaterThanOrEqual(-(gridLossDb + 0.12) - Math.max(0, f - 0.4) * 2)
  }))

propTest("streaming-accumulator-and-tap-metrics-agree-on-true-peak", { maxRuns: 16 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 9 }), gen.int({ min: 50, max: 4000 }),
  (seed, smoothTenths, block) => {
    const n = 9000
    const l = noise(seed, n, smoothTenths / 10, 1.1), r = noise(seed + 3, n, smoothTenths / 10, 0.8)
    const whole = tapMetrics([l, r], SR)
    const acc = createTapMetricsAccumulator(SR)
    for (let i = 0; i < n; i += block) acc.push([l.subarray(i, i + block), r.subarray(i, i + block)])
    const streamed = acc.finish()
    expect(streamed.truePeakDbtp.value).toBe(whole.truePeakDbtp.value)
    expect(streamed.truePeakDbtp.method).toBe(whole.truePeakDbtp.method)
    expect(streamed.samplePeakDbfs).toBe(whole.samplePeakDbfs)
    const ceiling = -3
    const trimmed = createTapMetricsAccumulator(SR)
    trimmed.push([l, r])
    const t = trimmed.finish(ceiling)
    expect(t.truePeakDbtp.value as number).toBeLessThanOrEqual(ceiling + 0.0011)
  }))

function checkLimiter(seed: number, smoothTenths: number, ceilingDbtp: number) {
  const n = 24000
  const l = noise(seed, n, smoothTenths / 10, 1.6), r = noise(seed + 5, n, smoothTenths / 10, 1.6)
  const lim = createDevice("stock.limiter", { inputGainDb: 0, ceilingDbtp, releaseMs: 50, lookaheadMs: 5 }, SR)
  lim.process(l, r, {})
  // Select detector centres, not a sliced waveform. Zero-padding a slice
  // introduces a discontinuity the streaming limiter never saw. The actual
  // retained export (including its cut edges) is checked in ceiling.tear.ts.
  const from = lim.latency, until = n - TRUE_PEAK_AHEAD
  const tp = Math.max(bruteForce(l, from, until), bruteForce(r, from, until))
  expect(dB(tp)).toBeLessThanOrEqual(ceilingDbtp + 0.01)
}

propTest("limiter-output-true-peak-obeys-the-ceiling-on-hf-dense-input", { maxRuns: 8 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 3, max: 9 }), gen.int({ min: -6, max: -1 }),
  checkLimiter))

propTest("limiter-peak-at-frame-273-retains-its-interpolation-context", { maxRuns: 1 },
  property(gen.int({ min: 327110, max: 327110 }), seed => checkLimiter(seed, 4, -1)))

propTest("inspect-verify-and-cache-agree-on-true-peak-and-stale-reports-never-answer", { maxRuns: 3 }, property(
  gen.int({ min: 0, max: 1e6 }), gen.int({ min: 1, max: 5 }),
  async (seed, smoothTenths) => {
    expect(INSPECT_VERSION).toBeGreaterThanOrEqual(3)
    expect(INSPECT_VERSION).toBe(1 + TRUE_PEAK_VERSION + K_WEIGHTING_VERSION)
    const root = mkdtempSync(join(tmpdir(), "soundloop-truepeak-"))
    try {
      const host = new Soundloop(root)
      const { session } = await host.call("create", {}) as { session: string }
      const channels = [noise(seed, SR, smoothTenths / 10, 0.97), noise(seed + 1, SR, smoothTenths / 10, 0.9)]
      const bytes = encodeWav(channels, SR, "pcm24")
      const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
      const dir = join(host.sessions.attach(session).dir, "exports")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.wav`), bytes)
      const bpm = host.sessions.attach(session).read(host.sessions.attach(session).head()).bpm
      // a v2 report written by the old 12-tap meter must be ignored, not served
      writeFileSync(join(dir, `${id}.${bpm}.inspect-v2.json`), JSON.stringify({ levels: { truePeakDbtp: { kind: "measured", value: -99 } } }))
      // v3 used a fixed 48 kHz loudness filter for every input rate.
      writeFileSync(join(dir, `${id}.${bpm}.inspect-v3.json`), JSON.stringify({ stale: true }))
      const decoded = decodeWav(bytes).channels
      const expected = Math.round(dB(truePeakAmplitude(decoded)) * 1000) / 1000
      const report = await host.call("inspect", { session, audio: id }) as { levels: { truePeakDbtp: { value: number; method: string } } }
      expect(report.levels.truePeakDbtp.value).toBe(expected)
      expect(report.levels.truePeakDbtp.method).toContain("128-tap")
      const again = await host.call("inspect", { session, audio: id }) as typeof report
      expect(again.levels.truePeakDbtp.value).toBe(expected)
      const verdicts = await host.call("verify", { session, audio: id, limits: { maxTruePeakDbtp: expected + 0.01 } }) as { check: string; status: string; value?: number }[]
      expect(verdicts.find(v => v.check === "truePeakDbtp")?.status).toBe("pass")
      const tight = await host.call("verify", { session, audio: id, limits: { maxTruePeakDbtp: expected - 0.05 } }) as typeof verdicts
      expect(tight.find(v => v.check === "truePeakDbtp")?.status).toBe("fail")
    } finally { rmSync(root, { recursive: true, force: true }) }
  }))

// Opt-in calibration against FFmpeg's ebur128 peak=true on real renders:
//   SOUNDLOOP_FFMPEG=/path/to/ffmpeg bun test studio/truepeak.property.test.ts
const ffmpeg = process.env.SOUNDLOOP_FFMPEG
for (const name of ["Falling-Lights", "Glasshouse-Sermon"]) {
  const file = new URL(`../renders/${name}.wav`, import.meta.url).pathname
  propTest(`calibration-${name}-matches-ffmpeg-ebur128`, { maxRuns: 1 }, property(gen.int({ min: 0, max: 0 }), async () => {
    if (!ffmpeg || !existsSync(file)) return // calibration needs the optional ffmpeg binary and the local render
    const wav = decodeWav(new Uint8Array(await Bun.file(file).arrayBuffer()))
    const ours = dB(truePeakAmplitude(wav.channels))
    const proc = Bun.spawn([ffmpeg, "-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
      { stderr: "pipe", stdout: "ignore" })
    const text = await new Response(proc.stderr).text()
    await proc.exited
    const peak = Number(/True peak:\s+Peak:\s+(-?[\d.]+) dBFS/.exec(text)?.[1])
    expect(Number.isFinite(peak)).toBe(true)
    expect(Math.abs(ours - peak)).toBeLessThan(0.1) // ffmpeg prints one decimal
  }))
}

propTest("curvature-skip-equals-full-FIR-across-chunk-boundaries", { maxRuns: 20 }, property(
  gen.int({ min: 0, max: 100000 }), gen.int({ min: 256, max: 1900 }), (seed, chunk) => {
    const x = noise(seed, 4097, .02, .85)
    // Put a sharp, nearly full-scale transition on the chunk seam.
    x[chunk - 1] = .91
    x[chunk] = -.87
    const expected = bruteForce(x)
    const meter = new TruePeakMeter()
    for (let start = 0; start < x.length; start += chunk) meter.push(x.subarray(start, start + chunk))
    expect(meter.finish()).toBe(expected)
    expect(truePeakAmplitude([x])).toBe(expected)
  }))
