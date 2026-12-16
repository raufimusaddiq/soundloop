import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import { Soundloop } from "./host.ts"
import type { Score } from "./types.ts"

const SCRATCH_ROOT = tmpdir()
mkdirSync(SCRATCH_ROOT, { recursive: true })

interface ParsedNote { at: number; duration: number; pitch: number; velocity: number }
interface ParsedTrack {
  name: string
  notes: ParsedNote[]
  channels: number[]
  endTick: number
}
interface ParsedMidi {
  format: number
  trackCount: number
  ppq: number
  tempoUs: number | null
  timeSig: number[] | null
  tracks: ParsedTrack[]
  trailingBytes: number
}

function parseMidi(bytes: Uint8Array): ParsedMidi {
  const b = Buffer.from(bytes)
  let off = 0
  const tag = () => {
    const s = b.subarray(off, off + 4).toString("ascii")
    off += 4
    return s
  }
  const u32 = () => {
    const v = b.readUInt32BE(off)
    off += 4
    return v
  }
  const u16 = () => {
    const v = b.readUInt16BE(off)
    off += 2
    return v
  }
  if (tag() !== "MThd") throw Error("missing MThd")
  if (u32() !== 6) throw Error("bad MThd length")
  const format = u16()
  const trackCount = u16()
  const ppq = u16()
  let tempoUs: number | null = null
  let timeSig: number[] | null = null
  const tracks: ParsedTrack[] = []
  for (let ti = 0; ti < trackCount; ti++) {
    if (tag() !== "MTrk") throw Error(`missing MTrk ${ti}`)
    const len = u32()
    const end = off + len
    let tick = 0
    let name = ""
    let running = 0
    const open = new Map<string, { at: number; velocity: number }>()
    const notes: ParsedNote[] = []
    const channels = new Set<number>()
    const vlq = (): number => {
      let v = 0
      for (let k = 0; k < 4; k++) {
        const byte = b[off++]!
        v = (v << 7) | (byte & 0x7f)
        if (!(byte & 0x80)) return v
      }
      throw Error("bad vlq")
    }
    while (off < end) {
      tick += vlq()
      let status = b[off]!
      if (status & 0x80) off++
      else status = running
      if ((status & 0xf0) !== 0xf0) running = status
      if (status === 0xff) {
        const type = b[off++]!
        const mlen = vlq()
        const data = b.subarray(off, off + mlen)
        off += mlen
        if (type === 0x03) name = data.toString("utf8")
        else if (type === 0x51) tempoUs = (data[0]! << 16) | (data[1]! << 8) | data[2]!
        else if (type === 0x58) timeSig = [...data]
        else if (type === 0x2f) break
        continue
      }
      if ((status & 0xf0) === 0x90) {
        const pitch = b[off++]!
        const velocity = b[off++]!
        channels.add(status & 0x0f)
        if (velocity > 0) open.set(`${status & 0x0f}:${pitch}`, { at: tick, velocity })
        else {
          const k = `${status & 0x0f}:${pitch}`
          const start = open.get(k)
          if (!start) throw Error(`note off without on ${pitch}`)
          notes.push({ at: start.at, duration: tick - start.at, pitch, velocity: start.velocity })
          open.delete(k)
        }
        continue
      }
      if ((status & 0xf0) === 0x80) {
        const pitch = b[off++]!
        off++ // release velocity
        channels.add(status & 0x0f)
        const k = `${status & 0x0f}:${pitch}`
        const start = open.get(k)
        if (!start) throw Error(`note off without on ${pitch}`)
        notes.push({ at: start.at, duration: tick - start.at, pitch, velocity: start.velocity })
        open.delete(k)
        continue
      }
      throw Error(`unexpected MIDI status 0x${status.toString(16)}`)
    }
    if (open.size) throw Error(`unterminated notes in track ${ti}`)
    off = end
    notes.sort((x, y) => x.at - y.at || x.pitch - y.pitch || x.duration - y.duration)
    tracks.push({ name, notes, channels: [...channels].sort(), endTick: tick })
  }
  return { format, trackCount, ppq, tempoUs, timeSig, tracks, trailingBytes: b.length - off }
}

