// Pure offline, original Baku-inspired adaptive audio restoration and
// diagnostics. No I/O, no models, no mutation of caller buffers. Denoising is a stereo-linked STFT
// Wiener filter with a quiet-frame noise profile, decision-directed SNR,
// tonal/onset guards and a disclosed gain floor. Thresholds are heuristics,
// not verdicts: every finding is advisory evidence next to the measured value.

export const RESTORATION_THRESHOLDS = {
  dcOffsetAbs: 0.005,
  clippingAbs: 1,
  clippingMinSamples: 1,
  noiseFloorQuantile: 0.2,
  noiseFloorMinHz: 20,
  noiseFloorMaxHz: 20000,
  noiseFloorWarnDbfs: -50,
  humFrequenciesHz: [50, 60] as const,
  humMaxHarmonics: 12,
  humMaxHz: 2000,
  humProminenceDb: 10,
  humMinDbfs: -100,
  humHarmonicsMinHits: 2,
  defaultStrength: 0.75,
  defaultFloorDb: -24,
  maxFloorDb: 0,
  minFloorDb: -120,
  silencePower: 1e-14,
  denoiseMinFrames: 8,
  denoiseQuietFrames: 48,
  tonalGuardRatio: 8,
  onsetJumpRatio: 2,
  onsetHoldFrames: 3,
  psdFloorDbfs: -200,
} as const

export interface RestorationEvidence {
  id: string
  metric: string
  unit: string
  comparison: string
  threshold: number
  value: number | null
  status: "pass" | "warn" | "unknown"
  advisory: true
  reason: string
  check: string
}

export interface HumHarmonic {
  harmonic: number
  hz: number
  measuredHz: number | null
  levelDbfs: number | null
  floorDbfs: number | null
  prominenceDb: number | null
  detected: boolean
}

export interface HumCandidate {
  baseHz: number
  scoreDb: number
  hits: number
  fundamentalDetected: boolean
  detected: boolean
  harmonics: HumHarmonic[]
}

export interface HumReport {
  detected: boolean
  frequencyHz: number | null
  fundamentalDetected: boolean
  maxProminenceDb: number | null
  harmonics: HumHarmonic[]
  candidates: HumCandidate[]
  method: string
  advisory: true
}

export interface DcReport {
  perChannel: number[]
  maxAbs: number
}

export interface ClipChannel {
  clippedSamples: number
  clippedShare: number
  maxRun: number
}

export interface ClippingReport {
  detected: boolean
  clippedSamples: number
  clippedShare: number
  maxRun: number
  perChannel: ClipChannel[]
}

export interface NoiseFloorReport {
  dbfs: number | null
  snrDb: number | null
  quantile: number
  minHz: number
  maxHz: number
  bins: number
  method: string
}

export interface WelchReport {
  windowSize: number
  hopSize: number
  segments: number
  binHz: number
  psdFloorDbfs: number
  psdDbfs: number[]
  method: string
}

export type RestorationThresholds = Omit<typeof RESTORATION_THRESHOLDS, "humFrequenciesHz"> & {
  humFrequenciesHz: readonly number[]
}

export interface AudioDiagnosis {
  analyzer: "restoration-v1"
  advisory: true
  sampleRate: number
  channelCount: number
  frames: number
  durationMs: number
  rmsDbfs: number | null
  peakDbfs: number | null
  dc: DcReport
  clipping: ClippingReport
  noiseFloor: NoiseFloorReport
  hum: HumReport
  welch: WelchReport
  thresholds: RestorationThresholds
  evidence: RestorationEvidence[]
}

export interface DenoiseOptions {
  /** Blend from exact bypass (0) to full attenuation (1). Default 0.75. */
  strength?: number
  /** Minimum gain floor in dBFS for suppressed bins, in [-120, 0]. Default -24. */
  floorDb?: number
}

export interface DenoiseProcessing {
  bypassed: boolean
  reason: "strength-zero" | "empty" | "too-short" | "silence" | "noise-profile" | null
  strength: number
  floorDb: number
  windowSize: number
  hopSize: number
  frames: number
  noiseProfileFrames: number
  tonalProtectedBins: number
  onsetProtectedFrames: number
  edgeProtectedFrames: number
  silentFrames: number
  rmsBeforeDbfs: number | null
  rmsAfterDbfs: number | null
  method: string
}

export interface DenoiseResult extends AudioDiagnosis {
  channels: Float32Array[]
  processing: DenoiseProcessing
}

const T = RESTORATION_THRESHOLDS
const round = (x: number, digits = 2): number => {
  const f = 10 ** digits
  const v = Math.round(x * f) / f
  return v === 0 ? 0 : v
}
const powerDb = (p: number): number | null => p > 0 && Number.isFinite(p) ? 10 * Math.log10(p) : null

type Stereo = Float32Array[]

