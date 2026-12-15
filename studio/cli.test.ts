import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cwd = join(import.meta.dir, "..")
async function cli(args: string[], root: string) {
  const proc = Bun.spawn(["bun", "studio/cli.ts", ...args], {
    cwd, env: { ...process.env, SOUNDLOOP_HOME: root }, stdout: "pipe", stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ])
  return { out, err, code }
}

test("new without a path or with a missing file errors with usage and creates no session", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-cli-"))
  try {
    const none = await cli(["new"], root)
    expect(none.code).not.toBe(0)
    expect(none.err).toContain("Usage: soundloop new")
    const missing = await cli(["new", "{}"], root)
    expect(missing.code).not.toBe(0)
    expect(missing.err).toContain("Usage: soundloop new")
    const stdin = await cli(["new", "-"], root)
    expect(stdin.code).not.toBe(0)
    expect(stdin.err).toContain("Usage: soundloop new")
    expect(JSON.parse((await cli(["list"], root)).out)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("describe includes music helper signatures and the schema/verify inputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-cli-"))
  try {
    const d = JSON.parse((await cli(["describe"], root)).out)
    expect(d.music.map((x: { name: string }) => x.name)).toEqual(["chord", "note", "scale", "bar", "swing", "humanize"])
    expect(d.tools.schema).toBeDefined()
    expect(Object.keys(d.tools.verify.inputSchema.properties.limits.properties)).toContain("maxTailMs")
    for (const op of ["dsl", "patches", "patch", "generate", "plugins.scan", "plugins.list", "plugins.describe",
      "plugins.state", "freeze", "thaw", "preset.save", "preset.list", "preset.apply"])
      expect(d.tools[op]).toBeDefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("scan-plugins is local-only, canonicalizes directories and sanitizes path errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "soundloop-cli-scan-"))
  try {
    const d = JSON.parse((await cli(["describe"], root)).out)
    expect(d.local).toContain("scan-plugins <dir...>")
    const missing = await cli(["scan-plugins", "/definitely/not/a/plugin/dir"], root)
    expect(missing.code).not.toBe(0)
    expect(missing.err).toContain("plugin root not found: dir")
    expect(missing.err).not.toContain("/definitely")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
