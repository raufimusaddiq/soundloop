// Pure-TS rasterizer + PNG encoder for the contact-sheet SVG (PLAN §5),
// MIT-licensed: no WASM, no native image deps,
// deterministic bytes, milliseconds per sheet. It renders exactly the SVG
// subset visual.ts emits: svg/g/rect/path/polyline/text, translate/scale
// transform lists, opacity, #rgb/#rrggbb/white/none colors, and M/L/H/V/Z
// path commands. Axis-aligned fills and strokes use exact area coverage;
// diagonal strokes (the scope) use distance anti-aliasing. Output is an
// 8-bit RGBA PNG (colorType 6) at 2x the SVG size.

import { deflateSync } from "node:zlib"

/** 4x7 pixel font; one hex digit per row. Shared by visual.ts label() SVG
 *  output and the <text> rasterization below (same glyph language). */
export const glyphs: Record<string, string> = {
  "0":"6999996","1":"2622227","2":"691248f","3":"e11611e","4":"1359f11","5":"f88e11e",
  "6":"688e996","7":"f112244","8":"6996996","9":"6997116",".":"0000002","-":"000f000","/":"0112248",
  A:"699f999",B:"e99e99e",C:"7888887",D:"e99999e",E:"f88e88f",F:"f88e888",G:"788b997",H:"999f999",
  I:"7222227",J:"7111196",K:"99aca99",L:"888888f",M:"9ff9999",N:"9ddb999",O:"6999996",P:"e99e888",
  Q:"69999b7",R:"e99ea99",S:"788611e",T:"7222222",U:"9999996",V:"9999966",W:"9999ff9",X:"9966699",
  Y:"9996222",Z:"f11248f",
}

const Z = 2 // render zoom; PNG dimensions = SVG width/height x Z

type RGB = [number, number, number]
type Mat = [number, number, number, number, number, number] // SVG affine [a b c d e f]

function xform(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function mulMat(a: Mat, b: Mat): Mat {
  return [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ]
}

function parseTransform(s: string | undefined): Mat {
  let m: Mat = [1, 0, 0, 1, 0, 0]
  for (const t of s?.matchAll(/(translate|scale)\(([^)]*)\)/g) ?? []) {
    const n = (t[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number)
    if (t[1] === "translate") m = mulMat(m, [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0])
    else m = mulMat(m, [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0])
  }
  return m
}

/** Stroke width scales with the local matrix scale (uniform component). */
function strokeScale(m: Mat): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]))
}

function parseColor(s: string | undefined): RGB | null {
  if (s === undefined || s === "none") return null
  if (s === "white") return [255, 255, 255]
  if (s === "black") return [0, 0, 0]
  const h = s.startsWith("#") ? s.slice(1) : s
  if (/^[0-9a-f]{3}$/i.test(h)) return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]
  if (/^[0-9a-f]{6}$/i.test(h)) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  return [0, 0, 0]
}

function num(s: string | undefined, d = 0): number {
  const v = s === undefined ? NaN : +s
  return Number.isFinite(v) ? v : d
}

// ---- raster primitives (device space; dst is opaque white throughout) ----

function blend(buf: Uint8Array, w: number, x: number, y: number, c: RGB, a: number): void {
  if (a <= 0) return
  if (a > 1) a = 1
  const i = (y * w + x) * 4
  buf[i] = Math.round(buf[i] + (c[0] - buf[i]) * a)
  buf[i + 1] = Math.round(buf[i + 1] + (c[1] - buf[i + 1]) * a)
  buf[i + 2] = Math.round(buf[i + 2] + (c[2] - buf[i + 2]) * a)
  buf[i + 3] = 255
}

/** Axis-aligned rect with exact per-pixel area coverage (fractional edges AA). */
function fillRect(buf: Uint8Array, w: number, h: number, x0: number, y0: number, x1: number, y1: number, c: RGB, a: number): void {
  if (a <= 0 || x1 <= x0 || y1 <= y0) return
  const i0 = Math.max(0, Math.floor(x0)), i1 = Math.min(w - 1, Math.ceil(x1) - 1)
  const j0 = Math.max(0, Math.floor(y0)), j1 = Math.min(h - 1, Math.ceil(y1) - 1)
  for (let j = j0; j <= j1; j++) {
    const oy = Math.min(y1, j + 1) - Math.max(y0, j)
    if (oy <= 0) continue
    for (let i = i0; i <= i1; i++) {
      const ox = Math.min(x1, i + 1) - Math.max(x0, i)
      if (ox > 0) blend(buf, w, i, j, c, a * ox * oy)
    }
  }
}

