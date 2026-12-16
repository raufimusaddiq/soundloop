// studio/dsp/generate.ts — generated source material (Phase 2b).
// PsychoScript snippets return arrays of samples; compiled DSP patches render one-shots,
// wavetables or impulse responses. Output is a 48 kHz WAV byte buffer + provenance metadata.
import { Host, Runtime } from "psychoscript"
import { encodeWav, type WavFormat } from "../wav.ts"
import { compileDsl, DslCompileError, normalizeNewlines } from "./compiler.ts"
import { createDslDevice } from "./device.ts"

export type GenerateEngine = "dsp-wasm" | "psychoscript"
export type GenerateKind = "oneshot" | "wavetable" | "ir"

export interface GenerateOptions {
  engine?: GenerateEngine
  kind?: GenerateKind
  /** Sample rate; default 48000 (assets are expected at 48 kHz). */
  sampleRate?: number
  /** Playback length in seconds for one-shots / impulse responses (<= 10). */
  lengthS?: number
  durationS?: number
  /** Wavetable frames of 2048 samples (wavetable kind). */
  frames?: number
  /** DSP instrument note parameters. */
  pitch?: number
  velocity?: number
  gateS?: number
  params?: Record<string, number>
  channels?: 1 | 2
  format?: WavFormat
  /** Script timeout for psychoscript engine. */
  timeoutMs?: number
}

export interface GeneratedMeta {
  source: "generated"
  engine: GenerateEngine
  sourceDigest: string
  kind: GenerateKind
  sampleRate: number
  channels: number
  frames: number
  wavetable?: { frameSize: number; frames: number }
}

export interface GeneratedAsset {
  wav: Uint8Array
  meta: GeneratedMeta
}

const MAX_SECONDS = 10
const WAVETABLE_FRAME = 2048

function digest(source: string): string {
  return new Bun.CryptoHasher("sha256").update(source).digest("hex")
}

