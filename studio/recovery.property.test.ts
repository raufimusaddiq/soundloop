import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateScore } from "./score.ts"
import { Project } from "./project.ts"
import { publicError, recoverable } from "./errors.ts"
import { dispatch } from "./mcp.ts"
import { Soundloop, tools } from "./host.ts"
import { createDslDevice } from "./dsp/device.ts"
import { decodeWav, encodeWav, wavInfo } from "./wav.ts"
import type { Score } from "./types.ts"

const overlapping = (repeats: number, extra: number): Score => ({
  version: 1, bpm: 120,
  // Each repeat's long note runs into the next repeat; extra short notes sit under the long one.
  patterns: [{ id: "p", length: 960, notes: [
    { id: "long", at: 0, duration: 960, pitch: 60, velocity: 90 },
    ...Array.from({ length: extra }, (_, i) => ({ id: `s${i}`, at: 100 + i * 10, duration: 5, pitch: 60, velocity: 80 })),
  ] }],
  tracks: [{ id: "lead", name: "Lead", clips: [
    { pattern: "p", at: 0, repeats, transpose: 0 },
    { pattern: "p", at: 480, repeats: 1, transpose: 0 },
  ] }],
})

propTest("every-same-pitch-overlap-is-reported-with-location-and-commit-is-atomic", { maxRuns: 20 }, property(
  gen.int({ min: 1, max: 6 }), gen.int({ min: 0, max: 40 }), (repeats, extra) => {
    let error: unknown
    try { validateScore(overlapping(repeats, extra)) } catch (e) { error = e }
    const out = publicError(error)
    expect(out.code).toBe("OVERLAPPING_NOTES")
    expect(String(out.message)).toMatch(/^Overlapping pitch 60 on track "lead" at tick \d+/)
    const listed = out.overlaps as { track: string; pitch: number; bar: number; earlier: { note: string }; later: { note: string }; fix: string }[]
    // Every extra note is under a long note: extras per clip repeat plus the second clip's
    // overlap with repeat 0, plus each repeat boundary overlapped by the 480-tick clip.
    expect(out.total as number).toBeGreaterThanOrEqual(extra + 1)
    expect(listed.length).toBe(Math.min(25, out.total as number))
    expect(out.truncated).toBe((out.total as number) > 25)
    for (const o of listed) {
      expect(o.track).toBe("lead")
      expect(o.pitch).toBe(60)
      expect(o.bar).toBeGreaterThanOrEqual(1)
      expect(o.fix.length).toBeGreaterThan(0)
    }
    // The transactional edit leaves the head where it was.
    const dir = mkdtempSync(join(tmpdir(), "soundloop-overlap-"))
    try {
      const clean: Score = { ...overlapping(1, 0), tracks: [{ id: "lead", name: "Lead", clips: [{ pattern: "p", at: 0, repeats: 1, transpose: 0 }] }] }
      const p = Project.create(dir, clean)
      const head = p.head()
      const bad = overlapping(repeats, extra)
      expect(() => p.edit({ base: head, requestId: "r", replace: [{ kind: "pattern", ...bad.patterns[0]! }, { kind: "track", ...bad.tracks[0]! }] }))
        .toThrow(/Overlapping pitch/)
      expect(p.head()).toBe(head)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }))

propTest("mcp-errors-carry-scrubbed-recovery-and-keep-the-plain-message", { maxRuns: 8 }, property(
  gen.int({ min: 1, max: 9 }), async n => {
    const secret = `/private/root-${n}`
    const call = async () => { throw recoverable("NOTE_RANGE", `note ends at ${n}`, { entity: { kind: "note", id: "a", file: `${secret}/x` }, suggestions: [`fix ${secret}`] }) }
    const reply = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t", arguments: {} } }),
      { t: { description: "", inputSchema: {} } }, call, text => text.replaceAll(secret, "<home>")) as {
        result: { isError: boolean; content: { text: string }[]; structuredContent: { error: Record<string, unknown> } } }
    expect(reply.result.isError).toBe(true)
    expect(reply.result.content[0]!.text).toBe(`note ends at ${n}`)
    expect(JSON.stringify(reply.result)).not.toContain(secret)
    expect(reply.result.structuredContent.error.code).toBe("NOTE_RANGE")
    expect(reply.result.structuredContent.error.suggestions).toEqual(["fix <home>"])
  }))

