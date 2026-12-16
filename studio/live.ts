// studio/live.ts — opt-in live preview of a revision-pinned bar range rendered
// by offline bounce(). Prefers the native miniaudio daemon (audio/monitor-daemon.c:
// WASAPI / CoreAudio / PipeWire-Pulse-ALSA) with bar-quantized click-free
// hot-swap of new revisions; otherwise falls back to one raw-PCM player stream
// (aplay/paplay, ffplay cross-platform). bounce() itself never touches audio
// hardware. No side effects on import; nothing spawns until monitor() runs.
import { resolveDaemon, type DaemonOptions } from "./audio/monitor.ts"
import { bounce } from "./bounce.ts"
import { renderInputs, type RenderInputResolver } from "./library.ts"
import type { Project } from "./project.ts"
import { scoreBarFrames, timingKey, type TimingLike } from "./score.ts"
import { NativeTransport } from "./transport.ts"

const SAMPLE_RATE = 48000 // ponytail: fixed aplay rate for the preview; negotiate with the device when it lands
const CHUNK_FRAMES = 4096 // raw-PCM chunk size: small Int16 buffer, fine-grained pipe backpressure

type Audio = [Float32Array, Float32Array]
export interface TrackAudition { solo: string[]; mute: string[] }

const toS16 = (x: number): number => {
  const c = x < -1 ? -1 : x > 1 ? 1 : x
  return Math.round(c * 32767)
}

/** Apply an audition override on top of the authored mute/solo flags (pure; the stored score is untouched).
 * mute: authored mutes plus the audition's, so an authored mute is never lifted by auditioning another track.
 * solo: a non-empty audition solo list is the audition focus and replaces authored solos (authored solos are
 * only suspended); an empty list leaves the authored solos as written. An empty override returns `score` as is,
 * which is how clearing the audition restores the original mix. */
export function applyAudition<T extends { tracks: { id: string; mute?: boolean; solo?: boolean }[] }>(score: T, tracks?: TrackAudition): T {
  if (!tracks || (!tracks.solo.length && !tracks.mute.length)) return score
  const solo = new Set(tracks.solo), mute = new Set(tracks.mute)
  return { ...score, tracks: score.tracks.map((t) => {
    const { mute: _m, solo: _s, ...rest } = t
    const m = t.mute || mute.has(t.id)
    const s = solo.size ? solo.has(t.id) : t.solo
    return { ...rest, ...(m ? { mute: true } : {}), ...(s ? { solo: true } : {}) }
  }) } as T
}

/** Render one revision's [fromBar, untilBar) loop with that revision's render inputs (samples, audio clips,
 * convolver IRs, multisampler packs, wavetables, plugin runtime). Pass the host's resolver for packs and
 * plugins; the default resolves project assets only. `tracks` is an audition override layered over the
 * authored mute/solo (see applyAudition). Throws on a bad revision, score or range; the caller
 * keeps the last good loop. */
export async function prepare(project: Project, rev: string, fromBar: number, untilBar: number, signal: AbortSignal, tracks?: TrackAudition,
  inputs: RenderInputResolver = renderInputs): Promise<Audio> {
  const score = applyAudition(project.read(rev), tracks)
  const resolved = inputs(project, rev, SAMPLE_RATE)
  const { fromFrame, untilFrame } = scoreBarFrames(score, fromBar, untilBar, SAMPLE_RATE)
  return bounce(score, { ...resolved, sampleRate: SAMPLE_RATE, fromFrame, untilFrame, signal })
}

