import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounceDetailed } from "./bounce.ts"
import { Soundloop, setFreezeIoHookForTests, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { decodeWav } from "./wav.ts"
import type { Score } from "./types.ts"

const clip = (pattern: string, at = 0, repeats = 1) => ({ pattern, at, repeats, transpose: 0 })
const tempRoot = (tag: string) => mkdtempSync(join(tmpdir(), `soundloop-f3-${tag}-`))

test("F1: plugins.scan exposes no path arguments; dirs rejected; plugin errors hide absolute paths", async () => {
  const root = tempRoot("trust")
  try {
    const host = new Soundloop(root)
    const scanProps = (tools["plugins.scan"].inputSchema as any).properties
    expect(Object.keys(scanProps)).toEqual([])
    const listed = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      tools, host.call.bind(host)) as any
    const scan = listed.result.tools.find((t: any) => t.name === "plugins.scan")
    expect(Object.keys(scan.inputSchema.properties)).toEqual([])
    expect(scan.inputSchema.required).toEqual([])

    const call = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "plugins.scan", arguments: { dirs: [root] } },
    }), tools, host.call.bind(host)) as any
    expect(call.result.isError).toBe(true)
    expect(call.result.content[0].text).toContain("Invalid argument dirs")
    expect(call.result.content[0].text).not.toContain(root)

    await expect(host.call("plugins.scan", { dirs: [root] })).rejects.toThrow(/Invalid argument dirs/)
    const missing = await host.call("plugins.list", {}).catch((e) => e) as Error
    expect(missing.message).toContain("no plugin inventory at")
    expect(missing.message).not.toContain(root)
    expect(missing.message).not.toMatch(/(^|\s)\/[^\s]/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function freezeScore(): Score {
  return {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 100 }] }],
    tracks: [
      { id: "t", name: "T", clips: [clip("p")], gainDb: -3, pan: 0.2 },
      { id: "src", name: "Src", clips: [clip("p")] },
    ],
    returns: [{ id: "ret", output: "premaster", gainDb: -3 }],
    sends: [
      { id: "snd", from: "t", to: "ret", tap: "postFader", gainDb: -6 },
      { id: "in-snd", from: "src", to: "t", tap: "postInsert", gainDb: -9 },
    ],
    devices: [{ id: "syn", type: "stock.synth", params: { waveform: "saw", cutoffHz: 1200, releaseS: 0.05 } }],
    chains: [{ id: "chain", owner: "t", order: ["syn"] }],
    automation: [
      { id: "fader", target: { kind: "track", id: "t", parameter: "gainDb" }, unit: "dB",
        curve: "linear", points: [{ tick: 0, value: -6 }, { tick: 960, value: -6 }] },
      { id: "pan", target: { kind: "track", id: "t", parameter: "pan" }, unit: "normalized",
        curve: "linear", points: [{ tick: 0, value: 0.1 }, { tick: 960, value: 0.7 }] },
      { id: "send-fade", target: { kind: "send", id: "snd", parameter: "gainDb" }, unit: "dB",
        curve: "linear", points: [{ tick: 0, value: -12 }, { tick: 960, value: -3 }] },
      { id: "cutoff", device: "syn", parameter: "cutoffHz", unit: "Hz",
        curve: "linear", points: [{ tick: 0, value: 800 }, { tick: 960, value: 6000 }] },
      { id: "in-fade", target: { kind: "send", id: "in-snd", parameter: "gainDb" }, unit: "dB",
        curve: "linear", points: [{ tick: 0, value: -9 }, { tick: 960, value: -9 }] },
    ],
  }
}

