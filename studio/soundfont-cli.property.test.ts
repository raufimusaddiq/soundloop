// End-to-end CLI coverage for the SoundFont adapter. All samples are synthesized
// in this test; no external library or network access is required.
import { expect } from "bun:test"
import { exampleTest } from "./tear-example.ts"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const field = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
const size = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const text = (s: string) => { const b = Buffer.alloc(20); b.write(s); return b }
function chunk(tag: string, ...parts: Uint8Array[]) {
  const b = Buffer.concat(parts)
  return Buffer.concat([Buffer.from(tag), size(b.length), b, Buffer.alloc(b.length % 2)])
}
function bank(vorbis: boolean) {
  const frames = 24000, pcm = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i++) pcm.writeInt16LE(Math.round(14000 * Math.sin(2 * Math.PI * 440 * i / 48000)), i * 2)
  const sample = vorbis ? Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "s16le", "-ar", "48000", "-ac", "1",
    "-i", "pipe:0", "-c:a", "libvorbis", "-f", "ogg", "pipe:1"], { stdin: pcm }).stdout : Buffer.concat([pcm, Buffer.alloc(92)])
  if (vorbis) expect(sample.subarray(0, 4).toString()).toBe("OggS")
  const info = chunk("LIST", Buffer.from("INFO"), chunk("ifil", field(vorbis ? 3 : 2), field(1)), chunk("INAM", text("Fixture")))
  const samples = chunk("LIST", Buffer.from("sdta"), chunk("smpl", sample))
  const bags = Buffer.concat([field(0), field(0), field(1), field(0)])
  const pdta = chunk("LIST", Buffer.from("pdta"),
    chunk("phdr", text("Test tone"), field(41), field(2), field(0), Buffer.alloc(12), text("EOP"), field(0), field(0), field(1), Buffer.alloc(12)),
    chunk("pbag", bags), chunk("pmod", Buffer.alloc(10)), chunk("pgen", field(41), field(0), Buffer.alloc(4)),
    chunk("inst", text("Test instrument"), field(0), text("EOI"), field(1)),
    chunk("ibag", bags), chunk("imod", Buffer.alloc(10)), chunk("igen", field(53), field(0), Buffer.alloc(4)),
    chunk("shdr", text("A4"), size(0), size(vorbis ? sample.length : frames), size(200), size(frames - 200), size(48000),
      Buffer.from([69, 0]), field(0), field(vorbis ? 17 : 1), text("EOS"), Buffer.alloc(26)))
  return chunk("RIFF", Buffer.from("sfbk"), info, samples, pdta)
}

for (const ext of ["sf2", "sf3"]) {
  const run = ext === "sf2" || (Bun.which("ffmpeg") && Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"]).stdout.toString().includes("libvorbis"))
    ? exampleTest : exampleTest.skip
  run(`local ${ext} import selects the bank and program, then plays without the source`, () => {
    const home = mkdtempSync(join(tmpdir(), "sl-bank-"))
    const cli = (op: string, ...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), op, ...args], {
        env: { ...process.env, SOUNDLOOP_HOME: home, SOUNDLOOP_PLUGIN_PATH: "", SOUNDLOOP_REGISTRY: "" } })
      if (result.exitCode) throw Error(result.stderr.toString())
      return JSON.parse(result.stdout.toString())
    }
    try {
      const file = join(home, `tone.${ext}`)
      writeFileSync(file, bank(ext === "sf3"))
      expect(JSON.stringify(cli("soundfont-list", file))).toContain("Test tone")
      const { session, revision } = cli("create")
      expect(() => cli("soundfont-import", session, file, "0", "41")).toThrow()
      expect(cli("read", session).revision).toBe(revision)
      const r = cli("soundfont-import", session, file, "2", "41")
      expect(r.samples).toBe(1)
      if (ext === "sf2") {
        const assets = cli("read", session).score.assets
        const sample = assets.find((x: { hash: string }) => x.hash !== r.asset)
        const edit = cli("edit", JSON.stringify({
          session, base: r.revision, requestId: "shadow",
          replace: [
            { kind: "asset", id: "renamed", hash: sample.hash },
            { kind: "asset", id: sample.hash, hash: r.asset },
          ],
        }))
        expect(() => cli("soundfont-import", session, file, "2", "41")).toThrow(/conflicts/)
        expect(cli("read", session).revision).toBe(edit.revision)
        cli("edit", JSON.stringify({ session, base: edit.revision, requestId: "restore",
          remove: [{ kind: "asset", id: sample.hash }] }))
      }
      rmSync(file)
      const probe = cli("probe", JSON.stringify({ session, chain: [r.device], textOnly: true, seconds: 1 }))
      expect(probe.levels.lufs.value).toBeGreaterThan(-60)
    } finally { rmSync(home, { recursive: true, force: true }) }
  }, 30000)
}
