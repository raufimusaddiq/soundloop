// live.prepare audition overrides layer over authored mute/solo (clearing restores them); the native
// monitor opens its transport before rendering (no duplicate render on open failure) and a timing
// restart carries the solo/mute audition over and re-establishes loop + play.
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderInputs } from "./library.ts"
import { applyAudition, monitor, prepare } from "./live.ts"
import { hasCCompiler } from "./plugins/build.ts"
import { Project } from "./project.ts"
import { resolveDaemon } from "./audio/monitor.ts"
import type { NativeTransport } from "./transport.ts"
import type { Score, Track } from "./types.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const rms = (a: Float32Array): number => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length))

const track = (id: string, pitch: number, extra: Partial<Track> = {}): Track => ({
  id, name: id, ...extra,
  clips: [{ pattern: `${id}-p`, at: 0, repeats: 1, transpose: 0 }],
})
const score = (extra: Partial<Score> = {}): Score => ({
  version: 1, bpm: 240,
  patterns: ["a", "b", "c"].map((id, i) => ({ id: `${id}-p`, length: 1920, notes: [{ id: `${id}-n`, at: 0, duration: 960, pitch: 60 + 7 * i, velocity: 100 }] })) as never,
  tracks: [track("a", 60), track("b", 67), track("c", 74)],
  ...extra,
} as Score)

describe("applyAudition (pure)", () => {
  const authored = { tracks: [{ id: "a", mute: true }, { id: "b", solo: true }, { id: "c" }] }
  exampleTest("no override returns the authored score untouched", () => {
    expect(applyAudition(authored)).toBe(authored)
    expect(applyAudition(authored, { solo: [], mute: [] })).toBe(authored)
  })
  exampleTest("audition mute adds to authored mute and never lifts it; authored solo survives a mute-only audition", () => {
    const out = applyAudition(authored, { solo: [], mute: ["c"] })
    expect(out.tracks).toEqual([{ id: "a", mute: true }, { id: "b", solo: true }, { id: "c", mute: true }])
  })
  exampleTest("audition solo is the focus: suspends authored solos, keeps authored mutes, strips stale false flags", () => {
    const out = applyAudition(authored, { solo: ["c"], mute: [] })
    expect(out.tracks).toEqual([{ id: "a", mute: true }, { id: "b" }, { id: "c", solo: true }])
    expect(authored.tracks[1]).toEqual({ id: "b", solo: true }) // input not mutated
  })
})

describe("live.prepare audition over a real project", () => {
  let dir = ""
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "soundloop-live-aud-")) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
  const sig = () => new AbortController().signal

  exampleTest("authored mute/solo are preserved under audition and clearing restores the original render", async () => {
    const p = Project.create(join(dir, "p1"), score({ tracks: [track("a", 60, { mute: true }), track("b", 67), track("c", 74)] }))
    const rev = p.head()
    const original = await prepare(p, rev, 1, 2, sig())
    const clear = await prepare(p, rev, 1, 2, sig(), { solo: [], mute: [] })
    expect(Buffer.from(clear[0].buffer)).toEqual(Buffer.from(original[0].buffer)) // clearing == original
    // auditioning b (solo) must not un-mute a: a stays silent, so the mix equals solo-b alone
    const soloB = await prepare(p, rev, 1, 2, sig(), { solo: ["b"], mute: [] })
    const soloAB = await prepare(p, rev, 1, 2, sig(), { solo: ["a", "b"], mute: [] })
    expect(Buffer.from(soloAB[0].buffer)).toEqual(Buffer.from(soloB[0].buffer))
    expect(rms(soloB[0])).toBeGreaterThan(0)
    // muting b in audition leaves a muted and c audible; it is not the original either
    const muteB = await prepare(p, rev, 1, 2, sig(), { solo: [], mute: ["b"] })
    expect(rms(muteB[0])).toBeGreaterThan(0)
    expect(Buffer.from(muteB[0].buffer)).not.toEqual(Buffer.from(original[0].buffer))
    // the stored revision still carries the authored flags
    expect(p.read(rev).tracks.map((t) => t.mute ?? false)).toEqual([true, false, false])
    // authored solo with a mute-only audition: still only the soloed track, minus nothing
    const q = Project.create(join(dir, "p2"), score({ tracks: [track("a", 60), track("b", 67, { solo: true }), track("c", 74)] }))
    const o2 = await prepare(q, q.head(), 1, 2, sig())
    const m2 = await prepare(q, q.head(), 1, 2, sig(), { solo: [], mute: ["c"] })
    expect(Buffer.from(m2[0].buffer)).toEqual(Buffer.from(o2[0].buffer)) // c was already soloed out
    const m3 = await prepare(q, q.head(), 1, 2, sig(), { solo: [], mute: ["b"] })
    expect(rms(m3[0])).toBe(0) // authored solo b, audition-muted: nothing else may leak in
  }, 60_000)
})

