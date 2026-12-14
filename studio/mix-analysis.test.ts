// Integration tests for I2: buses, fader/pan/send automation, analysis ops,
// loudness assist, timbre calibration and low-register key disambiguation.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounce, bounceDetailed, bouncePlan } from "./bounce.ts"
import { compileGraph, validateMix } from "./mixer.ts"
import { Soundloop, SCORE_SCHEMA, tools } from "./host.ts"
import { inspect } from "./perception.ts"
import { paletteReport, timbreDistance, timbreFingerprint } from "./timbre.ts"
import type { Score } from "./types.ts"

const clip = (pattern: string, at = 0, repeats = 1) => ({ pattern, at, repeats, transpose: 0 })
const notePattern = { id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 110 }] }

function busScore(): Score {
  return {
    version: 1, bpm: 120, patterns: [notePattern],
    tracks: [
      { id: "lead", name: "Lead", clips: [clip("p", 0, 2)], output: "music" },
      { id: "bass", name: "Bass", clips: [clip("p", 0, 2)] },
    ],
    buses: [
      { id: "music", name: "Music", output: "premaster", gainDb: -3, pan: 0.2 },
      { id: "sub", name: "Sub", output: "music", gainDb: 0 },
    ],
    devices: [
      { id: "glue", type: "stock.compressor", params: { thresholdDbfs: -24, ratio: 4 } },
      { id: "space", type: "stock.delay", params: { time: "1/8", feedback: 0.2 } },
    ],
    chains: [
      { id: "music-fx", owner: "music", order: ["glue"] },
      { id: "ret-fx", owner: "ret", order: ["space"] },
    ],
    returns: [{ id: "ret", output: "premaster", pan: -0.5 }],
    sends: [{ id: "bus-send", from: "music", to: "ret", tap: "postFader", gainDb: -12 }],
    automation: [],
  }
}

test("buses: graph, chains, sends from buses, taps, cycles and validation", async () => {
  const s = busScore()
  expect(validateMix(s)).toEqual([])
  const g = compileGraph(s)
  const node = (id: string) => g.nodes.find((n) => n.id === id)!
  expect(node("music").kind).toBe("bus")
  expect(node("sub").kind).toBe("bus")
  expect(node("sub").output).toBe("music")
  expect(node("music").inserts.map((d) => d.id)).toEqual(["glue"])
  expect(node("ret").output).toBe("premaster")
  expect(node("ret").pan).toBe(-0.5)
  const send = g.edges.find((e) => e.via === "send")!
  expect(send.from).toBe("music")
  expect(send.to).toBe("ret")
  expect(send.sendId).toBe("bus-send")
  expect(send.active).toBe(true)
  expect(g.order.indexOf("lead")).toBeLessThan(g.order.indexOf("music"))
  expect(g.order.indexOf("sub")).toBeLessThan(g.order.indexOf("music"))
  expect(g.order.indexOf("music")).toBeLessThan(g.order.indexOf("premaster"))
  const plan = bouncePlan(s, { tap: "music", untilFrame: 600 })
  expect(plan.tap).toBe("music")
  expect(plan.edges.some((e) => e.to === "music" && e.via === "output")).toBe(true)
  const [busL] = await bounce(s, { tap: "music", untilFrame: 600 })
  expect(busL.some((x) => Math.abs(x) > 1e-6)).toBe(true)
  // bus tap equals the bus post-fader signal, not premaster (which includes bass)
  const [preL] = await bounce(s, { tap: "premaster", untilFrame: 600 })
  expect(Array.from(busL)).not.toEqual(Array.from(preL))

  const cyclic = busScore()
  cyclic.buses = [{ id: "a", output: "b" }, { id: "b", output: "a" }]
  for (const t of cyclic.tracks) delete t.output
  cyclic.sends = []
  cyclic.chains = []
  cyclic.returns = []
  expect(() => compileGraph(cyclic)).toThrow(/cycle/)
  expect(validateMix(cyclic).some((e) => /cycle/.test(e))).toBe(true)
  const badOut = busScore()
  badOut.buses![0]!.output = "ret"
  expect(validateMix(badOut).some((e) => /premaster or a bus/.test(e))).toBe(true)
  const dup = busScore()
  dup.buses!.push({ id: "lead", output: "premaster" })
  expect(validateMix(dup).some((e) => /duplicate node id/.test(e))).toBe(true)
})

