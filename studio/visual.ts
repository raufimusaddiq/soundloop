// Contact sheet (PLAN §5): aligned panels on a common timeline, rendered as
// one SVG string. Pure function of numeric analysis data; no render call.
// Views without data are skipped.

import type { Note } from "./types.ts"
import { initWasm, Resvg } from "@resvg/resvg-wasm"
import wasm from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" }
import { logSpectrum, type FingerprintSection } from "./perception.ts"

export interface ContactSheetData {
  title?: string
  /** Shared frame range for all time-axis panels. */
  range: { from: number; to: number }
  /** Min/max envelope over range; sample i spans (i/(n-1)) of the range. Values in [-1, 1]. */
  waveform?: { min: number[]; max: number[] }
  /** Magnitudes, or relative dB when a log axis is provided. Bin 0 = lowest. */
  spectrogram?: { columns: number[][]; axis?: ReturnType<typeof logSpectrum>["axis"] }
  /** Stereo samples over range; drawn as a Lissajous scope. */
  scope?: { left: number[]; right: number[] }
  /** Score notes; at/duration already in frames on the shared range. */
  notes?: Note[]
  /** Energy bands over range; scaled to the largest energy. */
  sections?: { label: string; start: number; end: number; energy: number }[]
}

const W = 720
const H = 120
const PAD = 8
const PLOT_X = PAD
const PLOT_Y = 20
const PLOT_W = W - 2 * PAD
const PLOT_H = H - PLOT_Y - PAD

const esc = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

function num(v: number, what: string): void {
  if (!Number.isFinite(v)) throw new Error(`${what}: expected finite number, got ${String(v)}`)
}

function series(name: string, a: number[]): void {
  if (a.length === 0) throw new Error(`${name}: empty`)
  a.forEach((v, i) => num(v, `${name}[${i}]`))
}

/** Map a frame to plot x, clamped to the plot area. */
function xf(t: { from: number; to: number }, frame: number): number {
  const x = PLOT_X + ((frame - t.from) / (t.to - t.from)) * PLOT_W
  return Math.max(PLOT_X, Math.min(PLOT_X + PLOT_W, x))
}

function validate(d: ContactSheetData): void {
  num(d.range.from, "range.from")
  num(d.range.to, "range.to")
  if (d.range.from >= d.range.to) throw new Error("range.from must be < range.to")
  if (d.waveform) {
    const w = d.waveform
    series("waveform.min", w.min)
    series("waveform.max", w.max)
    if (w.min.length !== w.max.length) throw new Error("waveform.min/max length mismatch")
    w.min.forEach((v, i) => {
      if (v > w.max[i]) throw new Error(`waveform.min[${i}] exceeds max`)
    })
  }
  if (d.spectrogram) {
    const cols = d.spectrogram.columns
    if (cols.length === 0) throw new Error("spectrogram.columns: empty")
    const bins = cols[0].length
    if (bins === 0) throw new Error("spectrogram: zero bins")
    cols.forEach((c, i) => {
      series(`spectrogram.columns[${i}]`, c)
      if (c.length !== bins) throw new Error("spectrogram columns must have equal length")
    })
  }
  if (d.scope) {
    const s = d.scope
    series("scope.left", s.left)
    series("scope.right", s.right)
    if (s.left.length !== s.right.length) throw new Error("scope.left/right length mismatch")
  }
  d.notes?.forEach((n, i) => {
    num(n.at, `notes[${i}].at`)
    num(n.duration, `notes[${i}].duration`)
    if (n.duration <= 0) throw new Error(`notes[${i}].duration must be > 0`)
    if (!Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127)
      throw new Error(`notes[${i}].pitch must be integer 0..127`)
    if (!Number.isInteger(n.velocity) || n.velocity < 1 || n.velocity > 127)
      throw new Error(`notes[${i}].velocity must be integer 1..127`)
  })
  d.sections?.forEach((s, i) => {
    num(s.start, `sections[${i}].start`)
    num(s.end, `sections[${i}].end`)
    num(s.energy, `sections[${i}].energy`)
    if (s.end <= s.start) throw new Error(`sections[${i}].end must be > start`)
    if (s.energy < 0) throw new Error(`sections[${i}].energy must be >= 0`)
  })
}

