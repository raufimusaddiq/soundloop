import { expect, test } from "bun:test"
import { invalidate, Jobs } from "./jobs.ts"
import type { Score } from "./types.ts"

function deferred<T>() {
  return Promise.withResolvers<T>()
}

const bytes = (...n: number[]) => new Uint8Array(n)

function score(): Score {
  return {
    version: 1, bpm: 128,
    tracks: [
      { id: "kick", name: "Kick", clips: [{ pattern: "kp", at: 0, repeats: 1, transpose: 0 }] },
      { id: "bass", name: "Bass", clips: [{ pattern: "bp", at: 0, repeats: 1, transpose: 0 }] },
    ],
    patterns: [
      { id: "kp", length: 960, notes: [{ id: "k1", at: 0, duration: 100, pitch: 36, velocity: 100 }] },
      { id: "bp", length: 960, notes: [{ id: "b1", at: 0, duration: 100, pitch: 41, velocity: 100 }] },
    ],
    devices: [{ id: "duck", type: "stock.compressor", params: { ratio: 4 }, key: { track: "kick", tap: "postInsert" } }],
    chains: [{ id: "c1", owner: "bass", order: ["duck"] }],
    sends: [{ id: "s1", from: "bass", to: "echo", tap: "postFader", gainDb: -15 }],
    returns: [{ id: "echo", output: "premaster" }],
  }
}

test("content-addressed cache runs each key once; result keeps producing revision", async () => {
  const jobs = new Jobs()
  let runs = 0
  const run = () => { runs++; return bytes(1, 2) }
  const a = await jobs.submit({ key: "k", revision: "r1", frames: 2, run }).done
  const b = await jobs.submit({ key: "k", revision: "r2", frames: 2, run }).done
  expect(runs).toBe(1)
  expect(a?.revision).toBe("r1")
  expect(b?.revision).toBe("r1")
  expect(b?.data).toEqual(bytes(1, 2))
})

test("coalesces identical in-flight work into one job", async () => {
  const jobs = new Jobs()
  const d = deferred<Uint8Array>()
  let runs = 0
  const run = () => { runs++; return d.promise }
  const h1 = jobs.submit({ key: "k", revision: "r1", frames: 1, run })
  const h2 = jobs.submit({ key: "k", revision: "r1", frames: 1, run })
  expect(h1.id).toBe(h2.id)
  d.resolve(bytes(9))
  const [a, b] = await Promise.all([h1.done, h2.done])
  expect(runs).toBe(1)
  expect(a?.data).toEqual(b?.data)
})

test("cancel releases only that caller's interest", async () => {
  const jobs = new Jobs()
  const d = deferred<Uint8Array>()
  const run = () => d.promise
  const h1 = jobs.submit({ key: "k", revision: "r1", frames: 1, run })
  const h2 = jobs.submit({ key: "k", revision: "r1", frames: 1, run })
  h1.cancel()
  expect(await h1.done).toBeUndefined()
  expect(jobs.status(h1.id)).toBe("running")
  d.resolve(bytes(7))
  expect((await h2.done)?.data).toEqual(bytes(7))
  expect(jobs.has("k")).toBe(true)
})

test("cancels a queued job; resume by ID reruns it", async () => {
  const jobs = new Jobs({ maxConcurrent: 1 })
  const d1 = deferred<Uint8Array>()
  const d2 = deferred<Uint8Array>()
  let runs = 0
  const h1 = jobs.submit({ key: "a", revision: "r1", frames: 1, run: () => d1.promise })
  const h2 = jobs.submit({ key: "b", revision: "r1", frames: 1, run: () => { runs++; return d2.promise } })
  expect(jobs.status(h2.id)).toBe("queued")
  h2.cancel()
  expect(jobs.status(h2.id)).toBe("cancelled")
  d1.resolve(bytes(1))
  await h1.done
  const resumed = jobs.resume(h2.id)
  expect(resumed?.id).toBe(h2.id)
  expect(jobs.status(h2.id)).toBe("running")
  d2.resolve(bytes(2))
  expect((await resumed!.done)?.data).toEqual(bytes(2))
  expect(runs).toBe(1)
})

test("maxConcurrent serializes runs", async () => {
  const jobs = new Jobs({ maxConcurrent: 1 })
  const d1 = deferred<Uint8Array>()
  const d2 = deferred<Uint8Array>()
  const started: string[] = []
  const h1 = jobs.submit({ key: "a", revision: "r1", frames: 1, run: () => { started.push("a"); return d1.promise } })
  const h2 = jobs.submit({ key: "b", revision: "r1", frames: 1, run: () => { started.push("b"); return d2.promise } })
  expect(started).toEqual(["a"])
  d1.resolve(bytes(1))
  await h1.done
  expect(started).toEqual(["a", "b"])
  d2.resolve(bytes(2))
  await h2.done
})

