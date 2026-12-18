import { BAND_EDGES_HZ, magnitudes, TONE_WIN } from "./perception.ts"
import { tickToFrame, type ExpandedNote } from "./score.ts"

export type TickToFrame = (tick: number) => number

const round = (x: number) => +x.toFixed(5)
const powerDb = (p: number) => p > 0 ? +(10 * Math.log10(p)).toFixed(2) : null
const ratioDb = (x: number, ref: number) => ref > 0 ? powerDb(x / ref) : null

// One fixed, half-overlapped FFT window per stereo tap. A padded first and
// last window also capture attacks at the boundaries of short A/B selections.
export class BandMeter {
  private buffer = [new Float32Array(TONE_WIN), new Float32Array(TONE_WIN)]
  private cursor = TONE_WIN / 2
  private bins: number[]
  private powers: number[]
  private energy = 0
  private frames = 0
  private done = false
  constructor(private sr: number) {
    this.bins = BAND_EDGES_HZ.filter(hz => hz < sr / 2)
    this.powers = Array(this.bins.length + 1).fill(0)
  }

  private frame() {
    const mag = magnitudes(this.buffer, 0, TONE_WIN)
    let band = 0
    for (let k = 0; k < mag.length; k++) {
      while (band < this.bins.length && k * this.sr / TONE_WIN >= this.bins[band]) band++
      this.powers[band] += mag[k] ** 2 * (k === 0 || k === mag.length - 1 ? 1 : 2)
    }
    for (const c of this.buffer) c.copyWithin(0, TONE_WIN / 2)
    this.cursor = TONE_WIN / 2
  }

  push(ch: Float32Array[]) {
    if (this.done) throw Error("Band meter already finished")
    for (let i = 0; i < ch[0].length;) {
      const n = Math.min(TONE_WIN - this.cursor, ch[0].length - i)
      for (let k = 0; k < 2; k++) {
        const input = ch[k] ?? ch[0]
        this.buffer[k].set(input.subarray(i, i + n), this.cursor)
        for (let j = i; j < i + n; j++) this.energy += input[j] ** 2
      }
      this.frames += n
      i += n; this.cursor += n
      if (this.cursor === TONE_WIN) this.frame()
    }
  }

  finish(gainDb = 0) {
    if (!this.done) {
      const partial = this.cursor > TONE_WIN / 2
      for (const c of this.buffer) c.fill(0, this.cursor)
      this.frame()
      if (partial) {
        for (const c of this.buffer) c.fill(0, this.cursor)
        this.frame()
      }
      this.done = true
    }
    const total = this.powers.reduce((a, b) => a + b, 0)
    const scale = gainDb === 0 ? 1 : 10 ** (gainDb / 10)
    return this.powers.map((p, i) => ({
      loHz: this.bins[i - 1] ?? 0, hiHz: this.bins[i] ?? this.sr / 2,
      share: total ? round(p / total) : null,
      rmsDbfs: total ? powerDb(this.energy * scale / (2 * this.frames) * p / total) : null,
    }))
  }
}

export function bandDifference(full: Float32Array[], cut: Float32Array[], sr: number) {
  const measure = (ch: Float32Array[]) => {
    const meter = new BandMeter(sr)
    meter.push(ch)
    return meter.finish()
  }
  const a = measure(full), b = measure(cut)
  const residual = measure(full.map((ch, k) => ch.map((x, i) => x - cut[k][i])))
  return a.map(({ loHz, hiHz, rmsDbfs: fullDbfs }, i) => {
    const withoutDbfs = b[i].rmsDbfs, differenceDbfs = residual[i].rmsDbfs
    return { loHz, hiHz, fullDbfs, withoutDbfs, differenceDbfs,
      fullMinusWithoutDb: fullDbfs !== null && withoutDbfs !== null ? round(fullDbfs - withoutDbfs) : null,
      differenceVsFullDb: fullDbfs !== null && differenceDbfs !== null ? round(differenceDbfs - fullDbfs) : null }
  })
}

/** Local maxima separated by at least a Hann main lobe. A peak is not
 * necessarily a resonant mode or the fundamental of the instrument. */
export function spectralPeaks(power: Float64Array, sr: number, limit = 5) {
  const binHz = sr / ((power.length - 1) * 2)
  const candidates: number[] = []
  for (let k = 1; k < power.length - 1; k++)
    if (power[k] > power[k - 1] && power[k] >= power[k + 1]) candidates.push(k)
  candidates.sort((a, b) => power[b] - power[a])
  const peaks: number[] = []
  for (const k of candidates) {
    if (power[k] < power[candidates[0]] * 1e-6) break
    if (peaks.every(p => Math.abs(k - p) > 2)) peaks.push(k)
    if (peaks.length >= limit) break
  }
  return peaks.map(k => {
    const a = Math.log(power[k - 1] + 1e-40), b = Math.log(power[k] + 1e-40), c = Math.log(power[k + 1] + 1e-40)
    const offset = (a - c) / (2 * (a - 2 * b + c)) || 0
    return { hz: +((k + offset) * binHz).toFixed(2), relativeDb: ratioDb(power[k], power[peaks[0]]) }
  })
}