function expectedNotes(score: Score, track: Score["tracks"][number]): ParsedNote[] {
  const out: ParsedNote[] = []
  for (const clip of track.clips) {
    const pattern = score.patterns.find((p) => p.id === clip.pattern)!
    for (let r = 0; r < clip.repeats; r++) {
      const base = clip.at + r * pattern.length
      for (const n of pattern.notes) {
        out.push({
          at: base + n.at,
          duration: n.duration,
          pitch: n.pitch + clip.transpose,
          velocity: n.velocity,
        })
      }
    }
  }
  out.sort((x, y) => x.at - y.at || x.pitch - y.pitch || x.duration - y.duration)
  return out
}

type Act =
  | { op: "export" }
  | { op: "edit"; bpm: number; pitch: number; requestId: string }
  | { op: "reject-overlap"; requestId: string }

interface Reply {
  op: Act["op"]
  ok: boolean
  error?: string
  headBefore?: string
  headAfter?: string
  revision?: string
  artifactName?: string
  exists?: boolean
  parsed?: ParsedMidi
  score?: Score
}

interface App {
  root: string
  loop: Soundloop
  session: string
}

const model = host<App, Act, Reply, { head: string; bpm: number }>({
  async open() {
    const root = mkdtempSync(join(SCRATCH_ROOT, "tear-midi-"))
    try {
      const loop = new Soundloop(root)
      const created = await loop.call("create", {}) as { session: string; revision: string }
      await loop.call("edit", {
        session: created.session, base: created.revision, requestId: "seed",
        bpm: 120,
        remove: [{ kind: "track", id: "main" }],
        replace: [
          {
            kind: "pattern", id: "p1", length: 1920,
            notes: [
              { id: "n1", at: 0, duration: 480, pitch: 60, velocity: 100 },
              { id: "n2", at: 480, duration: 240, pitch: 64, velocity: 60 },
            ],
          },
          {
            kind: "pattern", id: "p2", length: 960,
            notes: [{ id: "n3", at: 120, duration: 120, pitch: 67, velocity: 127 }],
          },
          {
            kind: "track", id: "lead", name: "Lead Synth",
            clips: [
              { pattern: "p1", at: 0, repeats: 2, transpose: 0 },
              { pattern: "p2", at: 3840, repeats: 1, transpose: 12 },
            ],
          },
          {
            kind: "track", id: "drums", name: "Drums",
            clips: [{ pattern: "p2", at: 0, repeats: 2, transpose: 0 }],
          },
        ],
      })
      return { root, loop, session: created.session }
    } catch (e) {
      rmSync(root, { recursive: true, force: true })
      throw e
    }
  },

  async act(app, action) {
    try {
      const p = app.loop.sessions.attach(app.session)
      const headBefore = p.head()
      if (action.op === "export") {
        const out = await app.loop.call("midi", { session: app.session }) as { id: string; name: string }
        const file = join(p.dir, out.name)
        const exists = existsSync(file)
        const parsed = exists ? parseMidi(readFileSync(file)) : undefined
        return { op: action.op, ok: true, artifactName: out.name, exists, parsed, score: p.read() }
      }
      if (action.op === "edit") {
        const pattern = p.read().patterns.find((x) => x.id === "p2")!
        const updated = {
          kind: "pattern", ...pattern,
          notes: [{ id: "n3", at: 120, duration: 120, pitch: action.pitch, velocity: 127 }],
        }
        const res = await app.loop.call("edit", {
          session: app.session, base: headBefore, requestId: action.requestId,
          bpm: action.bpm, replace: [updated],
        }) as { revision: string }
        return { op: action.op, ok: true, headBefore, revision: res.revision, headAfter: p.head() }
      }
      // reject-overlap
      try {
        await app.loop.call("edit", {
          session: app.session, base: headBefore, requestId: action.requestId,
          replace: [{
            kind: "pattern", id: "p1", length: 1920,
            notes: [
              { id: "n1", at: 0, duration: 960, pitch: 60, velocity: 100 },
              { id: "n2", at: 480, duration: 480, pitch: 60, velocity: 90 },
            ],
          }],
        })
        return { op: action.op, ok: true, headBefore, headAfter: p.head(), error: "overlap accepted" }
      } catch (e) {
        return {
          op: action.op, ok: false, error: String((e as Error).message ?? e),
          headBefore, headAfter: p.head(),
        }
      }
    } catch (e) {
      return { op: action.op, ok: false, error: String((e as Error).message ?? e) }
    }
  },

  observe(app) {
    const p = app.loop.sessions.attach(app.session)
    return { head: p.head(), bpm: p.read().bpm }
  },

  close(app) {
    rmSync(app.root, { recursive: true, force: true })
  },
})

