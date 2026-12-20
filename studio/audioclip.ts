// studio/audioclip.ts — timeline AudioClip engine: placement (tempoMap-aware), trim, warp, reverse,
// gain, explicit fades, comp-lane priority and automatic overlap crossfades. Renders one track's audio
// layer to stereo at the session rate; bounce.ts feeds it ahead of the track's insert chain.
import { PPQ, scoreFrameToTick, scoreTickToFrame, tempoSegments } from "./score.ts"
import type { AudioClip, FadeCurve, Score, Track } from "./types.ts"
import { warpCached, type WarpRequest } from "./warp.ts"

type Knot = { src: number; dst: number }

/** Piecewise source→output frame map for a clip: explicit warpMarkers win; otherwise, when the
 *  clip is tempo-synced (targetTicks) and the tempoMap changes inside it, knots are derived at
 *  every tempo breakpoint the clip crosses. Undefined = uniform ratio (legacy bit-identical path). */
export function clipWarpMap(score: Score, clip: AudioClip, sr: number, span: ClipSpan): Knot[] | undefined {
  const w = clip.warp
  if (!w || w.mode === "none") return undefined
  const inLen = span.srcTo - span.srcFrom, outFrames = span.outFrames
  const markers = w.warpMarkers
  if (markers?.length) {
    const knots: Knot[] = [{ src: 0, dst: 0 }]
    for (const m of [...markers].sort((a, b) => a.sourceSec - b.sourceSec)) {
      const src = Math.round(m.sourceSec * sr)
      if (src <= 0 || src >= inLen) continue
      const tick0 = "tick" in clip.anchor ? clip.anchor.tick : scoreFrameToTick(span.startFrame, score, sr)
      const dst = scoreTickToFrame(tick0 + Math.round(m.beat * PPQ), score, sr) - span.startFrame
      const prev = knots[knots.length - 1]!
      if (src > prev.src && dst > prev.dst && dst < outFrames) knots.push({ src, dst })
    }
    knots.push({ src: inLen, dst: outFrames })
    return knots.length > 2 ? knots : undefined
  }
  if (w.targetTicks === undefined) return undefined
  const segs = tempoSegments(score)
  if (segs.length < 2) return undefined
  const tick0 = "tick" in clip.anchor ? clip.anchor.tick : scoreFrameToTick(span.startFrame, score, sr)
  const tick1 = tick0 + w.targetTicks
  // Interior breakpoints: every segment boundary inside the clip, plus sub-sampled ticks
  // (half-beat here) along overlapping linear tempo ramps — a ramp changes tempo
  // continuously between its endpoints, so endpoints alone can't track it.
  const ticks = new Set<number>()
  for (const p of segs) if (p.atTick > tick0 && p.atTick < tick1) ticks.add(p.atTick)
  for (let s = 0; s + 1 < segs.length; s++) {
    const seg = segs[s]!, next = segs[s + 1]!
    if (seg.curve !== "linear" || next.bpm === seg.bpm || next.atTick <= seg.atTick) continue
    const lo = Math.max(seg.atTick, tick0), hi = Math.min(next.atTick, tick1)
    if (hi <= lo) continue
    for (let t = Math.ceil(lo / (PPQ / 2)) * (PPQ / 2); t < hi; t += PPQ / 2) ticks.add(t)
  }
  const knots: Knot[] = [{ src: 0, dst: 0 }]
  for (const tick of [...ticks].sort((a, b) => a - b)) {
    const dst = scoreTickToFrame(tick, score, sr) - span.startFrame
    // source position of this tick: linear in ticks across the clip (the clip spans targetTicks)
    const src = Math.round((inLen * (tick - tick0)) / w.targetTicks)
    const prev = knots[knots.length - 1]!
    if (src > prev.src && dst > prev.dst && dst < outFrames) knots.push({ src, dst: Math.min(outFrames - 1, dst) })
  }
  knots.push({ src: inLen, dst: outFrames })
  return knots.length > 2 ? knots : undefined
}

/** Session-rate stereo PCM plus the asset's native rate (trim bounds are native frames). */
export type AudioPcm = [Float32Array, Float32Array] & { sourceRate?: number }
export const audioKey = (asset: string): string => `audio:${asset}`
/** Asset length at the session rate and its native rate. */
export interface AudioSourceInfo { frames: number; rate: number }

