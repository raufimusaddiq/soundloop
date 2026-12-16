// §6 render scheduler: content-addressed block cache, in-flight coalescing,
// per-caller cancellation, bounded payload-free status history with resume-by-ID,
// mix-graph invalidation and an LRU byte budget. Single writer; no persistence.
import { keyNodeId, type Score } from "./types.ts"

export interface Artifact { key: string; revision: string; frames: number; data: Uint8Array }
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled"

export interface JobsOptions { maxConcurrent?: number; maxBytes?: number; maxHistory?: number }

export interface Handle { id: string; done: Promise<Artifact | undefined>; cancel(): void }

const DEFAULT_HISTORY = 256 // remembered terminal/evicted job IDs before the oldest is forgotten

interface Slot { resolve: (a: Artifact | undefined) => void; reject: (e: unknown) => void; released: boolean }

interface Entry {
  id: string; key: string; revision: string; frames: number; pinned: boolean
  run?: () => Promise<Uint8Array> | Uint8Array // dropped at settlement and on demote
  status: JobStatus; interest: number; data?: Uint8Array; slots: Slot[]
}

export class Jobs {
  private readonly cache = new Map<string, Entry>() // done blocks, content-addressed
  private readonly live = new Map<string, Entry>() // queued/running, by key
  private readonly byId = new Map<string, Entry>()
  private readonly queue: Entry[] = []
  private readonly touched = new Map<string, number>()
  private clock = 0
  private totalBytes = 0
  private running = 0
  private seq = 0

  constructor(private readonly opts: JobsOptions = {}) {}

  submit(o: { key: string; revision: string; frames: number; pinned?: boolean; run: () => Promise<Uint8Array> | Uint8Array }): Handle {
    const cached = this.cache.get(o.key)
    if (cached) return this.handle(cached)
    const inflight = this.live.get(o.key)
    if (inflight) return this.handle(inflight)
    const e: Entry = {
      id: `job-${++this.seq}`, key: o.key, revision: o.revision, frames: o.frames,
      pinned: o.pinned ?? false, run: o.run, status: "queued", interest: 0, slots: [],
    }
    const h = this.handle(e)
    this.live.set(o.key, e)
    this.byId.set(e.id, e)
    this.queue.push(e)
    this.pump()
    this.trimHistory()
    return h
  }

  status(id: string): JobStatus | undefined { return this.byId.get(id)?.status }

  resume(id: string): Handle | undefined {
    const e = this.byId.get(id)
    if (!e || (e.status !== "cancelled" && e.status !== "failed")) return
    // A later job already covers this key: reuse it instead of running stale work twice.
    const other = this.live.get(e.key) ?? this.cache.get(e.key)
    if (other && other !== e) return this.handle(other)
    e.status = "queued"
    this.live.set(e.key, e)
    this.queue.push(e)
    const h = this.handle(e)
    this.pump()
    return h
  }

  has(key: string): boolean { return this.cache.has(key) }

  get(key: string): Artifact | undefined {
    const e = this.cache.get(key)
    if (!e) return undefined
    this.touch(e) // reads count as recency for the byte budget
    return this.artifact(e)
  }

  private handle(e: Entry): Handle {
    this.touch(e)
    if (e.status === "done") // cache hits keep no waiter: the result is already resolved
      return { id: e.id, done: Promise.resolve(this.artifact(e)), cancel: () => {} }
    e.interest++
    let resolve!: (a: Artifact | undefined) => void
    let reject!: (e: unknown) => void
    const done = new Promise<Artifact | undefined>((res, rej) => { resolve = res; reject = rej })
    const slot: Slot = { resolve, reject, released: false }
    e.slots.push(slot)
    return { id: e.id, done, cancel: () => this.release(e, slot) }
  }

  private release(e: Entry, slot: Slot) {
    if (slot.released) return
    slot.released = true
    const i = e.slots.indexOf(slot)
    if (i >= 0) e.slots.splice(i, 1)
    slot.resolve(undefined) // release this caller's interest; job may continue for others
    if (--e.interest <= 0 && e.status === "queued") {
      e.status = "cancelled"
      const qi = this.queue.indexOf(e)
      if (qi >= 0) this.queue.splice(qi, 1)
      this.live.delete(e.key)
      this.trimHistory()
    }
  }

  private pump() {
    const max = this.opts.maxConcurrent ?? Infinity
    while (this.running < max && this.queue.length) {
      const e = this.queue.shift()!
      if (e.status !== "queued") continue
      e.status = "running"
      this.running++
      try {
        const out = e.run!() // queued entries always carry run; settlement drops it
        if (out instanceof Promise) out.then(d => this.finish(e, d), err => this.finish(e, undefined, err))
        else this.finish(e, out)
      } catch (err) {
        this.finish(e, undefined, err)
      }
    }
  }

