import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Soundloop } from "./host.ts"
import { listPatches } from "./dsp/patches.ts"

type Report = {
  probe?: { chain: { type: string; patch?: string; preset?: string }[]; notes?: { pitch: number }[] }
  builtins: { presets: { preset: string }[]; patches: { name: string }[] }
}

async function report(query?: string): Promise<{ report: Report; allPatches: string[] }> {
  const root = mkdtempSync(join(tmpdir(), "sl-intent2-"))
  try {
    const host = new Soundloop(root)
    return {
      report: await host.call("capabilities", query === undefined ? {} : { query }) as Report,
      allPatches: listPatches().map(p => p.name),
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const device = (r: Report) => r.probe?.chain[0]
const patchNames = (r: Report) => r.builtins.patches.map(p => p.name)
const presetNames = (r: Report) => r.builtins.presets.map(p => p.preset)

exampleTest("capabilities recommends role-matched devices for bass, choir/voice and pad", async () => {
  const bass = (await report("bass")).report
  expect(device(bass)).toMatchObject({ type: "dsl" })
  expect(["808", "reese", "wavefold_bass", "sub_harm"]).toContain(device(bass)!.patch!)
  for (const bad of ["stock.strings", "stock.winds"]) expect(presetNames(bass)).not.toContain(bad)
  for (const good of ["808", "reese", "wavefold_bass"]) expect(patchNames(bass)).toContain(good)

  for (const query of ["choir", "voice"]) {
    const vocal = (await report(query)).report
    expect(device(vocal), query).toMatchObject({ type: "dsl", patch: "formant_vox" })
    expect(patchNames(vocal), query).not.toContain("808")
  }

  for (const query of ["pad", "evolving pad"]) {
    const pad = (await report(query)).report
    expect(["shimmer_pad", "supersaw_pad"], query).toContain(device(pad)!.patch!)
    expect(patchNames(pad), query).not.toContain("blown_flute")
  }
})

exampleTest("capabilities recommendations hold across percussion, guitar, effects, synth, pluck and noise", async () => {
  const cases: [string, { type: string; patch?: string; preset?: string }][] = [
    ["kick", { type: "dsl", patch: "808" }],
    ["snare", { type: "stock.multisampler", preset: "stock.kit" }],
    ["guitar", { type: "dsl", patch: "nylon_guitar" }],
    ["effects", { type: "dsl", patch: "bitcrush" }],
    ["synth", { type: "stock.synth" }],
    ["pluck", { type: "dsl", patch: "ks_pluck" }],
    ["noise", { type: "dsl", patch: "noise_riser" }],
  ]
  for (const [query, expected] of cases) {
    const r = (await report(query)).report
    expect(device(r), query).toMatchObject(expected)
  }
  const snare = (await report("snare")).report
  expect(snare.probe?.notes?.[0]?.pitch).toBe(38)
})

exampleTest("bass compounds resolve by the modified instrument rather than the bass synth", async () => {
  for (const q of ["bass synth", "synth bass", "bass synthesizer", "sub bass"]) {
    expect(["808", "reese", "wavefold_bass", "sub_harm"], q).toContain(device((await report(q)).report)?.patch!)
  }
  const drum = (await report("bass drum")).report
  expect(device(drum)).toMatchObject({ type: "dsl", patch: "808" })
  expect(patchNames(drum)).not.toContain("wavefold_bass")

  for (const q of ["bass voice", "bass choir"]) {
    expect(device((await report(q)).report)?.patch, q).toBe("formant_vox")
  }
  for (const q of ["bass tuba", "bass trumpet", "bass brass"]) {
    const match = device((await report(q)).report)
    expect(["stock.brass", "pwm_brass"], q).toContain(match?.preset ?? match?.patch ?? "")
  }
  const clarinet = (await report("bass clarinet")).report
  expect(device(clarinet)?.preset).toBe("stock.winds")
  expect(patchNames(clarinet)).not.toContain("wavefold_bass")

  const guitar = (await report("bass guitar")).report
  expect(device(guitar)).toMatchObject({ type: "dsl", patch: "nylon_guitar" })
  expect(presetNames(guitar)).not.toContain("stock.strings")
})

exampleTest("adjectival and spelling-variant queries resolve to role-matched probes", async () => {
  expect(device((await report("compression")).report)).toMatchObject({ type: "stock.compressor" })
  expect(device((await report("distortion")).report)).toMatchObject({ type: "stock.saturation" })
  expect(["808", "reese", "wavefold_bass", "sub_harm"]).toContain(device((await report("bassline")).report)!.patch!)
  const sax = (await report("sax")).report
  expect(device(sax)?.preset === "stock.winds" || device(sax)?.patch === "blown_flute").toBe(true)
  expect(device((await report("hihat")).report)).toMatchObject({ type: "dsl", patch: "metallic_hat" })
})

exampleTest("no-query discovery keeps the complete patch order and omits a probe", async () => {
  const { report: all, allPatches } = await report()
  expect(all.probe).toBeUndefined()
  expect(patchNames(all)).toEqual(allPatches)
  expect(presetNames(all)).toEqual(["stock.keys", "stock.kit", "stock.strings", "stock.winds", "stock.brass"])
})