function panelWaveform(d: ContactSheetData): string {
  const w = d.waveform!
  const midY = PLOT_Y + PLOT_H / 2
  const half = PLOT_H / 2
  const n = w.min.length
  const clip = (v: number): number => midY - Math.max(-1, Math.min(1, v)) * half
  let out = ""
  for (let i = 0; i < n; i++) {
    const x = PLOT_X + ((i + 0.5) / n) * PLOT_W
    out += `M${x.toFixed(1)} ${clip(w.max[i]).toFixed(1)}V${clip(w.min[i]).toFixed(1)}`
  }
  return `<path d="${out}" stroke="#12577d" stroke-width="1.2" fill="none"/>`
}

function panelSpectrogram(d: ContactSheetData): string {
  const cols = d.spectrogram!.columns
  const axis = d.spectrogram!.axis
  if (axis) return logPanel(cols, axis)
  const bins = cols[0].length
  const maxMag = Math.max(...cols.flat(), 0) || 1
  const colW = PLOT_W / cols.length
  const binH = PLOT_H / bins
  let out = ""
  cols.forEach((col, i) => {
    col.forEach((v, j) => {
      const opNum = Math.max(0, v / maxMag)
      if (opNum < 0.01) return // near-zero cells: skip (SVG bloat + Resvg latency)
      const y = PLOT_Y + PLOT_H - (j + 1) * binH
      out += `<rect x="${(PLOT_X + i * colW).toFixed(1)}" y="${y.toFixed(1)}" width="${colW.toFixed(1)}" height="${binH.toFixed(1)}" fill="#222" opacity="${opNum.toFixed(3)}"/>`
    })
  })
  return out
}

// Small vector glyphs keep internally generated plots labelled even in a
// confined CLI with no system fonts. Each hex digit is a row of four pixels.
const glyphs: Record<string, string> = {
  "0":"6999996","1":"2622227","2":"691248f","3":"e11611e","4":"1359f11","5":"f88e11e",
  "6":"688e996","7":"f112244","8":"6996996","9":"6997116",".":"0000002","-":"000f000","/":"0112248",
  A:"699f999",B:"e99e99e",C:"7888887",D:"e99999e",E:"f88e88f",F:"f88e888",G:"788b997",H:"999f999",
  I:"7222227",J:"7111196",K:"99aca99",L:"888888f",M:"9ff9999",N:"9ddb999",O:"6999996",P:"e99e888",
  Q:"69999b7",R:"e99ea99",S:"788611e",T:"7222222",U:"9999996",V:"9999966",W:"9999ff9",X:"9966699",
  Y:"9996222",Z:"f11248f",
}
function label(x: number, y: number, text: string, color = "#253647") {
  let path = ""
  for (const letter of text.toUpperCase()) {
    const rows = glyphs[letter]
    if (rows) for (let i = 0; i < 7; i++) for (let j = 0; j < 4; j++)
      if (parseInt(rows[i], 16) & (8 >> j)) path += `M${Math.round(x) + j} ${Math.round(y) + i}h1v1h-1Z`
    x += 6
  }
  return `<path aria-label="${esc(text).replaceAll('"', "&quot;")}" fill="${color}" d="${path}"/>`
}

