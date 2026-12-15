// Structured, recoverable errors shared by the CLI and MCP. The message keeps
// its legacy wording; details add the offending entities, the expected values
// and concrete corrections. Details are bounded and never carry host paths
// (host.ts sanitizes every string before it leaves the process).

export interface ErrorDetails {
  /** The entity at fault, e.g. {kind:"argument", id:"bar", tool:"impact"}. */
  entity?: Record<string, unknown>
  /** Several offending entities, bounded; see total/truncated. */
  entities?: unknown[]
  total?: number
  truncated?: boolean
  expected?: unknown
  actual?: unknown
  suggestions?: string[]
  [key: string]: unknown
}

export const MAX_LISTED = 20

/** Build an Error carrying a stable code and recovery details. */
export function recoverable(code: string, message: string, details: ErrorDetails = {}): Error & { code: string; details: ErrorDetails } {
  return Object.assign(new Error(message), { code, details })
}

/** Closest candidate by edit distance, for "did you mean" suggestions. */
export function closest(name: string, options: readonly string[]): string | undefined {
  if (typeof name !== "string" || name.length > 128) return
  let best: string | undefined, bestD = Infinity
  const a = name.toLowerCase()
  for (const o of options) {
    if (o.length > 128) continue
    const b = o.toLowerCase()
    const dp = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0]!
      dp[0] = i
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j]!
        dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
        prev = tmp
      }
    }
    const d = dp[b.length]!
    if (d < bestD && d <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 2))) { bestD = d; best = o }
  }
  return best
}

export function bounded<T>(items: T[], max = MAX_LISTED): { items: T[]; total: number; truncated: boolean } {
  return { items: items.slice(0, max), total: items.length, truncated: items.length > max }
}

/** Default corrections for well-known codes when the thrower supplied none. */
const RECOVERY: Record<string, (e: { head?: string; message: string }) => ErrorDetails> = {
  STALE_REVISION: e => ({ expected: e.head ? { base: e.head } : "base equal to the current head",
    suggestions: ["Read the head (status or read), reapply the change to it, then retry with that base and a new requestId."] }),
  CONFLICT: () => ({ suggestions: ["Use a new requestId for a different payload; reuse a requestId only to retry the identical request."] }),
  NO_ENTITY: () => ({ suggestions: ["Read the score and remove only existing ids; replace adds missing rows."] }),
  BAD_KIND: () => ({ expected: ["pattern", "track", "device", "chain", "send", "return", "bus", "automation", "asset", "package"],
    suggestions: ["Give every replace/remove row an explicit kind."] }),
  UNKNOWN_SESSION: () => ({ suggestions: ["Run list for session ids, or create a new session."] }),
  UNKNOWN_REVISION: () => ({ suggestions: ["Omit revision for the head, or use a revision returned by edit, script or read."] }),
  BAD_REVISION: () => ({ expected: "64-character lowercase sha256 hex", suggestions: ["Omit revision to use the head."] }),
  UNKNOWN_SNAPSHOT: () => ({ suggestions: ["Name the revision first with snapshot."] }),
  LOCKED: () => ({ suggestions: ["Another writer holds the session; retry after it finishes."] }),
  DISK_FULL: () => ({ suggestions: ["Free disk space or set SOUNDLOOP_HOME to a larger volume, then retry."] }),
  NONDETERMINISTIC_MULTIPASS: () => ({ suggestions: ["Freeze the affected tracks, or retry master with maxIterations: 1."] }),
}

/** JSON-safe public projection used by both the CLI and MCP. */
export function publicError(error: unknown): Record<string, unknown> {
  const e = (error instanceof Error ? error : new Error(String(error))) as Error & Record<string, unknown>
  const code = typeof e.code === "string" ? e.code : "ERROR"
  const head = typeof e.head === "string" ? e.head : undefined
  let details = e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details as ErrorDetails : undefined
  const fallback = RECOVERY[code]?.({ head, message: e.message })
  if (fallback) details = { ...fallback, ...(details ?? {}) }
  const out: Record<string, unknown> = {
    code, message: e.message,
    ...(head !== undefined ? { head } : {}),
    ...(typeof e.device === "string" ? { device: e.device } : {}),
    ...(typeof e.plugin === "string" ? { plugin: e.plugin } : {}),
    ...(typeof e.expected === "string" ? { expected: e.expected } : {}),
    ...(typeof e.actual === "string" ? { actual: e.actual } : {}),
  }
  // Details never overwrite the code, message or head.
  for (const [k, v] of Object.entries(details ?? {}))
    if (!["code", "message", "head"].includes(k) && v !== undefined) out[k] = v
  return out
}
