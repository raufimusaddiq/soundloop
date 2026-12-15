import { expect, test } from "bun:test"
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop } from "./host.ts"
import { PLUGIN_SOURCE_DIR } from "./plugins/build.ts"
import { canonical, Project, ProjectError, resetFlockGuardForTests, setFlockGuardForTests } from "./project.ts"
import { decodeWav } from "./wav.ts"
import type { Score } from "./types.ts"

const noGcc = Bun.which("gcc") === null
const tempRoot = (tag: string) => mkdtempSync(join(tmpdir(), `soundloop-g4-${tag}-`))
const clip = (pattern: string) => ({ pattern, at: 0, repeats: 1, transpose: 0 })

const clapChildCount = (): number => {
  let n = 0
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const status = readFileSync(`/proc/${name}/status`, "utf8")
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
      const comm = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? ""
      if (ppid === process.pid && comm.includes("clap-host")) n++
    } catch { /* vanished */ }
  }
  return n
}

const waitNoClapChildren = async (): Promise<number> => {
  const deadline = Date.now() + 3000
  for (;;) {
    const n = clapChildCount()
    if (n === 0 || Date.now() >= deadline) return n
    await Bun.sleep(25)
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(path, out)
    else out.push(path)
  }
  return out
}

function pcmDiff(a: [Float32Array, Float32Array], b: [Float32Array, Float32Array]): number {
  let maxDiff = 0
  for (let ch = 0; ch < 2; ch++) {
    const len = Math.max(a[ch].length, b[ch].length)
    for (let i = 0; i < len; i++)
      maxDiff = Math.max(maxDiff, Math.abs((a[ch][i] ?? 0) - (b[ch][i] ?? 0)))
  }
  return maxDiff
}

async function bouncePcm(host: Soundloop, session: string, revision?: string, opts: Record<string, unknown> = {}) {
  const out = await host.call("bounce", {
    session, ...(revision ? { revision } : {}), untilFrame: 50400, ...opts,
  }) as any
  // MCP-safe results carry a session-relative name, not an absolute path
  const wav = decodeWav(readFileSync(join(host.sessions.attach(session).dir, out.name)))
  return [wav.channels[0]!, wav.channels[1] ?? wav.channels[0]!] as [Float32Array, Float32Array]
}

function automationScore(extraDevices: Score["devices"] = [], extraOrder: string[] = []): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 960, pitch: 60, velocity: 110 }] }],
    tracks: [{ id: "t", name: "T", clips: [clip("p")], gainDb: -3, pan: 0.2 }],
    devices: [{ id: "syn", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1800, releaseS: 0.05 } }, ...(extraDevices ?? [])],
    chains: [{ id: "c", owner: "t", order: ["syn", ...extraOrder] }],
    returns: [{ id: "ret", output: "premaster", gainDb: -4 }],
    sends: [{ id: "snd", from: "t", to: "ret", tap: "postFader", gainDb: -6 }],
    automation: [
      { id: "fader", target: { kind: "track", id: "t", parameter: "gainDb" }, unit: "dB", curve: "linear",
        points: [{ tick: 0, value: -6 }, { tick: 960, value: 6 }] },
      { id: "pan", target: { kind: "track", id: "t", parameter: "pan" }, unit: "pan", curve: "linear",
        points: [{ tick: 0, value: -0.6 }, { tick: 960, value: 0.6 }] },
      { id: "send-fade", target: { kind: "send", id: "snd", parameter: "gainDb" }, unit: "dB", curve: "linear",
        points: [{ tick: 0, value: -18 }, { tick: 960, value: 0 }] },
    ],
  }
}

async function freezePcmDiff(host: Soundloop, score: Score): Promise<number> {
  const { session, revision: base } = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
  const original = await bouncePcm(host, session, base)
  const frozen = await host.call("freeze", { session, base, requestId: "fz", track: "t" }) as any
  const after = await bouncePcm(host, session, frozen.revision)
  return pcmDiff(original, after)
}