/** Even-odd scanline fill at pixel centres; binary coverage (crispEdges look).
 *  Only reached for non-rectangular closed subpaths, which contactSheet never
 *  emits today — kept so a future curve fill cannot silently render blank. */
function fillPoly(buf: Uint8Array, w: number, h: number, pts: [number, number][], c: RGB, a: number): void {
  let y0 = Infinity, y1 = -Infinity
  for (const p of pts) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]) }
  const j0 = Math.max(0, Math.floor(y0)), j1 = Math.min(h - 1, Math.ceil(y1) - 1)
  const xs: number[] = []
  for (let j = j0; j <= j1; j++) {
    const yc = j + 0.5
    xs.length = 0
    for (let k = 0; k < pts.length; k++) {
      const [ax, ay] = pts[k], [bx, by] = pts[(k + 1) % pts.length]
      if ((ay > yc) !== (by > yc)) xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax))
    }
    if (xs.length < 2) continue
    xs.sort((p, q) => p - q)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil(xs[k] - 0.5)), i1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5))
      for (let i = i0; i <= i1; i++) blend(buf, w, i, j, c, a)
    }
  }
}

/** Closed subpath fill: rectangular subpaths (every glyph/log cell contactSheet
 *  emits) get exact area coverage via the bbox-area test; anything else falls
 *  back to the scanline. */
function fillSubpath(buf: Uint8Array, w: number, h: number, pts: [number, number][], c: RGB, a: number): void {
  const n = pts.length
  if (n < 3 || a <= 0) return
  let area2 = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (let k = 0; k < n; k++) {
    const [ax, ay] = pts[k], [bx, by] = pts[(k + 1) % n]
    area2 += ax * by - bx * ay
    x0 = Math.min(x0, ax); x1 = Math.max(x1, ax)
    y0 = Math.min(y0, ay); y1 = Math.max(y1, ay)
  }
  const bbox = (x1 - x0) * (y1 - y0)
  if (bbox > 0 && Math.abs(area2) / 2 >= bbox - 1e-6) fillRect(buf, w, h, x0, y0, x1, y1, c, a)
  else fillPoly(buf, w, h, pts, c, a)
}

/** Segment stroke: exact area coverage with butt caps when axis-aligned
 *  (waveforms, gridlines), distance AA with round joins otherwise (scope). */
function strokeSeg(buf: Uint8Array, w: number, h: number, x0: number, y0: number, x1: number, y1: number, width: number, c: RGB, a: number): void {
  const hw = width / 2
  if (x0 === x1 && y0 === y1) { fillRect(buf, w, h, x0 - hw, y0 - hw, x0 + hw, y0 + hw, c, a); return }
  if (x0 === x1) { fillRect(buf, w, h, x0 - hw, Math.min(y0, y1), x0 + hw, Math.max(y0, y1), c, a); return }
  if (y0 === y1) { fillRect(buf, w, h, Math.min(x0, x1), y0 - hw, Math.max(x0, x1), y0 + hw, c, a); return }
  const i0 = Math.max(0, Math.floor(Math.min(x0, x1) - hw - 1)), i1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + hw + 1))
  const j0 = Math.max(0, Math.floor(Math.min(y0, y1) - hw - 1)), j1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + hw + 1))
  const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const px = i + 0.5, py = j + 0.5
    let t = l2 > 0 ? ((px - x0) * dx + (py - y0) * dy) / l2 : 0
    t = Math.max(0, Math.min(1, t))
    const d = Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy))
    const cov = Math.min(1, Math.max(0, hw + 0.5 - d))
    if (cov > 0) blend(buf, w, i, j, c, a * cov)
  }
}

// ---- SVG subset parsing ----

type Attrs = Record<string, string>

function attrs(s: string): Attrs {
  const out: Attrs = {}
  for (const m of s.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2]
  return out
}

const unescapeText = (s: string): string =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"").replaceAll("&amp;", "&")

interface SubPath { pts: [number, number][]; closed: boolean }