propTest("host-argument-errors-name-the-field-the-type-and-a-correction", { maxRuns: 6 }, property(
  gen.int({ min: 2, max: 64 }), async bar => {
    const root = mkdtempSync(join(tmpdir(), "soundloop-recovery-"))
    try {
      const host = new Soundloop(root)
      const rpc = async (name: string, args: Record<string, unknown>) => (await dispatch(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), tools, host.call.bind(host), host.redact.bind(host)) as {
          result: { structuredContent: { error: Record<string, unknown> } } }).result.structuredContent.error
      const typed = await rpc("impact", { session: "s", audio: "a", bar: String(bar) })
      expect(typed.code).toBe("INVALID_ARGUMENT")
      expect(typed.expected).toBe("integer")
      expect(typed.actual).toBe("string")
      expect((typed.suggestions as string[])[0]).toContain(`${bar}`)
      const unknown = await rpc("impact", { session: "s", audio: "a", bar, intnet: "lift" })
      expect(unknown.code).toBe("UNKNOWN_ARGUMENT")
      expect((unknown.suggestions as string[])[0]).toContain("intent")
      const stale = await rpc("device", { type: "stock.eqq" })
      expect(stale.suggestions).toEqual(["Use stock.eq."])
      expect(JSON.stringify([typed, unknown, stale])).not.toContain(root)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }))

propTest("dsl-pitch-is-the-midi-note-and-sign-is-bounded", { maxRuns: 40 }, property(
  gen.int({ min: 0, max: 127 }), gen.int({ min: -1000, max: 1000 }), (pitch, x) => {
    const dev = createDslDevice({ source: `function voice(v,p,s,d){ return v.pitch / 1000 + Math.sign(${x} / 7) / 4 }` }, 48000)
    const l = new Float32Array(32)
    dev.process(l, l.slice(), { events: [{ offset: 3, pitch, velocity: 100, durationFrames: 20 }] })
    expect(l[2]).toBe(0)
    expect(l[5]).toBeCloseTo(pitch / 1000 + Math.sign(x) / 4, 6)
    const sign = createDslDevice({ source: "function process(l,r,p,s,d,ctx){ return [Math.sign(l),Math.sign(r)] }" }, 48000)
    const m = new Float32Array([NaN, -0, 0, Infinity, -Infinity])
    const expected = m.map(Math.sign)
    sign.process(m, m.slice())
    for (let i = 0; i < m.length; i++) expect(Object.is(m[i], expected[i])).toBe(true)
  }))

propTest("wav-header-facts-match-the-encoded-file", { maxRuns: 30 }, property(
  gen.int({ min: 0, max: 4000 }), gen.int({ min: 1, max: 2 }), gen.int({ min: 0, max: 1 }), gen.int({ min: 8000, max: 96000 }),
  (frames, channels, pcm, sampleRate) => {
    const data = Array.from({ length: channels }, () => new Float32Array(frames).fill(0.25))
    const format = pcm ? "pcm24" : "float32"
    const bytes = encodeWav(data, sampleRate, format)
    const info = wavInfo(bytes)
    expect(info).toMatchObject({ format, bitDepth: pcm ? 24 : 32, encoding: pcm ? "pcm" : "float", channels, sampleRate, frames,
      blockAlign: channels * (pcm ? 3 : 4), extensible: false, fileBytes: bytes.length })
    expect(info.durationMs).toBe(frames * 1000 / sampleRate)
    expect(decodeWav(bytes).info).toEqual(info)
    // A second data chunk is rejected rather than silently picking one.
    const doubled = new Uint8Array(bytes.length + 8)
    doubled.set(bytes)
    doubled.set([0x64, 0x61, 0x74, 0x61, 0, 0, 0, 0], bytes.length)
    new DataView(doubled.buffer).setUint32(4, doubled.length - 8, true)
    expect(() => wavInfo(doubled)).toThrow(/Duplicate data chunk/)
  }))