function validate(channels: unknown, sampleRate: unknown): { channels: Stereo; sr: number; n: number } {
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 2)
    throw new TypeError("channels must be an array of 1 (mono) or 2 (stereo) Float32Array buffers")
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0)
    throw new TypeError(`sampleRate must be a finite number > 0, got ${String(sampleRate)}`)
  const out: Stereo = []
  let n = -1
  for (let c = 0; c < channels.length; c++) {
    const x = channels[c]
    if (!(x instanceof Float32Array)) throw new TypeError(`channels[${c}] must be a Float32Array`)
    if (c > 0 && x.length !== n) throw new TypeError("all channels must have the same length")
    n = x.length
    for (let i = 0; i < x.length; i++)
      if (!Number.isFinite(x[i])) throw new TypeError(`channels[${c}][${i}] must be finite`)
    out.push(x as Float32Array)
  }
  return { channels: out, sr: sampleRate, n }
}

function parseOptions(options: unknown): { strength: number; floorDb: number } {
  if (options === undefined || options === null) return { strength: T.defaultStrength, floorDb: T.defaultFloorDb }
  if (typeof options !== "object" || Array.isArray(options)) throw new TypeError("options must be an object")
  const o = options as DenoiseOptions
  const strength = o.strength ?? T.defaultStrength
  const floorDb = o.floorDb ?? T.defaultFloorDb
  if (typeof strength !== "number" || !Number.isFinite(strength) || strength < 0 || strength > 1)
    throw new RangeError(`strength must be a finite number in [0, 1], got ${String(strength)}`)
  if (typeof floorDb !== "number" || !Number.isFinite(floorDb) || floorDb > T.maxFloorDb || floorDb < T.minFloorDb)
    throw new RangeError(`floorDb must be a finite number in [${T.minFloorDb}, ${T.maxFloorDb}], got ${String(floorDb)}`)
  return { strength, floorDb }
}

// ---- FFT and windows --------------------------------------------------------

interface FftPlan { rev: Uint32Array; cos: Float64Array; sin: Float64Array }
const fftPlans = new Map<number, FftPlan>()

function getPlan(n: number): FftPlan {
  const cached = fftPlans.get(n)
  if (cached) return cached
  if (n < 2 || (n & (n - 1)) !== 0) throw new RangeError(`FFT size must be a power of two >= 2, got ${n}`)
  const bits = Math.round(Math.log2(n))
  const rev = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1)
    rev[i] = r
  }
  const half = n >> 1
  const cos = new Float64Array(half), sin = new Float64Array(half)
  for (let k = 0; k < half; k++) {
    const a = (2 * Math.PI * k) / n
    cos[k] = Math.cos(a); sin[k] = Math.sin(a)
  }
  const plan = { rev, cos, sin }
  fftPlans.set(n, plan)
  return plan
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length
  const { rev, cos, sin } = getPlan(n)
  for (let i = 0; i < n; i++) {
    const j = rev[i]
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  const sign = inverse ? 1 : -1
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size
    for (let base = 0; base < n; base += size) {
      for (let k = 0, tw = 0; k < half; k++, tw += step) {
        const wr = cos[tw], wi = sign * sin[tw]
        const a = base + k, b = a + half
        const xr = re[b] * wr - im[b] * wi
        const xi = re[b] * wi + im[b] * wr
        const ur = re[a], ui = im[a]
        re[a] = ur + xr; im[a] = ui + xi
        re[b] = ur - xr; im[b] = ui - xi
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n }
}

interface WindowSet { hann: Float64Array; sqrtHann: Float64Array; sumHann: number; sumHann2: number }
const windows = new Map<number, WindowSet>()

function getWindows(n: number): WindowSet {
  const cached = windows.get(n)
  if (cached) return cached
  const hann = new Float64Array(n), sqrtHann = new Float64Array(n)
  let sumHann = 0, sumHann2 = 0
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n))
    hann[i] = w
    sqrtHann[i] = Math.sqrt(w)
    sumHann += w
    sumHann2 += w * w
  }
  const set = { hann, sqrtHann, sumHann, sumHann2 }
  windows.set(n, set)
  return set
}

const pow2Floor = (x: number): number => 2 ** Math.floor(Math.log2(Math.max(1, x)))
const pow2Round = (x: number): number => 2 ** Math.round(Math.log2(Math.max(1, x)))

// ---- Welch PSD --------------------------------------------------------------

interface WelchInternal {
  win: number
  hop: number
  segments: number
  noiseSegments: number
  binHz: number
  psd: Float64Array
  noisePsd: Float64Array
}