test("G-H5: freeze keeps moving fader/pan/send automation identical on latent limiter and non-latent chains", async () => {
  const root = tempRoot("h5-limiter")
  try {
    const host = new Soundloop(root)
    const nonLatent = await freezePcmDiff(host, automationScore())
    expect(nonLatent).toBeLessThan(1e-6)
    const latent = await freezePcmDiff(host, automationScore(
      [{ id: "lim", type: "stock.limiter", params: { lookaheadMs: 4, ceilingDbtp: 0, inputGainDb: 0 } }],
      ["lim"],
    ))
    console.log(`G-H5 limiter maxDiff=${latent}`)
    expect(latent).toBeLessThan(1e-6)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test.skipIf(noGcc)("G-H5: freeze keeps moving automation identical through 64-frame CLAP testgain latency", async () => {
  const root = tempRoot("h5-clap")
  try {
    mkdirSync(join(root, "plugins-build"), { recursive: true })
    const hostDest = join(root, "plugins-build", "clap-host")
    const vendor = join(PLUGIN_SOURCE_DIR, "vendor", "clap")
    const compile = (args: string[]) => {
      const res = Bun.spawnSync(["gcc", "-O2", "-Wall", "-I", vendor, ...args], { stdout: "pipe", stderr: "pipe" })
      if (res.exitCode !== 0) throw new Error(new TextDecoder().decode(res.stderr))
    }
    compile([join(PLUGIN_SOURCE_DIR, "host", "clap-host.c"), "-ldl", "-lpthread", "-lm", "-o", hostDest])
    const clapDir = join(root, "claps")
    mkdirSync(clapDir, { recursive: true })
    compile(["-shared", "-fPIC", join(PLUGIN_SOURCE_DIR, "test-plugins", "testgain.c"), "-lm", "-o", join(clapDir, "testgain.clap")])
    const host = new Soundloop(root)
    await host.scanPluginsLocal([clapDir])
    const score = automationScore(
      [{ id: "g", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 } }],
      ["g"],
    )
    const diff = await freezePcmDiff(host, score)
    console.log(`G-H5 testgain maxDiff=${diff}`)
    expect(diff).toBeLessThan(1e-6)
    expect(await waitNoClapChildren()).toBe(0)
  } finally {
    await waitNoClapChildren()
    rmSync(root, { recursive: true, force: true })
  }
})

function muteScore(trackExtra: Record<string, unknown> = {}, extraTracks: Score["tracks"] = []): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 110 }] }],
    tracks: [
      { id: "t", name: "T", clips: [clip("p")], ...trackExtra },
      ...extraTracks,
    ],
  }
}