const LOG_H = 208
function logPanel(cols: number[][], axis: ReturnType<typeof logSpectrum>["axis"]) {
  const colors = ["#10192e","#182c50","#244575","#23668c","#228995","#37ac9d","#83d1a0","#dfdb73","#ffae4c","#fff8cf"]
  const paths = colors.map(() => "")
  const { rows, highHz, lowHz, floorDb, durationMs } = axis
  cols.forEach((col, i) => col.forEach((value, j) => {
    const color = Math.round((1 - value / floorDb) * (colors.length - 1))
    if (color > 0) paths[color] += `M${i} ${rows - j - 1}h1v1h-1Z`
  }))
  let out = `<rect x="${PLOT_X}" y="${PLOT_Y}" width="${PLOT_W}" height="${LOG_H}" fill="${colors[0]}"/>`
  out += `<g shape-rendering="crispEdges" transform="translate(${PLOT_X} ${PLOT_Y}) scale(${PLOT_W / cols.length} ${LOG_H / rows})">`
  for (let i = 1; i < paths.length; i++) if (paths[i]) out += `<path fill="${colors[i]}" d="${paths[i]}"/>`
  out += "</g>"
  for (const f of [30, 60, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]) {
    if (f < lowHz || f > highHz) continue
    const y = PLOT_Y + LOG_H * Math.log(highHz / f) / Math.log(highHz / lowHz)
    out += `<path d="M${PLOT_X} ${y}h${PLOT_W}" stroke="white" opacity=".18"/>`
    out += `<rect x="${PLOT_X}" y="${y - 5}" width="30" height="11" fill="#10192e"/>`
    out += label(PLOT_X + 3, y - 3, f >= 1000 ? `${f / 1000}K` : `${f}`, "#ffffff")
  }
  for (let i = 0; i <= 8; i++) {
    const x = PLOT_X + PLOT_W * i / 8
    const sec = `${+(durationMs * i / 8000).toFixed(2)}S`
    out += label(Math.min(PLOT_X + PLOT_W - sec.length * 6, x), PLOT_Y + LOG_H + 4, sec)
  }
  out += label(494, 7, `${floorDb} DB`)
  colors.forEach((color, i) => { out += `<rect x="${538 + i * 14}" y="6" width="14" height="9" fill="${color}"/>` })
  return out + label(684, 7, "0 DB")
}

function panelScope(d: ContactSheetData): string {
  const { left, right } = d.scope!
  const maxAbs = Math.max(...left.map(Math.abs), ...right.map(Math.abs)) || 1
  const cx = PLOT_X + PLOT_W / 2
  const cy = PLOT_Y + PLOT_H / 2
  const s = ((Math.min(PLOT_W, PLOT_H) / 2) * 0.95) / maxAbs
  const pts = left.map((l, i) => `${(cx + l * s).toFixed(1)},${(cy - right[i] * s).toFixed(1)}`)
  return `<polyline points="${pts.join(" ")}" fill="none" stroke="#444"/>`
}

function panelNotes(d: ContactSheetData): string {
  let out = ""
  for (const n of d.notes!) {
    const x = xf(d.range, n.at)
    const xEnd = xf(d.range, n.at + n.duration)
    const y = PLOT_Y + (1 - n.pitch / 127) * PLOT_H
    const op = (0.25 + 0.75 * (n.velocity / 127)).toFixed(2)
    out += `<rect x="${x.toFixed(1)}" y="${(y - 1).toFixed(1)}" width="${Math.max(1, xEnd - x).toFixed(1)}" height="2" fill="#333" opacity="${op}"/>`
  }
  return out
}

function panelSections(d: ContactSheetData): string {
  const secs = d.sections!
  const maxE = Math.max(...secs.map((s) => s.energy)) || 1
  let out = ""
  for (const s of secs) {
    const x = xf(d.range, s.start)
    const w = Math.max(0, xf(d.range, s.end) - x)
    const op = (0.15 + 0.6 * (s.energy / maxE)).toFixed(2)
    out += `<rect x="${x.toFixed(1)}" y="${PLOT_Y}" width="${w.toFixed(1)}" height="${PLOT_H}" fill="#4a7" opacity="${op}"/>`
    if (d.spectrogram?.axis) {
      if (w > s.label.length * 6 + 3) out += label(x + 2, PLOT_Y + 4, s.label)
    } else out += `<text x="${(x + 2).toFixed(1)}" y="${PLOT_Y + 10}" fill="#333">${esc(s.label)}</text>`
  }
  return out
}

