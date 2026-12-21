// Run in a fresh Bun process so earlier suites cannot affect JIT profiles or GC.
import { createDevice, type Device } from "../devices.ts"

const events = Array.from({ length: 8 }, (_, i) =>
  ({ offset: i * 120, pitch: 60 + (i % 12), velocity: 100, durationFrames: 2400 }))
const left = new Float32Array(16384), right = new Float32Array(16384)
const synth = (filterOversample: number) => createDevice("stock.synth", {
  waveform: "saw", cutoffHz: 20000, resonance: 0, filterDriveDb: 12,
  attackS: 0, decayS: 0.05, sustain: 1, releaseS: 0.05, unisonVoices: 1, filterOversample,
}, 48000)

function measure(device: Device): number {
  if (!device.reset) throw new Error("Synth benchmark requires reset between renders")
  device.reset()
  left.fill(0)
  right.fill(0)
  const start = performance.now()
  device.process(left, right, { events })
  return performance.now() - start
}

const naive = synth(1), oversampled = synth(2)
try {
  // Alternate order and retain all measured pairs, including slow renders.
  const samples = []
  for (let i = 0; i < 12 + 17; i++) {
    const first = measure(i % 2 ? oversampled : naive)
    const second = measure(i % 2 ? naive : oversampled)
    if (i >= 12) samples.push(i % 2 ? [second, first] : [first, second])
  }
  console.log(JSON.stringify(samples))
} finally {
  naive.dispose?.()
  oversampled.dispose?.()
}