test("G-H6: freezing a muted track captures audio and preserves mute state for thaw", async () => {
  const root = tempRoot("h6-mute")
  try {
    const host = new Soundloop(root)
    const baseline = await host.call("create", { source: `return ${JSON.stringify(muteScore())}` }) as any
    const expected = await bouncePcm(host, baseline.session, baseline.revision)
    const mutedScore = muteScore({ mute: true })
    const muted = await host.call("create", { source: `return ${JSON.stringify(mutedScore)}` }) as any
    const frozen = await host.call("freeze", { session: muted.session, base: muted.revision, requestId: "fz", track: "t" }) as any
    const frozenScore = (await host.call("read", { session: muted.session, revision: frozen.revision }) as any).score
    expect(frozenScore.tracks[0].mute).toBe(true)
    const t = frozenScore.tracks[0]
    const unfrozen = await host.call("edit", {
      session: muted.session, base: frozen.revision, requestId: "unmute",
      replace: [{ kind: "track", ...t, mute: false }],
    }) as any
    const actual = await bouncePcm(host, muted.session, unfrozen.revision)
    const diff = pcmDiff(expected, actual)
    console.log(`G-H6 muted maxDiff=${diff}`)
    expect(diff).toBeLessThan(1e-6)
    const muted2 = await host.call("create", { source: `return ${JSON.stringify(mutedScore)}` }) as any
    const frozen2 = await host.call("freeze", { session: muted2.session, base: muted2.revision, requestId: "fz", track: "t" }) as any
    const thawed = await host.call("thaw", { session: muted2.session, base: frozen2.revision, requestId: "th", track: "t" }) as any
    const thawScore = (await host.call("read", { session: muted2.session, revision: thawed.revision }) as any).score
    expect(thawScore.tracks[0].mute).toBe(true)
    expect(canonical(thawScore)).toBe(canonical(mutedScore))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("G-H6: freezing a solo-excluded track captures audio without disturbing solo", async () => {
  const root = tempRoot("h6-solo")
  try {
    const host = new Soundloop(root)
    const other = { id: "u", name: "U", clips: [clip("p")], gainDb: -12 }
    const baselineScore = muteScore({ solo: true }, [{ ...other, mute: true }])
    const baseline = await host.call("create", { source: `return ${JSON.stringify(baselineScore)}` }) as any
    const expected = await bouncePcm(host, baseline.session, baseline.revision)
    const soloedOutScore = muteScore({ solo: false }, [{ ...other, solo: true }])
    const soloed = await host.call("create", { source: `return ${JSON.stringify(soloedOutScore)}` }) as any
    const frozen = await host.call("freeze", { session: soloed.session, base: soloed.revision, requestId: "fz", track: "t" }) as any
    const frozenScore = (await host.call("read", { session: soloed.session, revision: frozen.revision }) as any).score
    expect(frozenScore.tracks.find((x: any) => x.id === "t").solo).toBe(false)
    expect(frozenScore.tracks.find((x: any) => x.id === "u").solo).toBe(true)
    const t = frozenScore.tracks.find((x: any) => x.id === "t")
    const u = frozenScore.tracks.find((x: any) => x.id === "u")
    const swapped = await host.call("edit", {
      session: soloed.session, base: frozen.revision, requestId: "solo-swap",
      replace: [
        { kind: "track", ...t, solo: true },
        { kind: "track", ...u, solo: false, mute: true },
      ],
    }) as any
    const actual = await bouncePcm(host, soloed.session, swapped.revision)
    const diff = pcmDiff(expected, actual)
    console.log(`G-H6 solo maxDiff=${diff}`)
    expect(diff).toBeLessThan(1e-6)
    const soloed2 = await host.call("create", { source: `return ${JSON.stringify(soloedOutScore)}` }) as any
    const frozen2 = await host.call("freeze", { session: soloed2.session, base: soloed2.revision, requestId: "fz", track: "t" }) as any
    const thawed = await host.call("thaw", { session: soloed2.session, base: frozen2.revision, requestId: "th", track: "t" }) as any
    const thawScore = (await host.call("read", { session: soloed2.session, revision: thawed.revision }) as any).score
    expect(thawScore.tracks.find((x: any) => x.id === "t").solo).toBe(false)
    expect(thawScore.tracks.find((x: any) => x.id === "u").solo).toBe(true)
    expect(canonical(thawScore)).toBe(canonical(soloedOutScore))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("G-M6: thaw restores exact collection shape; unrelated edit keeps explicit empty assets", async () => {
  const root = tempRoot("m6")
  try {
    const host = new Soundloop(root)
    const base: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "a", name: "A", clips: [clip("p")] }],
    }
    for (const score of [base, { ...structuredClone(base), assets: [] as NonNullable<Score["assets"]> }]) {
      const created = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
      const before = (await host.call("read", { session: created.session, revision: created.revision }) as any).score
      const frozen = await host.call("freeze", { session: created.session, base: created.revision, requestId: "fz", track: "a" }) as any
      const thawed = await host.call("thaw", { session: created.session, base: frozen.revision, requestId: "th", track: "a" }) as any
      const after = (await host.call("read", { session: created.session, revision: thawed.revision }) as any).score
      expect(canonical(after)).toBe(canonical(before))
      if (Object.hasOwn(score, "assets")) {
        expect(Object.hasOwn(after, "assets")).toBe(true)
        expect(after.assets).toEqual([])
      } else {
        expect(Object.hasOwn(after, "assets")).toBe(false)
        expect(Object.hasOwn(after, "devices")).toBe(false)
        expect(Object.hasOwn(after, "chains")).toBe(false)
      }
    }
    const emptyAssetsScore = { ...structuredClone(base), assets: [] }
    const explicit = await host.call("create", { source: `return ${JSON.stringify(emptyAssetsScore)}` }) as any
    const edited = await host.call("edit", {
      session: explicit.session, base: explicit.revision, requestId: "bpm", bpm: 132,
    }) as any
    const afterEdit = (await host.call("read", { session: explicit.session, revision: edited.revision }) as any).score
    expect(afterEdit.bpm).toBe(132)
    expect(Object.hasOwn(afterEdit, "assets")).toBe(true)
    expect(afterEdit.assets).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const minimalScore = (): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "a", name: "A", clips: [clip("p")] }],
})

test("G-M4: unavailable flock guard refuses stale reclaim with STALE_LOCK_MANUAL", () => {
  const root = tempRoot("m4")
  const p = Project.create(join(root, "song"), minimalScore())
  const lock = join(p.dir, ".lock")
  const old = new Date(Date.now() - 3600_000)
  writeFileSync(lock, "")
  utimesSync(lock, old, old)
  const headBefore = p.head()
  setFlockGuardForTests(null)
  try {
    let err: unknown
    try {
      p.edit({ base: headBefore, requestId: "stale", bpm: 121 })
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(ProjectError)
    expect((err as ProjectError).code).toBe("STALE_LOCK_MANUAL")
    expect((err as ProjectError).message).toContain(lock)
    expect((err as ProjectError).message).toContain("rm ")
    expect(existsSync(lock)).toBe(true)
    expect(p.head()).toBe(headBefore)
    unlinkSync(lock)
    const next = p.edit({ base: headBefore, requestId: "fresh", bpm: 122 })
    expect(p.read(next).bpm).toBe(122)
  } finally {
    resetFlockGuardForTests()
    rmSync(root, { recursive: true, force: true })
  }
})
