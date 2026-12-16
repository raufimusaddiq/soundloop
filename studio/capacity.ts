// Track-capacity helpers shared by validation, MIDI export and the pairwise listening tools.
import { clipSpan, type AudioSourceInfo } from "./audioclip.ts"
import { recoverable } from "./errors.ts"
import { expandScore, scoreFrameToTick, scoreTickToFrame } from "./score.ts"
import type { Score, Track } from "./types.ts"

/** Masking is pairwise (n·(n-1)/2 estimators over aligned taps), so it keeps a smaller cap than the score. */
export const MASKING_MAX_TRACKS = 16
/** A type-1 MIDI file gives each track its own channel; MIDI 1 has 16 channels and wrapping would silently merge tracks. */
export const MIDI_MAX_TRACKS = 16

/** Written gates intersecting [fromTick, untilTick); audio tails require an explicit selection. */
export function soundingTracks(score: Score, fromTick: number, untilTick: number): string[] {
  const solo = score.tracks.some(t => t.solo)
  return expandScore(score).filter(({ notes }, i) => {
    const t = score.tracks[i]
    if (t.mute || (solo && !t.solo)) return false
    return notes.some(n => n.at < untilTick && n.at + n.duration > fromTick)
  }).map(t => t.id)
}

/** Asset length lookup for audio clips (session-rate frames + native rate); undefined when unknown. */
export type AudioInfoLookup = (asset: string) => AudioSourceInfo | undefined

/** True when an unmuted audio clip on the track may sound inside [fromFrame, untilFrame).
 *  A clip whose length cannot be resolved counts from its start onward (never dropped silently). */
function audioSounds(score: Score, track: Track, fromFrame: number, untilFrame: number, sampleRate: number, info?: AudioInfoLookup): boolean {
  return (track.audioClips ?? []).some(c => {
    if (c.muted) return false
    let start: number, end: number
    try {
      const span = clipSpan(score, c, sampleRate, info?.(c.asset))
      start = span.startFrame; end = span.startFrame + span.outFrames
    } catch {
      start = "tick" in c.anchor ? scoreTickToFrame(c.anchor.tick, score, sampleRate) : c.anchor.frame
      end = Infinity
    }
    return start < untilFrame && end > fromFrame
  })
}

/** Tracks whose written notes or unmuted audio clips intersect [fromFrame, untilFrame), mapped through
 *  the score's tempoMap/meterMap (the same frames bounce renders). Mute/solo are honoured. */
export function soundingTracksInFrames(score: Score, fromFrame: number, untilFrame: number, sampleRate: number, info?: AudioInfoLookup): string[] {
  const solo = score.tracks.some(t => t.solo)
  const fromTick = scoreFrameToTick(fromFrame, score, sampleRate), untilTick = scoreFrameToTick(untilFrame, score, sampleRate)
  return expandScore(score).filter(({ notes }, i) => {
    const t = score.tracks[i]
    if (t.mute || (solo && !t.solo)) return false
    // Notes: compare in frames so a rounded boundary tick never flips the answer.
    const noteHit = notes.some(n => n.at <= untilTick && n.at + n.duration >= fromTick
      && scoreTickToFrame(n.at, score, sampleRate) < untilFrame && scoreTickToFrame(n.at + n.duration, score, sampleRate) > fromFrame)
    return noteHit || audioSounds(score, t, fromFrame, untilFrame, sampleRate, info)
  }).map(t => t.id)
}

export interface MaskingSelection { ids: string[]; source: "all" | "sounding"; considered: number }

/** Default masking tracks when the caller names none. Never drops tracks silently: more than the cap needs a sounding set that fits, else guidance. */
export function defaultMaskingTracks(score: Score, fromFrame: number, untilFrame: number, sampleRate: number, info?: AudioInfoLookup): MaskingSelection {
  const all = score.tracks.map(t => t.id)
  if (all.length <= MASKING_MAX_TRACKS) return { ids: all, source: "all", considered: all.length }
  const sounding = soundingTracksInFrames(score, fromFrame, untilFrame, sampleRate, info)
  if (sounding.length >= 2 && sounding.length <= MASKING_MAX_TRACKS)
    return { ids: sounding, source: "sounding", considered: all.length }
  throw recoverable("TOO_MANY_TRACKS",
    `masking compares at most ${MASKING_MAX_TRACKS} tracks per call; the score has ${all.length} and ${sounding.length} sound in this range`,
    {
      entity: { kind: "argument", id: "tracks", tool: "masking" },
      expected: { tracks: `2–${MASKING_MAX_TRACKS} distinct track IDs` },
      actual: { scoreTracks: all.length, soundingInRange: sounding.length },
      entities: sounding.slice(0, 32).map(id => ({ kind: "track", id, problem: "sounding in range" })),
      total: sounding.length, truncated: sounding.length > 32,
      suggestions: [
        sounding.length > MASKING_MAX_TRACKS
          ? `Pass tracks with the ${MASKING_MAX_TRACKS} or fewer parts you suspect collide, or narrow fromBar/untilBar so fewer tracks sound. Use mix bandLeaders to find them.`
          : "Select a range where at least two tracks sound, or pass tracks explicitly.",
      ],
    })
}