function welchPsd(channels: Stereo, sr: number, n: number): WelchInternal {
  let win = Math.min(16384, Math.max(256, pow2Round(sr * 0.34)))
  if (n < win) win = Math.min(16384, Math.max(32, pow2Floor(n)))
  const hop = win >> 1
  const bins = (win >> 1) + 1
  const psd = new Float64Array(bins)
  const noisePsd = new Float64Array(bins)
  if (n === 0) return { win, hop, segments: 0, noiseSegments: 0, binHz: sr / win, psd, noisePsd }

  const starts: number[] = []
  if (n >= win) for (let s = 0; s + win <= n; s += hop) starts.push(s)
  if (!starts.length) starts.push(-((win - n) >> 1))

  const { hann, sumHann2 } = getWindows(win)
  const re = new Float64Array(win), im = new Float64Array(win)
  const seg = new Float64Array(bins)
  // Keep the quietest few segment spectra for the noise-floor estimate. This
  // rejects sparse clicks/clipping and loud passages with bounded memory.
  const keepQuiet = 16
  const quietRows = new Float64Array(keepQuiet * bins)
  const quietEnergy = new Float64Array(keepQuiet)
  let quietCount = 0, maxQuiet = 0
  const scaleSeg = 1 / (channels.length * win * sumHann2)
  const nyq = win >> 1
  for (const s of starts) {
    seg.fill(0)
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c]
      for (let j = 0; j < win; j++) {
        const i = s + j
        re[j] = (i >= 0 && i < n ? ch[i] : 0) * hann[j]
        im[j] = 0
      }
      fft(re, im, false)
      seg[0] += re[0] * re[0] + im[0] * im[0]
      seg[nyq] += re[nyq] * re[nyq] + im[nyq] * im[nyq]
      for (let k = 1; k < nyq; k++) seg[k] += 2 * (re[k] * re[k] + im[k] * im[k])
    }
    let energy = 0
    const energyLo = Math.max(1, Math.ceil(T.noiseFloorMinHz / (sr / win)))
    const energyHi = Math.min(nyq, Math.floor(Math.min(T.noiseFloorMaxHz, sr / 2) / (sr / win)))
    for (let k = 0; k < bins; k++) {
      seg[k] *= scaleSeg
      if (!(seg[k] > 0)) seg[k] = 0
      psd[k] += seg[k]
      if (k >= energyLo && k <= energyHi) energy += seg[k]
    }
    if (energy <= T.silencePower) continue
    if (quietCount < keepQuiet) {
      quietRows.set(seg, quietCount * bins)
      quietEnergy[quietCount] = energy
      quietCount++
      if (quietCount === keepQuiet) {
        maxQuiet = 0
        for (let q = 1; q < quietCount; q++) if (quietEnergy[q] > quietEnergy[maxQuiet]) maxQuiet = q
      }
    } else if (energy < quietEnergy[maxQuiet]) {
      quietRows.set(seg, maxQuiet * bins)
      quietEnergy[maxQuiet] = energy
      maxQuiet = 0
      for (let q = 1; q < quietCount; q++) if (quietEnergy[q] > quietEnergy[maxQuiet]) maxQuiet = q
    }
  }
  for (let k = 0; k < bins; k++) psd[k] /= starts.length
  let noiseSegments = 0
  if (quietCount > 0) {
    let minEnergy = Infinity
    for (let q = 0; q < quietCount; q++) if (quietEnergy[q] < minEnergy) minEnergy = quietEnergy[q]
    const cutoff = Number.isFinite(minEnergy) && minEnergy > 0 ? minEnergy * 4 : Infinity
    for (let q = 0; q < quietCount; q++) {
      if (quietEnergy[q] > cutoff) continue
      const base = q * bins
      for (let k = 0; k < bins; k++) noisePsd[k] += quietRows[base + k]
      noiseSegments++
    }
    if (noiseSegments === 0) {
      for (let q = 0; q < quietCount; q++) {
        const base = q * bins
        for (let k = 0; k < bins; k++) noisePsd[k] += quietRows[base + k]
      }
      noiseSegments = quietCount
    }
    for (let k = 0; k < bins; k++) noisePsd[k] /= noiseSegments
  }
  return { win, hop, segments: starts.length, noiseSegments, binHz: sr / win, psd, noisePsd }
}

