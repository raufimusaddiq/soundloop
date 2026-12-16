// studio/live.ts — opt-in live preview of a revision-pinned bar range rendered
// by offline bounce(). Prefers the native miniaudio daemon (audio/monitor-daemon.c:
// WASAPI / CoreAudio / PipeWire-Pulse-ALSA) with bar-quantized click-free
// hot-swap of new revisions; otherwise falls back to one raw-PCM player stream
// (aplay/paplay, ffplay cross-platform). bounce() itself never touches audio
// hardware. No side effects on import; nothing spawns until monitor() runs.
import { resolveDaemon } from "./audio/monitor.ts"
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

/** Render one revision's [fromBar, untilBar) loop with that revision's render inputs (samples, audio clips,
 * convolver IRs, multisampler packs, wavetables, plugin runtime). Pass the host's resolver for packs and
 * plugins; the default resolves project assets only. Throws on a bad revision, score or range; the caller
 * keeps the last good loop. */
export async function prepare(project: Project, rev: string, fromBar: number, untilBar: number, signal: AbortSignal, tracks?: TrackAudition,
  inputs: RenderInputResolver = renderInputs): Promise<Audio> {
  const base = project.read(rev)
  const score = !tracks || (!tracks.solo.length && !tracks.mute.length) ? base
    : { ...base, tracks: base.tracks.map((t) => ({ ...t, solo: tracks.solo.includes(t.id) || undefined, mute: tracks.mute.includes(t.id) || undefined })) }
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
 * next bar boundary. False (nothing played) when no daemon/device is available. */
async function monitorNative(project: Project, opts: MonitorOptions): Promise<boolean> {
  const { fromBar, untilBar, signal, inputs } = opts
  if (!resolveDaemon()) return false
  let rev = project.head()
  const audio = await prepare(project, rev, fromBar, untilBar, signal, undefined, inputs)
  const open = (timing: TimingLike) => NativeTransport.open({ bpm: timing.bpm, timing, fromBar, sampleRate: SAMPLE_RATE,
    render: (tracks) => prepare(project, rev, fromBar, untilBar, signal, tracks, inputs) })
  let timing = timingOf(project, rev)
  let nt: NativeTransport
  try { nt = await open(timing) } catch { return false }
  try {
    await nt.hotSwapRevision(audio, { revision: rev })
    await nt.setLoop(fromBar, untilBar)
    await nt.play()
    let failed: string | null = null
    while (!signal.aborted) {
      await new Promise((r) => setTimeout(r, 250))
      const head = project.head()
      if (head === rev || head === failed) continue
      try {
        const next = await prepare(project, head, fromBar, untilBar, signal, undefined, inputs)
        const nextTiming = timingOf(project, head)
        if (timingKey(nextTiming) !== timingKey(timing)) {
          // New tempo/meter: the bar grid itself moved, so restart the loop on a
          // transport built for the new map instead of quantizing to stale bars.
          const fresh = await open(nextTiming)
          await nt.close()
          nt = fresh
          timing = nextTiming
          await nt.hotSwapRevision(next, { revision: head })
          await nt.setLoop(fromBar, untilBar)
          await nt.play()
        } else await nt.hotSwapRevision(next, { revision: head, quantizeToBar: true })
        rev = head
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
export interface MonitorOptions { fromBar: number; untilBar: number; signal: AbortSignal; inputs?: RenderInputResolver }
export async function monitor(project: Project, opts: MonitorOptions): Promise<void> {
  const { fromBar, untilBar, signal, inputs } = opts
  if (!Number.isInteger(fromBar) || !Number.isInteger(untilBar) || fromBar < 1 || untilBar <= fromBar)
    throw new RangeError(`bar range must be integers with 1 <= fromBar < untilBar, got ${fromBar}..${untilBar}`)
  if (await monitorNative(project, opts)) return
  const player = [
    ["aplay", "-r", String(SAMPLE_RATE), "-f", "S16_LE", "-c", "2", "-t", "raw", "-"],
    ["paplay", "--raw", "--format=s16le", `--rate=${SAMPLE_RATE}`, "--channels=2"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "2", "-"],
  ].find(([binary]) => Bun.which(binary))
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
