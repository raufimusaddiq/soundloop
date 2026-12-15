import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { buildPlugins, type BuildResult } from "./plugins/build.ts"
import { loadInventorySafe } from "./plugins/resolve.ts"
import { decodeWav } from "./wav.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const tempRoot = (tag: string): string => mkdtempSync(join(tmpdir(), `soundloop-i1-${tag}-`))
const noGcc = Bun.which("gcc") === null

const emptyScore = `return {version:1,bpm:120,tracks:[{id:"main",name:"Main",clips:[]}],patterns:[]}`

test("dsl op compiles and describes source, returns structured errors; patches/patch expose the library", async () => {
  const root = tempRoot("dsl")
  try {
    const host = new Soundloop(root)
    const list = await host.call("patches", {}) as any[]
    expect(list.length).toBeGreaterThanOrEqual(10)
    const p808 = list.find((p) => p.name === "808")
    expect(p808).toMatchObject({ kind: "instrument" })
    expect(p808.description.length).toBeGreaterThan(0)
    expect(p808.genres).toContain("trap")
    expect((await host.call("patches", { query: "hi-hat" }) as any[]).map((p) => p.name)).toEqual(["metallic_hat"])
    expect((await host.call("patch", { name: "808" }) as any).source).toContain("function voice")
    await expect(host.call("patch", { name: "../808" })).rejects.toThrow(/invalid patch name/)
    await expect(host.call("patch", { name: "nope" })).rejects.toThrow(/unknown patch/)

    const ok = await host.call("dsl", { source: (await host.call("patch", { name: "808" }) as any).source }) as any
    expect(ok.ok).toBe(true)
    expect(ok.kind).toBe("instrument")
    expect(ok.polyphony).toBeGreaterThan(0)
    expect(ok.params.map((p: any) => p.name)).toContain("drive")
    const bad = await host.call("dsl", {
      source: `const params = { cutoff: { default: 100, min: 10, max: 1000 } }\nfunction voice(v,p,s,d) { return p.cutof * v.freq }`,
    }) as any
    expect(bad.ok).toBe(false)
    expect(bad.error.line).toBeGreaterThan(0)
    expect(bad.error.col).toBeGreaterThan(0)
    expect(bad.error.hint).toContain("cutoff")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("dsl device validation happens at commit with device id + line:col + hint; params and automation describe the patch", async () => {
  const root = tempRoot("dsl-score")
  try {
    const host = new Soundloop(root)
    const bad = `const params = { cutoff: { default: 100, min: 10, max: 1000 } }\nfunction voice(v,p,s,d) { return p.cutof * v.freq }`
    const source = `const params = { cutoff: { default: 100, min: 10, max: 1000, unit: "Hz" } }\nconst state = { p: 0 }\nfunction voice(v,p,s,d) { s.p = fract(s.p + v.freq/v.sr); return Math.sin(2*Math.PI*s.p) * adsr(v,0.001,0.05,1,0.05) * v.vel }`
    const badScore = `return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],devices:[{id:"bad-dsl",type:"dsl",source:${JSON.stringify(bad)},params:{}}],chains:[{id:"c",owner:"lead",order:["bad-dsl"]}]}`
    const err = await host.call("create", { source: badScore }).catch((e) => e) as Error
    expect(err.message).toContain("device bad-dsl: dsl compile error at")
    expect(err.message).toMatch(/\d+:\d+/)
    expect(err.message).toContain("hint")

    const okSource = `return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],devices:[{id:"lead-dsl",type:"dsl",source:${JSON.stringify(source)},params:{cutoff:500}}],chains:[{id:"c",owner:"lead",order:["lead-dsl"]}],automation:[{id:"a",device:"lead-dsl",parameter:"cutoff",unit:"normalized",curve:"scurve",points:[{tick:0,value:0.1},{tick:960,value:0.9}]}]}`
    const created = await host.call("create", { source: okSource }) as any
    const plan = await host.call("plan", { session: created.session }) as any
    expect(plan.tracks[0].instrument).toBe("dsl")
    const out = await host.call("bounce", { session: created.session, maxSeconds: 1 }) as any
    const wav = decodeWav(readFileSync(out.path))
    let peak = 0
    for (const x of wav.channels[0]!) peak = Math.max(peak, Math.abs(x))
    expect(peak).toBeGreaterThan(0.001)

    const pErr = await host.call("create", { source: okSource.replace("params:{cutoff:500}", "params:{nope:1}") }).catch((e) => e) as Error
    expect(pErr.message).toContain("device lead-dsl: unknown param nope")
    const badAuto = okSource.replace('parameter:"cutoff"', 'parameter:"missing"')
    const aErr = await host.call("create", { source: badAuto }).catch((e) => e) as Error
    expect(aErr.message).toContain("unknown parameter missing on dsl")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("generate imports WAV with provenance metadata; preset save/list/apply works for dsl and plugin devices", async () => {
  const root = tempRoot("gen-preset")
  try {
    const host = new Soundloop(root)
    const { session, revision } = await host.call("create", { source: emptyScore }) as any
    const gen = await host.call("generate", {
      session, base: revision, requestId: "gen-1",
      source: `const n = length(); const out = []; for (let i = 0; i < n; i++) out.push(Math.sin(i * 0.1) * 0.2); return out`,
      kind: "oneshot", seconds: 0.05,
    }) as any
    expect(gen.asset).toMatch(/^[0-9a-f]{64}$/)
    expect(gen.meta).toMatchObject({ source: "generated", kind: "oneshot", engine: "psychoscript", sampleRate: 48000 })
    expect(gen.meta.sourceDigest).toMatch(/^[0-9a-f]{64}$/)
    const asset = join(root, "sessions", session, "assets", gen.asset)
    expect(existsSync(asset)).toBe(true)
    const score = await host.call("read", { session }) as any
    const assetEntity = score.score.assets.find((a: any) => a.id === gen.asset)
    expect(assetEntity.meta).toMatchObject({ source: "generated", kind: "oneshot" })
    expect(assetEntity.meta.sourceDigest).toBe(gen.meta.sourceDigest)

    const src808 = (await host.call("patch", { name: "808" }) as any).source
    const presetScore = `const src = ${JSON.stringify(src808)}
return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],
 tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
 devices:[
  {id:"a",type:"dsl",source:src,params:{drive:5,decay:0.8}},
  {id:"b",type:"dsl",source:src,params:{drive:1}},
 ],
 chains:[{id:"c",owner:"lead",order:["b"]}]}`
    const s2 = await host.call("create", { source: presetScore }) as any
    const saved = await host.call("preset.save", { session: s2.session, device: "a", name: "my808" }) as any
    expect(saved.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(join(root, "presets", "my808.json"))).toBe(true)
    await expect(host.call("preset.save", { session: s2.session, device: "a", name: "../bad" })).rejects.toThrow(/preset name/)
    const listed = await host.call("preset.list", { query: "808" }) as any[]
    expect(listed.map((p) => p.name)).toEqual(["my808"])
    expect(listed[0].device).toMatchObject({ type: "dsl", params: { drive: 5, decay: 0.8 } })
    expect(listed[0].device.source).toContain("function voice")
    const applied = await host.call("preset.apply", { session: s2.session, base: s2.revision, requestId: "pa-1", device: "b", name: "my808" }) as any
    expect(applied.revision).not.toBe(s2.revision)
    const after = await host.call("read", { session: s2.session }) as any
    const bDev = after.score.devices.find((d: any) => d.id === "b")
    expect(bDev.params).toEqual({ drive: 5, decay: 0.8 })
    expect(bDev.source).toContain("function voice")
    expect((after.score.devices.find((d: any) => d.id === "a")).params).toEqual({ drive: 5, decay: 0.8 })
    expect(tools["preset.save"]).toBeDefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe("plugins + dsl + freeze end-to-end", () => {
  const root = tempRoot("plugins")
  let built: BuildResult
  let host: Soundloop
  let priorPluginPath: string | undefined

  beforeAll(async () => {
    if (noGcc) return
    built = buildPlugins({ cacheDir: join(root, "plugins-build") })
    const clapDir = join(root, "claps")
    mkdirSync(clapDir, { recursive: true })
    copyFileSync(built.plugins.testgain, join(clapDir, "testgain.clap"))
    copyFileSync(built.plugins.testsynth, join(clapDir, "testsynth.clap"))
    priorPluginPath = process.env.SOUNDLOOP_PLUGIN_PATH
    process.env.SOUNDLOOP_PLUGIN_PATH = clapDir
    host = new Soundloop(root)
  })

  afterAll(() => {
    if (priorPluginPath === undefined) delete process.env.SOUNDLOOP_PLUGIN_PATH
    else process.env.SOUNDLOOP_PLUGIN_PATH = priorPluginPath
    rmSync(root, { recursive: true, force: true })
  })

  const clapChildCount = (): number => {
    let n = 0
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      try {
        const status = readFileSync(`/proc/${name}/status`, "utf8")
        const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
        const comm = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? ""
        if (ppid === process.pid && comm.includes("clap-host")) n++
      } catch { /* process vanished */ }
    }
    return n
  }

  test.skipIf(noGcc)("plugins.scan/list/describe pages and hides host paths; plugins.state stores a content-addressed object", async () => {
    const scanned = await host.call("plugins.scan", {}) as any
    expect(scanned.total).toBe(2)
    expect(scanned.plugins.every((p: any) => p.path === undefined)).toBe(true)
    const list = await host.call("plugins.list", { query: "gain", format: "clap" }) as any
    expect(list.total).toBe(1)
    expect(list.plugins[0].id).toBe("clap:soundloop.testgain")
    expect(list.plugins[0].path).toBeUndefined()
    const page = await host.call("plugins.list", { offset: 1, limit: 1 }) as any
    expect(page.total).toBe(2)
    expect(page.plugins.length).toBe(1)
    const described = await host.call("plugins.describe", { id: "clap:soundloop.testgain", query: "gain" }) as any
    expect(described.params.map((p: any) => p.id)).toEqual(["1"])
    expect(described.path).toBeUndefined()
    await expect(host.call("plugins.describe", { id: "clap:nope" })).rejects.toThrow(/not found/)

    const score = `return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:480,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"g",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":-6}}],
      chains:[{id:"cg",owner:"lead",order:["g"]}]}`
    const { session } = await host.call("create", { source: score }) as any
    const state = await host.call("plugins.state", { session, device: "g" }) as any
    expect(state.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(state.bytes).toBeGreaterThan(0)
    const obj = readFileSync(join(root, "sessions", session, "objects", state.digest))
    expect(sha256(obj)).toBe(state.digest)
  })

  test.skipIf(noGcc)("end-to-end: dsl 808 + CLAP testgain on master, 2 bars, non-silent, deterministic, workers closed", async () => {
    const inventoryBefore = loadInventorySafe(join(root, "plugins", "inventory.json"))
    expect(inventoryBefore.plugins.length).toBe(2)
    expect(clapChildCount()).toBe(0)
    const src808 = (await host.call("patch", { name: "808" }) as any).source
    const score = `const src = ${JSON.stringify(src808)}
return {version:1,bpm:120,
 patterns:[{id:"bar",length:3840,notes:[
   {id:"a",at:0,duration:1440,pitch:36,velocity:110},
   {id:"b",at:1920,duration:1440,pitch:38,velocity:100}]}],
 tracks:[{id:"bass",name:"Bass",clips:[{pattern:"bar",at:0,repeats:2,transpose:0}]}],
 devices:[
  {id:"bass808",type:"dsl",source:src,params:{drive:2.4,decay:0.6}},
  {id:"gain",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":0}},
 ],
 chains:[{id:"cb",owner:"bass",order:["bass808"]},{id:"cm",owner:"master",order:["gain"]}],
 automation:[{id:"a1",device:"bass808",parameter:"drive",unit:"normalized",curve:"log",
   points:[{tick:0,value:0.2},{tick:7680,value:0.8}]}]}`
    const { session, revision } = await host.call("create", { source: score }) as any
    const plan = await host.call("plan", { session, revision }) as any
    expect(plan.latencyFrames).toBe(64)
    expect(plan.tracks[0].instrument).toBe("dsl")
    const a = await host.call("bounce", { session, maxSeconds: 4 }) as any
    const b = await host.call("bounce", { session, maxSeconds: 4 }) as any
    expect(a.id).toMatch(/^[0-9a-f]{64}$/)
    expect(a.id).toBe(b.id)
    const wav = decodeWav(readFileSync(a.path))
    expect(wav.sampleRate).toBe(48000)
    let peak = 0
    for (const ch of wav.channels) for (const x of ch) peak = Math.max(peak, Math.abs(x))
    expect(peak).toBeGreaterThan(0.01)
    expect(peak).toBeLessThan(4)

    // deterministic across fresh host instance too (reopens session)
    const other = new Soundloop(root)
    const c = await other.call("bounce", { session, maxSeconds: 4 }) as any
    expect(c.id).toBe(a.id)

    // analysis ops render through the same plugin runtime as bounce
    const graph = await host.call("graph", { session }) as any
    expect(graph.nodes.find((n: any) => n.id === "master").latencyMs).toBeGreaterThan(0)
    const mix = await host.call("mix", { session, untilFrame: 96000 }) as any
    expect(mix.devices.gain.type).toBe("plugin")
    expect(mix.nodes.find((n: any) => n.id === "bass").lufs).toBeLessThan(0)
    const head = (await host.call("read", { session }) as any).revision
    const mastered = await host.call("master", { session, base: head, requestId: "m1", targetLufs: -14 }) as any
    expect(Math.abs(mastered.lufs - -14)).toBeLessThanOrEqual(0.3)

    await Bun.sleep(50)
    expect(clapChildCount()).toBe(0)
  })

  test.skipIf(noGcc)("unknown plugin id fails with PLUGIN_MISSING naming device and plugin", async () => {
    const score = `return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:480,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"mystery",type:"plugin",plugin:"clap:does.not.exist",params:{}}],
      chains:[{id:"cg",owner:"lead",order:["mystery"]}]}`
    const { session } = await host.call("create", { source: score }) as any
    const err = await host.call("bounce", { session, maxSeconds: 1 }).catch((e) => e) as any
    expect(err.code).toBe("PLUGIN_MISSING")
    expect(err.message).toContain("device mystery")
    expect(err.message).toContain("clap:does.not.exist")
    const planErr = await host.call("plan", { session }).catch((e) => e) as any
    expect(planErr.code).toBe("PLUGIN_MISSING")
    await Bun.sleep(50)
    expect(clapChildCount()).toBe(0)
  })

  const runCli = async (args: string[]) => {
    const proc = Bun.spawn(["bun", "studio/cli.ts", ...args], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, SOUNDLOOP_HOME: root },
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ])
    return { out, err, code }
  }

  test.skipIf(noGcc)("F4: frozen tracks render without original plugins; ensure reports frozen deps; thaw requires plugin", async () => {
    const clapDir = join(root, "claps")
    const score = `return {version:1,bpm:120,
      patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"trim",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":-6}}],
      chains:[{id:"cg",owner:"lead",order:["trim"]}]}`
    const { session, revision: base } = await host.call("create", { source: score }) as any
    const frozen = await host.call("freeze", { session, base, requestId: "fz-f4", track: "lead" }) as any
    const emptyDir = join(root, "empty-claps")
    mkdirSync(emptyDir, { recursive: true })
    const empty = await runCli(["scan-plugins", emptyDir])
    expect(empty.code).toBe(0)
    expect(JSON.parse(empty.out).total).toBe(0)

    const frozenOut = await host.call("bounce", { session, revision: frozen.revision, maxSeconds: 1 }) as any
    expect(frozenOut.id).toMatch(/^[0-9a-f]{64}$/)
    const plan = await host.call("plan", { session, revision: frozen.revision }) as any
    expect(plan.warnings.some((w: string) => /unresolved/.test(w))).toBe(true)
    const ensured = await host.call("ensure", { session, revision: frozen.revision }) as any
    expect(ensured.missing).toEqual([])
    expect(ensured.frozenDependencies).toEqual([
      expect.objectContaining({ device: "trim", plugin: "clap:soundloop.testgain", track: "lead", available: false }),
    ])

    const thawed = await host.call("thaw", { session, base: frozen.revision, requestId: "th-f4", track: "lead" }) as any
    const err = await host.call("bounce", { session, revision: thawed.revision, maxSeconds: 1 }).catch((e) => e) as any
    expect(err.code).toBe("PLUGIN_MISSING")
    expect(err.message).toContain("clap:soundloop.testgain")
    const ensured2 = await host.call("ensure", { session, revision: thawed.revision }) as any
    expect(ensured2.missing.some((m: any) => m.plugin === "clap:soundloop.testgain")).toBe(true)

    const restored = await runCli(["scan-plugins", clapDir])
    expect(restored.code).toBe(0)
    expect(JSON.parse(restored.out).plugins.every((p: any) => p.path === undefined)).toBe(true)
  })

  test.skipIf(noGcc)("F19: plugin params and automation validate against scanned metadata", async () => {
    const badParam = `return {version:1,bpm:120,
      patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"trim",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":100}}],
      chains:[{id:"cg",owner:"lead",order:["trim"]}]}`
    const a = await host.call("create", { source: badParam }) as any
    await expect(host.call("plan", { session: a.session })).rejects.toThrow(/out of -60\.\.24/)
    const badAuto = `return {version:1,bpm:120,
      patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"trim",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":-6}}],
      chains:[{id:"cg",owner:"lead",order:["trim"]}],
      automation:[{id:"l",device:"trim",parameter:"nope",unit:"native",curve:"linear",points:[{tick:0,value:0}]}]}`
    const b = await host.call("create", { source: badAuto }) as any
    await expect(host.call("plan", { session: b.session })).rejects.toThrow(/unknown parameter nope/)
    const goodAuto = `return {version:1,bpm:120,
      patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[{id:"trim",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":-6}}],
      chains:[{id:"cg",owner:"lead",order:["trim"]}],
      automation:[{id:"l",device:"trim",parameter:"1",unit:"native",curve:"linear",points:[{tick:0,value:-12},{tick:1920,value:0}]}]}`
    const c = await host.call("create", { source: goodAuto }) as any
    const p = await host.call("plan", { session: c.session }) as any
    expect(p.plan?.revision ?? p.revision).toBeTruthy()
  })

  test.skipIf(noGcc)("freeze renders track through chain into sampler asset; thaw restores exact score and chain", async () => {
    const src808 = (await host.call("patch", { name: "808" }) as any).source
    const score = `const src = ${JSON.stringify(src808)}
return {version:1,bpm:120,
 patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:960,pitch:36,velocity:100},{id:"n2",at:1920,duration:960,pitch:36,velocity:100}]}],
 tracks:[{id:"bass",name:"Bass",clips:[{pattern:"p",at:0,repeats:1,transpose:0}],gainDb:-3,pan:0.2}],
 devices:[
  {id:"bass808",type:"dsl",source:src,params:{drive:2.2}},
  {id:"trim",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":-2}},
 ],
 chains:[{id:"cb",owner:"bass",order:["bass808","trim"]}]}`
    const { session, revision: base } = await host.call("create", { source: score }) as any
    const before = (await host.call("read", { session, revision: base }) as any).score
    const originalBounce = await host.call("bounce", { session, revision: base, maxSeconds: 4 }) as any
    const frozen = await host.call("freeze", { session, base, requestId: "fz-1", track: "bass" }) as any
    expect(frozen.asset).toMatch(/^[0-9a-f]{64}$/)
    const frozenScore = (await host.call("read", { session, revision: frozen.revision }) as any).score
    const track = frozenScore.tracks.find((t: any) => t.id === "bass")
    expect(track.frozen).toMatchObject({ sampler: frozen.sampler, asset: frozen.asset })
    expect(track.frozen.chain.order).toEqual(["bass808", "trim"])
    expect(frozenScore.chains.find((c: any) => c.owner === "bass").order).toEqual([frozen.sampler])
    expect(frozenScore.devices.find((d: any) => d.id === frozen.sampler)).toMatchObject({ type: "stock.sampler", asset: frozen.asset })
    const frozenOut = await host.call("bounce", { session, revision: frozen.revision, maxSeconds: 4 }) as any
    expect(frozenOut.id).toBe(originalBounce.id)
    await expect(host.call("freeze", { session, base: frozen.revision, requestId: "fz-2", track: "bass" }))
      .rejects.toThrow(/already frozen/)
    const thawed = await host.call("thaw", { session, base: frozen.revision, requestId: "th-1", track: "bass" }) as any
    const after = (await host.call("read", { session, revision: thawed.revision }) as any).score
    const { assets: afterAssets, ...afterRest } = after
    expect(afterRest).toEqual(before)
    expect(afterAssets ?? []).toEqual([])
    await expect(host.call("thaw", { session, base: thawed.revision, requestId: "th-2", track: "bass" }))
      .rejects.toThrow(/not frozen/)
    await Bun.sleep(50)
    expect(clapChildCount()).toBe(0)
  })

  test.skipIf(noGcc)("plugin preset saves plugin/version/state and applies to another plugin device", async () => {
    const score = `return {version:1,bpm:120,patterns:[{id:"p",length:3840,notes:[{id:"n",at:0,duration:480,pitch:60,velocity:100}]}],
      tracks:[{id:"lead",name:"Lead",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
      devices:[
        {id:"g1",type:"plugin",plugin:"clap:soundloop.testgain",version:"1.0.0",params:{"1":-9}},
        {id:"g2",type:"plugin",plugin:"clap:soundloop.testgain",params:{"1":0}},
      ],
      chains:[{id:"cg",owner:"lead",order:["g2"]}]}`
    const { session, revision } = await host.call("create", { source: score }) as any
    const state = await host.call("plugins.state", { session, device: "g1" }) as any
    const edited = await host.call("edit", {
      session, base: revision, requestId: "set-state",
      replace: [{ kind: "device", id: "g1", type: "plugin", plugin: "clap:soundloop.testgain", version: "1.0.0", state: state.digest, params: { "1": -9 } }],
    }) as any
    const saved = await host.call("preset.save", { session, device: "g1", name: "gain-minus9" }) as any
    expect(saved.type).toBe("plugin")
    const rec = JSON.parse(readFileSync(join(root, "presets", "gain-minus9.json"), "utf8"))
    expect(rec.device).toMatchObject({ type: "plugin", plugin: "clap:soundloop.testgain", version: "1.0.0", state: state.digest })
    const applied = await host.call("preset.apply", { session, base: edited.revision, requestId: "apply-plugin-preset", device: "g2", name: "gain-minus9" }) as any
    const after = (await host.call("read", { session, revision: applied.revision }) as any).score
    const g2 = after.devices.find((d: any) => d.id === "g2")
    expect(g2).toMatchObject({ type: "plugin", plugin: "clap:soundloop.testgain", state: state.digest, params: { "1": -9 } })
    // second bounce exercises state restore from project objects
    const out = await host.call("bounce", { session, revision: applied.revision, maxSeconds: 1 }) as any
    expect(out.id).toMatch(/^[0-9a-f]{64}$/)
    await Bun.sleep(50)
    expect(clapChildCount()).toBe(0)
  })
})