/** Render a contact sheet SVG. Throws on invalid input; skips panels without data. */
export function contactSheet(data: ContactSheetData): string {
  validate(data)
  const panels: { label: string; body: string }[] = []
  if (data.waveform) panels.push({ label: "Waveform", body: panelWaveform(data) })
  const log = data.spectrogram?.axis
  if (data.spectrogram) panels.push({ label: log ? "Spectrogram / log Hz / relative peak" : "Spectrogram", body: panelSpectrogram(data) })
  if (data.scope) panels.push({ label: "Scope", body: panelScope(data) })
  if (data.notes?.length) panels.push({ label: "Piano roll", body: panelNotes(data) })
  if (data.sections?.length) panels.push({ label: "Sections", body: panelSections(data) })
  const extra = log ? LOG_H - PLOT_H + 12 : 0
  const height = (data.title ? 24 : 0) + PAD + panels.length * H + extra
  let y = PAD
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" font-family="monospace" font-size="11">`
  if (data.title) {
    svg += log ? label(PAD, y + 5, data.title) : `<text x="${PAD}" y="${y + 12}">${esc(data.title)}</text>`
    y += 24
  }
  for (const p of panels) {
    svg += `<g transform="translate(0 ${y})">`
    svg += log ? label(PAD, 7, p.label) : `<text x="${PAD}" y="14" fill="#666">${esc(p.label)}</text>`
    svg += `<rect x="${PLOT_X}" y="${PLOT_Y}" width="${PLOT_W}" height="${PLOT_H}" fill="#f5f5f5"/>`
    svg += p.body + `</g>`
    y += H + (p.label.startsWith("Spectrogram") ? extra : 0)
  }
  return svg + "</svg>"
}

let renderer: Promise<void> | undefined

// Only rasterize the internally generated, dimension-bounded contact sheet.
export async function renderSheet(channels: Float32Array[], sampleRate: number, sections: FingerprintSection[]) {
  const [left, right] = channels
  if (!left?.length || channels.length > 2) throw Error("Sheet requires nonempty mono or stereo audio")
  const frames = left.length
  const min: number[] = [], max: number[] = []
  const scope = { left: [] as number[], right: [] as number[] }
  const peaks: number[] = [], rms: number[] = []
  const bins = Math.min(frames, 640)
  let energy = 0, count = 0, peak = 0
  for (let i = 0; i < bins; i++) {
    const start = Math.floor(i * frames / bins), end = Math.floor((i + 1) * frames / bins)
    let lo = Infinity, hi = -Infinity
    for (const ch of channels) for (let j = start; j < end; j++) {
      const x = ch[j]
      lo = Math.min(lo, x); hi = Math.max(hi, x)
      energy += x * x
      count++
    }
    min.push(lo); max.push(hi)
    peak = Math.max(peak, -lo, hi)
    if (right) { scope.left.push(left[start]); scope.right.push(right[start]) }
    if ((i + 1) % 10 === 0 || i === bins - 1) {
      peaks.push(+peak.toFixed(5)); rms.push(+Math.sqrt(energy / count).toFixed(5))
      energy = count = peak = 0
    }
  }
  const spectrogram = logSpectrum(channels, sampleRate)
  const svg = contactSheet({
    title: `${(frames / sampleRate).toFixed(3)} s  /  ${sampleRate} Hz  /  ${right ? "stereo" : "mono"}`,
    range: { from: 0, to: frames }, waveform: { min, max },
    scope: right ? scope : undefined,
    spectrogram,
    sections: sections.map((s, i) => ({
      label: s.fromBar ? `B${s.fromBar}` : `S${i + 1}`, start: s.fromMs * sampleRate / 1000,
      end: s.toMs * sampleRate / 1000, energy: s.energyShare,
    })),
  })
  await (renderer ??= initWasm(Bun.file(wasm).arrayBuffer()))
  const resvg = new Resvg(svg, { background: "white",
    fitTo: { mode: "zoom", value: 2 } })
  try {
    const image = resvg.render()
    try {
      return { svg, png: image.asPng(), spectrogram: spectrogram.axis, waveform: { frames, sampleRate, unit: "linear amplitude",
        binMs: frames * 1000 / sampleRate / peaks.length, peaks, rms } }
    } finally { image.free() }
  } finally { resvg.free() }
}
