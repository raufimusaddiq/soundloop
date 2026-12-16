import { Host, Runtime } from "psychoscript"
import * as music from "./music.ts"
import { validateScore } from "./score.ts"
import { encodeMidi } from "./midi.ts"
import { normalizeNewlines } from "./dsp/compiler.ts"
import type { Score } from "./types.ts"

export async function script(source: string, score?: Score, review?: object) {
  const limit = 2 * 1024 * 1024
  if (typeof source !== "string" || Buffer.byteLength(source) > limit) throw Error("Expected up to 2 MiB of PsychoScript")
  source = normalizeNewlines(source)
  const vm = Runtime.make({
    limits: { timeoutMs: 1000, maxOutputBytes: limit },
    globals: () => ({
      score: score ?? null,
      ...(review ? { review } : {}),
      music: {
        players: Host.fn(([pattern, seed, options]) => music.players(
          pattern as Parameters<typeof music.players>[0], Number(seed), options as Parameters<typeof music.players>[2])),
        modulate: Host.fn(([base, routes]) => music.modulate(Number(base), routes as Parameters<typeof music.modulate>[1])),
        chord: Host.fn(([name, options]) => music.chord(
          String(name), (options ?? undefined) as music.ChordOptions | undefined)),
        note: Host.fn(([name, options]) => music.note(
          String(name), (options ?? undefined) as music.NoteOptions | undefined)),
        scale: Host.fn(([key, mode]) => music.scale(
          typeof key === "number" ? key : String(key), String(mode))),
        bar: Host.fn(([bar]) => music.barToTick(Number(bar))),
        barTick: Host.fn(([bar, src]) => music.barTick(Number(bar), (src ?? undefined) as Parameters<typeof music.barTick>[1])),
        // Timing helpers share score.ts with bounce: tempoMap (step/linear) and meterMap aware.
        barAt: Host.fn(([tick, src]) => music.barAt(Number(tick), (src ?? undefined) as Parameters<typeof music.barAt>[1])),
        tickToFrame: Host.fn(([tick, timing, rate]) => music.tickToFrame(Number(tick), timing as music.TimingSource, rate === undefined || rate === null ? 48000 : Number(rate))),
        frameToTick: Host.fn(([frame, timing, rate]) => music.frameToTick(Number(frame), timing as music.TimingSource, rate === undefined || rate === null ? 48000 : Number(rate))),
        seconds: Host.fn(([tick, timing]) => music.tickToSeconds(Number(tick), timing as music.TimingSource)),
        bpmAt: Host.fn(([tick, timing]) => music.bpmAt(Number(tick), timing as music.TimingSource)),
        swing: Host.fn(([notes, amount, options]) => music.swing(
          notes as Parameters<typeof music.swing>[0], amount === undefined ? undefined : Number(amount),
          (options ?? undefined) as Parameters<typeof music.swing>[2])),
        groove: Host.fn(([notes, template, amount, options]) => music.groove(
          notes as Parameters<typeof music.groove>[0], String(template), amount === undefined ? undefined : Number(amount),
          (options ?? undefined) as Parameters<typeof music.groove>[3])),
        strum: Host.fn(([notes, options]) => music.strum(
          notes as Parameters<typeof music.strum>[0], (options ?? undefined) as music.StrumOptions | undefined)),
        voiceLead: Host.fn(([specs, options]) => music.voiceLead(
          specs as music.VoiceLeadSpec[], (options ?? undefined) as music.VoiceLeadOptions | undefined)),
        phrase: Host.fn(([notes, options]) => music.phrase(
          notes as Parameters<typeof music.phrase>[0], (options ?? undefined) as music.PhraseOptions | undefined)),
        humanize: Host.fn(([notes, seed, bounds]) => music.humanize(
          notes as Parameters<typeof music.humanize>[0], Number(seed),
          (bounds ?? undefined) as Parameters<typeof music.humanize>[2])),
      },
    }),
  })
  const result = await vm.execute(source)
  if (!result.ok) throw Error(JSON.stringify(result.error))
  return result.value
}

export async function readScore(source: string): Promise<Score> {
  return validateScore(await script(source))
}

export async function compose(source: string): Promise<Buffer> {
  return encodeMidi(await readScore(source))
}

if (import.meta.main) {
  const [, , input, output] = Bun.argv
  if (!input || !output?.endsWith(".mid"))
    throw Error("Usage: bun studio/compose.ts score.js output.mid")
  await Bun.write(output, await compose(await Bun.file(input).text()))
}
