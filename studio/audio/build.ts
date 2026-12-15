// studio/audio/build.ts — compile the native monitor daemon with the toolchain
// studio/plugins/build.ts already detects (MSVC cl.exe via vswhere/vcvars, gcc,
// clang). Output is cached by a digest of the C source, vendored miniaudio.h,
// platform and compiler kind, so parallel processes and worktrees share one build.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { detectCompiler } from "../plugins/build.ts"

export const AUDIO_SOURCE_DIR = dirname(fileURLToPath(import.meta.url)) // studio/audio
export const DAEMON_BINARY_NAME = process.platform === "win32" ? "monitor-daemon.exe" : "monitor-daemon"

const sources = (): string[] => [join(AUDIO_SOURCE_DIR, "monitor-daemon.c"), join(AUDIO_SOURCE_DIR, "vendor", "miniaudio.h")]

function digest(kind: string): string {
  const h = createHash("sha256").update(`${process.platform}:${process.arch}:${kind}\0`)
  for (const f of sources()) h.update(readFileSync(f))
  return h.digest("hex").slice(0, 32)
}

/** Cached daemon path for the current source/toolchain, or null when not built yet. */
export function builtDaemon(): string | null {
  const tc = detectCompiler()
  if (!tc) return null
  const bin = join(tmpdir(), "soundloop-monitor-cache", digest(tc.kind), DAEMON_BINARY_NAME)
  return existsSync(bin) ? bin : null
}

/** Compile (or reuse) monitor-daemon. Throws with the compiler output on failure. */
export function buildDaemon(opts: { log?: (s: string) => void } = {}): { bin: string; skipped: boolean } {
  const tc = detectCompiler()
  if (!tc) throw new Error("No C compiler (gcc, clang, or MSVC cl.exe) found; cannot build monitor-daemon")
  const dir = join(tmpdir(), "soundloop-monitor-cache", digest(tc.kind))
  const bin = join(dir, DAEMON_BINARY_NAME)
  if (existsSync(bin)) return { bin, skipped: true }
  mkdirSync(dir, { recursive: true })
  const work = mkdtempSync(join(dir, ".work-"))
  const out = join(work, DAEMON_BINARY_NAME)
  const src = join(AUDIO_SOURCE_DIR, "monitor-daemon.c")
  try {
    const args = tc.kind === "msvc"
      ? [tc.bin, "/nologo", "/O2", "/W3", "/utf-8", "/std:c11", "/D_CRT_SECURE_NO_WARNINGS", `/Fo${join(work, "daemon.obj")}`, `/Fe${out}`, src,
        "/link", "ole32.lib", "winmm.lib"]
      : [tc.bin, "-O2", "-Wall", src, "-o", out,
        ...(process.platform === "win32" ? ["-lole32", "-lwinmm", "-lm"]
          : process.platform === "darwin" ? ["-framework", "CoreFoundation", "-framework", "CoreAudio", "-framework", "AudioToolbox", "-lm"]
          : ["-ldl", "-lpthread", "-lm"])]
    const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", env: tc.env ?? process.env })
    const text = `${new TextDecoder().decode(res.stderr)}\n${new TextDecoder().decode(res.stdout)}`.trim()
    if (res.exitCode !== 0) throw new Error(`${tc.kind} failed for monitor-daemon: ${text}`)
    if (text) opts.log?.(text)
    try { renameSync(out, bin) } catch (e) { if (!existsSync(bin)) throw e } // a parallel build won the race
    return { bin, skipped: false }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
