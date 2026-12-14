import { Runtime } from "psychoscript"
import { encodeMidi } from "./midi.mjs"

export async function compose(source) {
  const vm = Runtime.make({ limits: { timeoutMs: 1000, maxOutputBytes: 64000 } })
  const result = await vm.execute(source)
  if (!result.ok) throw Error(JSON.stringify(result.error))
  return encodeMidi(result.value)
}

if (import.meta.main) {
  const [, , input, output] = Bun.argv
  if (!input || !output?.endsWith(".mid"))
    throw Error("Usage: bun studio/compose.mjs score.js output.mid")
  const midi = await compose(await Bun.file(input).text())
  await Bun.write(output, midi)
}