function estimateNoiseFloor(psd: Float64Array, binHz: number, sr: number, segments: number, rmsDbfs: number | null): NoiseFloorReport {
  const bins = psd.length
  const maxHz = Math.min(T.noiseFloorMaxHz, sr / 2)
  const values: number[] = []
  for (let k = 1; k < bins; k++) {
    const hz = k * binHz
    if (hz >= T.noiseFloorMinHz && hz <= maxHz) values.push(psd[k])
  }
  if (!values.length) for (let k = 1; k < bins; k++) values.push(psd[k])
  const shape = Math.max(1, segments)
  const z = -0.8416212335729143 // standard normal 0.2 quantile
  const wh = 1 - 1 / (9 * shape) + z / (3 * Math.sqrt(shape))
  const gammaQuantile = Math.max(1e-6, wh * wh * wh)
  const method = `Welch PSD (Hann, 50% overlap, channel-averaged; quietest up to 16 segments) in ${round(T.noiseFloorMinHz, 2)}..${round(maxHz, 2)} Hz. `
    + `q=${T.noiseFloorQuantile} bin quantile scaled by in-band bin count; Gamma(${Math.max(1, segments)})-quantile bias correction (Wilson-Hilferty). Segments are ranked by in-band power; silent and >6 dB above quietest segments are excluded.`
  if (!values.length) return { dbfs: null, snrDb: null, quantile: T.noiseFloorQuantile, minHz: T.noiseFloorMinHz,
    maxHz: round(maxHz, 2), bins: 0, method }
  values.sort((a, b) => a - b)
  const pos = T.noiseFloorQuantile * (values.length - 1)
  const lo = Math.floor(pos), hi = Math.ceil(pos)
  const q = lo === hi ? values[lo] : values[lo] + (values[hi] - values[lo]) * (pos - lo)
  const corrected = (q * values.length) / gammaQuantile
  let dbfs: number | null = null
  if (corrected > 0 && Number.isFinite(corrected)) dbfs = Math.max(T.psdFloorDbfs, round(10 * Math.log10(corrected), 2))
  const snrDb = dbfs !== null && rmsDbfs !== null ? round(rmsDbfs - dbfs, 2) : null
  return { dbfs, snrDb, quantile: T.noiseFloorQuantile, minHz: T.noiseFloorMinHz,
    maxHz: round(maxHz, 2), bins: values.length, method }
}

function median(values: number[]): number | null {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const m = values.length >> 1
  return values.length % 2 ? values[m] : 0.5 * (values[m - 1] + values[m])
}

function analyzeHum(psd: Float64Array, binHz: number, sr: number): HumReport {
  const half = psd.length - 1
  const maxHz = Math.min(T.humMaxHz, sr / 2)
  const method = `Welch PSD searched within +/-1 bin at 50/60 Hz families up to harmonic ${T.humMaxHarmonics} `
    + `(<= ${round(maxHz, 2)} Hz). A harmonic counts when peak-bin power exceeds the local median (offsets 4..12 bins) `
    + `by >= ${T.humProminenceDb} dB and component level >= ${T.humMinDbfs} dBFS. Family detected when its fundamental `
    + `counts or >= ${T.humHarmonicsMinHits} harmonics count; highest weighted-prominence family is reported.`
  const candidates: HumCandidate[] = []
  for (const baseHz of T.humFrequenciesHz) {
    const harmonics: HumHarmonic[] = []
    let hits = 0, score = 0
    for (let h = 1; h <= T.humMaxHarmonics; h++) {
      const hz = baseHz * h
      if (hz > maxHz) break
      const center = Math.round(hz / binHz)
      if (center < 1 || center > half) break
      const lo = Math.max(1, center - 1), hi = Math.min(half, center + 1)
      let peakBin = lo, peak = psd[lo]
      for (let k = lo + 1; k <= hi; k++) if (psd[k] > peak) { peak = psd[k]; peakBin = k }
      const neighborhood: number[] = []
      for (let d = 4; d <= 12; d++) {
        if (peakBin - d >= 1) neighborhood.push(psd[peakBin - d])
        if (peakBin + d <= half) neighborhood.push(psd[peakBin + d])
      }
      const floor = median(neighborhood)
      const localMax = peak > 0 && (peakBin <= 1 || peak >= psd[peakBin - 1]) && (peakBin >= half || peak >= psd[peakBin + 1])
      const component = peak + (peakBin > 1 ? psd[peakBin - 1] : 0) + (peakBin < half ? psd[peakBin + 1] : 0)
      const levelDbfs = powerDb(component)
      const floorDbfs = floor !== null && floor > 0 ? powerDb(floor) : null
      let prominence: number | null = null
      if (peak > 0 && localMax) prominence = floor !== null && floor > 0 ? Math.min(120, 10 * Math.log10(peak / floor)) : 120
      let measuredHz: number | null = null
      if (peak > 0) {
        let offset = 0
        if (peakBin > 0 && peakBin < half) {
          const a = Math.log(Math.max(psd[peakBin - 1], 1e-30))
          const b = Math.log(Math.max(peak, 1e-30))
          const c = Math.log(Math.max(psd[peakBin + 1], 1e-30))
          const denom = a - 2 * b + c
          if (denom < 0) offset = Math.max(-1, Math.min(1, (0.5 * (a - c)) / denom))
        }
        measuredHz = round((peakBin + offset) * binHz, 2)
      }
      const detected = prominence !== null && prominence >= T.humProminenceDb
        && levelDbfs !== null && levelDbfs >= T.humMinDbfs
      if (detected) {
        hits++
        score += (prominence as number) / Math.sqrt(h)
      }
      harmonics.push({
        harmonic: h, hz: round(hz, 2), measuredHz,
        levelDbfs: levelDbfs === null ? null : round(levelDbfs, 2),
        floorDbfs: floorDbfs === null ? null : round(floorDbfs, 2),
        prominenceDb: prominence === null ? null : round(prominence, 2),
        detected,
      })
    }
    const fundamentalDetected = harmonics[0]?.detected ?? false
    candidates.push({ baseHz, scoreDb: round(score, 2), hits, fundamentalDetected,
      detected: fundamentalDetected || hits >= T.humHarmonicsMinHits, harmonics })
  }
  let best: HumCandidate | null = null
  for (const c of candidates) {
    if (!best) { best = c; continue }
    if (c.detected !== best.detected) { if (c.detected) best = c; continue }
    if (c.scoreDb > best.scoreDb) best = c
  }
  const allProm = candidates.flatMap(c => c.harmonics.map(h => h.prominenceDb)).filter((x): x is number => x !== null)
  const maxProminenceDb = allProm.length ? Math.max(...allProm) : null
  const harmonics = best?.harmonics ?? []
  return {
    detected: best?.detected ?? false,
    frequencyHz: best?.detected ? best.baseHz : null,
    fundamentalDetected: best?.detected ? best.fundamentalDetected : false,
    maxProminenceDb: maxProminenceDb === null ? null : round(maxProminenceDb, 2),
    harmonics,
    candidates,
    method,
    advisory: true,
  }
}

