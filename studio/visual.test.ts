import { describe, expect, test } from "bun:test"
import { contactSheet, type ContactSheetData } from "./visual.ts"

const base: ContactSheetData = { range: { from: 0, to: 1000 } }

describe("contactSheet validation", () => {
  test("empty data -> svg with no panels", () => {
    const svg = contactSheet(base)
    expect(svg.startsWith("<svg")).toBe(true)
    expect(svg).not.toContain("Waveform")
    expect(svg).not.toContain("Piano roll")
  })

  test("bad range throws", () => {
    expect(() => contactSheet({ range: { from: 5, to: 5 } })).toThrow("range.from must be < range.to")
    expect(() => contactSheet({ range: { from: NaN, to: 1 } })).toThrow("range.from")
  })

  test("waveform length mismatch and min>max throw", () => {
    expect(() =>
      contactSheet({ ...base, waveform: { min: [-1, 0], max: [1] } }),
    ).toThrow("waveform.min/max length mismatch")
    expect(() =>
      contactSheet({ ...base, waveform: { min: [0.5], max: [0.2] } }),
    ).toThrow("exceeds max")
  })

  test("non-finite samples throw", () => {
    expect(() =>
      contactSheet({ ...base, waveform: { min: [-1], max: [Infinity] } }),
    ).toThrow("waveform.max[0]")
  })

  test("spectrogram ragged columns throw", () => {
    expect(() =>
      contactSheet({ ...base, spectrogram: { columns: [[0.1, 0.5], [0.2]] } }),
    ).toThrow("equal length")
    expect(() => contactSheet({ ...base, spectrogram: { columns: [] } })).toThrow("empty")
  })

  test("scope length mismatch throws", () => {
    expect(() =>
      contactSheet({ ...base, scope: { left: [1, 0], right: [1] } }),
    ).toThrow("scope.left/right length mismatch")
  })

  test("note bounds throw", () => {
    const note = (over: Partial<import("./types.ts").Note>) => ({
      id: "n1", at: 0, duration: 100, pitch: 60, velocity: 100, ...over,
    })
    expect(() => contactSheet({ ...base, notes: [note({ pitch: 128 })] })).toThrow("pitch")
    expect(() => contactSheet({ ...base, notes: [note({ duration: 0 })] })).toThrow("duration")
    expect(() => contactSheet({ ...base, notes: [note({ velocity: 200 })] })).toThrow("velocity")
    expect(() => contactSheet({ ...base, notes: [note({ at: -5 })] })).not.toThrow()
  })

  test("section bounds throw", () => {
    expect(() =>
      contactSheet({ ...base, sections: [{ label: "a", start: 10, end: 10, energy: 1 }] }),
    ).toThrow("end must be > start")
    expect(() =>
      contactSheet({ ...base, sections: [{ label: "a", start: 0, end: 10, energy: -1 }] }),
    ).toThrow("energy must be >= 0")
  })
})

describe("contactSheet rendering", () => {
  test("each panel appears only with data", () => {
    const svg = contactSheet({
      ...base,
      title: "take1",
      waveform: { min: [-0.8, 0], max: [0.8, 0.1] },
      scope: { left: [1, 0], right: [0, 1] },
      notes: [{ id: "n1", at: 0, duration: 240, pitch: 60, velocity: 100 }],
      sections: [{ label: "build", start: 0, end: 500, energy: 0.4 }],
    })
    for (const label of ["take1", "Waveform", "Scope", "Piano roll", "Sections"]) {
      expect(svg).toContain(label)
    }
    expect(svg).not.toContain("Spectrogram")
    expect(svg.endsWith("</svg>")).toBe(true)
  })

  test("spectrogram panel renders heat rects", () => {
    const svg = contactSheet({
      ...base,
      spectrogram: { columns: [[0, 0.2], [0.9, 0.5]] },
    })
    expect(svg).toContain("Spectrogram")
    expect(svg.match(/<rect/g)!.length).toBe(5) // 2 columns x 2 bins + 1 plot background
  })

  test("piano roll clamps to timeline", () => {
    const svg = contactSheet({
      ...base,
      notes: [{ id: "x", at: 900, duration: 500, pitch: 127, velocity: 1 }],
    })
    expect(svg).toContain("Piano roll")
    const x = Number(svg.match(/<rect x="([\d.]+)"/)![1])
    expect(x).toBeLessThanOrEqual(712) // PLOT_X + PLOT_W = 8 + 704
  })

  test("zero-energy sections stay visible", () => {
    const svg = contactSheet({
      ...base,
      sections: [{ label: "a", start: 0, end: 1000, energy: 0 }],
    })
    expect(svg).toContain('opacity="0.15"')
  })
})