  private finish(e: Entry, data?: Uint8Array, err?: unknown) {
    this.running--
    const ok = data !== undefined
    if (ok) { e.status = "done"; e.data = data }
    else { e.status = "failed"; this.live.delete(e.key) }
    for (const s of e.slots) { s.released = true; ok ? s.resolve(this.artifact(e)) : s.reject(err) }
    e.slots.length = 0 // waiters settle here; a late cancel() is a no-op
    e.interest = 0 // settled waiters hold no interest: a resume starts the count fresh
    if (ok) { e.run = undefined; this.publish(e) } // done blocks never rerun; publish may evict (even this block)
    this.trimHistory()
    this.pump()
  }

  private publish(e: Entry) {
    this.live.delete(e.key)
    const prev = this.cache.get(e.key)
    if (prev && prev !== e) { // same key republished: account and release the old block
      this.totalBytes -= prev.data!.byteLength
      this.demote(prev)
    }
    this.cache.set(e.key, e)
    this.totalBytes += e.data!.byteLength
    this.touch(e)
    const max = this.opts.maxBytes ?? Infinity
    while (this.totalBytes > max) {
      let victim: Entry | undefined
      for (const c of this.cache.values()) {
        if (c.pinned) continue
        if (!victim || this.touched.get(c.key)! <= this.touched.get(victim.key)!) victim = c
      }
      if (!victim) break
      this.cache.delete(victim.key)
      this.totalBytes -= victim.data!.byteLength
      this.demote(victim) // status history keeps the ID; bytes and callbacks go
    }
  }

  /** Drop payload from an entry that left the cache: status stays queryable. */
  private demote(e: Entry) {
    e.data = undefined
    e.run = undefined // the closure can retain rendered sources; only status history survives
    e.slots.length = 0
    this.touched.delete(e.key)
  }

  /** Bound the status history: forget the oldest settled, non-cached jobs. */
  private trimHistory() {
    const cap = this.opts.maxHistory ?? DEFAULT_HISTORY
    for (const e of this.byId.values()) {
      if (this.byId.size <= cap) break
      if (e.status === "queued" || e.status === "running") continue
      if (this.cache.get(e.key) === e) continue // cached payload still serves get/submit
      this.byId.delete(e.id)
      this.touched.delete(e.key)
    }
  }

  private touch(e: Entry) { this.touched.set(e.key, ++this.clock) }

  private artifact(e: Entry): Artifact {
    return { key: e.key, revision: e.revision, frames: e.frames, data: e.data! }
  }
}

// ---- §6.3 incremental invalidation over the mix graph ----

type Edge = Map<string, Set<string>>

function find<T extends { id: string }>(list: T[] | undefined, id: string): T | undefined {
  return list?.find(x => x.id === id)
}