test("automation targets: validation and 16-frame fader, pan and send evaluation", async () => {
  const db = (d: number): number => 10 ** (d / 20)
  const constant = new Float32Array(400).fill(1)
  const render = async (score: Score, tap: string): Promise<[Float32Array, Float32Array]> =>
    bounce(score, { tap, untilFrame: 112, samples: new Map([["t", [constant, constant]]]) })
  const loudPattern = { id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 127 }] }
  const source: Score = {
    version: 1, bpm: 120, patterns: [loudPattern],
    tracks: [{ id: "t", name: "T", clips: [clip("p")] }],
    devices: [{ id: "s", type: "stock.sampler", params: { attackMs: 0, releaseMs: 0 } }],
    chains: [{ id: "c", owner: "t", order: ["s"] }],
  }
  const gain: Score = {
    ...source,
    automation: [
      { id: "fader", target: { kind: "track", id: "t", parameter: "gainDb" }, unit: "dB",
        curve: "linear", points: [{ tick: 0, value: -24 }, { tick: 4, value: 0 }] },
    ],
  }
  expect(validateMix(gain)).toEqual([])
  const [gl] = await render(gain, "t")
  expect(gl[0]).toBeCloseTo(db(-24), 5)
  expect(gl[15]).toBeCloseTo(gl[0]!, 6)
  expect(gl[16]).toBeCloseTo(db(-24 + 24 * 16 / 100), 4)
  expect(gl[32]).toBeCloseTo(db(-24 + 24 * 32 / 100), 4)
  expect(gl[96]).toBeCloseTo(db(-24 + 24 * 96 / 100), 4)

  const pan: Score = {
    ...source,
    automation: [
      { id: "pan", target: { kind: "track", id: "t", parameter: "pan" }, unit: "normalized",
        curve: "linear", points: [{ tick: 0, value: 0 }, { tick: 4, value: 1 }] },
    ],
  }
  const [pl, pr] = await render(pan, "t")
  expect(pl[0]).toBeGreaterThan(pr[0]!)
  expect(pl[0]!).toBeCloseTo(1, 5)
  expect(pr[0]!).toBeCloseTo(0, 5)
  expect(pl[96]!).toBeCloseTo(0.08, 4)
  expect(pr[96]!).toBeCloseTo(1, 4)

  const send: Score = {
    ...source,
    returns: [{ id: "ret", output: "premaster" }],
    sends: [{ id: "snd", from: "t", to: "ret", tap: "postFader", gainDb: -12 }],
    automation: [
      { id: "send-fade", target: { kind: "send", id: "snd", parameter: "gainDb" }, unit: "dB",
        curve: "linear", points: [{ tick: 0, value: -30 }, { tick: 4, value: 0 }] },
    ],
  }
  const [sl] = await render(send, "ret")
  expect(sl[0]).toBeCloseTo(db(-30), 4)
  expect(sl[16]).toBeCloseTo(db(-30 + 30 * 16 / 100), 3)
  expect(sl[96]).toBeCloseTo(db(-30 + 30 * 96 / 100), 3)

  const badBase: Score = {
    ...source,
    returns: [{ id: "ret", output: "premaster" }],
    sends: [{ id: "snd", from: "t", to: "ret", tap: "postFader", gainDb: -12 }],
  }
  const bad = (lane: NonNullable<Score["automation"]>[number]): string[] =>
    validateMix({ ...badBase, automation: [lane] })
  expect(bad({ id: "x", target: { kind: "track", id: "t", parameter: "gainDb" }, unit: "pan", curve: "linear", points: [] })
    .some((e) => /unit pan != dB/.test(e))).toBe(true)
  expect(bad({ id: "x", target: { kind: "track", id: "t", parameter: "pan" }, unit: "pan", curve: "linear",
    points: [{ tick: 0, value: 2 }] }).some((e) => /out of -1..1/.test(e))).toBe(true)
  expect(bad({ id: "x", target: { kind: "send", id: "snd", parameter: "pan" }, unit: "pan", curve: "linear", points: [] })
    .some((e) => /send cannot automate pan/.test(e))).toBe(true)
  expect(bad({ id: "x", target: { kind: "bus", id: "ghost", parameter: "gainDb" }, unit: "dB", curve: "linear", points: [] })
    .some((e) => /target bus missing ghost/.test(e))).toBe(true)
  expect(bad({ id: "x", device: "s", target: { kind: "track", id: "t", parameter: "gainDb" }, unit: "dB",
    curve: "linear", points: [] }).some((e) => /either device or target/.test(e))).toBe(true)
  expect(SCORE_SCHEMA.properties.buses.items.properties.output.description).toContain("premaster")
  expect(SCORE_SCHEMA.properties.automation.items.properties.target.properties.parameter.enum).toEqual(["gainDb", "pan"])
})

