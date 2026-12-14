import { Host, Runtime } from "psychoscript"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { basename, resolve } from "node:path"

// Score shape after the runtime validation below (fields/num); the demo program
// supplies raw JSON, so the checks remain the source of truth.
// ponytail: widen to unknown+validators if the demo score ever gains fields.
type Track = {
  asset: string
  bus: string
  db: number
  eq: [number, number]
  hp: number
  pan: number
}
type Score = {
  tracks: Track[]
  buses: Record<string, number>
  master: { ceiling: number; lufs: number }
}

function demoArgs(): string[] {
  const out = resolve(import.meta.dir, "out")
  mkdirSync(out, { recursive: true })
  return [
    resolve(import.meta.dir, "mix.js"),
    resolve(out, crypto.randomUUID()),
    ...["pulse", "air", "sub", "bells"].map((name) =>
      resolve(import.meta.dir, `${name}.wav`),
    ),
  ]
}
const args = Bun.argv.slice(2)
const [script, output, ...inputs] =
  args.length === 1 && args[0] === "--demo" ? demoArgs() : args
if (!script || !output || !inputs.length)
  throw Error("Usage: bun studio/render.ts score.js output-dir asset.wav ...")
const assets = new Map<string, string>(
  inputs.map((file): [string, string] => [
    basename(file).replace(/\.wav$/i, ""),
    resolve(file),
  ]),
)
if (assets.size !== inputs.length) throw Error("Duplicate asset names")
const source = await Bun.file(script).text()
mkdirSync(output)
console.log("Session:", resolve(output))
const snapshots = new Map<number, Score>()
let takes = 0
const vm = Runtime.make({
  limits: { timeoutMs: 60000, maxOutputBytes: 64000 },
  globals: () => ({
    snapshot: Host.fn(([score]) => {
      if (snapshots.size >= 8) throw Error("Snapshot limit reached")
      const id = snapshots.size + 1
      snapshots.set(id, structuredClone(score))
      return id
    }),
    restore: Host.fn(([id]) => {
      const snapshot = snapshots.get(id)
      if (!snapshot) throw Error("Unknown snapshot")
      return structuredClone(snapshot)
    }),
    bounce: Host.fn(([score]) => {
      if (++takes > 6) throw Error("Render limit reached")
      return render(score, resolve(output, `take${takes}`))
    }),
    sameMix: Host.fn(([a, b]) => {
      const audio = (id: number) =>
        readFileSync(resolve(output, `take${num(id, 1, takes)}`, "mix.wav"))
      return audio(a).equals(audio(b))
    }),
  }),
})
const result = await vm.execute(source)
if (!result.ok) throw Error(JSON.stringify(result.error))
if (!takes) render(result.value as Score, resolve(output, "take1"))
else console.log(result.value)
function fields(obj: object, keys: string): void {
  if (Object.keys(obj).sort().join(" ") !== keys)
    throw Error(`Expected fields: ${keys}`)
}
function num(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max)
    throw Error(`Expected ${min}..${max}`)
  return value
}
function render(score: Score, output: string) {
  fields(score, "buses master tracks")
  const { tracks, buses, master } = score
  fields(buses, "drums music")
  fields(master, "ceiling lufs")
  const target = num(master.lufs, -30, -10)
  const ceiling = num(master.ceiling, -6, -0.5)
  if (!Array.isArray(tracks) || tracks.length > 32)
    throw Error("Expected up to 32 tracks")
  const graph: string[] = [],
    args: string[] = []
  const groups: Record<string, string[]> = { drums: [], music: [] }
  for (const [i, t] of tracks.entries()) {
    fields(t, "asset bus db eq hp pan")
    const asset = assets.get(t.asset)
    if (
      asset === undefined ||
      !Object.hasOwn(groups, t.bus) ||
      typeof t.bus !== "string"
    )
      throw Error("Unknown asset or bus")
    args.push("-i", asset)
    const pan = num(t.pan, -1, 1)
    const filters = [
      "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
      `highpass=f=${num(t.hp, 10, 12000)}`,
      `equalizer=f=${num(t.eq[0], 20, 20000)}:t=q:w=1:g=${num(t.eq[1], -15, 15)}`,
      `pan=stereo|c0=${Math.sqrt(1 - pan)}*c0|c1=${Math.sqrt(1 + pan)}*c1`,
      `volume=${num(t.db, -90, 12)}dB`,
    ]
    graph.push(`[${i}:a]${filters.join(",")}[t${i}]`)
    groups[t.bus].push(`[t${i}]`)
  }
  for (const [bus, labels] of Object.entries(groups)) {
    if (!labels.length) throw Error(`Missing ${bus} tracks`)
    graph.push(
      `${labels.join("")}amix=inputs=${labels.length}:normalize=0,volume=${num(buses[bus], -90, 12)}dB[${bus}]`,
    )
  }
  graph.push(
    "[drums]acompressor=threshold=0.3:ratio=2:attack=20:release=120[d]",
    "[d][music]amix=inputs=2:normalize=0[mix]",
  )
  mkdirSync(output)
  const file = (name: string) => resolve(output, name)
  const save = (name: string, data: string) => writeFileSync(file(name), data)
  save("source.js", source)
  save("score.json", JSON.stringify(score, null, 2))
  save("graph.txt", graph.join(";\n"))
  function ff(...cmd: string[]) {
    const p = Bun.spawnSync({
      cmd: ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-n", ...cmd],
      timeout: 120000,
      stderr: "pipe",
    })
    const log = p.stderr.toString()
    if (!p.success) throw Error(log || `FFmpeg exited with ${p.exitCode}`)
    return log
  }
  const mix = file("mix.wav"),
    wav = file("master.wav")
  ff(
    ...args,
    "-filter_complex",
    graph.join(";"),
    "-map",
    "[mix]",
    "-c:a",
    "pcm_f32le",
    mix,
  )
  // Reserve 0.3 dB for resampling. Verify again after conversion to delivery PCM.
  const norm = `loudnorm=I=${target}:TP=${ceiling - 0.3}:LRA=11:print_format=json`
  function stats(log: string): Record<string, string> {
    const data = JSON.parse(
      log.slice(log.lastIndexOf("{"), log.lastIndexOf("}") + 1),
    )
    if (
      ![
        data.input_i,
        data.input_tp,
        data.input_lra,
        data.input_thresh,
        data.target_offset,
      ].every((v) => Number.isFinite(Number(v)))
    )
      throw Error("Unmeasurable audio")
    return data
  }
  const measure = (path: string) =>
    stats(ff("-i", path, "-af", norm, "-f", "null", "-"))
  const before = measure(mix)
  const pass =
    `${norm}:measured_I=${before.input_i}:measured_TP=${before.input_tp}` +
    `:measured_LRA=${before.input_lra}:measured_thresh=${before.input_thresh}:offset=${before.target_offset}:linear=true`
  const second = stats(
    ff("-i", mix, "-af", pass, "-ar", "48000", "-c:a", "pcm_s24le", wav),
  )
  const after = measure(wav)
  const passed =
    Math.abs(Number(after.input_i) - target) <= 0.5 &&
    Number(after.input_tp) <= ceiling
  const report = {
    target,
    ceiling,
    mode: second.normalization_type,
    passed,
    before: { lufs: +before.input_i, dBTP: +before.input_tp },
    after: { lufs: +after.input_i, dBTP: +after.input_tp },
  }
  save("report.json", JSON.stringify(report, null, 2))
  console.log(report)
  if (!passed) process.exitCode = 2
  return report
}