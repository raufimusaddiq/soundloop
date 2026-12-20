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

interface Placed { clip: AudioClip; order: number; start: number; end: number; env: Float32Array; curve: FadeCurve; span: ClipSpan }

const higher = (a: Placed, b: Placed): boolean => (a.clip.lane ?? 0) !== (b.clip.lane ?? 0)
  ? (a.clip.lane ?? 0) > (b.clip.lane ?? 0) : a.order > b.order

/** Multiply env over [from,to) (absolute frames) by a rising (dir 1) or falling (dir -1) crossfade ramp. */
function ramp(p: Placed, from: number, to: number, dir: 1 | -1, curve: FadeCurve): void {
  const len = to - from
  for (let i = 0; i < len; i++) {
    const j = from + i - p.start
    if (j < 0 || j >= p.env.length) continue
    const t = (i + 0.5) / len
    p.env[j] = p.env[j]! * fadeShape(curve, dir === 1 ? t : 1 - t)
  }
}
function duck(p: Placed, from: number, to: number): void {
  for (let f = Math.max(from, p.start); f < Math.min(to, p.end); f++) p.env[f - p.start] = 0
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

/** Render a track's unmuted audio clips; undefined when none sound. Output starts at `start` (session frames). */
export function renderAudioTrack(score: Score, track: Track, sr: number, lookup: (asset: string) => AudioPcm | undefined): RenderedAudio | undefined {
  const clips = (track.audioClips ?? []).filter((c) => !c.muted)
  if (!clips.length) return undefined
  const placed: Placed[] = []
  const bodies: [Float32Array, Float32Array][] = []
  clips.forEach((clip, order) => {
    const pcm = lookup(clip.asset)
    if (pcm === undefined) throw Error(`Missing audio asset ${clip.asset} for clip ${clip.id} on track ${track.id}`)
    const span = clipSpan(score, clip, sr, { frames: pcm[0].length, rate: pcm.sourceRate ?? sr })
    const w = clip.warp
    const slice = [pcm[0].subarray(span.srcFrom, span.srcTo), pcm[1].subarray(span.srcFrom, span.srcTo)]
    let body: Float32Array[]
    if (w === undefined || w.mode === "none") body = slice.map((x) => x.slice())
    else {
      const req: WarpRequest = { mode: w.mode, outFrames: span.outFrames, pitchSt: w.pitchSt ?? 0, formantPreserve: w.formantPreserve ?? w.mode === "vocal", map: clipWarpMap(score, clip, sr, span) }
      body = warpCached(clip.asset, [span.srcFrom, span.srcTo], slice, sr, req).map((x) => x.slice())
    }
    if (clip.reverse) for (const x of body) x.reverse()
    const gain = 10 ** ((clip.gainDb ?? 0) / 20)
    const env = new Float32Array(span.outFrames).fill(gain)
    const curve = clip.fadeCurve ?? "equalPower"
    const fi = Math.min(clip.fadeInFrames ?? 0, span.outFrames), fo = Math.min(clip.fadeOutFrames ?? 0, span.outFrames)
    for (let i = 0; i < fi; i++) env[i] = env[i]! * fadeShape(curve, i / fi)
    for (let i = 0; i < fo; i++) env[span.outFrames - 1 - i] = env[span.outFrames - 1 - i]! * fadeShape(curve, i / fo)
    placed.push({ clip, order, start: span.startFrame, end: span.startFrame + span.outFrames, env, curve, span })
    bodies.push([body[0]!, body[1]!])
  })
  const order = placed.map((_, i) => i).sort((a, b) => placed[a]!.start - placed[b]!.start || a - b)
  resolveOverlaps(order.map((i) => placed[i]!), sr)
  const start = Math.min(...placed.map((p) => p.start)), end = Math.max(...placed.map((p) => p.end))
  const left = new Float32Array(end - start), right = new Float32Array(end - start)
  for (const i of order) {
    const p = placed[i]!, [l, r] = bodies[i]!, at = p.start - start
    for (let k = 0; k < p.env.length; k++) { left[at + k] += l[k]! * p.env[k]!; right[at + k] += r[k]! * p.env[k]! }
  }
  return { start, left, right }
}