function detectEngine(source: string): GenerateEngine {
  return /\bfunction\s+(voice|process)\s*\(/.test(source) ? "dsp-wasm" : "psychoscript"
}

function finiteArray(arr: unknown, what: string): number[] {
  if (!Array.isArray(arr)) throw new Error(`${what} must be an array of numbers`)
  for (let i = 0; i < arr.length; i++) {
    if (typeof arr[i] !== "number" || !Number.isFinite(arr[i]))
      throw new Error(`${what} element ${i} is not a finite number`)
  }
  return arr as number[]
}

function toF32(values: number[]): Float32Array {
  return Float32Array.from(values)
}

export async function generateAsset(source: string, opts: GenerateOptions = {}): Promise<GeneratedAsset> {
  if (typeof source !== "string" || source.length === 0) throw new Error("generateAsset: source must be a non-empty string")
  source = normalizeNewlines(source)
  if (source.length > 64_000) throw new Error("generateAsset: source exceeds 64 KB")
  const engine = opts.engine ?? detectEngine(source)
  const sr = opts.sampleRate ?? 48000
  if (!Number.isInteger(sr) || sr < 1 || sr > 384_000) throw new Error(`generateAsset: bad sampleRate ${sr}`)
  const kind: GenerateKind = opts.kind ?? "oneshot"
  if (kind !== "oneshot" && kind !== "wavetable" && kind !== "ir")
    throw new Error(`generateAsset: unknown kind ${String(kind)}`)
  const maxFrames = MAX_SECONDS * sr
  const sourceDigest = digest(source)
  let channels: Float32Array[] = []
  let metaExtra: Pick<GeneratedMeta, "wavetable"> = {}

  if (engine === "psychoscript") {
    let expectedSamples: number
    if (kind === "wavetable") {
      const frames = opts.frames ?? 1
      if (!Number.isInteger(frames) || frames < 1) throw new Error("generateAsset: frames must be a positive integer")
      expectedSamples = frames * WAVETABLE_FRAME
      if (expectedSamples > maxFrames) throw new Error(`generateAsset: wavetable exceeds ${MAX_SECONDS}s at ${sr} Hz`)
    } else {
      const seconds = opts.lengthS ?? opts.durationS ?? 1
      if (!(seconds > 0) || seconds > MAX_SECONDS)
        throw new Error(`generateAsset: lengthS must be > 0 and <= ${MAX_SECONDS}`)
      expectedSamples = Math.round(seconds * sr)
      if (expectedSamples < 1) expectedSamples = 1
    }
    const vm = Runtime.make({
      limits: { timeoutMs: opts.timeoutMs ?? 5000, maxOutputBytes: 16 * 1024 * 1024 },
      globals: () => ({
        sampleRate: Host.fn(() => sr),
        length: Host.fn(() => expectedSamples),
      }),
    })
    const result = await vm.execute(source)
    if (!result.ok) throw new Error(`generateAsset psychoscript: ${result.error.message}`)
    const value = result.value as unknown
    if (kind === "wavetable") {
      let flat: number[]
      let frames: number
      if (Array.isArray(value) && value.length > 0 && Array.isArray(value[0])) {
        frames = value.length
        if (opts.frames !== undefined && opts.frames !== frames)
          throw new Error(`generateAsset: script returned ${frames} wavetable frames, expected ${opts.frames}`)
        flat = []
        for (let f = 0; f < frames; f++) {
          const frame = finiteArray((value as unknown[])[f], `wavetable frame ${f}`)
          if (frame.length !== WAVETABLE_FRAME)
            throw new Error(`generateAsset: wavetable frame ${f} has ${frame.length} samples, expected ${WAVETABLE_FRAME}`)
          flat = flat.concat(frame)
        }
      } else {
        flat = finiteArray(value, "wavetable samples")
        if (flat.length === 0 || flat.length % WAVETABLE_FRAME !== 0)
          throw new Error(`generateAsset: wavetable length ${flat.length} is not a multiple of ${WAVETABLE_FRAME}`)
        frames = flat.length / WAVETABLE_FRAME
        if (opts.frames !== undefined && opts.frames !== frames)
          throw new Error(`generateAsset: script returned ${frames} wavetable frames, expected ${opts.frames}`)
      }
      if (flat.length > maxFrames) throw new Error(`generateAsset: wavetable exceeds ${MAX_SECONDS}s at ${sr} Hz`)
      channels = [toF32(flat)]
      metaExtra = { wavetable: { frameSize: WAVETABLE_FRAME, frames } }
    } else {
      if (!Array.isArray(value) || value.length === 0) throw new Error("generateAsset: script must return an array of numbers or [left, right]")
      if (Array.isArray(value[0])) {
        if (value.length < 1 || value.length > 2)
          throw new Error(`generateAsset: expected mono or stereo arrays, got ${value.length} channels`)
        const chans = value.map((v, i) => finiteArray(v, `channel ${i}`))
        const frames = chans[0]!.length
        if (chans.some((c) => c.length !== frames))
          throw new Error("generateAsset: channel lengths differ")
        channels = chans.map(toF32)
      } else {
        channels = [toF32(finiteArray(value, "samples"))]
      }
      const frames = channels[0]!.length
      if (frames < 1) throw new Error("generateAsset: script returned an empty buffer")
      if (frames > maxFrames) throw new Error(`generateAsset: output ${frames} frames exceeds ${MAX_SECONDS}s at ${sr} Hz`)
    }
  } else if (engine === "dsp-wasm") {
    if (kind === "wavetable")
      throw new Error("generateAsset: dsp-wasm cannot build wavetables; use engine: 'psychoscript'")
    const compiled = compileDsl(source)
    if (!compiled.ok) throw new DslCompileError(compiled.error)
    const seconds = opts.lengthS ?? opts.durationS ?? 1
    if (!(seconds > 0) || seconds > MAX_SECONDS)
      throw new Error(`generateAsset: lengthS must be > 0 and <= ${MAX_SECONDS}`)
    const frames = Math.max(1, Math.round(seconds * sr))
    if (frames > maxFrames) throw new Error(`generateAsset: output exceeds ${MAX_SECONDS}s at ${sr} Hz`)
    const dev = createDslDevice({ source, params: opts.params }, sr)
    const left = new Float32Array(frames)
    const right = new Float32Array(frames)
    const mode = compiled.compiled.description.kind
    if (mode === "instrument") {
      if (kind === "ir")
        throw new Error("generateAsset: impulse responses need an effect patch (function process)")
      const gateFrames = opts.gateS !== undefined ? Math.round(opts.gateS * sr) : frames
      dev.process(left, right, {
        events: [{
          offset: 0,
          pitch: opts.pitch ?? 60,
          velocity: opts.velocity ?? 100,
          durationFrames: Math.max(1, gateFrames),
        }],
      })
      channels = [left]
    } else {
      left[0] = 1
      right[0] = 1
      dev.process(left, right, {})
      channels = opts.channels === 1 ? [left] : [left, right]
    }
  } else {
    throw new Error(`generateAsset: unknown engine ${String(engine)}`)
  }

  const frames = channels[0]!.length
  const wav = encodeWav(channels, sr, opts.format ?? "float32")
  const meta: GeneratedMeta = {
    source: "generated",
    engine,
    sourceDigest,
    kind,
    sampleRate: sr,
    channels: channels.length,
    frames,
    ...metaExtra,
  }
  return { wav, meta }
}