// ---- Diagnostics ------------------------------------------------------------

function diagnoseInternal(channels: Stereo, sr: number, n: number): AudioDiagnosis {
  const chCount = channels.length
  let sumSq = 0, peak = 0
  const dcPer: number[] = []
  const clipCh: ClipChannel[] = []
  let totalClipped = 0, totalMaxRun = 0
  for (const ch of channels) {
    let sum = 0, chClipped = 0, run = 0, maxRun = 0
    for (let i = 0; i < n; i++) {
      const v = ch[i]
      sum += v
      sumSq += v * v
      const a = Math.abs(v)
      if (a > peak) peak = a
      if (a >= T.clippingAbs) {
        chClipped++; totalClipped++
        run++
        if (run > maxRun) maxRun = run
      } else run = 0
    }
    if (maxRun > totalMaxRun) totalMaxRun = maxRun
    dcPer.push(n ? round(sum / n, 6) : 0)
    clipCh.push({ clippedSamples: chClipped, clippedShare: n ? round(chClipped / n, 6) : 0, maxRun })
  }
  const rms = n ? Math.sqrt(sumSq / (n * chCount)) : 0
  const rmsDbfs = rms > 0 ? round(20 * Math.log10(rms), 2) : null
  const peakDbfs = peak > 0 ? round(20 * Math.log10(peak), 2) : null
  const dcMax = dcPer.reduce((m, x) => Math.max(m, Math.abs(x)), 0)
  const clipping: ClippingReport = {
    detected: totalClipped >= T.clippingMinSamples,
    clippedSamples: totalClipped,
    clippedShare: n ? round(totalClipped / (n * chCount), 6) : 0,
    maxRun: totalMaxRun,
    perChannel: clipCh,
  }
  const welch = welchPsd(channels, sr, n)
  const psdDbfs = Array.from(welch.psd, p => p > 0
    ? Math.max(T.psdFloorDbfs, round(10 * Math.log10(p), 2))
    : T.psdFloorDbfs)
  const noiseFloor = estimateNoiseFloor(welch.noisePsd, welch.binHz, sr, welch.noiseSegments, rmsDbfs)
  const hum = analyzeHum(welch.psd, welch.binHz, sr)
  const dc: DcReport = { perChannel: dcPer, maxAbs: round(dcMax, 6) }

  const evidence: RestorationEvidence[] = [
    {
      id: "restoration.dcOffset", metric: "maxAbsChannelMean", unit: "linear", comparison: "|x|>=",
      threshold: T.dcOffsetAbs, value: dc.maxAbs,
      status: dc.maxAbs >= T.dcOffsetAbs ? "warn" : "pass", advisory: true,
      reason: "A channel mean departs from zero; DC can waste headroom and click at edits.",
      check: "Inspect excitation, waveshaping and envelopes at the source before removing DC.",
    },
    {
      id: "restoration.clipping", metric: "clippedSamples", unit: "samples", comparison: ">=",
      threshold: T.clippingMinSamples, value: totalClipped,
      status: totalClipped >= T.clippingMinSamples ? "warn" : "pass", advisory: true,
      reason: `At least one sample reaches the clipping marker |x| >= ${T.clippingAbs}.`,
      check: "Audition clipped runs at maxRun and lower gain before any restoration; denoising cannot rebuild flattened peaks.",
    },
    {
      id: "restoration.noiseFloor", metric: "noiseFloorDbfs", unit: "dBFS", comparison: ">",
      threshold: T.noiseFloorWarnDbfs, value: noiseFloor.dbfs,
      status: noiseFloor.dbfs === null ? "unknown" : noiseFloor.dbfs > T.noiseFloorWarnDbfs ? "warn" : "pass",
      advisory: true,
      reason: `Estimated broadband noise floor is above ${T.noiseFloorWarnDbfs} dBFS.`,
      check: "Confirm whether the floor is tape/room/electronic noise or intentional texture; audition denoiseAudio at modest strength.",
    },
    {
      id: "restoration.hum", metric: "detected", unit: "boolean", comparison: ">=",
      threshold: 1, value: rmsDbfs === null ? null : hum.detected ? 1 : 0,
      status: rmsDbfs === null ? "unknown" : hum.detected ? "warn" : "pass",
      advisory: true,
      reason: `A 50/60 Hz harmonic family has a fundamental or >= ${T.humHarmonicsMinHits} harmonics at >= ${T.humProminenceDb} dB over the local floor and >= ${T.humMinDbfs} dBFS.`,
      check: "Check grounding, power supplies and cable routing; if the hum is intentional musical content, keep it.",
    },
  ]

  return {
    analyzer: "restoration-v1",
    advisory: true,
    sampleRate: sr,
    channelCount: chCount,
    frames: n,
    durationMs: round((n * 1000) / sr, 2),
    rmsDbfs,
    peakDbfs,
    dc,
    clipping,
    noiseFloor,
    hum,
    welch: {
      windowSize: welch.win,
      hopSize: welch.hop,
      segments: welch.segments,
      binHz: round(welch.binHz, 4),
      psdFloorDbfs: T.psdFloorDbfs,
      psdDbfs,
      method: "Welch PSD: periodic Hann window, 50% overlap, channel-averaged one-sided power, normalized so bins sum to mean square. psdDbfs floors unmeasurable bins at psdFloorDbfs.",
    },
    thresholds: { ...T, humFrequenciesHz: [...T.humFrequenciesHz] },
    evidence,
  }
}