export default test<Act, { edits: number }, { model: typeof model }>({
  id: "midi-export-roundtrip",
  description: "Type-1 MIDI export preserves tempo, names, expanded repeats/transposes, timing and velocities",
  maxSteps: 4,
  hosts: { model },
  state: () => ({ edits: 0 }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.model
    const nextBpm = snap.bpm === 120 ? 140 : 120
    const nextPitch = (w.step % 2 === 0) ? 67 : 69
    return [
      choice<Act>({ op: "export" }, 4),
      choice<Act>({ op: "edit", bpm: nextBpm, pitch: nextPitch, requestId: `midi-e${w.step}-${w.state.edits}` }, 2),
      choice<Act>({ op: "reject-overlap", requestId: `overlap-${w.step}` }, 2),
    ]
  },
  act(w, action) {
    if (action.op === "edit") w.state.edits += 1
    w.hosts.model.send(action)
  },
  reply(w, sent, raw) {
    const a = sent.action
    const r = raw as Reply
    if (a.op === "edit") {
      assert(r.ok, "edit-ok", `edit failed: ${r.error}`)
      assert(r.revision === r.headAfter && r.headAfter !== r.headBefore, "edit-advances-head",
        `revision=${r.revision} before=${r.headBefore} after=${r.headAfter}`)
      return
    }
    if (a.op === "reject-overlap") {
      assert(!r.ok, "overlap-rejected-at-commit", "overlapping same-pitch notes were committed")
      assert(/Overlapping pitch/i.test(r.error ?? ""), "overlap-error-names-cause",
        `error=${r.error}`)
      assert(r.headAfter === r.headBefore, "overlap-keeps-head", "rejected overlap moved head")
      return
    }
    // export
    assert(r.ok, "export-ok", `midi export failed: ${r.error}`)
    assert(r.exists === true && (r.artifactName ?? "").endsWith(".mid"), "midi-artifact-written",
      `artifact=${r.artifactName} exists=${r.exists}`)
    const m = r.parsed!
    const score = r.score!
    assert(m.trailingBytes === 0, "midi-no-trailing-bytes", `${m.trailingBytes} trailing bytes`)
    assert(m.format === 1, "midi-type1", `format=${m.format}`)
    assert(m.ppq === 960, "midi-ppq-960", `ppq=${m.ppq}`)
    assert(m.trackCount === score.tracks.length + 1, "midi-track-count",
      `trackCount=${m.trackCount} tracks=${score.tracks.length}`)
    assert(m.tempoUs === Math.round(60_000_000 / score.bpm), "midi-tempo-matches-bpm",
      `tempoUs=${m.tempoUs} bpm=${score.bpm}`)
    assert(JSON.stringify(m.timeSig) === JSON.stringify([4, 2, 24, 8]), "midi-timesig-4-4",
      `timeSig=${JSON.stringify(m.timeSig)}`)
    assert(m.tracks.length === score.tracks.length + 1, "midi-named-track-count",
      `parsed tracks=${m.tracks.length} score tracks=${score.tracks.length}`)
    assert(m.tracks[0]!.notes.length === 0 && m.tracks[0]!.name === "", "midi-conductor-track-first",
      `conductor track=${JSON.stringify(m.tracks[0])}`)
    for (let i = 0; i < score.tracks.length; i++) {
      const track = score.tracks[i]!
      const parsed = m.tracks[i + 1]!
      const expected = expectedNotes(score, track)
      assert(parsed.name === track.name, `midi-track-name-${i}`,
        `name=${JSON.stringify(parsed.name)} expected=${JSON.stringify(track.name)}`)
      assert(parsed.notes.length === expected.length, `midi-note-count-${i}`,
        `notes=${parsed.notes.length} expected=${expected.length}`)
      if (JSON.stringify(parsed.notes) !== JSON.stringify(expected)) {
        assert(false, `midi-note-data-${i}`,
          `parsed=${JSON.stringify(parsed.notes)} expected=${JSON.stringify(expected)}`)
      }
      assert(parsed.channels.length === 1 && parsed.channels[0]! >= 0 && parsed.channels[0]! <= 15,
        `midi-channel-range-${i}`, `channels=${JSON.stringify(parsed.channels)}`)
    }
    const snap = w.snapshots.model
    assert(snap.head.length === 64, "observed-head-digest", `head=${snap.head}`)
  },
})