export interface ClipSpan { startFrame: number; srcFrom: number; srcTo: number; outFrames: number }

const tickAnchor = (c: AudioClip): number | undefined => ("tick" in c.anchor ? c.anchor.tick : undefined)

/** Where a clip lands and how long it plays, in session-rate frames. Pure; needs only the asset length. */
export function clipSpan(score: Score, clip: AudioClip, sr: number, src: AudioSourceInfo | undefined): ClipSpan {
  const rate = src?.rate ?? sr
  const from = clip.sourceStartFrame ?? 0
  const srcFrom = Math.round((from * sr) / rate)
  let srcTo: number
  if (clip.sourceEndFrame !== undefined) {
    srcTo = Math.round((clip.sourceEndFrame * sr) / rate)
    if (src !== undefined && srcTo > src.frames)
      throw Error(`audio clip ${clip.id}: sourceEndFrame ${clip.sourceEndFrame} is past the end of the asset`)
  } else if (src !== undefined) srcTo = src.frames
  else throw Error(`audio clip ${clip.id}: asset length unknown (set sourceEndFrame or provide the asset)`)
  if (srcTo <= srcFrom) throw Error(`audio clip ${clip.id}: empty source range`)
  const tick = tickAnchor(clip)
  const startFrame = tick !== undefined ? scoreTickToFrame(tick, score, sr) : (clip.anchor as { frame: number }).frame
  const w = clip.warp
  const inLen = srcTo - srcFrom
  let outFrames = inLen
  if (w !== undefined && w.mode !== "none") {
    if (w.targetTicks !== undefined) {
      const t0 = tick ?? scoreFrameToTick(startFrame, score, sr)
      outFrames = scoreTickToFrame(t0 + w.targetTicks, score, sr) - scoreTickToFrame(t0, score, sr)
      if (outFrames < 1) throw Error(`audio clip ${clip.id}: targetTicks covers no frames`)
    } else if (w.mode === "repitch") outFrames = Math.max(1, Math.round(inLen / 2 ** ((w.pitchSt ?? 0) / 12)))
  }
  return { startFrame, srcFrom, srcTo, outFrames }
}

/** In-curve of a fade, 0..1 → 0..1. An out-fade (or the falling side of a crossfade) is curve(1 − t). */
export function fadeShape(curve: FadeCurve, t: number): number {
  if (curve === "linear") return t
  if (curve === "exp") return (Math.exp(4 * t) - 1) / (Math.exp(4) - 1)
  return Math.sin((Math.PI / 2) * t)
}

interface Placed {
  clip: AudioClip; order: number; start: number; end: number
  /** Clip gain pre-rounded to float32 — the exact value the legacy env array held. */
  gain: number
  curve: FadeCurve
  /** Fade lengths clamped to the clip, and the clip's output frame count. */
  fi: number; fo: number; outFrames: number
  /** Stereo clip body: a view into the sample PCM (unwarped) or a warp-cache entry (warped).
   *  `reverse` maps output index k to body index outFrames-1-k instead of copying the body. */
  bodyL: Float32Array; bodyR: Float32Array; reverse: boolean
  /** Overlap modifications in exact apply order (populated by resolveOverlaps). */
  ops: EnvOp[]
}

/** One overlap modification: duck (zero) or a multiplicative crossfade ramp. `lo`/`hi` is the
 *  clip-clamped absolute-frame coverage; `from`/`len` parameterize the ramp shape, evaluated
 *  per sample at render time instead of over a full-length env array. */
interface EnvOp { lo: number; hi: number; from: number; len: number; duck: boolean; dir: 1 | -1; curve: FadeCurve }

const higher = (a: Placed, b: Placed): boolean => (a.clip.lane ?? 0) !== (b.clip.lane ?? 0)
  ? (a.clip.lane ?? 0) > (b.clip.lane ?? 0) : a.order > b.order