const run = hasCCompiler() && resolveDaemon() ? describe : describe.skip

run("native monitor", () => {
  let dir = ""
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "soundloop-live-mon-")) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  exampleTest("a failed native open renders once (fallback only), not twice", async () => {
    const p = Project.create(join(dir, "open-fail"), score())
    let renders = 0
    const inputs: typeof renderInputs = (...a) => { renders++; return renderInputs(...a) }
    const bin = join(dir, "bin")
    mkdirSync(bin)
    const savedPath = process.env.PATH
    process.env.PATH = bin
    try {
      // With neither player nor daemon, the failure precedes any rendering.
      await expect(monitor(p, { fromBar: 1, untilBar: 2, signal: new AbortController().signal, inputs, native: { bin: join(dir, "no-such-daemon") } }))
        .rejects.toThrow(/No monitor player/)
      expect(renders).toBe(0)
      // Let discovery find a player but stop at the render boundary, before
      // spawning anything. No shell, playback hardware or timing assumption.
      writeFileSync(join(bin, process.platform === "win32" ? "aplay.exe" : "aplay"), "", { mode: 0o755 })
      await expect(monitor(p, { fromBar: 1, untilBar: 2, signal: new AbortController().signal,
        inputs: () => { renders++; throw Error("fallback render reached") }, native: { bin: join(dir, "no-such-daemon") } }))
        .rejects.toThrow("fallback render reached")
      expect(renders).toBe(1)
    } finally { process.env.PATH = savedPath }
  }, 30_000)

  exampleTest("same-timing head hot-swaps keep the audition; a tempo change restarts with audition, loop and play intact", async () => {
    const p = Project.create(join(dir, "restart"), score())
    const rev1 = p.head()
    const ac = new AbortController()
    const transports: NativeTransport[] = []
    const done = monitor(p, { fromBar: 1, untilBar: 3, signal: ac.signal, native: { device: "offline", bufferFrames: 512 }, onTransport: (nt) => transports.push(nt) })
    const until = async (f: () => Promise<boolean> | boolean, ms = 15_000) => {
      const t = Date.now()
      while (Date.now() - t < ms) { if (await f()) return; await sleep(50) }
      throw new Error("timed out")
    }
    try {
      await until(() => transports.length === 1)
      const nt1 = transports[0]!
      await until(async () => (await nt1.status()).activeRevision === rev1)
      await nt1.solo(["a"]); await nt1.mute(["c"])

      // same timing: new revision lands on the same transport and keeps the audition
      const rev2 = p.edit({ base: rev1, requestId: "e1", replace: [{ kind: "track", ...track("b", 67), gainDb: -3 }] })
      await until(async () => (await nt1.status()).pendingRevision === rev2 || (await nt1.status()).activeRevision === rev2)
      expect(transports.length).toBe(1)
      expect(nt1.audition).toEqual({ solo: ["a"], mute: ["c"] })

      // tempo change: fresh transport, audition carried, loop + playing re-established from fromBar
      const rev3 = p.edit({ base: rev2, requestId: "e2", bpm: 200 })
      await until(() => transports.length === 2)
      const nt2 = transports[1]!
      expect(nt2).not.toBe(nt1)
      expect(nt2.audition).toEqual({ solo: ["a"], mute: ["c"] })
      await until(async () => (await nt2.status()).activeRevision === rev3)
      const st = await nt2.status()
      expect(st.playing).toBe(true)
      expect(st.loop).toBeTruthy()
      expect(st.solo).toEqual(["a"])
    } finally {
      ac.abort()
      await done.catch(() => {})
    }
  }, 60_000)
})
