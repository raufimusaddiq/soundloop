import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Bun evaluates this at bundle time. DSP sources are text, not executable imports.
export function patchSources(): Record<string, string> {
  const dir = join(import.meta.dir, "patches")
  return Object.fromEntries(readdirSync(dir).filter(f => f.endsWith(".js")).sort()
    .map(f => [f.slice(0, -3), readFileSync(join(dir, f), "utf8")]))
}