/** Record a rising (dir 1) or falling (dir -1) crossfade ramp over [from, to) (absolute frames). */
function ramp(p: Placed, from: number, to: number, dir: 1 | -1, curve: FadeCurve): void {
  const lo = Math.max(from, p.start), hi = Math.min(to, p.end)
  if (hi > lo) p.ops.push({ lo, hi, from, len: to - from, duck: false, dir, curve })
}
function duck(p: Placed, from: number, to: number): void {
  const lo = Math.max(from, p.start), hi = Math.min(to, p.end)
  if (hi > lo) p.ops.push({ lo, hi, from, len: to - from, duck: true, dir: 1, curve: p.curve })
}

/** Envelope gain at one output frame: gain × fade-in × fade-out × every covering overlap op, each
 *  step rounded to float32 exactly like the legacy per-clip env Float32Array — comping, fades and
 *  crossfades stay bit-identical without materializing the envelope. */
function envAt(p: Placed, frame: number): number {
  const k = frame - p.start
  if (p.fi === 0 && p.fo === 0 && p.ops.length === 0) return p.gain
  let e = p.gain
  if (k < p.fi) e = Math.fround(e * fadeShape(p.curve, k / p.fi))
  if (k >= p.outFrames - p.fo) e = Math.fround(e * fadeShape(p.curve, (p.outFrames - 1 - k) / p.fo))
  for (const op of p.ops) {
    if (frame < op.lo || frame >= op.hi) continue
    const t = (frame - op.from + 0.5) / op.len
    e = op.duck ? 0 : Math.fround(e * fadeShape(op.curve, op.dir === 1 ? t : 1 - t))
  }
  return e
}

/** Resolve overlapping takes: same-span/partial overlaps crossfade; a contained take wins or loses by lane, then order. */
function resolveOverlaps(placed: Placed[], sr: number): void {
  for (let i = 0; i < placed.length; i++)
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]!, b = placed[j]!
      const lo = Math.max(a.start, b.start), hi = Math.min(a.end, b.end)
      if (hi <= lo) continue
      const aInB = a.start >= b.start && a.end <= b.end, bInA = b.start >= a.start && b.end <= a.end
      if (aInB || bInA) {
        const inner = aInB && bInA ? (higher(a, b) ? a : b) : aInB ? a : b, outer = inner === a ? b : a
        if (!higher(inner, outer)) { duck(inner, inner.start, inner.end); continue }
        const x = Math.max(1, Math.min(Math.round(sr / 100), Math.floor((inner.end - inner.start) / 2)))
        duck(outer, inner.start + x, inner.end - x)
        ramp(outer, inner.start, inner.start + x, -1, inner.curve)
        ramp(outer, inner.end - x, inner.end, 1, inner.curve)
        ramp(inner, inner.start, inner.start + x, 1, inner.curve)
        ramp(inner, inner.end - x, inner.end, -1, inner.curve)
      } else {
        const [early, late] = a.start < b.start ? [a, b] : [b, a]
        ramp(early, lo, hi, -1, late.curve)
        ramp(late, lo, hi, 1, late.curve)
      }
    }
}

export interface RenderedAudio { start: number; left: Float32Array; right: Float32Array }

/** Frame where the audio layer of `track` ends (exclusive), or 0 when it has no sounding clips. */
export function audioTrackEnd(score: Score, track: Track, sr: number, info: (asset: string) => AudioSourceInfo | undefined): number {
  let end = 0
  for (const c of track.audioClips ?? []) {
    if (c.muted) continue
    const s = clipSpan(score, c, sr, info(c.asset))
    end = Math.max(end, s.startFrame + s.outFrames)
  }
  return end
}

/** Lazy per-block renderer for one track's audio layer. Nothing whole-track is materialized:
 *  clip bodies are views into the sample PCM (or warp-cache entries), fades/comping/crossfades are
 *  evaluated analytically per sample, and `render` fills only the requested
 *  [blockStart, blockStart + frames) slice. Samples outside the layer stay untouched, so callers
 *  zero-fill first and accumulate — the per-index clip order matches the legacy whole-buffer path
 *  bit-for-bit. `delay` shifts placement (bounce.ts aligns the layer with upstream latency). */
export interface AudioTrackStreamer {
  /** Start frame of the first placed clip (absolute, session rate, delay-aligned). */
  readonly start: number
  /** End frame of the layer (exclusive). */
  readonly end: number
  /** Bytes of distinct backing buffers the clip bodies reference. Unwarped bodies are views into
   *  the sample PCM the caller already holds, so this is the layer's only extra footprint. */
  readonly bytes: number
  /** Accumulate the [blockStart, blockStart + frames) slice into outL/outR (length `frames`). */
  render(blockStart: number, frames: number, outL: Float32Array, outR: Float32Array): void
}

