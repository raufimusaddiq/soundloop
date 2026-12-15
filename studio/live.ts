// studio/live.ts — opt-in live preview: one raw-PCM player stream (aplay/paplay
// on Linux, ffplay cross-platform incl. Windows/macOS) fed by offline bounce()
// renders of a revision-pinned bar range. Interim loop preview, not a native
// real-time callback. Updated loops are prepared while the previous take plays.
// No side effects on import; nothing spawns until monitor() runs.
import { bounce } from "./bounce.ts"
import { samplerInputs } from "./library.ts"
import { barToTick } from "./music.ts"
import type { Project } from "./project.ts"
import { tickToFrame } from "./score.ts"

const SAMPLE_RATE = 48000 // ponytail: fixed aplay rate for the preview; negotiate with the device when it lands
const CHUNK_FRAMES = 4096 // raw-PCM chunk size: small Int16 buffer, fine-grained pipe backpressure

type Audio = [Float32Array, Float32Array]

const toS16 = (x: number): number => {
  const c = x < -1 ? -1 : x > 1 ? 1 : x
  return Math.round(c * 32767)
}

/** Render one revision's [fromBar, untilBar) loop with that revision's samples.
 * Throws on a bad revision, score or range; the caller keeps the last good loop. */
async function prepare(project: Project, rev: string, fromBar: number, untilBar: number, signal: AbortSignal): Promise<Audio> {
  const score = project.read(rev)
  const samples = await samplerInputs(project, rev, SAMPLE_RATE)
  const fromFrame = tickToFrame(barToTick(fromBar), score.bpm, SAMPLE_RATE)
  const untilFrame = tickToFrame(barToTick(untilBar), score.bpm, SAMPLE_RATE)
  return bounce(score, { sampleRate: SAMPLE_RATE, fromFrame, untilFrame, samples, signal })
}

/** Write one rendered loop to aplay as S16 LE stereo, chunk by chunk. Awaiting
 * the sink's pending write applies pipe backpressure instead of buffering. */
async function play(sink: Bun.FileSink, audio: Audio, signal: AbortSignal): Promise<void> {
  const [L, R] = audio
  for (let i = 0; i < L.length; i += CHUNK_FRAMES) {
    signal.throwIfAborted()
    const n = Math.min(CHUNK_FRAMES, L.length - i)
    const pcm = new Int16Array(n * 2)
    for (let k = 0; k < n; k++) {
      pcm[2 * k] = toS16(L[i + k])
      pcm[2 * k + 1] = toS16(R[i + k])
    }
    sink.write(new Uint8Array(pcm.buffer))
    await sink.flush()
  }
}

/** Loop [fromBar, untilBar) on the live device until aborted. Every iteration
 * is pinned to one committed revision; at each boundary the head is read once
 * and, when it moved, the new revision is rendered before the switch. A failed
 * render keeps the last good loop and is not retried until the head moves. */
export async function monitor(project: Project, opts: { fromBar: number; untilBar: number; signal: AbortSignal }): Promise<void> {
  const { fromBar, untilBar, signal } = opts
  if (!Number.isInteger(fromBar) || !Number.isInteger(untilBar) || fromBar < 1 || untilBar <= fromBar)
    throw new RangeError(`bar range must be integers with 1 <= fromBar < untilBar, got ${fromBar}..${untilBar}`)
  const player = [
    ["aplay", "-r", String(SAMPLE_RATE), "-f", "S16_LE", "-c", "2", "-t", "raw", "-"],
    ["paplay", "--raw", "--format=s16le", `--rate=${SAMPLE_RATE}`, "--channels=2"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "2", "-"],
  ].find(([binary]) => Bun.which(binary))
  if (!player) throw Error("No monitor player (aplay, paplay, ffplay). Install ffplay or pipe audition <json> --stdout to a WAV player instead.")

  // Memory bound: bounce caps the range at 600 s (≈230 MB stereo Float32 per
  // loop); at most the current loop plus one prepared update are resident.
  let rev = project.head()
  let audio = await prepare(project, rev, fromBar, untilBar, signal)
  let failed: string | null = null

  const proc = Bun.spawn(player, {
    stdin: "pipe", stdout: "ignore", stderr: "inherit",
  })
  const kill = (): void => { proc.kill() }
  signal.addEventListener("abort", kill)
  let pending = false
  let ready: { revision: string; data: Audio } | undefined
  const take = () => ready
  try {
    while (!signal.aborted) {
      await play(proc.stdin, audio, signal)
      signal.throwIfAborted()
      const head = project.head()
      const update = take()
      if (update?.revision === head) {
        audio = update.data
        rev = head
        failed = null
      }
      ready = undefined
      if (!pending && head !== rev && head !== failed) {
        pending = true
        void prepare(project, head, fromBar, untilBar, signal)
          .then(data => { ready = { revision: head, data } })
          .catch(error => { failed = head; console.error("Preview update failed:", error) })
          .finally(() => { pending = false })
      }
    }
  } finally {
    signal.removeEventListener("abort", kill)
    proc.kill()
    await proc.exited
  }
}
