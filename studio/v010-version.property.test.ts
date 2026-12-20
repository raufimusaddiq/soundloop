import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import pkg from "../package.json"

const root = join(import.meta.dir, "..")
const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args], {
  env: { ...process.env, SOUNDLOOP_HOME: join(root, ".soundloop-test-version"), SOUNDLOOP_PLUGIN_PATH: "", SOUNDLOOP_REGISTRY: "" },
})

test("package metadata and CLI version flags stay aligned", () => {
  expect(pkg.version).toBe("0.1.0")
  for (const args of [["--version"], ["-V"], ["version"]]) {
    const result = cli(...args)
    expect(result.exitCode, args.join(" ")).toBe(0)
    expect(result.stdout.toString().trim()).toBe(`soundloop ${pkg.version}`)
  }
  const json = cli("version", "--json")
  expect(json.exitCode).toBe(0)
  expect(JSON.parse(json.stdout.toString())).toEqual({ name: "soundloop", version: pkg.version })
})

test("help documents version and release docs cover the studio-quality bar", () => {
  const help = cli("help")
  expect(help.exitCode).toBe(0)
  const text = help.stdout.toString()
  expect(text).toContain(`prints ${pkg.version}`)
  expect(text).toContain("--version")
  expect(text).toContain("-V")
  expect(text).toContain("version [--json]")
  expect(cli("help", "version").stdout.toString()).toContain("soundloop version [--json]")

  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8")
  expect(changelog).toContain("## [0.1.0]")
  expect(changelog).toContain("Keep a Changelog")

  const skill = readFileSync(join(root, "skills/soundloop/SKILL.md"), "utf8")
  expect(existsSync(join(root, "skills/soundloop/SKILL.md"))).toBe(true)
  for (const pillar of ["Sound design", "Effects", "Mixing", "Mastering", "Spatial & stereo spacing"])
    expect(skill).toContain(pillar)
  expect(skill).toContain("Studio-quality bar")
})