/** M/L/H/V/Z (+ lowercase) path parser; implicit lineto after M pairs. */
function parsePathD(d: string): SubPath[] {
  const subs: SubPath[] = []
  const re = /([MmLlHhVvZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g
  let cur: SubPath = { pts: [], closed: false }
  let cx = 0, cy = 0, sx = 0, sy = 0
  let cmd = "", args: number[] = [], mFirst = false
  const lineTo = (x: number, y: number): void => { cur.pts.push([x, y]); cx = x; cy = y }
  const exec = (): void => {
    if (!cmd) return
    const c = cmd.toUpperCase(), rel = cmd !== c
    if (c === "Z") { if (cur.pts.length) { cur.closed = true; cx = sx; cy = sy } return }
    const arity = c === "H" || c === "V" ? 1 : 2
    if (args.length < arity) return
    if (c === "H") { lineTo(rel ? cx + args[0] : args[0], cy); return }
    if (c === "V") { lineTo(cx, rel ? cy + args[0] : args[0]); return }
    const x = rel ? cx + args[0] : args[0], y = rel ? cy + args[1] : args[1]
    if (c === "M" && mFirst) {
      if (cur.pts.length) subs.push(cur)
      cur = { pts: [[x, y]], closed: false }
      cx = sx = x; cy = sy = y; mFirst = false
    } else lineTo(x, y)
  }
  let m: RegExpExecArray | null
  while ((m = re.exec(d))) {
    if (m[1]) {
      if (args.length) exec()
      cmd = m[1]; args = []
      const c = cmd.toUpperCase()
      mFirst = c === "M"
      if (c === "Z") { exec(); cmd = "" }
      continue
    }
    args.push(Number(m[2]))
    const c = cmd.toUpperCase()
    const arity = c === "H" || c === "V" ? 1 : 2
    if (args.length >= arity) { exec(); args = [] }
  }
  if (args.length && cmd) exec()
  if (cur.pts.length) subs.push(cur)
  return subs
}

// ---- PNG encoding ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(b: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length))
  return out
}

/** 8-bit RGBA PNG (colorType 6), filter 0 scanlines, single zlib IDAT. */
function encodePng(w: number, h: number, buf: Uint8Array): Uint8Array {
  const stride = 1 + w * 4
  const raw = new Uint8Array(h * stride)
  for (let j = 0; j < h; j++) {
    raw.set(buf.subarray(j * w * 4, (j + 1) * w * 4), j * stride + 1)
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, w); dv.setUint32(4, h)
  ihdr[8] = 8; ihdr[9] = 6 // bitDepth 8, colorType RGBA
  const idat = deflateSync(raw)
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0)),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

// ---- element painting ----

function opacity(a: Attrs): number {
  return a.opacity === undefined ? 1 : Math.max(0, Math.min(1, num(a.opacity, 1)))
}

function paintRect(buf: Uint8Array, w: number, h: number, a: Attrs, mat: Mat): void {
  const c = parseColor(a.fill ?? "#000")
  if (!c) return
  const x = num(a.x), y = num(a.y), rw = num(a.width), rh = num(a.height)
  if (!(rw > 0 && rh > 0)) return
  const [x0, y0] = xform(mat, x, y), [x1, y1] = xform(mat, x + rw, y + rh)
  fillRect(buf, w, h, Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1), c, opacity(a))
}

function paintPath(buf: Uint8Array, w: number, h: number, a: Attrs, mat: Mat): void {
  const fill = parseColor(a.fill ?? "#000"), stroke = parseColor(a.stroke)
  if (!fill && !stroke) return
  const op = opacity(a)
  const sw = (a["stroke-width"] === undefined ? 1 : Math.max(0, num(a["stroke-width"], 1))) * strokeScale(mat)
  for (const sub of parsePathD(a.d ?? "")) {
    const pts = sub.pts.map((p): [number, number] => xform(mat, p[0], p[1]))
    if (fill && pts.length >= 3) fillSubpath(buf, w, h, pts, fill, op)
    if (stroke && sw > 0) {
      for (let k = 0; k + 1 < pts.length; k++) strokeSeg(buf, w, h, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], sw, stroke, op)
      if (sub.closed && pts.length >= 2) {
        const f = pts[0], l = pts[pts.length - 1]
        strokeSeg(buf, w, h, l[0], l[1], f[0], f[1], sw, stroke, op)
      }
    }
  }
}