test("byte budget evicts least-recently-used derived audio; pinned blocks survive", async () => {
  const jobs = new Jobs({ maxBytes: 4 })
  const job = (n: number) => () => new Uint8Array(n) // n bytes, for the budget
  await jobs.submit({ key: "a", revision: "r", frames: 2, run: job(2) }).done
  await jobs.submit({ key: "b", revision: "r", frames: 2, run: job(2) }).done
  await jobs.submit({ key: "a", revision: "r", frames: 2, run: job(2) }).done // hit touches a
  await jobs.submit({ key: "c", revision: "r", frames: 1, run: job(1), pinned: true }).done
  expect(jobs.has("b")).toBe(false) // LRU victim
  expect(jobs.has("a")).toBe(true)
  expect(jobs.has("c")).toBe(true) // pinned survives
  let rerun = 0
  await jobs.submit({ key: "b", revision: "r", frames: 2, run: () => { rerun++; return new Uint8Array(2) } }).done
  expect(rerun).toBe(1)
})

test("get refreshes recency: a read block outranks an unread one", async () => {
  const jobs = new Jobs({ maxBytes: 4 })
  await jobs.submit({ key: "a", revision: "r", frames: 2, run: () => new Uint8Array(2) }).done
  await jobs.submit({ key: "b", revision: "r", frames: 2, run: () => new Uint8Array(2) }).done
  jobs.get("a") // a read refreshes a's recency
  await jobs.submit({ key: "c", revision: "r", frames: 1, run: () => new Uint8Array(1) }).done
  expect(jobs.has("b")).toBe(false) // b is now the least recently used
  expect(jobs.has("a")).toBe(true)
})

test("done handles hold no waiters: cancel on a cache hit is a no-op", async () => {
  const jobs = new Jobs()
  await jobs.submit({ key: "k", revision: "r", frames: 1, run: () => bytes(3) }).done
  const h = jobs.submit({ key: "k", revision: "r", frames: 1, run: () => bytes(3) })
  h.cancel()
  expect(jobs.has("k")).toBe(true)
  expect(jobs.status(h.id)).toBe("done")
})

test("an evicted block keeps its status but releases bytes", async () => {
  const jobs = new Jobs({ maxBytes: 2 })
  const a = jobs.submit({ key: "a", revision: "r", frames: 1, run: () => new Uint8Array(2) })
  await a.done
  const b = jobs.submit({ key: "b", revision: "r", frames: 1, run: () => new Uint8Array(2) })
  await b.done // over budget: a is the LRU victim
  expect(jobs.has("a")).toBe(false)
  expect(jobs.status(a.id)).toBe("done") // status history outlives the payload
  const h = jobs.submit({ key: "a", revision: "r", frames: 1, run: () => new Uint8Array(2) })
  expect(h.id).not.toBe(a.id) // eviction means a rerun, not a stale hit
  expect((await h.done)?.data).toEqual(new Uint8Array(2))
})

test("status history is bounded: the oldest settled job is forgotten", async () => {
  const jobs = new Jobs({ maxConcurrent: 1, maxHistory: 2 })
  const d0 = deferred<Uint8Array>()
  const a = jobs.submit({ key: "a", revision: "r", frames: 1, run: () => d0.promise })
  const b = jobs.submit({ key: "b", revision: "r", frames: 1, run: () => bytes(1) })
  b.cancel()
  expect(jobs.status(b.id)).toBe("cancelled") // still within the bound
  jobs.submit({ key: "c", revision: "r", frames: 1, run: () => bytes(1) })
  expect(jobs.status(b.id)).toBeUndefined() // forgotten to stay within bound
  expect(jobs.status(a.id)).toBe("running") // live work survives trimming
})

test("resume yields to a later job for the same key instead of rerunning", async () => {
  const jobs = new Jobs({ maxConcurrent: 1 })
  const d0 = deferred<Uint8Array>()
  const z = jobs.submit({ key: "z", revision: "r", frames: 1, run: () => d0.promise })
  const d1 = deferred<Uint8Array>()
  let kRuns = 0
  const h1 = jobs.submit({ key: "k", revision: "r1", frames: 1, run: () => { kRuns++; return d1.promise } })
  h1.cancel() // queued with zero interest -> cancelled without running
  const d2 = deferred<Uint8Array>()
  const h2 = jobs.submit({ key: "k", revision: "r2", frames: 1, run: () => { kRuns++; return d2.promise } })
  d0.resolve(bytes(1))
  await z.done // frees the slot; k's job starts
  d2.resolve(bytes(2))
  await h2.done // cache now holds the r2 block
  const resumed = jobs.resume(h1.id)
  expect(resumed?.id).toBe(h2.id)
  expect((await resumed!.done)?.revision).toBe("r2")
  expect(kRuns).toBe(1) // the cancelled job's work never ran
})

