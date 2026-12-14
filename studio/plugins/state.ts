// studio/plugins/state.ts — content-addressed plugin state blobs (sha256 of
// the decoded native state bytes) for storing as project objects.
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export interface CapturedState {
  hash: string    // sha256 hex of decoded state bytes
  blob: string    // base64 native CLAP state stream
  bytes: number
}

const HASH_RE = /^[0-9a-f]{64}$/

export function stateHash(blobBase64: string): string {
  const raw = Buffer.from(blobBase64, "base64")
  return createHash("sha256").update(raw).digest("hex")
}

/** Capture a device's native state and content hash it. */
export function captureState(device: { saveState(): string }): CapturedState {
  const blob = device.saveState()
  // validate base64 round trip deterministically
  const raw = Buffer.from(blob, "base64")
  if (raw.length === 0) throw new Error("plugin returned empty state")
  const hash = createHash("sha256").update(raw).digest("hex")
  return { hash, blob, bytes: raw.length }
}

/**
 * Restore state from a base64 blob or a CapturedState. When given a
 * CapturedState, its hash is verified before loading.
 */
export function restoreState(
  device: { loadState(state: string): void },
  state: string | CapturedState,
): void {
  if (typeof state === "string") {
    device.loadState(state)
    return
  }
  if (!HASH_RE.test(state.hash)) throw new Error(`invalid state hash: ${state.hash}`)
  if (stateHash(state.blob) !== state.hash) throw new Error(`state hash mismatch: ${state.hash}`)
  device.loadState(state.blob)
}

/** Write state to `<objectsDir>/<hash>` atomically (write-once content store). */
export async function storeStateObject(objectsDir: string, captured: CapturedState): Promise<string> {
  if (!HASH_RE.test(captured.hash)) throw new Error(`invalid state hash: ${captured.hash}`)
  const raw = Buffer.from(captured.blob, "base64")
  if (createHash("sha256").update(raw).digest("hex") !== captured.hash)
    throw new Error(`state hash mismatch: ${captured.hash}`)
  await mkdir(objectsDir, { recursive: true })
  const path = join(objectsDir, captured.hash)
  const tmp = join(objectsDir, `.state-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`)
  try {
    await writeFile(tmp, raw)
    await rename(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true })
    // another writer may have placed the identical content-addressed object
    try {
      const existing = await readFile(path)
      if (createHash("sha256").update(existing).digest("hex") === captured.hash) return captured.hash
    } catch { /* fall through */ }
    throw e
  }
  return captured.hash
}

/** Read a state blob by hash; returns base64 or null when absent. */
export async function readStateObject(objectsDir: string, hash: string): Promise<string | null> {
  if (!HASH_RE.test(hash)) throw new Error(`invalid state hash: ${hash}`)
  try {
    const raw = await readFile(join(objectsDir, hash))
    if (createHash("sha256").update(raw).digest("hex") !== hash)
      throw new Error(`state object corrupted: ${hash}`)
    return raw.toString("base64")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}