/** RFC-8785-ish canonical JSON: sorted keys, undefined dropped. */
function canon(x: unknown): string {
  if (Array.isArray(x)) return "[" + x.map(canon).join(",") + "]"
  if (x !== null && typeof x === "object")
    return "{" + Object.keys(x).sort()
      .filter(k => (x as Record<string, unknown>)[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canon((x as Record<string, unknown>)[k])}`)
      .join(",") + "}"
  return JSON.stringify(x) ?? "null"
}

function chainOwners(score: Score): Map<string, string> {
  const m = new Map<string, string>()
  for (const c of score.chains ?? []) for (const d of c.order) m.set(d, c.owner)
  return m
}

/** Node -> dependents: track->bus, device->owner, sidechain key->owner,
 *  send->target, return->output, premaster->master. */
function dependents(score: Score): Edge {
  const edges: Edge = new Map()
  const add = (from: string, to: string) => {
    let s = edges.get(from)
    if (!s) edges.set(from, (s = new Set()))
    s.add(to)
  }
  const nodes = new Set<string>(["premaster", "master"])
  for (const t of score.tracks) nodes.add(t.id)
  for (const b of score.buses ?? []) nodes.add(b.id)
  for (const r of score.returns ?? []) nodes.add(r.id)
  for (const t of score.tracks) add(t.id, t.output && nodes.has(t.output) ? t.output : "premaster")
  const owners = chainOwners(score)
  for (const d of score.devices ?? []) {
    const owner = owners.get(d.id)
    if (owner) {
      add(d.id, owner)
      if (d.key) add(keyNodeId(d.key), owner)
    }
  }
  for (const s of score.sends ?? []) add(s.from, s.to)
  for (const b of score.buses ?? []) add(b.id, b.output)
  for (const r of score.returns ?? []) add(r.id, r.output && nodes.has(r.output) ? r.output : "premaster")
  add("premaster", "master")
  return edges
}

/** Node IDs whose cached audio must be recomputed between two scores. */
export function invalidate(before: Score, after: Score): Set<string> {
  const dirty = new Set<string>()
  const oldTracks = new Map(before.tracks.map(t => [t.id, t]))
  const newTracks = new Map(after.tracks.map(t => [t.id, t]))
  const trackIds = new Set<string>([...oldTracks.keys(), ...newTracks.keys()])
  const same = (a: unknown, b: unknown) => canon(a) === canon(b)

  // Keys that enter every block: notation version, tempo, assets, engine/plugin lock.
  if (before.version !== after.version || before.bpm !== after.bpm
    || !same(before.tempoMap, after.tempoMap) || !same(before.meterMap, after.meterMap)
    || !same(before.assets, after.assets) || !same(before.packages, after.packages))
    for (const id of trackIds) dirty.add(id)

  const patIds = new Set<string>()
  for (const p of [...before.patterns, ...after.patterns]) patIds.add(p.id)
  for (const id of patIds) {
    if (same(find(before.patterns, id), find(after.patterns, id))) continue
    for (const [tid, t] of [...oldTracks, ...newTracks])
      if (t.clips.some(c => c.pattern === id)) dirty.add(tid)
  }

  for (const id of trackIds) {
    const o = oldTracks.get(id), n = newTracks.get(id)
    if (!o || !n || !same({ ...o, name: "" }, { ...n, name: "" })) dirty.add(id)
  }

  // Solo re-routes the whole mix: anySolo silences every non-solo track, so a
  // flip on one track changes every branch, not just that track.
  let soloFlip = false
  for (const id of trackIds)
    if ((oldTracks.get(id)?.solo ?? false) !== (newTracks.get(id)?.solo ?? false)) soloFlip = true
  if (soloFlip) for (const id of trackIds) dirty.add(id)

  // Owners from BOTH scores: a removed device/automation must still find its old owner.
  const owners = new Map([...chainOwners(before), ...chainOwners(after)])
  /** Mark changed and removed members; the callback receives the old and the new shape. */
  const diff = <T extends { id: string }>(a: T[] | undefined, b: T[] | undefined, mark: (o: T | undefined, n: T | undefined) => void) => {
    for (const x of b ?? []) { const o = a && find(a, x.id); if (!same(o, x)) mark(o, x) }
    for (const x of a ?? []) if (!find(b, x.id)) mark(x, undefined)
  }
  diff(before.devices, after.devices, (o, n) => {
    const own = owners.get((n ?? o)!.id) // device identity is its id: the owner is the same on both sides
    if (own) dirty.add(own)
  })
  // Chains: mark old AND new owner so reassignment and removal propagate to both sides.
  const chainIds = new Set<string>()
  for (const c of before.chains ?? []) chainIds.add(c.id)
  for (const c of after.chains ?? []) chainIds.add(c.id)
  for (const id of chainIds) {
    const oc = find(before.chains, id), nc = find(after.chains, id)
    if (same(oc, nc)) continue
    if (oc) dirty.add(oc.owner)
    if (nc) dirty.add(nc.owner)
  }
  diff(before.automation, after.automation, (o, n) => {
    for (const [score, target] of [[before, o?.target], [after, n?.target]] as const) {
      if (!target) continue
      const id = target.kind === "send" ? score.sends?.find(s => s.id === target.id)?.to : target.id
      if (id) dirty.add(id)
    }
    // A retargeted lane moves owners: dirty the old AND the new device's owner.
    for (const dev of [o?.device, n?.device]) {
      const own = dev === undefined ? undefined : owners.get(dev)
      if (own) dirty.add(own)
    }
  })
  diff(before.sends, after.sends, (o, n) => {
    // A retargeted send changes two destinations: dirty the old AND the new one.
    if (o) dirty.add(o.to)
    if (n) dirty.add(n.to)
  })
  diff(before.returns, after.returns, (o, n) => dirty.add((n ?? o)!.id))
  diff(before.buses, after.buses, (o, n) => dirty.add((n ?? o)!.id))

  // Closure over edges of BOTH scores so removals propagate through old edges.
  const gBefore = dependents(before)
  const gAfter = dependents(after)
  const out = new Set(dirty)
  let grew = true
  while (grew) {
    grew = false
    for (const n of out)
      for (const g of [gBefore, gAfter])
        for (const dep of g.get(n) ?? [])
          if (!out.has(dep)) { out.add(dep); grew = true }
  }
  return out
}