function paintPolyline(buf: Uint8Array, w: number, h: number, a: Attrs, mat: Mat): void {
  const nums = (a.points ?? "").trim().split(/[\s,]+/).map(Number).filter(Number.isFinite)
  const pts: [number, number][] = []
  for (let k = 0; k + 1 < nums.length; k += 2) pts.push(xform(mat, nums[k], nums[k + 1]))
  if (pts.length < 2) return
  const fill = parseColor(a.fill ?? "#000"), stroke = parseColor(a.stroke)
  const op = opacity(a)
  const sw = (a["stroke-width"] === undefined ? 1 : Math.max(0, num(a["stroke-width"], 1))) * strokeScale(mat)
  if (fill && pts.length >= 3) fillSubpath(buf, w, h, pts, fill, op)
  if (stroke && sw > 0)
    for (let k = 0; k + 1 < pts.length; k++) strokeSeg(buf, w, h, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], sw, stroke, op)
}

/** <text> with the internal 4x7 pixel font: baseline at y, glyph rows above
 *  it, 6-unit advance, unknown glyphs skipped (same rules as label()). */
function paintText(buf: Uint8Array, w: number, h: number, a: Attrs, mat: Mat, content: string): void {
  const c = parseColor(a.fill ?? "#000")
  if (!c) return
  const op = opacity(a)
  let x = num(a.x), y = num(a.y)
  for (const letter of content.toUpperCase()) {
    const rows = glyphs[letter]
    if (rows) for (let i = 0; i < 7; i++) for (let j = 0; j < 4; j++) {
      if (parseInt(rows[i], 16) & (8 >> j)) {
        const [ax, ay] = xform(mat, x + j, y - 7 + i), [bx, by] = xform(mat, x + j + 1, y - 6 + i)
        fillRect(buf, w, h, Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by), c, op)
      }
    }
    x += 6
  }
}

// ---- walk ----

const TAG_RE = /<(\/)?([a-zA-Z][\w:-]*)((?:[^>"]|"[^"]*")*?)(\/)?>/g

/** Rasterize a contactSheet SVG string to PNG bytes. Throws on unparsable
 *  width/height; unknown tags/attributes are skipped. */
export function renderPng(svg: string): Uint8Array {
  const head = /<svg\b([^>]*)>/.exec(svg)
  const headAttrs = attrs(head?.[1] ?? "")
  const w = Math.round(num(headAttrs.width) * Z), h = Math.round(num(headAttrs.height) * Z)
  if (w <= 0 || h <= 0) throw Error(`renderPng: bad svg dimensions ${headAttrs.width}x${headAttrs.height}`)
  const buf = new Uint8Array(w * h * 4)
  buf.fill(255) // opaque white background
  let mat: Mat = [Z, 0, 0, Z, 0, 0]
  const stack: Mat[] = []
  let textEl: { a: Attrs; mat: Mat } | null = null
  let textBuf = ""
  let last = 0
  let m: RegExpExecArray | null
  TAG_RE.lastIndex = 0
  while ((m = TAG_RE.exec(svg))) {
    const content = svg.slice(last, m.index)
    if (textEl) textBuf += unescapeText(content)
    last = m.index + m[0].length
    const [, closing, name, attrStr, selfClose] = m
    const tag = name.toLowerCase()
    if (closing) {
      if (tag === "g") mat = stack.pop() ?? mat
      else if (tag === "text" && textEl) { paintText(buf, w, h, textEl.a, textEl.mat, textBuf); textEl = null }
      continue
    }
    const a = attrs(attrStr)
    if (tag === "svg") continue
    if (tag === "g") {
      if (selfClose) continue
      stack.push(mat)
      mat = mulMat(mat, parseTransform(a.transform))
      continue
    }
    if (tag === "text") {
      if (selfClose) paintText(buf, w, h, a, mat, "")
      else { textEl = { a, mat }; textBuf = "" }
      continue
    }
    if (tag === "rect") paintRect(buf, w, h, a, mat)
    else if (tag === "path") paintPath(buf, w, h, a, mat)
    else if (tag === "polyline") paintPolyline(buf, w, h, a, mat)
  }
  return encodePng(w, h, buf)
}