export function createAudioTrackStreamer(
  score: Score, track: Track, sr: number,
  lookup: (asset: string) => AudioPcm | undefined,
  delay = 0,
): AudioTrackStreamer | undefined {
  const clips = (track.audioClips ?? []).filter((c) => !c.muted)
  if (!clips.length) return undefined
  const placed: Placed[] = []
  clips.forEach((clip, order) => {
    const pcm = lookup(clip.asset)
    if (pcm === undefined) throw Error(`Missing audio asset ${clip.asset} for clip ${clip.id} on track ${track.id}`)
    const span = clipSpan(score, clip, sr, { frames: pcm[0].length, rate: pcm.sourceRate ?? sr })
    const w = clip.warp
    const slice = [pcm[0].subarray(span.srcFrom, span.srcTo), pcm[1].subarray(span.srcFrom, span.srcTo)]
    let bodyL: Float32Array, bodyR: Float32Array
    if (w === undefined || w.mode === "none") {
      bodyL = slice[0]!, bodyR = slice[1]! // no copy: the view into the sample PCM IS the body
    } else {
      const req: WarpRequest = { mode: w.mode, outFrames: span.outFrames, pitchSt: w.pitchSt ?? 0, formantPreserve: w.formantPreserve ?? w.mode === "vocal", map: clipWarpMap(score, clip, sr, span) }
      const body = warpCached(clip.asset, [span.srcFrom, span.srcTo], slice, sr, req)
      bodyL = body[0]!, bodyR = body[1]! // the warp cache owns these; reverse maps indices, never copies
    }
    placed.push({
      clip, order, start: span.startFrame + delay, end: span.startFrame + delay + span.outFrames,
      gain: Math.fround(10 ** ((clip.gainDb ?? 0) / 20)),
      curve: clip.fadeCurve ?? "equalPower",
      fi: Math.min(clip.fadeInFrames ?? 0, span.outFrames),
      fo: Math.min(clip.fadeOutFrames ?? 0, span.outFrames),
      outFrames: span.outFrames,
      bodyL, bodyR, reverse: clip.reverse === true,
      ops: [],
    })
  })
  const order = placed.map((_, i) => i).sort((a, b) => placed[a]!.start - placed[b]!.start || a - b)
  resolveOverlaps(order.map((i) => placed[i]!), sr)
  const start = Math.min(...placed.map((p) => p.start)), end = Math.max(...placed.map((p) => p.end))
  const buffers = new Set<ArrayBufferLike>()
  let bytes = 0
  for (const p of placed)
    for (const b of [p.bodyL, p.bodyR])
      if (!buffers.has(b.buffer)) { buffers.add(b.buffer); bytes += b.buffer.byteLength }
  const renders = order.map((i) => placed[i]!)
  return {
    start, end, bytes,
    render(blockStart: number, frames: number, outL: Float32Array, outR: Float32Array): void {
      for (const p of renders) {
        const lo = Math.max(blockStart, p.start), hi = Math.min(blockStart + frames, p.end)
        for (let a = lo; a < hi; a++) {
          const k = a - p.start, i = a - blockStart, e = envAt(p, a)
          const src = p.reverse ? p.outFrames - 1 - k : k
          outL[i] = outL[i]! + p.bodyL[src]! * e
          outR[i] = outR[i]! + p.bodyR[src]! * e
        }
      }
    },
  }
}

/** Render a track's unmuted audio clips; undefined when none sound. Output starts at `start` (session frames).
 *  Thin wrapper over the streaming renderer — hosts/tests that want the whole layer keep one call. */
export function renderAudioTrack(score: Score, track: Track, sr: number, lookup: (asset: string) => AudioPcm | undefined): RenderedAudio | undefined {
  const s = createAudioTrackStreamer(score, track, sr, lookup)
  if (s === undefined) return undefined
  const frames = s.end - s.start
  const left = new Float32Array(frames), right = new Float32Array(frames)
  s.render(s.start, frames, left, right)
  return { start: s.start, left, right }
}
