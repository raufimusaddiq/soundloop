// Visual sheets use the pure-TS MIT rasterizer in png.ts.
// Pins the PNG container (signature, IHDR,
// per-chunk CRC32, inflatable IDAT), the rendered pixels of a real sheet,
// and the untouched contactSheet SVG output.

import { inflateSync } from "node:zlib"
import { describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { renderPng } from "./png.ts"
import { contactSheet, renderSheet, type ContactSheetData } from "./visual.ts"

const Z = 2 // renderSheet zoom; PNG = 2x the SVG size
const SR = 48000
const FRAMES = 4096

function tone(): Float32Array[] {
  const left = new Float32Array(FRAMES), right = new Float32Array(FRAMES)
  for (let i = 0; i < FRAMES; i++) { const s = 0.25 * Math.sin((2 * Math.PI * 440 * i) / SR); left[i] = s; right[i] = s }
  return [left, right]
}

const SECTION = {
  fromMs: 0, toMs: (FRAMES / SR) * 1000, fromBar: 1, toBar: 2,
  rmsDbfs: -15, centroidHz: 440, energyShare: 1, lufs: -18,
}

const CRC_T = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()
const crc32 = (b: Uint8Array, from: number, to: number): number => {
  let c = 0xffffffff
  for (let i = from; i < to; i++) c = CRC_T[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Validates the whole container: signature, CRC32 on every chunk, IHDR
 *  fields, IEND terminator and filter-0 scanlines inflated from IDAT. */
function decodePng(png: Uint8Array) {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength)
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunks: { type: string; data: Uint8Array }[] = []
  let off = 8
  for (;;) {
    const len = dv.getUint32(off)
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8))
    const data = png.subarray(off + 8, off + 8 + len)
    expect(crc32(png, off + 4, off + 8 + len)).toBe(dv.getUint32(off + 8 + len))
    chunks.push({ type, data })
    off += 12 + len
    if (type === "IEND") break
  }
  expect(off).toBe(png.length)
  expect(chunks[0].type).toBe("IHDR")
  expect(chunks[0].data.length).toBe(13)
  const ih = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset, 13)
  const width = ih.getUint32(0), height = ih.getUint32(4)
  expect([chunks[0].data[8], chunks[0].data[9], chunks[0].data[10], chunks[0].data[11], chunks[0].data[12]])
    .toEqual([8, 6, 0, 0, 0]) // bitDepth 8, colorType RGBA, compression/filter/interlace 0
  expect(chunks[chunks.length - 1].type).toBe("IEND")
  expect(chunks[chunks.length - 1].data.length).toBe(0)
  const idat = chunks.filter(c => c.type === "IDAT").map(c => c.data)
  expect(idat.length).toBeGreaterThan(0)
  const raw = inflateSync(Buffer.concat(idat.map(b => Buffer.from(b))))
  expect(raw.length).toBe(height * (1 + width * 4))
  for (let j = 0; j < height; j++) expect(raw[j * (1 + width * 4)]).toBe(0) // filter: none
  const px = (x: number, y: number): [number, number, number] => {
    const o = y * (1 + width * 4) + 1 + x * 4
    return [raw[o], raw[o + 1], raw[o + 2]]
  }
  const count = (c: [number, number, number]): number => {
    let k = 0
    for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
      const q = px(i, j)
      if (q[0] === c[0] && q[1] === c[1] && q[2] === c[2]) k++
    }
    return k
  }
  return { width, height, px, count }
}

// Non-log fixture exercising the <text> path (title, panel and section
// labels) plus every panel primitive the rasterizer must not drop.
const FIXTURE: ContactSheetData = {
  title: "T 1", range: { from: 0, to: 100 },
  waveform: { min: [-0.5, 0.2, -0.1], max: [0.5, 0.4, 0.3] },
  spectrogram: { columns: [[0, 1], [2, 0.5]] },
  notes: [{ id: "n1", at: 10, duration: 20, pitch: 60, velocity: 100 }],
  sections: [{ label: "A", start: 0, end: 50, energy: 1 }],
}

