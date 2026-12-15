// Relative audibility at the output, not a calibrated listening test.
import { EarBank, Masker, MaskingEvidence } from "./hearing.ts"
import { listenWindow } from "./listening.ts"
import { magnitudes } from "./perception.ts"
import { judge } from "./rules.ts"

const win = 2048, hop = win / 2
const db = (power: number) => power > 0 ? +(10 * Math.log10(power)).toFixed(2) : null
const share = (value: number, total: number) => total > 0 ? +(value / total).toFixed(4) : null
const ms = (frame: number, sr: number) => +(frame * 1000 / sr).toFixed(2)

function power(ch: Float32Array, center: number) {
  const bins = magnitudes([ch], center - hop, win)
  for (let i = 0; i < bins.length; i++) bins[i] *= bins[i]
  return bins
}

// Compare corresponding channels separately: a hard-left layer should not
// be hidden by a hard-right masker until the listener folds down to mono.
export function exposure(target: Float32Array[], rest: Float32Array[], sr: number) {
  const bank = new EarBank(sr, win)
  const maskers = rest.map(() => new Masker(bank, hop * 1000 / sr))
  const evidence = new MaskingEvidence()
  const n = target[0].length
  let energy = 0, bed = 0, active = 0, exposed = 0
  const windows = []
  for (let i = 0; i < n; i += hop) {
    let sum = 0, above = 0
    for (let k = 0; k < target.length; k++) {
      const part = bank.excitation(power(target[k], i))
      const masker = maskers[k].advance(power(rest[k], i))
      evidence.add(part, masker, bank, ms(i, sr))
      for (let j = 0; j < part.length; j++) {
        sum += part[j]
        if (part[j] > masker.threshold[j]) above += part[j]
      }
    }
    windows.push({ atMs: ms(i, sr), sum, above })
  }
  for (let k = 0; k < target.length; k++) for (let i = 0; i < n; i++) {
    energy += target[k][i] ** 2
    bed += rest[k][i] ** 2
  }
  const peak = windows.reduce((p, w) => Math.max(p, w.sum), 0)
  const floor = Math.max(peak * 1e-4, target.length * 0.1875 * win * win * 1e-8)
  const moments = []
  for (const w of windows) if (w.sum >= floor) {
    active++
    if (w.above >= w.sum / 2) exposed++
    moments.push({ atMs: w.atMs, exposedShare: share(w.above, w.sum)! })
  }
  const risk = evidence.report()
  const level = db(energy / (n * target.length))
  const relative = bed ? db(energy / bed) : null
  const masked = judge("audibility.masked", active ? risk.atRiskShare : null)
  const quiet = judge("audibility.quiet", relative)
  const observation = !energy ? "no change" : !active ? "below analysis floor" :
    masked.status === "warn" ? "likely masked" :
    quiet.status === "warn" ? "low relative level" : "measurable contribution"
  const byShare = moments.sort((a, b) => a.exposedShare - b.exposedShare)
  return { observation, rmsDbfs: level, relativeToRestDb: relative, ...risk,
    activeWindows: active, exposedWindowShare: share(exposed, active),
    mostMasked: byShare[0] ?? null, mostExposed: byShare.at(-1) ?? null,
    evidence: [masked, quiet],
    method: "Per-channel ERB masking vs remaining signal. Times relative to selection. Active above -80 dBFS and within 40 dB of peak window; exposed if >=50% energy clears threshold. Not proof of audibility." }
}

export function audibility(full: Float32Array[], without: Float32Array[], sr: number, profile: string) {
  const filtered = (ch: Float32Array[]) => listenWindow(ch, sr, 0, ch[0].length, profile).signal
  const a = filtered(full), b = filtered(without)
  const result = exposure(a.map((c, k) => c.map((x, i) => x - b[k][i])), b, sr)
  return { profile, ...result, source: "Full minus bypassed master, including downstream gain and phase changes.",
    investigate: result.observation === "no change" ? "Check routing, mute state and send automation." :
      "Compare the most masked and most exposed moments. Check level, register, timing and tails against the intended role." }
}

function midSide(ch: Float32Array[]) {
  if (ch.length === 1) return [ch[0], new Float32Array(ch[0].length)]
  const [l, r] = ch
  return [l.map((v, i) => (v + r[i]) / 2), l.map((v, i) => (v - r[i]) / 2)]
}

/** Map the center of an instrumental. If a separate aligned vocal is
 * supplied, compare its actual mid signal against the instrumental mid. */
export function vocalSpace(ch: Float32Array[], sr: number, lowHz = 250, highHz = 4000, vocal?: Float32Array[]) {
  if (!(lowHz >= 20 && highHz <= sr / 2 && highHz - lowHz >= sr / win))
    throw Error("Choose a vocal band from 20 Hz to Nyquist at least one FFT bin wide")
  const [mid, side] = midSide(ch)
  const first = Math.ceil(lowHz * win / sr), last = Math.min(win / 2, Math.ceil(highHz * win / sr))
  const windows = []
  let total = 0, center = 0, lateral = 0
  const step = Math.round(sr / 4)
  for (let start = 0; start < mid.length; start += step) {
    const end = Math.min(start + step, mid.length)
    let sum = 0, m = 0, s = 0, count = 0
    for (let i = start; i < end; i += hop) {
      const a = power(mid, i), b = power(side, i)
      count++
      for (let k = 1; k < a.length; k++) {
        sum += a[k] + b[k]
        if (k >= first && k < last) { m += a[k]; s += b[k] }
      }
    }
    const scale = 1 / (0.1875 * win * (win - 1) * count)
    const weight = (end - start) * scale
    center += m * weight; lateral += s * weight; total += sum * weight
    windows.push({ fromMs: ms(start, sr), untilMs: ms(end, sr), centerDbfs: db(m * scale),
      centerShareOfBand: share(m, m + s), centerBandShareOfMix: share(m, sum) })
  }
  const ranked = [...windows].sort((a, b) => (b.centerDbfs ?? -Infinity) - (a.centerDbfs ?? -Infinity))
  return { lowHz, highHz, centerDbfs: db(center / mid.length), sideDbfs: db(lateral / mid.length),
    centerShareOfBand: share(center, center + lateral), centerBandShareOfMix: share(center, total),
    busiest: ranked.find(w => w.centerDbfs !== null) ?? null, quietest: ranked.at(-1) ?? null, windows,
    vocalAgainstBed: vocal ? exposure([midSide(vocal)[0]], [mid], sr) : null,
    method: "Instrumental mid=(L+R)/2, side=(L-R)/2. 250 ms windows, selection-relative. Optional vocal comparison uses full-band center signals at supplied levels, not just the selected band. Without a vocal, occupancy alone cannot predict intelligibility.",
    investigate: "Compare verse and hook at the same gain. Use mix and contribution on crowded windows before changing arrangement or EQ." }
}
