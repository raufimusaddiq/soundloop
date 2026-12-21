// Per-voice nylon pick variation, evolving flute breath,
// and the deliver readiness note that tells a partial bounce from a missing one.
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDslDevice } from "./dsp/device.ts"
import { getPatch } from "./dsp/patches.ts"
import { Soundloop } from "./host.ts"
import { tapMetrics } from "./perception.ts"

const sr = 48000
const render = (name: string, events: { offset: number; pitch: number; velocity: number; durationFrames: number }[], seconds: number) => {
  const L = new Float32Array(sr * seconds), R = new Float32Array(sr * seconds)
  createDslDevice({ source: getPatch(name).source }, sr).process(L, R, { events })
  return [L, R] as const
}

exampleTest("nylon_guitar: repeated plucks differ per voice, flute wanders, both stay calibrated and deterministic", () => {
  // Variation is per voice slot (v.voiceId), so it shows when plucks overlap/ring: the second note lands in slot 1.
  const n = { pitch: 60, velocity: 100, durationFrames: Math.round(0.4 * sr) }
  const first = { ...n, offset: 0, durationFrames: sr }, second = { ...n, offset: Math.round(0.5 * sr) }
  const [A] = render("nylon_guitar", [first], 2)
  const [B] = render("nylon_guitar", [first, second], 2)
  const [C] = render("nylon_guitar", [{ ...second, offset: 0 }], 2)
  let diff = 0
  for (let i = 0; i < 0.05 * sr; i++) diff += Math.abs((B[second.offset + i]! - A[second.offset + i]!) - C[i]!)
  expect(diff).toBeGreaterThan(1e-3)
  expect(render("nylon_guitar", [{ ...n, offset: 0 }], 1)[0]).toEqual(render("nylon_guitar", [{ ...n, offset: 0 }], 1)[0])
  for (const name of ["nylon_guitar", "blown_flute"]) {
    const ch = render(name, [{ offset: 0, pitch: 60, velocity: 100, durationFrames: Math.round(2.8 * sr) }], 3)
    const lufs = tapMetrics([ch[0], ch[1]], sr).lufs.value
    expect(lufs, name).toBeGreaterThan(-24)
    expect(lufs, name).toBeLessThan(-18)
  }
  // flute level moves over a long tone (>= 0.3 dB spread across 0.5 s windows)
  const [F] = render("blown_flute", [{ offset: 0, pitch: 72, velocity: 100, durationFrames: 6 * sr }], 7)
  const rms: number[] = []
  for (let w = 1; w < 6; w++) { let e = 0; for (let i = 0; i < sr / 2; i++) e += F[w * sr + i]! ** 2; rms.push(10 * Math.log10(e / (sr / 2))) }
  expect(Math.max(...rms) - Math.min(...rms)).toBeGreaterThan(0.3)
})

exampleTest("deliver readiness: partial bounce is distinguished from a missing bounce", async () => {
  const root = mkdtempSync(join(tmpdir(), "p3-polish-"))
  try {
    const sl = new Soundloop(root, {})
    const { session } = await sl.call("create", {}) as { session: string }
    const base = (await sl.call("read", { session }) as { revision: string }).revision
    await sl.call("edit", { session, base, requestId: "x", replace: [
      { kind: "pattern", id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 60, velocity: 100, duration: 1920 }] },
      { kind: "track", id: "t", name: "T", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 4 }] },
    ] })
    await sl.call("preflight", { session })
    const none = await sl.call("status", { session }) as { ready: boolean; bounceNote?: string }
    expect(none.ready).toBe(false)
    expect(none.bounceNote).toMatch(/No bounce/)
    const part = await sl.call("bounce", { session, untilFrame: 24000 }) as { fullMaster: boolean; id: string }
    expect(part.fullMaster).toBe(false)
    const after = await sl.call("deliver", { session, audio: part.id }) as { ready: boolean; bounceNote?: string }
    expect(after.ready).toBe(false)
    expect(after.bounceNote).toMatch(/partial bounce.*untilFrame ended before/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 120000)

exampleTest("dawproject: audio-only tracks (audioClips, no MIDI clips) export without crashing and are reported", async () => {
  const { buildDawproject } = await import("./dawproject.ts")
  const { validateScore } = await import("./score.ts")
  const score = validateScore({
    version: 1, bpm: 100, patterns: [],
    tracks: [{ id: "vox", name: "Vox", clips: [], audioClips: [{ id: "c1", asset: "a".repeat(64), anchor: { tick: 0 } }] }],
  })
  const { summary, archive } = buildDawproject(score)
  expect(summary.audioClipTracks).toEqual(["vox"])
  expect(summary.clips).toBe(0)
  expect(archive.length).toBeGreaterThan(0)
})

exampleTest("dawproject includeStems renders audio-clip tracks (assets are decoded before planning)", async () => {
  const { importAsset } = await import("./library.ts")
  const root = mkdtempSync(join(tmpdir(), "p3-polish-daw-"))
  try {
    const sl = new Soundloop(root, {})
    const { session } = await sl.call("create", {}) as { session: string }
    let base = (await sl.call("read", { session }) as { revision: string }).revision
    await sl.call("edit", { session, base, requestId: "m", replace: [
      { kind: "pattern", id: "p", length: 1920, notes: [{ id: "n", at: 0, pitch: 60, velocity: 100, duration: 960 }] },
      { kind: "track", id: "t", name: "T", clips: [{ pattern: "p", at: 0, transpose: 0, repeats: 1 }] },
    ] })
    await sl.call("preflight", { session })
    const audio = (await sl.call("bounce", { session }) as { id: string }).id
    const p = sl.sessions.attach(session)
    base = p.head()
    importAsset(p, new Uint8Array(await Bun.file(join(root, "sessions", session, "exports", `${audio}.wav`)).arrayBuffer()), {}, base, "imp")
    base = p.head()
    await sl.call("edit", { session, base, requestId: "v", replace: [
      { kind: "track", id: "vox", name: "Vox", clips: [], audioClips: [{ id: "c1", asset: audio, anchor: { tick: 0 } }] },
    ] })
    const daw = await sl.call("dawproject", { session, includeStems: true, maxSeconds: 2 }) as { stems: number; audioClipTracks: string[]; verification: { valid: boolean } }
    expect(daw.verification.valid).toBe(true)
    expect(daw.audioClipTracks).toEqual(["vox"])
    expect(daw.stems).toBeGreaterThanOrEqual(2) // includes the vox stem
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 120000)
