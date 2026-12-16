import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop } from "./host.ts"
import { decodeWav } from "./wav.ts"

// A fresh host must agree with a warm one after editing a single map.
// Check the onset against an independent quarter-note calculation too.
propTest("timeline-only-edits-roundtrip-and-invalidate-a-warm-bounce", { maxRuns: 6 }, property(
  gen.int({ min: 66, max: 106 }), async bpm => {
    const root = mkdtempSync(join(tmpdir(), "sl-timeline-edit-"))
    try {
      const host = new Soundloop(root)
      const { session, revision: base } = await host.call("create", { source: `return {
        version:1,bpm:120,tracks:[{id:"a",name:"A",clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}],
        patterns:[{id:"p",length:1920,notes:[{id:"n",at:960,duration:240,pitch:60,velocity:84}]}],
        devices:[{id:"v",type:"dsl",source:"function voice(v,p,s,d){return 0.1*v.gate}"}],
        chains:[{id:"c",owner:"a",order:["v"]}]
      }` }) as { session: string; revision: string }
      const render = (api: Soundloop) => api.call("bounce", { session, untilFrame: 60000 }) as Promise<{ id: string; name: string }>
      const original = await render(host)
      const request = { session, base, requestId: "timing", tempoMap: [{ atTick: 0, bpm }] }
      const { revision } = await host.call("edit", request) as { revision: string }
      expect(await host.call("edit", request)).toMatchObject({ revision })
      await expect(host.call("edit", { ...request, tempoMap: [] })).rejects.toMatchObject({ code: "CONFLICT" })
      const diff = await host.call("diff", { session, before: base, after: revision }) as { affected: string[]; changes: { path: string }[] }
      expect(diff.changes.map(c => c.path)).toEqual(["tempoMap"])
      expect(diff.affected).toContain("master")
      const warm = await render(host)
      expect(warm.id).not.toBe(original.id)
      expect((await render(new Soundloop(root))).id).toBe(warm.id)
      const p = host.sessions.attach(session)
      const wav = decodeWav(await Bun.file(join(p.dir, warm.name)).bytes())
      expect(wav.channels[0].findIndex(v => v !== 0)).toBe(Math.round(48000 * 60 / bpm))
      await expect(host.call("edit", { session, base: revision, requestId: "invalid", meterMap: [{ atTick: 0, numerator: 0, denominator: 4 }] })).rejects.toThrow()
      expect(p.head()).toBe(revision)
      await host.call("snapshot", { session, name: "mapped" })
      await host.call("script", { session, base: revision, requestId: "clear", source: "return {tempoMap:[],meterMap:[{atTick:0,numerator:3,denominator:4}],sections:[{startBar:1,role:'verse'}]}" })
      expect(p.read()).toMatchObject({ tempoMap: [], meterMap: [{ numerator: 3 }], sections: [{ role: "verse" }] })
      expect((await render(host)).id).toBe(original.id)
      await host.call("restore", { session, base: p.head(), name: "mapped", requestId: "restore" })
      expect((await render(host)).id).toBe(warm.id)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }))
