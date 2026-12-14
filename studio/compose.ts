import { Host, Runtime } from "psychoscript"
import * as music from "./music.ts"
import { validateScore } from "./score.ts"
import { encodeMidi } from "./midi.ts"
import type { Score } from "./types.ts"

export async function script(source: string, score?: Score) {
  if (typeof source !== "string" || source.length > 64000) throw Error("Expected up to 64k of PsychoScript")
  const vm = Runtime.make({
    limits: { timeoutMs: 1000, maxOutputBytes: 64000 },
    globals: () => ({
      score: score ?? null,
      music: {
        chord: Host.fn(([name]) => music.chord(String(name))),
        scale: Host.fn(([key, mode]) => music.scale(String(key), String(mode))),
        bar: Host.fn(([bar]) => music.barToTick(Number(bar))),
        swing: Host.fn(([notes, amount]) => music.swing(notes as Parameters<typeof music.swing>[0], Number(amount))),
        humanize: Host.fn(([notes, seed]) => music.humanize(notes as Parameters<typeof music.humanize>[0], Number(seed))),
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