/** Timing slice NativeTransport needs to place bars of a revision. */
const timingOf = (project: Project, rev: string): TimingLike => {
  const { bpm, tempoMap, meterMap } = project.read(rev)
  return { bpm, ...(tempoMap ? { tempoMap } : {}), ...(meterMap ? { meterMap } : {}) }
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

/** Native path: loop the range on the daemon and hot-swap each new head on the
 * next bar boundary. False (nothing rendered, nothing played) when no daemon/device is available:
 * the transport is opened before the first render so a failed open never costs a render.
 *
 * A head with a different tempo/meter map moves the bar grid, so it gets a fresh transport. That restart is
 * explicit: the loop is re-established ([fromBar, untilBar), playing) and the playhead returns to fromBar
 * (a bar position has no equivalent on a moved grid); the solo/mute audition carries over. A head with the
 * same timing hot-swaps on the bar and keeps the playhead and audition. */
async function monitorNative(project: Project, opts: MonitorOptions): Promise<boolean> {
  const { fromBar, untilBar, signal, inputs, native, onTransport } = opts
  if (!resolveDaemon()) return false
  let rev = project.head()
  let timing = timingOf(project, rev)
  // `rev` is read at render time, so audition re-renders follow the revision currently on the device.
  const open = (t: TimingLike, audition?: TrackAudition) => NativeTransport.open({ ...native, bpm: t.bpm, timing: t, fromBar, sampleRate: SAMPLE_RATE, audition,
    render: (tracks) => prepare(project, rev, fromBar, untilBar, signal, tracks, inputs) })
  let nt: NativeTransport
  try { nt = await open(timing) } catch { return false }
  try {
    onTransport?.(nt)
    await nt.hotSwapRevision(await prepare(project, rev, fromBar, untilBar, signal, undefined, inputs), { revision: rev })
    await nt.setLoop(fromBar, untilBar)
    await nt.play()
    let failed: string | null = null
    while (!signal.aborted) {
      await new Promise((r) => setTimeout(r, 250))
      const head = project.head()
      if (head === rev || head === failed) continue
      try {
        const audition = nt.audition
        const next = await prepare(project, head, fromBar, untilBar, signal, audition, inputs)
        const nextTiming = timingOf(project, head)
        if (timingKey(nextTiming) !== timingKey(timing)) {
          // Build the replacement fully before touching the running loop: a failure here keeps the old one.
          const prevRev = rev
          rev = head
          let fresh: NativeTransport | undefined
          try {
            fresh = await open(nextTiming, audition)
            await fresh.hotSwapRevision(next, { revision: head })
            await fresh.setLoop(fromBar, untilBar)
          } catch (error) { rev = prevRev; await fresh?.close(); throw error }
          await nt.close()
          nt = fresh
          timing = nextTiming
          onTransport?.(nt)
          await nt.play()
        } else {
          await nt.hotSwapRevision(next, { revision: head, quantizeToBar: true })
          rev = head
        }
        failed = null
      } catch (error) {
        if (signal.aborted) break
        failed = head
        console.error("Preview update failed:", error)
      }
    }
  } finally { await nt.close() }
  return true
}

/** Loop [fromBar, untilBar) on the live device until aborted. Every iteration
 * is pinned to one committed revision; at each boundary the head is read once
 * and, when it moved, the new revision is rendered before the switch. A failed
 * render keeps the last good loop and is not retried until the head moves. */
export interface MonitorOptions {
  fromBar: number; untilBar: number; signal: AbortSignal; inputs?: RenderInputResolver
  /** Native daemon options (device, bin, forceNull, bufferFrames); tests use the offline device. */
  native?: Omit<DaemonOptions, "sampleRate">
  /** Called with each native transport as it becomes current (once, then again after a timing restart). */
  onTransport?: (nt: NativeTransport) => void
}
export async function monitor(project: Project, opts: MonitorOptions): Promise<void> {
  const { fromBar, untilBar, signal, inputs } = opts
  if (!Number.isInteger(fromBar) || !Number.isInteger(untilBar) || fromBar < 1 || untilBar <= fromBar)
    throw new RangeError(`bar range must be integers with 1 <= fromBar < untilBar, got ${fromBar}..${untilBar}`)
  if (await monitorNative(project, opts)) return
  const player = [
    ["aplay", "-r", String(SAMPLE_RATE), "-f", "S16_LE", "-c", "2", "-t", "raw", "-"],
    ["paplay", "--raw", "--format=s16le", `--rate=${SAMPLE_RATE}`, "--channels=2"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "2", "-"],
  ].map(([binary, ...args]) => [Bun.which(binary!, { PATH: process.env.PATH ?? "" }), ...args] as [string | null, ...string[]])
    .find((candidate): candidate is [string, ...string[]] => candidate[0] !== null)
  if (!player) throw Error("No monitor player (aplay, paplay, ffplay). Install ffplay or pipe audition <json> --stdout to a WAV player instead.")

  // Memory bound: bounce caps the range at 600 s (≈230 MB stereo Float32 per
  // loop); at most the current loop plus one prepared update are resident.
  let rev = project.head()
  let audio = await prepare(project, rev, fromBar, untilBar, signal, undefined, inputs)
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
        void prepare(project, head, fromBar, untilBar, signal, undefined, inputs)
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