const GOLDEN = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="512" font-family="monospace" font-size="11"><text x="8" y="20">T 1</text><g transform="translate(0 32)"><text x="8" y="14" fill="#666">Waveform</text><rect x="8" y="20" width="704" height="92" fill="#f5f5f5"/><path d="M125.3 43.0V89.0M360.0 47.6V56.8M594.7 52.2V70.6" stroke="#12577d" stroke-width="1.2" fill="none"/></g><g transform="translate(0 152)"><text x="8" y="14" fill="#666">Spectrogram</text><rect x="8" y="20" width="704" height="92" fill="#f5f5f5"/><rect x="8.0" y="20.0" width="352.0" height="46.0" fill="#222" opacity="0.500"/><rect x="360.0" y="66.0" width="352.0" height="46.0" fill="#222" opacity="1.000"/><rect x="360.0" y="20.0" width="352.0" height="46.0" fill="#222" opacity="0.250"/></g><g transform="translate(0 272)"><text x="8" y="14" fill="#666">Piano roll</text><rect x="8" y="20" width="704" height="92" fill="#f5f5f5"/><rect x="78.4" y="67.5" width="140.8" height="2" fill="#333" opacity="0.84"/></g><g transform="translate(0 392)"><text x="8" y="14" fill="#666">Sections</text><rect x="8" y="20" width="704" height="92" fill="#f5f5f5"/><rect x="8.0" y="20" width="352.0" height="92" fill="#4a7" opacity="0.75"/><text x="10.0" y="30" fill="#333">A</text></g></svg>`

describe("contact-sheet PNG (pure-TS rasterizer)", () => {
  exampleTest("renderSheet emits a spec-valid, deterministic PNG at 2x the SVG size", async () => {
    const sheet = await renderSheet(tone(), SR, [SECTION])
    const svgW = +/width="([\d.]+)"/.exec(sheet.svg)![1]
    const svgH = +/height="([\d.]+)"/.exec(sheet.svg)![1]
    const d = decodePng(sheet.png)
    expect(d.width).toBe(svgW * Z)
    expect(d.height).toBe(svgH * Z)
    const again = await renderSheet(tone(), SR, [SECTION])
    expect(again.svg).toBe(sheet.svg)
    expect(Buffer.from(again.png).equals(Buffer.from(sheet.png))).toBe(true)
  })

  exampleTest("sheet pixels: background, panels, waveform, spectrogram, scope, sections, glyph labels", async () => {
    const { png } = await renderSheet(tone(), SR, [SECTION])
    const d = decodePng(png)
    expect(d.px(2, 2)).toEqual([255, 255, 255]) // white background margin
    expect(d.count([245, 245, 245])).toBeGreaterThan(1000) // #f5f5f5 plot panels
    expect(d.count([18, 87, 125])).toBeGreaterThan(0) // #12577d waveform envelope
    expect(d.count([37, 54, 71])).toBeGreaterThan(0) // #253647 4x7 glyph labels
    expect(d.count([16, 25, 46])).toBeGreaterThan(1000) // #10192e log spectrogram background
    expect(d.count([255, 248, 207])).toBeGreaterThan(0) // #fff8cf brightest spectrogram cell
    expect(d.count([255, 174, 76])).toBeGreaterThan(0) // #ffae4c legend swatch
    expect(d.count([112, 189, 151])).toBeGreaterThan(1000) // #4a7 section band at 0.75 over #f5f5f5
    let grays = 0 // scope: Lissajous diagonal, #444 stroke blended over the panel
    for (let y = 896; y < 1080; y++) for (let x = 16; x < 1424; x++) {
      const [r, g, b] = d.px(x, y)
      if (r === g && g === b && r > 0 && r < 200) grays++
    }
    expect(grays).toBeGreaterThan(0)
  })

  exampleTest("contactSheet SVG output is unchanged (golden fixture)", () => {
    expect(contactSheet(FIXTURE)).toBe(GOLDEN)
  })

  exampleTest("renderPng rasterizes the non-log <text> path (title, panel and section labels)", () => {
    const d = decodePng(renderPng(contactSheet(FIXTURE)))
    expect([d.width, d.height]).toEqual([1440, 1024])
    expect(d.count([0, 0, 0])).toBeGreaterThan(0) // default-black title text
    expect(d.count([102, 102, 102])).toBeGreaterThan(0) // #666 panel labels
    expect(d.count([51, 51, 51])).toBeGreaterThan(0) // #333 section labels
    expect(d.count([112, 189, 151])).toBeGreaterThan(0) // section band
    expect(d.count([18, 87, 125])).toBeGreaterThan(0) // waveform stroke
  })

  exampleTest("SVG edge cases: negative rect skipped, scientific notation and trailing odd args stay finite", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect x="0" y="0" width="20" height="20" fill="#ffffff"/><rect x="0" y="0" width="-10" height="20" fill="#ff0000"/><rect x="5" y="5" width="10" height="0" fill="#00ff00"/><path d="M1e1 5L1.5e1 5M2 2" stroke="#0000ff" stroke-width="2" fill="none"/><path d="M10" stroke="#ff00ff" stroke-width="2" fill="none"/></svg>`
    const d = decodePng(renderPng(svg))
    expect([d.width, d.height]).toEqual([40, 40])
    expect(d.count([255, 255, 255])).toBeGreaterThan(0)
    expect(d.count([255, 0, 0])).toBe(0)
    expect(d.count([0, 255, 0])).toBe(0)
    expect(d.count([0, 0, 255])).toBeGreaterThan(0)
    expect(d.count([255, 0, 255])).toBe(0)
  })

  exampleTest("renderSheet stays in the millisecond range", async () => {
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      await renderSheet(tone(), SR, [SECTION])
      expect(performance.now() - t0).toBeLessThan(500)
    }
  })
})