test("F10: freeze captures pre-fader post-insert; fader/pan automation and post-fader send apply once", async () => {
  const root = tempRoot("freeze")
  try {
    const host = new Soundloop(root)
    const source = `return ${JSON.stringify(freezeScore())}`
    const { session, revision: base } = await host.call("create", { source }) as any
    const original = await host.call("bounce", { session, revision: base, maxSeconds: 1 }) as any
    const frozen = await host.call("freeze", { session, base, requestId: "fz-1", track: "t" }) as any
    const frozenScore = (await host.call("read", { session, revision: frozen.revision }) as any).score
    expect(frozenScore.tracks.find((t: any) => t.id === "t").gainDb).toBe(-3)
    expect(frozenScore.tracks.find((t: any) => t.id === "t").pan).toBe(0.2)
    expect(frozenScore.automation.map((a: any) => a.id).sort()).toEqual(["fader", "pan", "send-fade"])
    expect(frozenScore.tracks[0].frozen.bakedAutomation.map((a: any) => a.id).sort()).toEqual(["cutoff", "in-fade"])
    expect(frozenScore.sends.map((s: any) => s.id)).toEqual(["snd"])
    const frozenBounce = await host.call("bounce", { session, revision: frozen.revision, maxSeconds: 1 }) as any
    if (original.id === frozenBounce.id) {
      expect(frozenBounce.id).toBe(original.id)
    } else {
      const a = decodeWav(readFileSync(join(root, "sessions", session, original.name)))
      const b = decodeWav(readFileSync(join(root, "sessions", session, frozenBounce.name)))
      let maxDiff = 0
      for (let ch = 0; ch < 2; ch++)
        for (let i = 0; i < a.channels[ch]!.length; i++)
          maxDiff = Math.max(maxDiff, Math.abs(a.channels[ch]![i]! - (b.channels[ch]![i] ?? 0)))
      // Same float32 samples; only freeze asset encode/decode rounding may differ in the last bit.
      expect(maxDiff).toBeLessThan(1e-6)
    }
    const thawed = await host.call("thaw", { session, base: frozen.revision, requestId: "th-1", track: "t" }) as any
    const after = (await host.call("read", { session, revision: thawed.revision }) as any).score
    expect(after.automation.map((a: any) => a.id).sort()).toEqual(["cutoff", "fader", "in-fade", "pan", "send-fade"])
    expect(after.sends.map((s: any) => s.id).sort()).toEqual(["in-snd", "snd"])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("F22: freeze cleans temp files; thaw preserves absent assets shape and shared asset references", async () => {
  const root = tempRoot("freeze-shape")
  try {
    const host = new Soundloop(root)
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "a", name: "A", clips: [clip("p")] }],
    }
    const { session, revision: base } = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
    const fa = await host.call("freeze", { session, base, requestId: "fa", track: "a" }) as any
    const assetsDir = join(root, "sessions", session, "assets")
    expect(readdirSync(assetsDir).filter((f) => f.endsWith(".tmp"))).toEqual([])
    const ta = await host.call("thaw", { session, base: fa.revision, requestId: "ta", track: "a" }) as any
    const afterA = (await host.call("read", { session, revision: ta.revision }) as any).score
    expect(Object.hasOwn(afterA, "assets")).toBe(false)

    // Shared asset: another device referencing the frozen asset keeps it on thaw.
    const s2 = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
    const f2 = await host.call("freeze", { session: s2.session, base: s2.revision, requestId: "f2", track: "a" }) as any
    await host.call("edit", {
      session: s2.session, base: f2.revision, requestId: "share",
      replace: [
        { kind: "device", id: "copy", type: "stock.sampler", asset: f2.asset, params: { rootPitch: 60, attackMs: 0, releaseMs: 0, loop: false, gainDb: 0, velocityCurve: 1 } },
      ],
    })
    const t2 = await host.call("thaw", { session: s2.session, base: (await host.call("read", { session: s2.session }) as any).revision, requestId: "t2", track: "a" }) as any
    const afterS2 = (await host.call("read", { session: s2.session, revision: t2.revision }) as any).score
    expect(afterS2.assets.some((a: any) => a.id === f2.asset)).toBe(true)
    expect(readdirSync(assetsDir).filter((f) => f.endsWith(".tmp"))).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("G-L1: freeze write/rename failure leaves no temp files and keeps head", async () => {
  const root = tempRoot("freeze-fail")
  try {
    const host = new Soundloop(root)
    const score: Score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
      tracks: [{ id: "a", name: "A", clips: [clip("p")] }],
    }
    const { session, revision: base } = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
    setFreezeIoHookForTests(() => { throw new Error("injected rename failure") })
    try {
      await expect(host.call("freeze", { session, base, requestId: "fz-fail", track: "a" }))
        .rejects.toThrow(/injected rename failure/)
    } finally {
      setFreezeIoHookForTests(undefined)
    }
    const head = (await host.call("read", { session }) as any).revision
    expect(head).toBe(base)
    const sessionDir = join(root, "sessions", session)
    const temps: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (path.endsWith(".tmp")) temps.push(path)
      }
    }
    walk(sessionDir)
    expect(temps).toEqual([])
    const assetsDir = join(sessionDir, "assets")
    const assets = readdirSync(assetsDir)
    expect(assets).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("F7: master verifies true-peak and LUFS compliance before commit; failure is structured and uncommitted", async () => {
  const root = tempRoot("master")
  try {
    const host = new Soundloop(root)
    const score = {
      version: 1, bpm: 120,
      patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 127 }] }],
      tracks: [{ id: "lead", name: "Lead", clips: [clip("p", 0, 2)] }],
    }
    const { session, revision: base } = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
    const failed = await host.call("master", {
      session, base, requestId: "fail", targetLufs: -3, ceilingDbtp: -12, maxIterations: 2,
    }) as any
    expect(failed.ok).toBe(false)
    expect(failed.committed).toBe(false)
    expect(failed.revision).toBeNull()
    expect(failed.code).toBe("MASTER_NOT_COMPLIANT")
    expect(failed.error).toBeTruthy()
    const headAfterFail = (await host.call("read", { session }) as any).revision
    expect(headAfterFail).toBe(base)
    const okRes = await host.call("master", {
      session, base, requestId: "ok", targetLufs: -14, ceilingDbtp: -1, maxIterations: 4,
    }) as any
    expect(okRes.ok).toBe(true)
    expect(okRes.committed).toBe(true)
    expect(okRes.revision).not.toBe(base)
    expect(okRes.lufs).toBeGreaterThanOrEqual(-14.3)
    expect(okRes.lufs).toBeLessThanOrEqual(-13.7)
    expect(okRes.truePeakDbtp).toBeLessThanOrEqual(-1 + 1e-6)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("F8: driven limiter reports positive gainReductionDb max and activeShare > 0", async () => {
  const score: Score = {
    version: 1, bpm: 120,
    patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 480, pitch: 60, velocity: 127 }] }],
    tracks: [{ id: "lead", name: "Lead", clips: [clip("p", 0, 2)] }],
    devices: [{ id: "lim", type: "stock.limiter", params: { inputGainDb: 24, ceilingDbtp: -12 } }],
    chains: [{ id: "c", owner: "lead", order: ["lim"] }],
  }
  const rendered = await bounceDetailed(score, { untilFrame: 24000 }, ["master"])
  const tel = rendered.telemetry.lim
  expect(tel.max.gainReductionDb).toBeGreaterThan(0)
  expect(tel.activeShare).toBeGreaterThan(0)
})