test("resume after failure restarts interest: a stale handle cannot cancel the rerun", async () => {
  const jobs = new Jobs({ maxConcurrent: 1 })
  const dA = deferred<Uint8Array>()
  const a = jobs.submit({ key: "a", revision: "r", frames: 1, run: () => dA.promise })
  let bRuns = 0
  const dB = deferred<Uint8Array>()
  const b = jobs.submit({ key: "b", revision: "r", frames: 1, run: () => { bRuns++; return dB.promise } })
  dA.resolve(bytes(1))
  await a.done // a settles; the freed slot starts b
  dB.reject(new Error("boom"))
  await expect(b.done).rejects.toThrow("boom") // b failed; its waiters are settled
  const dC = deferred<Uint8Array>()
  const c = jobs.submit({ key: "c", revision: "r", frames: 1, run: () => dC.promise })
  const resumed = jobs.resume(b.id)!
  expect(jobs.status(b.id)).toBe("queued") // c holds the only slot
  resumed.cancel() // the rerun's only waiter gives up
  expect(jobs.status(b.id)).toBe("cancelled")
  dC.resolve(bytes(1))
  await c.done
  expect(bRuns).toBe(1) // b never re-ran
})

test("renaming a track leaves the ID-selected instrument unchanged", () => {
  const a = score()
  a.tracks[1].name = "Kick"
  expect(invalidate(score(), a)).toEqual(new Set())
})

test("solo flip invalidates every track and downstream", () => {
  const b = score()
  b.tracks[0].solo = true
  expect(invalidate(score(), b)).toEqual(new Set(["kick", "bass", "echo", "premaster", "master"]))
})

test("pattern edits invalidate the clipping track and downstream mix paths", () => {
  const b = score()
  b.patterns[1].notes[0].duration = 200
  expect(invalidate(score(), b)).toEqual(new Set(["bass", "echo", "premaster", "master"]))
})

test("tempo change invalidates every track and downstream", () => {
  const c = score()
  c.bpm = 130
  expect(invalidate(score(), c)).toEqual(new Set(["kick", "bass", "echo", "premaster", "master"]))
})

test("sidechain key edit, send gain edit and device param edit invalidate dependents", () => {
  const d = score()
  d.patterns[0].notes[0].duration = 200 // kick pattern -> sidechain source
  expect(invalidate(score(), d)).toEqual(new Set(["kick", "bass", "echo", "premaster", "master"]))

  const e = score()
  e.sends![0].gainDb = -9
  expect(invalidate(score(), e)).toEqual(new Set(["echo", "premaster", "master"]))

  const f = score()
  f.devices![0].params = { ratio: 8 }
  expect(invalidate(score(), f)).toEqual(new Set(["bass", "echo", "premaster", "master"]))
})

test("removing a device or its chain invalidates the former owner", () => {
  const b = score()
  b.devices = []
  b.chains = [] // owner of duck is only discoverable via `before`
  expect(invalidate(score(), b)).toEqual(new Set(["bass", "echo", "premaster", "master"]))
})

test("removing a send or a return invalidates the affected path", () => {
  const b = score()
  b.sends = []
  expect(invalidate(score(), b)).toEqual(new Set(["echo", "premaster", "master"]))
  const c = score()
  c.returns = []
  expect(invalidate(score(), c)).toEqual(new Set(["echo", "premaster", "master"]))
})

test("retargeting a send invalidates both old and new destinations", () => {
  const b = score()
  b.returns!.push({ id: "verb", output: "premaster" })
  b.sends![0].to = "verb"
  expect(invalidate(score(), b)).toEqual(new Set(["echo", "verb", "premaster", "master"]))
})

test("moving a chain between owners invalidates both sides", () => {
  const b = score()
  b.chains![0].owner = "kick"
  expect(invalidate(score(), b)).toEqual(new Set(["bass", "kick", "echo", "premaster", "master"]))
})

test("removing an automation invalidates its device's owner", () => {
  const a = score()
  a.automation = [{ id: "a1", device: "duck", parameter: "ratio", unit: "ratio", curve: "linear", points: [] }]
  expect(invalidate(a, score())).toEqual(new Set(["bass", "echo", "premaster", "master"]))
})

test("retargeting automation invalidates both owners", () => {
  const a = score()
  const b = score()
  delete a.devices![0].key // no sidechain edge: the old owner must come from the diff itself
  delete b.devices![0].key
  a.devices!.push({ id: "glue", type: "stock.gain", params: {} })
  a.chains!.push({ id: "c2", owner: "kick", order: ["glue"] })
  a.automation = [{ id: "a1", device: "duck", parameter: "ratio", unit: "ratio", curve: "linear", points: [] }]
  b.devices!.push({ id: "glue", type: "stock.gain", params: {} })
  b.chains!.push({ id: "c2", owner: "kick", order: ["glue"] })
  b.automation = [{ id: "a1", device: "glue", parameter: "ratio", unit: "ratio", curve: "linear", points: [] }]
  expect(invalidate(a, b)).toEqual(new Set(["bass", "kick", "echo", "premaster", "master"]))
})