test("host analysis ops: mix, timbre, palette, critique, fingerprint, inspect and master", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-i2-"))
  try {
    const host = new Soundloop(root)
    const score = {
      version: 1, bpm: 120,
      patterns: [
        { id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 110 }] },
        { id: "click", length: 960, notes: [0, 240, 480, 720].map((at, i) => ({ id: `c${i}`, at, duration: 60, pitch: 36, velocity: 110 })) },
      ],
      tracks: [
        { id: "lead", name: "Lead", clips: [clip("p", 0, 4)] },
        { id: "bass", name: "Bass", clips: [clip("p", 0, 4)], output: "music" },
        { id: "kick", name: "Kick", clips: [clip("click", 0, 4)] },
      ],
      buses: [{ id: "music", name: "Music", output: "premaster", gainDb: -3 }],
      devices: [{ id: "comp", type: "stock.compressor", params: { thresholdDbfs: -30, ratio: 8, attackMs: 1 } }],
      chains: [{ id: "busfx", owner: "music", order: ["comp"] }],
      sends: [{ id: "send1", from: "lead", to: "music", tap: "postFader", gainDb: -6 }],
    }
    const source = `return ${JSON.stringify(score)}`
    const { session, revision: base } = await host.call("create", { source }) as any
    const mix = await host.call("mix", { session }) as any
    expect(mix.nodes.map((n: any) => n.id).sort()).toEqual(["bass", "kick", "lead", "music"])
    const bus = mix.nodes.find((n: any) => n.id === "music")
    expect(bus.kind).toBe("bus")
    expect(typeof bus.lufs).toBe("number")
    expect(typeof bus.truePeakDbtp).toBe("number")
    expect(typeof bus.crestDb).toBe("number")
    expect(bus.clip).toBe(false)
    expect(bus.devices.comp.max.gainReductionDb).toBeGreaterThan(0)
    expect(typeof mix.devices.comp.mean.gainReductionDb).toBe("number")
    expect(mix.devices.comp.activeShare).toBeGreaterThan(0)
    await host.call("bounce", { session })
    const mixCached = await host.call("mix", { session }) as any
    expect(mixCached.devices.comp.max.gainReductionDb).toBeCloseTo(mix.devices.comp.max.gainReductionDb, 5)

    const loudScore = JSON.parse(JSON.stringify(score))
    loudScore.tracks = [{ id: "loud", name: "Loud", clips: [clip("p", 0, 1)], gainDb: 24 }]
    loudScore.buses = []; loudScore.sends = []
    loudScore.devices = [{ id: "boost", type: "stock.gain", params: { trimDb: 24 } }]
    loudScore.chains = [{ id: "c", owner: "loud", order: ["boost"] }]
    const loud = await host.call("create", { source: `return ${JSON.stringify(loudScore)}` }) as any
    const loudMix = await host.call("mix", { session: loud.session, untilFrame: 4800 }) as any
    expect(loudMix.nodes[0].clip).toBe(true)
    expect(loudMix.nodes[0].clipCount).toBeGreaterThan(0)
    expect(loudMix.nodes[0].peakDbfs).toBeGreaterThan(0)

    const tim = await host.call("timbre", { session, tracks: ["lead"] }) as any
    expect(tim.tracks.length).toBe(1)
    expect(tim.tracks[0].id).toBe("lead")
    expect(tim.tracks[0].fingerprint.spectralEnvelope.length).toBe(12)
    await expect(host.call("timbre", { session, tracks: ["nope"] })).rejects.toThrow("missing track")
    expect((tools.timbre.inputSchema.properties as any).tracks).toMatchObject({ type: "array" })
    expect((tools.mix.inputSchema.properties as any).fromFrame).toMatchObject({ type: "integer" })
    expect((tools.palette.inputSchema.properties as any).compareSessions).toMatchObject({ type: "array" })
    expect(tools.critique.inputSchema.required).toEqual(["session"])
    expect((tools.master.inputSchema.properties as any).ceilingDbtp.default).toBe(-1)

    const other = await host.call("create", { source }) as any
    const pal = await host.call("palette", { session, compareSessions: [other.session] }) as any
    expect(pal.threshold).toBeGreaterThan(0)
    expect(pal.pairs.some((p: any) => p.b.startsWith(`${other.session}:`) && p.flag === "too similar")).toBe(true)
    expect(pal.flagged).toBeGreaterThanOrEqual(1)

    const checks = await host.call("critique", { session }) as any
    expect(Array.isArray(checks)).toBe(true)
    expect(checks.map((c: any) => c.id)).toContain("signatureSound")
    expect(checks.find((c: any) => c.id === "signatureSound").status).toBe("pass")

    const audio = await host.call("bounce", { session }) as any
    const fp = await host.call("fingerprint", { session, audio: audio.id }) as any
    expect(fp.bpm).toBe(120)
    expect(fp.bars.length).toBeGreaterThan(0)
    expect(fp.sections.length).toBeGreaterThan(0)
    const clickSession = await host.call("create", { source: `return ${JSON.stringify({
      version: 1, bpm: 120, patterns: [score.patterns[1]],
      tracks: [{ id: "kick", name: "Kick", clips: [clip("click", 0, 4)] }],
    })}` }) as any
    const clickAudio = await host.call("bounce", { session: clickSession.session }) as any
    const clickFp = await host.call("fingerprint", { session: clickSession.session, audio: clickAudio.id }) as any
    expect(clickFp.bpm).toBe(120)
    expect(clickFp.bars.length).toBeGreaterThanOrEqual(2)
    const rep = await host.call("inspect", { session: clickSession.session, audio: clickAudio.id }) as any
    expect(rep.tempo.kind).toBe("estimate")
    expect(rep.tempo.method).toContain("bpmHint")

    const master = await host.call("master", {
      session, base, requestId: "master-1", targetLufs: -14, ceilingDbtp: -1, maxIterations: 4,
    }) as any
    expect(master.revision).not.toBe(base)
    expect(master.iterations).toBeGreaterThanOrEqual(1)
    expect(master.iterations).toBeLessThanOrEqual(4)
    expect(master.converged).toBe(true)
    expect(Math.abs(master.lufs - (-14))).toBeLessThanOrEqual(0.3)
    expect(typeof master.truePeakDbtp).toBe("number")
    expect(master.gainReduction).toHaveProperty("maxDb")
    expect(master.gainReduction).toHaveProperty("meanDb")
    expect(master.centroid).toHaveProperty("premasterHz")
    expect(master.centroid).toHaveProperty("masterHz")
    expect(master.centroid).toHaveProperty("warning")
    const after = await host.call("read", { session, revision: master.revision }) as any
    const rack = after.score.chains.find((c: any) => c.owner === "master")
    expect(rack).toBeTruthy()
    const lastId = rack.order[rack.order.length - 1]
    const limiter = after.score.devices.find((d: any) => d.id === lastId)
    expect(limiter.type).toBe("stock.limiter")
    expect(limiter.params.ceilingDbtp).toBe(-1)
    expect(limiter.params.inputGainDb).toBeCloseTo(master.limiter.inputGainDb, 3)
    const inserted = await host.call("master", {
      session, base: master.revision, requestId: "master-2", targetLufs: -14, ceilingDbtp: -2,
    }) as any
    const after2 = await host.call("read", { session, revision: inserted.revision }) as any
    const rack2 = after2.score.chains.find((c: any) => c.owner === "master")
    expect(rack2.order).toEqual(rack.order) // existing trailing limiter reused, not duplicated
    expect(after2.score.devices.find((d: any) => d.id === lastId).params.ceilingDbtp).toBe(-2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("bounceDetailed returns per-device telemetry and multi-tap outputs", async () => {
  const s = busScore()
  const res = await bounceDetailed(s, { untilFrame: 1200 }, ["music", "lead"])
  expect(res.taps.has("master")).toBe(true)
  expect(res.taps.has("music")).toBe(true)
  expect(res.taps.get("music")![0].length).toBe(1200)
  expect(res.telemetry.glue.type).toBe("stock.compressor")
  expect(Object.keys(res.telemetry.glue.max)).toContain("gainReductionDb")
  expect(Object.keys(res.telemetry.glue.mean)).toContain("gainReductionDb")
  expect(res.telemetry.glue).toHaveProperty("activeShare")
})

// ---- timbre calibration fixtures (freshly synthesized) --------------------
const SR = 48000
const hz = (m: number): number => 440 * 2 ** ((m - 69) / 12)
type Fx = (pitchMul: number, amp: number) => Float32Array
function synthNotes(gen: (t: number, f: number, dur: number) => number, pitches: number[], durPer = 0.5, total = 1.5): Float32Array {
  const x = new Float32Array(Math.round(SR * total))
  pitches.forEach((p, idx) => {
    const start = Math.round(idx * durPer * SR)
    const len = Math.round(durPer * SR)
    const f = hz(p)
    for (let i = 0; i < len && start + i < x.length; i++) x[start + i] += gen(i / SR, f, durPer)
  })
  return x
}
const FIXTURES: Record<string, Fx> = {
  "808": (mul, amp) => synthNotes((t, f) => {
    const ph = 2 * Math.PI * f * mul * t + 0.4 * Math.exp(-t / 0.04)
    const env = Math.exp(-t / 0.35) * (1 - Math.exp(-t / 0.002))
    return amp * 0.7 * env * Math.tanh(2.2 * Math.sin(ph))
  }, [36, 43, 41]),
  fm_ep: (mul, amp) => synthNotes((t, f) => {
    const fc = f * mul
    const env = Math.exp(-t / 0.45) * (1 - Math.exp(-t / 0.004)) * Math.min(1, (0.5 - t) / 0.08)
    const mod = 1.8 * Math.exp(-t / 0.18)
    return amp * 0.5 * Math.max(0, env) * Math.sin(2 * Math.PI * fc * t + mod * Math.sin(2 * Math.PI * fc * 14 * t))
  }, [48, 55, 60]),
  reese: (mul, amp) => synthNotes((t, f) => {
    const fc = f * mul
    let s = 0
    for (const d of [-0.006, 0.006, 0]) {
      let acc = 0
      for (let h = 1; h <= 24; h++) {
        const hf = fc * (1 + d) * h
        acc += (1 / Math.sqrt(1 + (hf / (fc * 3.5)) ** 4)) * Math.sin(2 * Math.PI * fc * (1 + d) * h * t) / h
      }
      s += acc
    }
    return amp * 0.35 * Math.min(1, t / 0.05) * Math.min(1, (0.75 - t) / 0.05) * Math.exp(-t / 1.2) * s
  }, [36, 43], 0.75),
  ks_pluck: (mul, amp) => synthNotes((t, f) => {
    const fc = f * mul
    let s = 0
    for (let h = 1; h <= 16; h++) s += Math.sin(2 * Math.PI * fc * h * t) * Math.exp(-t * (4 + 0.9 * h)) / h
    const burst = Math.exp(-t / 0.004) * 0.3 * Math.sin(2 * Math.PI * fc * 5 * t)
    return amp * 0.5 * ((1 - Math.exp(-t / 0.001)) * s + burst)
  }, [60, 64, 67], 0.4, 1.2),
  plucked_bell: (mul, amp) => synthNotes((t, f) => {
    const fc = f * mul
    let s = 0
    for (const [r, a, d] of [[1, 0.35, 2.5], [2.76, 0.8, 4], [5.4, 0.7, 7], [8.93, 0.55, 11]])
      s += a * Math.sin(2 * Math.PI * fc * r * t) * Math.exp(-t * d)
    return amp * 0.5 * (1 - Math.exp(-t / 0.001)) * s
  }, [72, 76, 79], 0.4, 1.2),
  metallic_hat: (mul, amp) => {
    const x = new Float32Array(SR * 1.2)
    let seed = 3
    for (let i = 0; i < x.length; i++) {
      const t = i / SR
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const n = (seed / 0x7fffffff) * 2 - 1
      const env = Math.exp(-(t % 0.3) / 0.03)
      let metal = 0
      for (const r of [1, 1.47, 1.83, 2.37, 3.11]) metal += Math.sin(2 * Math.PI * 3800 * r * mul * t)
      x[i] = amp * 0.35 * env * (n * 0.7 + metal * 0.1)
    }
    return x
  },
  clap: (_mul, amp) => {
    const x = new Float32Array(SR * 1.2)
    let seed = 9
    for (let i = 0; i < x.length; i++) {
      const beat = ((i / SR) % 0.5)
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const n = (seed / 0x7fffffff) * 2 - 1
      const env = Math.exp(-beat * 30) * 0.7 + (beat > 0.02 ? Math.exp(-(beat - 0.02) * 50) * 0.5 : 0) +
        (beat > 0.045 ? Math.exp(-(beat - 0.045) * 35) * 0.5 : 0)
      x[i] = amp * 0.5 * Math.max(0, env) * n
    }
    return x
  },
  supersaw_pad: (mul, amp) => synthNotes((t, f) => {
    const fc = f * mul
    let s = 0
    for (const d of [-0.01, -0.006, -0.003, 0, 0.003, 0.006, 0.01]) {
      let acc = 0
      for (let h = 1; h <= 32; h++) {
        const hf = fc * (1 + d) * h
        acc += (1 / Math.sqrt(1 + (hf / (fc * 7)) ** 4)) * Math.sin(2 * Math.PI * fc * (1 + d) * h * t) / h
      }
      s += acc
    }
    const env = Math.min(1, t / 0.25) * Math.min(1, (0.5 - t) / 0.1)
    return amp * 0.16 * Math.max(0, env) * s
  }, [60, 64, 67]),
}

test("timbre calibration: same patch pitch/level stays similar, eight instruments separate", () => {
  const names = Object.keys(FIXTURES)
  const base = names.map((n) => ({ id: n, fingerprint: timbreFingerprint([FIXTURES[n]!(1, 0.5)], SR) }))
  const report = paletteReport(base)
  expect(report.pairs.length).toBe(28)
  expect(report.flagged).toBe(0)
  for (const p of report.pairs) expect(p.distance).toBeGreaterThan(report.threshold)
  const variantPitch = names.map((n) => ({
    id: n, fingerprint: timbreFingerprint([FIXTURES[n]!(2 ** (5 / 12), 0.5)], SR),
  }))
  const variantLevel = names.map((n) => ({
    id: n, fingerprint: timbreFingerprint([FIXTURES[n]!(1, 0.08)], SR),
  }))
  for (let i = 0; i < names.length; i++) {
    expect(timbreDistance(base[i]!.fingerprint, variantPitch[i]!.fingerprint)).toBeLessThan(report.threshold)
    expect(timbreDistance(base[i]!.fingerprint, variantLevel[i]!.fingerprint)).toBeLessThan(report.threshold)
    const similar = paletteReport([base[i]!, variantPitch[i]!])
    expect(similar.pairs[0]!.flag).toBe("too similar")
    expect(similar.flagged).toBe(1)
  }
})

test("key estimate: F minor progression with bass on F resolves to F minor, not relative major", () => {
  const sr = 48000
  const tone = (freq: number, amp: number, dur: number): Float32Array => {
    const x = new Float32Array(Math.round(sr * dur))
    for (let i = 0; i < x.length; i++) {
      const t = i / sr
      const env = Math.min(1, t / 0.01) * Math.exp(-t / (dur * 1.5))
      x[i] = amp * env * (Math.sin(2 * Math.PI * freq * t) + 0.3 * Math.sin(4 * Math.PI * freq * t) + 0.15 * Math.sin(6 * Math.PI * freq * t))
    }
    return x
  }
  const mix = (bufs: Float32Array[]): Float32Array => {
    const n = bufs.reduce((a, b) => a + b.length, 0)
    const out = new Float32Array(n)
    let at = 0
    for (const b of bufs) { out.set(b, at); at += b.length }
    return out
  }
  // Fm7 | Dbmaj7 | Ab | Eb with the bass anchored on F (F2) throughout.
  const chords = [[53, 56, 60, 63], [49, 53, 56, 60], [56, 60, 63], [51, 55, 58]]
  const bars = chords.map((ch) => {
    const pad = mix(ch.map((p) => tone(hz(p), 0.12, 0.9)))
    const bass = tone(hz(41), 0.65, 0.9)
    const out = new Float32Array(Math.max(pad.length, bass.length))
    for (let i = 0; i < out.length; i++) out[i] = (pad[i] ?? 0) + (bass[i] ?? 0)
    return out
  })
  const key = inspect([mix(bars)], { sampleRate: sr }).chroma.key
  expect(key.kind).toBe("estimate")
  expect(key.value).toBe("F minor")
})

test("bus automation pan and return pan affect rendered stereo balance", async () => {
  const s: Score = {
    version: 1, bpm: 120, patterns: [notePattern],
    tracks: [{ id: "t", name: "T", clips: [clip("p", 0, 2)] }],
    buses: [{ id: "b", output: "premaster", pan: -1 }],
    returns: [{ id: "r", output: "b", pan: 0 }],
    sends: [{ id: "s", from: "t", to: "r", tap: "postFader", gainDb: 0 }],
    automation: [
      { id: "buspan", target: { kind: "bus", id: "b", parameter: "pan" }, unit: "pan",
        curve: "linear", points: [{ tick: 0, value: -1 }, { tick: 4, value: 1 }] },
    ],
  }
  expect(validateMix(s)).toEqual([])
  const [l, r] = await bounce(s, { tap: "b", untilFrame: 240 })
  expect(Math.max(...l.slice(0, 40))).toBeGreaterThan(Math.max(...r.slice(0, 40)))
  expect(Math.max(...r.slice(120))).toBeGreaterThan(Math.max(...l.slice(120)))
})