/** Measure hum/harmonics (Welch PSD), DC offset, clipping and broadband noise floor.
 *  Pure: caller buffers are only read. Findings are advisory evidence with disclosed thresholds. */
export function diagnoseAudio(channels: Float32Array[], sampleRate: number): AudioDiagnosis {
  const { channels: ch, sr, n } = validate(channels, sampleRate)
  return diagnoseInternal(ch, sr, n)
}

// ---- Adaptive spectral denoise ---------------------------------------------

const maxInt = (a: number, b: number): number => (a > b ? a : b)

function denoiseWindow(sr: number): number {
  return Math.min(2048, Math.max(256, pow2Round(sr * 0.04)))
}

interface NoiseStats {
  noise: Float64Array
  frames: number
  usedFrames: number
  silentFrames: number
}

function estimateQuietProfile(channels: Stereo, means: number[], n: number, win: number, hop: number): NoiseStats {
  const bins = (win >> 1) + 1
  const half = win >> 1
  const pad = win >> 1
  const frames = maxInt(1, Math.ceil((n + pad) / hop))
  const framesWanted = T.denoiseQuietFrames
  const rows = new Float64Array(framesWanted * bins)
  const energyOf = new Float64Array(framesWanted)
  const { hann, sumHann2 } = getWindows(win)
  const res = channels.map(() => new Float64Array(win))
  const ims = channels.map(() => new Float64Array(win))
  const power = new Float64Array(bins)
  const scale = 1 / (channels.length * win * sumHann2)
  let used = 0, maxRow = 0, silent = 0

  for (let f = 0; f < frames; f++) {
    const start = f * hop - pad
    power.fill(0)
    for (let c = 0; c < channels.length; c++) {
      const re = res[c], im = ims[c], ch = channels[c]
      for (let j = 0; j < win; j++) {
        const i = start + j
        re[j] = i >= 0 && i < n ? (ch[i] - means[c]) * hann[j] : 0
        im[j] = 0
      }
      fft(re, im, false)
      power[0] += re[0] * re[0] + im[0] * im[0]
      power[half] += re[half] * re[half] + im[half] * im[half]
      for (let b = 1; b < half; b++) power[b] += 2 * (re[b] * re[b] + im[b] * im[b])
    }
    let energy = 0
    for (let b = 0; b < bins; b++) {
      power[b] *= scale
      energy += power[b]
    }
    if (energy <= T.silencePower) { silent++; continue }
    if (used < framesWanted) {
      rows.set(power, used * bins)
      energyOf[used] = energy
      used++
      if (used === framesWanted) {
        maxRow = 0
        for (let r = 1; r < used; r++) if (energyOf[r] > energyOf[maxRow]) maxRow = r
      }
    } else if (energy < energyOf[maxRow]) {
      rows.set(power, maxRow * bins)
      energyOf[maxRow] = energy
      maxRow = 0
      for (let r = 1; r < used; r++) if (energyOf[r] > energyOf[maxRow]) maxRow = r
    }
  }
  const noise = new Float64Array(bins)
  if (used > 0) {
    for (let r = 0; r < used; r++) {
      const base = r * bins
      for (let b = 0; b < bins; b++) noise[b] += rows[base + b]
    }
    for (let b = 0; b < bins; b++) noise[b] /= used
  }
  return { noise, frames, usedFrames: used, silentFrames: silent }
}