function partials(ch: Float32Array[], sr: number, start: number, win: number, hz: number) {
  const mag = magnitudes(ch, start, win)
  const power = mag.map(v => v * v)
  const bin = sr / win
  const total = power.reduce((sum, p, k) => k ? sum + p : sum, 0)
  const energy: number[] = []
  for (let h = 1; h <= 12 && h * hz < sr / 2; h++) {
    const width = Math.min(hz * 0.45, Math.max(bin * 2, h * hz * 0.025))
    const lo = Math.max(1, Math.ceil((h * hz - width) / bin))
    const hi = Math.min(power.length - 1, Math.floor((h * hz + width) / bin))
    let sum = 0
    for (let k = lo; k <= hi; k++) sum += power[k]
    energy.push(sum)
  }
  const f = energy[0] ?? 0
  const overtones = energy.slice(1).reduce((sum, p) => sum + p, 0)
  return { atMs: Math.round(start * 1000 / sr), windowMs: Math.round(win * 1000 / sr), expectedHz: round(hz),
    fundamentalShare: total ? round(f / total) : null,
    upperPartialShare: total ? round(overtones / total) : null,
    harmonicDbRelativeToFundamental: total && f / total >= 0.01 ? energy.map(e => ratioDb(e, f)) : null,
    peaks: spectralPeaks(power, sr, 3) }
}

export function harmonicProfile(ch: Float32Array[], sr: number, bpm: number | TickToFrame, notes: ExpandedNote[], limit = 8) {
  const toFrame: TickToFrame = typeof bpm === "function" ? bpm : (tick) => tickToFrame(tick, bpm, sr)
  const sorted = [...notes].sort((a, b) => a.at - b.at)
  let heldUntil = 0, overlapping = 0, short = 0
  const candidates: { n: ExpandedNote; hz: number; start: number; end: number; win: number }[] = []
  for (const [i, n] of sorted.entries()) {
    const endTick = n.at + n.duration
    const chord = n.at < heldUntil || sorted[i + 1]?.at < endTick
    heldUntil = Math.max(heldUntil, endTick)
    if (chord) { overlapping++; continue }
    const start = toFrame(n.at)
    const end = Math.min(ch[0].length, toFrame(endTick))
    const hz = 440 * 2 ** ((n.pitch - 69) / 12)
    const range = n.bendCents ? [n.bendCents.from, n.bendCents.to] : [0]
    const minHz = hz * 2 ** (Math.min(...range) / 1200)
    const maxHz = hz * 2 ** (Math.max(...range) / 1200)
    const win = 2 ** Math.ceil(Math.log2(Math.max(1024, 6 * sr / minHz, Math.min(4096, (end - start) / 2))))
    if (win > 16384 || win > end - start || maxHz >= sr / 2) { short++; continue }
    candidates.push({ n, hz, start, end, win })
  }
  const count = Math.min(limit, candidates.length)
  const observations = Array.from({ length: count }, (_, i) => {
    const { n, hz, start, end, win } = candidates[Math.round(i * (candidates.length - 1) / Math.max(1, count - 1))]
    const at = (frame: number) => {
      const bend = n.bendCents
      if (!bend) return partials(ch, sr, frame, win, hz)
      const first = toFrame(n.at + (bend.at ?? 0)) - start
      const last = toFrame(n.at + (bend.at ?? 0) + bend.ticks) - start
      const t = Math.min(1, Math.max(0, (frame + win / 2 - start - first) / Math.max(1, last - first)))
      return partials(ch, sr, frame, win, hz * 2 ** ((bend.from + t * (bend.to - bend.from)) / 1200))
    }
    return { pitch: n.pitch, velocity: n.velocity, expectedHz: round(hz),
      early: at(start), late: end - start >= 2 * win ? at(end - win) : null }
  })
  const recurring: { hz: number; pitches: number[] }[] = []
  const peaks = observations.flatMap(o => (o.late ?? o.early).peaks.map(p => ({ hz: p.hz, pitch: o.pitch })))
  for (const { hz } of peaks) {
    const close = (f: number) => Math.abs(f - hz) <= Math.max(3, hz * 0.015)
    if (recurring.some(p => close(p.hz))) continue
    const pitches = [...new Set(peaks.filter(p => close(p.hz)).map(p => p.pitch))]
    if (pitches.length >= 2) recurring.push({ hz, pitches })
  }
  return { observations, overlapping, short, eligible: candidates.length, recurringPeaks: recurring,
    interpretation: "Peaks shared across pitches may be body modes or common harmonics. Confirm with an impulse. Compare velocity and early/late energy before changing excitation.",
    method: "Hann windows within isolated gates; MIDI pitch (A4=440) adjusted for bendCents at each window center. H1..12 are energy near multiples. Tails, fast bends, noise and inharmonic modes can overlap. Null means insufficient evidence." }
}
