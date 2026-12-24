import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createDslDevice } from "../../studio/dsp/device.ts"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "../..")
const patchesDir = join(root, "studio/dsp/patches")
const frames = 256
const sr = 48000
const names = readdirSync(patchesDir).filter((f) => f.endsWith(".js")).sort()
const spotFrames: number[] = []
for (let i = 0; i < 8; i++) spotFrames.push(i)
for (let k = 0; k < 14; k++) spotFrames.push(Math.floor(8 + ((k + 1) * (frames - 16)) / 15))
for (let i = frames - 8; i < frames; i++) spotFrames.push(i)
const stats = (a: Float32Array) => {
  let peak = 0
  let sum = 0
  for (const v of a) {
    const av = Math.abs(v)
    if (av > peak) peak = av
    sum += v * v
  }
  return { peak, rms: Math.sqrt(sum / a.length), spot: spotFrames.map((i) => a[i]) }
}
const patches: Record<string, any> = {}
for (const file of names) {
  const name = file.slice(0, -3)
  const source = readFileSync(join(patchesDir, file), "utf8")
  const device = createDslDevice({ source, id: name }, sr)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    left[i] = (i % 7 - 3) / 8
    right[i] = ((i * 3) % 5 - 2) / 8
  }
  if (device.description.kind === "instrument") {
    device.process(left, right, {
      bpm: 120,
      events: [
        { offset: 0, pitch: 60, velocity: 100, durationFrames: 200 },
        { offset: 16, pitch: 67, velocity: 80, durationFrames: 120 },
      ],
    })
  } else {
    device.process(left, right, { bpm: 120 })
  }
  const l = stats(left)
  const r = stats(right)
  patches[name] = {
    kind: device.description.kind,
    frames,
    channels: 2,
    peak: [l.peak, r.peak],
    rms: [l.rms, r.rms],
    spotFrames,
    spot: [l.spot, r.spot],
  }
}
const fixture = {
  commit: "381f247d5531446839d8bae8982cc57468af4630",
  bun: Bun.version,
  recorder: "tools/record-reference/dspvm_models.ts",
  input: "studio/dsp/patches/*.js, studio/dsp/device.ts",
  sampleRate: sr,
  frames,
  patches,
}
writeFileSync(join(root, "fixtures/blood/dspvm_models.json"), JSON.stringify(fixture) + "\n")
console.log("patches", names.length)