function bypassProcessing(strength: number, floorDb: number, win: number, hop: number, frames: number,
  reason: DenoiseProcessing["reason"]): DenoiseProcessing {
  return {
    bypassed: true, reason, strength, floorDb, windowSize: win, hopSize: hop,
    frames, noiseProfileFrames: 0, tonalProtectedBins: 0, onsetProtectedFrames: 0, edgeProtectedFrames: 0, silentFrames: 0,
    rmsBeforeDbfs: null, rmsAfterDbfs: null,
    method: "Exact copy bypass; no STFT reconstruction.",
  }
}

/** Adaptive stereo-linked spectral denoise. Pure offline: returns new buffers with the same
 *  channel count and frame length. strength=0 is an exact sample-for-sample bypass.
 *  The noise profile comes from the quietest frames; tonal peaks and onset frames keep gain 1;
 *  both stereo channels receive the same real gain per time-frequency bin. */
export function denoiseAudio(channels: Float32Array[], sampleRate: number, options?: DenoiseOptions): DenoiseResult {
  const { channels: input, sr, n } = validate(channels, sampleRate)
  const { strength, floorDb } = parseOptions(options)
  const diagnosis = diagnoseInternal(input, sr, n)
  const win = denoiseWindow(sr)
  const hop = win >> 2
  const pad = win >> 1
  const frames = n ? maxInt(1, Math.ceil((n + pad) / hop)) : 0
  const copy = (): Stereo => input.map(c => c.slice())

  const finish = (outChannels: Stereo, reason: DenoiseProcessing["reason"], extra?: Partial<DenoiseProcessing>): DenoiseResult => {
    let sumSq = 0
    for (const ch of outChannels) for (let i = 0; i < ch.length; i++) sumSq += ch[i] * ch[i]
    const rms = n ? Math.sqrt(sumSq / (n * outChannels.length)) : 0
    const rmsAfterDbfs = rms > 0 ? round(20 * Math.log10(rms), 2) : null
    const processed = reason === null
    const base = bypassProcessing(strength, floorDb, win, hop, frames, reason)
    return {
      ...diagnosis,
      channels: outChannels,
      processing: {
        ...base,
        ...(processed ? {
          bypassed: false,
          method: "Stereo-linked STFT Wiener gain on DC-centered audio (Hann analysis/synthesis, 75% overlap, COLA normalized; DC restored exactly): quiet-frame noise profile, decision-directed SNR, tonal and onset guards, spectral gain floor.",
        } : {}),
        ...extra,
        rmsBeforeDbfs: diagnosis.rmsDbfs,
        rmsAfterDbfs,
      },
    }
  }

  if (strength === 0) return finish(copy(), "strength-zero")
  if (n === 0) return finish(copy(), "empty")
  if (frames < T.denoiseMinFrames) return finish(copy(), "too-short")

  const means = input.map(ch => {
    let sum = 0
    for (let i = 0; i < n; i++) sum += ch[i]
    return sum / n
  })
  const profile = estimateQuietProfile(input, means, n, win, hop)
  if (profile.usedFrames === 0) return finish(copy(), "silence")
  if (profile.usedFrames < 2) return finish(copy(), "noise-profile")

  const out: Stereo = input.map(() => new Float32Array(n))
  const bins = (win >> 1) + 1
  const half = win >> 1
  const { hann, sumHann2 } = getWindows(win)
  const chCount = input.length
  const scale = 1 / (chCount * win * sumHann2)
  const re = input.map(() => new Float64Array(win))
  const im = input.map(() => new Float64Array(win))
  const ola = input.map(() => new Float64Array(win))
  const norm = new Float64Array(win)
  const power = new Float64Array(bins)
  const gain = new Float64Array(bins)
  const prevGain = new Float64Array(bins)
  const prevGamma = new Float64Array(bins).fill(1)
  const tonal = new Uint8Array(bins)
  const tonalPrev = new Uint8Array(bins)
  const noise = profile.noise
  const floorLin = 10 ** (floorDb / 20)
  const alpha = 0.98
  let done = 0
  let slowPower = 0, onsetHold = 0
  let tonalProtectedBins = 0, onsetProtectedFrames = 0, edgeProtectedFrames = 0, silentFrames = 0
  const emit = (until: number) => {
    for (let p = done; p < until; p++) {
      const idx = p & (win - 1)
      const i = p - pad
      if (i >= 0 && i < n && norm[idx] > 0) {
        for (let c = 0; c < chCount; c++) out[c][i] = ola[c][idx] / norm[idx] + means[c]
      }
      norm[idx] = 0
      for (let c = 0; c < chCount; c++) ola[c][idx] = 0
    }
    done = until
  }

  for (let f = 0; f < frames; f++) {
    const start = f * hop
    const paddedStart = start - pad
    emit(start)
    for (let c = 0; c < chCount; c++) {
      const r = re[c], ii = im[c], ch = input[c]
      for (let j = 0; j < win; j++) {
        const i = paddedStart + j
        r[j] = i >= 0 && i < n ? (ch[i] - means[c]) * hann[j] : 0
        ii[j] = 0
      }
      fft(r, ii, false)
    }
    power.fill(0)
    for (let c = 0; c < chCount; c++) {
      const r = re[c], ii = im[c]
      power[0] += r[0] * r[0] + ii[0] * ii[0]
      power[half] += r[half] * r[half] + ii[half] * ii[half]
      for (let b = 1; b < half; b++) power[b] += 2 * (r[b] * r[b] + ii[b] * ii[b])
    }
    let energy = 0
    for (let b = 0; b < bins; b++) {
      power[b] *= scale
      energy += power[b]
    }
    gain.fill(1)

    if (energy <= T.silencePower) {
      silentFrames++
    } else {
      tonal.fill(0)
      for (let b = 2; b < half - 1; b++) {
        const v = power[b]
        if (v < power[b - 1] || v < power[b + 1]) continue
        let local = 0, count = 0
        for (let d = 2; d <= 5; d++) {
          if (b - d >= 1) { local += power[b - d]; count++ }
          if (b + d <= half - 1) { local += power[b + d]; count++ }
        }
        if (count > 0 && v > T.tonalGuardRatio * (local / count)) {
          for (let q = Math.max(1, b - 2); q <= Math.min(half - 1, b + 2); q++) tonal[q] = 1
        }
      }
      let protectOnset = f < 2
      if (f > 0 && energy > slowPower * T.onsetJumpRatio) onsetHold = T.onsetHoldFrames
      if (onsetHold > 0) { protectOnset = true; onsetHold-- }
      if (f === 0) slowPower = energy
      else slowPower += (energy > slowPower ? 0.08 : 0.25) * (energy - slowPower)
      const edge = paddedStart < 0 || paddedStart + win > n
      if (edge) edgeProtectedFrames++
      if (protectOnset) onsetProtectedFrames++

      for (let b = 1; b < half; b++) {
        const nz = noise[b] > 1e-24 ? noise[b] : 1e-24
        const gamma = power[b] / nz
        const xi = alpha * prevGain[b] * prevGain[b] * prevGamma[b] + (1 - alpha) * Math.max(gamma - 1, 0)
        let core = xi / (1 + xi)
        if (core < floorLin) core = floorLin
        prevGain[b] = core
        prevGamma[b] = gamma
        // A tonal guard needs persistence in this or an adjacent bin, so random
        // noise peaks are not protected while sustained/drifting tones are.
        const tonalGuard = tonal[b] !== 0 && (tonalPrev[b] !== 0 || (b > 1 && tonalPrev[b - 1] !== 0)
          || (b + 1 < half && tonalPrev[b + 1] !== 0))
        if (tonalGuard) tonalProtectedBins++
        const guarded = tonalGuard || protectOnset || edge
        const g = guarded ? 1 : core
        gain[b] = 1 - strength * (1 - g)
      }
      tonalPrev.set(tonal)
    }

    for (let c = 0; c < chCount; c++) {
      const r = re[c], ii = im[c]
      for (let b = 1; b < half; b++) {
        const g = gain[b]
        if (g !== 1) {
          r[b] *= g; ii[b] *= g
          const mirror = win - b
          r[mirror] *= g; ii[mirror] *= g
        }
      }
      fft(r, ii, true)
    }

    for (let j = 0; j < win; j++) {
      const idx = (start + j) & (win - 1)
      const w = hann[j]
      norm[idx] += w * w
      for (let c = 0; c < chCount; c++) ola[c][idx] += re[c][j] * w
    }
  }
  emit(done + win)

  return finish(out, null, {
    tonalProtectedBins, onsetProtectedFrames, edgeProtectedFrames, silentFrames,
    noiseProfileFrames: profile.usedFrames,
  })
}
