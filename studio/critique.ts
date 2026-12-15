// Craft checklist computed purely from score JSON (PLAN §2e). No audio, no
// imports from mixer.ts: device schema defaults are injected by the caller.
import type { Note, Pattern, Score } from "./types.ts"
import { describeDsl } from "./dsp/compiler.ts"
import { getPatch, listPatches } from "./dsp/patches.ts"

export type DefaultsLookup = (deviceType: string) => Record<string, unknown> | undefined
export interface CritiqueOptions {
  /** Identical 4-bar blocks repeated more than this are flagged (default 4). */
  maxRepeats?: number
  /**
   * Override the track ids considered audible. Default: computed from the
   * score (not muted/soloed-out, has clips with notes, reaches master).
   */
  audibleTracks?: Set<string>
  /**
   * Override the device ids considered audible. Default: devices in chains
   * owned by an audible track/bus/return/premaster/master node.
   */
  audibleDevices?: Set<string>
  /** Optional plugin param defaults by plugin id (e.g. from plugins.describe). */
  pluginDefaults?: (pluginId: string) => Record<string, unknown> | undefined
}

// Param names that change synthesis/processing character rather than just
// level or timing: a change to any of these counts as authoring a sound even
// when fewer than three params changed.
const CHARACTER_PARAMS = new Set([
  "waveform", "filterMode", "lfoDest", "lfoShape", "algorithm", "mode",
  "osc2Wave", "osc2Level", "osc2DetuneCents", "unisonVoices", "unisonDetuneCents",
  "unisonSpread", "subLevel", "noiseLevel", "noise", "filterEnvAmount",
  "lfoAmount", "pitchEnvAmount", "pitchDrop", "morph", "drive", "driveDb",
  "bits", "downsample", "reverse", "stereo",
])
const MEANINGFUL_PARAM_CHANGES = 3
export type CritiqueStatus = "pass" | "warn" | "fail" | "unknown"
export interface CritiqueCheck {
  id: string
  status: CritiqueStatus
  evidence: string
  /** Actionable advice phrased in musical terms. */
  suggestion: string
}

const PPQ = 960
const BAR = 4 * PPQ

interface Ev {
  track: string
  pattern: string
  at: number
  pitch: number
  velocity: number
  duration: number
}

const mod12 = (p: number): number => ((p % 12) + 12) % 12

function expandEvents(score: Score, audibleTracks: Set<string>, cap = 200000): Ev[] {
  const patterns = new Map<string, Pattern>()
  for (const p of score.patterns ?? []) patterns.set(p.id, p)
  const evs: Ev[] = []
  for (const t of score.tracks ?? []) {
    if (!audibleTracks.has(t.id)) continue
    for (const clip of t.clips ?? []) {
      const pat = patterns.get(clip.pattern)
      if (!pat) continue
      const repeats = Math.max(0, Math.floor(clip.repeats ?? 0))
      const transpose = clip.transpose ?? 0
      for (let r = 0; r < repeats && evs.length < cap; r++) {
        const base = clip.at + r * pat.length
        for (const n of pat.notes ?? []) {
          evs.push({
            track: t.id, pattern: pat.id,
            at: base + n.at, pitch: n.pitch + transpose,
            velocity: n.velocity, duration: n.duration,
          })
          if (evs.length >= cap) break
        }
      }
    }
  }
  return evs
}

interface Audibility {
  tracks: Set<string>
  devices: Set<string>
  deviceReason: Map<string, string>
}

/** Score-only reachability: live sources (unmuted/solo-visible tracks with
 *  note clips) propagated through track/bus/return outputs and sends, keeping
 *  only nodes with a forward path to master. */
function analyseAudibility(score: Score): Audibility {
  const tracks = new Map(score.tracks.map((t) => [t.id, t]))
  const patterns = new Map((score.patterns ?? []).map((p) => [p.id, p]))
  const nodeIds = new Set<string>(["premaster", "master", ...tracks.keys()])
  for (const b of score.buses ?? []) nodeIds.add(b.id)
  for (const r of score.returns ?? []) nodeIds.add(r.id)

  const outEdges = new Map<string, string[]>()
  const inEdges = new Map<string, string[]>()
  const addEdge = (from: string, to: string): void => {
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return
    const outs = outEdges.get(from)
    if (outs) { if (!outs.includes(to)) outs.push(to) } else outEdges.set(from, [to])
    const ins = inEdges.get(to)
    if (ins) { if (!ins.includes(from)) ins.push(from) } else inEdges.set(to, [from])
  }
  for (const t of score.tracks) addEdge(t.id, t.output ?? "premaster")
  for (const b of score.buses ?? []) addEdge(b.id, b.output)
  for (const r of score.returns ?? []) addEdge(r.id, r.output)
  addEdge("premaster", "master")
  for (const s of score.sends ?? []) addEdge(s.from, s.to)

  const hasNotes = (trackId: string): boolean => {
    const t = tracks.get(trackId)
    if (!t) return false
    return (t.clips ?? []).some((c) =>
      (c.repeats ?? 0) > 0 && (patterns.get(c.pattern)?.notes?.length ?? 0) > 0)
  }
  const anySolo = score.tracks.some((t) => t.solo)
  const trackSilentReason = (trackId: string): string | undefined => {
    const t = tracks.get(trackId)
    if (!t) return "missing"
    if (t.mute) return "track muted"
    if (anySolo && !t.solo) return "track soloed out"
    if (!hasNotes(trackId)) return "track has no notes"
    return undefined
  }

  const live = new Set<string>()
  const queue: string[] = []
  for (const t of score.tracks) {
    if (trackSilentReason(t.id)) continue
    live.add(t.id)
    queue.push(t.id)
  }
  for (let i = 0; i < queue.length; i++) {
    for (const to of outEdges.get(queue[i]!) ?? []) {
      if (live.has(to)) continue
      // A track target is only live if its own strip is not muted/soloed-out.
      if (tracks.has(to) && (tracks.get(to)!.mute || (anySolo && !tracks.get(to)!.solo))) continue
      live.add(to)
      queue.push(to)
    }
  }
  const reachesMaster = new Set<string>(["master"])
  const rq: string[] = ["master"]
  for (let i = 0; i < rq.length; i++) {
    for (const from of inEdges.get(rq[i]!) ?? []) {
      if (reachesMaster.has(from)) continue
      reachesMaster.add(from)
      rq.push(from)
    }
  }
  const audibleTracks = new Set<string>()
  for (const id of tracks.keys()) if (live.has(id) && reachesMaster.has(id)) audibleTracks.add(id)

  const ownerOf = new Map<string, string>()
  for (const c of score.chains ?? [])
    for (const id of c.order ?? []) if (!ownerOf.has(id)) ownerOf.set(id, c.owner)

  const devices = new Set<string>()
  const deviceReason = new Map<string, string>()
  for (const d of score.devices ?? []) {
    const owner = ownerOf.get(d.id)
    if (owner === undefined) { deviceReason.set(d.id, "not in any chain"); continue }
    if (!nodeIds.has(owner)) { deviceReason.set(d.id, `chain owner ${owner} does not exist`); continue }
    if (!live.has(owner)) {
      const why = tracks.has(owner) ? trackSilentReason(owner) : undefined
      deviceReason.set(d.id, why ?? `owner ${owner} receives no audible signal`)
      continue
    }
    if (!reachesMaster.has(owner)) { deviceReason.set(d.id, `owner ${owner} is not routed to master`); continue }
    devices.add(d.id)
    deviceReason.set(d.id, `audible via ${owner}`)
  }
  return { tracks: audibleTracks, devices, deviceReason }
}

interface ParamDiff {
  changed: string[]
  character: string[]
}

function diffParams(params: Record<string, unknown> | undefined, defaults: Record<string, unknown>): ParamDiff {
  const changed: string[] = []
  const character: string[] = []
  for (const [k, v] of Object.entries(params ?? {})) {
    if (Object.hasOwn(defaults, k) && defaults[k] === v) continue
    changed.push(k)
    if (CHARACTER_PARAMS.has(k)) character.push(k)
  }
  changed.sort()
  character.sort()
  return { changed, character }
}

let patchSourceCache: Map<string, string> | undefined
function libraryPatchSource(source: string): { name: string; source: string } | undefined {
  if (patchSourceCache === undefined) {
    patchSourceCache = new Map()
    for (const p of listPatches()) patchSourceCache.set(getPatch(p.name).source, p.name)
  }
  const name = patchSourceCache.get(source)
  return name ? { name, source } : undefined
}

function formatDiff(diff: ParamDiff, params: Record<string, unknown> | undefined): string {
  const parts = diff.changed.map((k) => `${k}=${JSON.stringify(params?.[k])}`)
  if (parts.length === 0) return "no param changes"
  return `${diff.changed.length} changed: ${parts.join(", ")}${diff.character.length ? ` (character: ${diff.character.join(", ")})` : ""}`
}

function isMeaningful(diff: ParamDiff): boolean {
  return diff.changed.length >= MEANINGFUL_PARAM_CHANGES || diff.character.length > 0
}

function isRootPositionBlockTriad(notes: Note[]): boolean {
  const pcs = [...new Set(notes.map((n) => mod12(n.pitch)))]
  if (pcs.length !== 3) return false
  const pitches = notes.map((n) => n.pitch)
  const lo = Math.min(...pitches), hi = Math.max(...pitches)
  if (hi - lo > 12) return false // spread voicing is already more interesting
  for (const root of pcs) {
    const rel = new Set(pcs.map((pc) => mod12(pc - root)))
    const major = rel.has(0) && rel.has(4) && rel.has(7) && rel.size === 3
    const minor = rel.has(0) && rel.has(3) && rel.has(7) && rel.size === 3
    if (major || minor) {
      // root position only when the chord root is the lowest sounding pitch class
      return mod12(lo) === root
    }
  }
  return false
}

function evaluateTransitions(score: Score, evs: Ev[]): { status: CritiqueStatus; evidence: string } {
  if (!evs.length) return { status: "fail", evidence: "no note events to transition between" }
  const totalBars = Math.max(...evs.map((e) => Math.floor((e.at + Math.max(1, e.duration) - 1) / BAR) + 1))
  const trackSet = new Map<number, Set<string>>()
  for (const e of evs) {
    const b0 = Math.floor(e.at / BAR) + 1
    const b1 = Math.floor((e.at + Math.max(1, e.duration) - 1) / BAR) + 1
    for (let b = b0; b <= b1; b++) {
      let s = trackSet.get(b)
      if (!s) { s = new Set(); trackSet.set(b, s) }
      s.add(e.track)
    }
  }
  interface Run { start: number; end: number; key: string }
  const runs: Run[] = []
  for (let b = 1; b <= totalBars; b++) {
    const key = [...(trackSet.get(b) ?? [])].sort().join(",")
    const last = runs[runs.length - 1]
    if (last && last.key === key) last.end = b
    else runs.push({ start: b, end: b, key })
  }
  const barCount = new Map<number, number>()
  for (const e of evs) {
    const b = Math.floor(e.at / BAR) + 1
    barCount.set(b, (barCount.get(b) ?? 0) + 1)
  }
  const patByTrackBar = new Map<string, Set<string>>()
  for (const e of evs) {
    const b = Math.floor(e.at / BAR) + 1
    const key = `${e.track}:${b}`
    let set = patByTrackBar.get(key)
    if (!set) { set = new Set(); patByTrackBar.set(key, set) }
    set.add(e.pattern)
  }
  let checked = 0, filled = 0
  const fillBars: number[] = []
  for (const run of runs) {
    if (run.end - run.start + 1 < 2) continue
    checked++
    const lastBar = run.end
    let avg = 0
    for (let b = run.start; b < lastBar; b++) avg += barCount.get(b) ?? 0
    avg /= Math.max(1, lastBar - run.start)
    const lastCount = barCount.get(lastBar) ?? 0
    const prevBar = lastBar - 1
    const changedPattern = (() => {
      const tracks = (trackSet.get(lastBar) ?? new Set<string>())
      for (const tr of tracks) {
        const lastPats = patByTrackBar.get(`${tr}:${lastBar}`)
        if (!lastPats || lastPats.size !== 1) continue
        const lastPat = [...lastPats][0]
        const prevPats = new Set<string>()
        for (let b = run.start; b < lastBar; b++) {
          const ps = patByTrackBar.get(`${tr}:${b}`)
          if (ps) for (const p of ps) prevPats.add(p)
        }
        // a rhythmic pattern switch counts when the track held one pattern
        // before and introduces a new one in the final bar (not chord cycling)
        if (prevPats.size === 1 && !prevPats.has(lastPat)) return true
      }
      return false
    })()
    if ((lastCount >= 1.25 * Math.max(1, avg) && lastCount > avg) || changedPattern) {
      filled++
      fillBars.push(lastBar)
    }
  }
  if (checked === 0) return { status: "warn", evidence: "no multi-bar sections to judge transitions" }
  if (filled === 0) {
    return {
      status: "fail",
      evidence: `no fills or pattern changes in the last bar of ${checked} section(s) (bars ${runs.map((r) => r.end).join(", ")})`,
    }
  }
  return {
    status: filled === checked ? "pass" : "warn",
    evidence: `${filled}/${checked} section ends have a fill or change (bars ${fillBars.join(", ")})`,
  }
}

/**
 * Craft checklist derived from score JSON alone.
 * @param score parsed Score
 * @param defaultsLookup optional `(deviceType) => schema default params`; pass
 *   `(t) => Object.fromEntries((describe(t)?.params ?? []).map(p => [p.name, p.def]))`
 *   in the host to enable the signature-sound check without importing mixer.ts.
 * @param options optional thresholds and audibility overrides. By default
 *   audibility is derived from the score (unmuted/solo-visible tracks with
 *   note clips routed to master through outputs, buses, returns and sends).
 *   host.ts may pass `audibleTracks` / `audibleDevices` computed from the
 *   compiled graph, and `pluginDefaults` from the plugin inventory/describe
 *   metadata so plugin params can be compared to their defaults.
 */
export function critiqueScore(score: Score, defaultsLookup?: DefaultsLookup, options: CritiqueOptions = {}): CritiqueCheck[] {
  const maxRepeats = options.maxRepeats ?? 4
  if (!Number.isInteger(maxRepeats) || maxRepeats < 1)
    throw new TypeError(`maxRepeats must be an integer >= 1, got ${String(options.maxRepeats)}`)
  const audibility = analyseAudibility(score)
  const audibleTracks = options.audibleTracks ?? audibility.tracks
  const audibleDevices = options.audibleDevices ?? audibility.devices
  const evs = expandEvents(score, audibleTracks)
  const checks: CritiqueCheck[] = []

  // 1. Velocity variation per track.
  {
    const byTrack = new Map<string, number[]>()
    for (const e of evs) {
      let a = byTrack.get(e.track)
      if (!a) { a = []; byTrack.set(e.track, a) }
      a.push(e.velocity)
    }
    const flat: string[] = []
    const varied: string[] = []
    for (const [tid, vels] of byTrack) {
      if (vels.length < 2) continue
      const uniq = new Set(vels)
      if (uniq.size === 1) flat.push(`${tid}(${[...uniq][0]})`)
      else varied.push(`${tid}(${uniq.size} levels)`)
    }
    const measured = flat.length + varied.length
    if (measured === 0) {
      checks.push({
        id: "velocityVariation", status: "warn", evidence: "no track has two or more notes",
        suggestion: "Write a real part with at least a phrase of notes and shape it dynamically.",
      })
    } else if (flat.length === measured) {
      checks.push({
        id: "velocityVariation", status: "fail",
        evidence: `every track has a single velocity: ${flat.join(", ")}`,
        suggestion: "Accent downbeats, soften ghost notes and let offbeats sit back: vary velocities by 15–25% instead of a flat line.",
      })
    } else if (flat.length > 0) {
      checks.push({
        id: "velocityVariation", status: "warn",
        evidence: `flat velocity on ${flat.join(", ")}; varied on ${varied.join(", ")}`,
        suggestion: `Give ${flat.map((s) => s.split("(")[0]).join(", ")} its own dynamics — push the main hits and pull back the in-between notes.`,
      })
    } else {
      checks.push({
        id: "velocityVariation", status: "pass",
        evidence: `velocity varies on every track: ${varied.join(", ")}`,
        suggestion: "Keep shaping phrases dynamically; velocity is your cheapest humanizing tool.",
      })
    }
  }

  // 2. Micro-timing / humanization.
  {
    const isQuantized = (at: number): boolean =>
      at === 0 || at % 60 === 0 || at % 80 === 0 || at % 120 === 0 || at % 160 === 0 || at % 240 === 0
    const offGrid = evs.filter((e) => !isQuantized(e.at))
    if (!evs.length) {
      checks.push({
        id: "microTiming", status: "warn", evidence: "no notes to check for humanization",
        suggestion: "Add a groove first, then nudge it off the grid so it breathes.",
      })
    } else if (offGrid.length === 0) {
      checks.push({
        id: "microTiming", status: "fail",
        evidence: `all ${evs.length} note starts sit dead on a quantized grid`,
        suggestion: "Nudge hats and keys 5–15 ticks late (or swing the offbeats) so the groove sits behind the beat instead of sounding robotic.",
      })
    } else {
      checks.push({
        id: "microTiming", status: "pass",
        evidence: `${offGrid.length}/${evs.length} notes are off the strict grid (e.g. tick ${offGrid[0].at})`,
        suggestion: "Keep the micro-timing subtle and consistent per instrument; too much random jitter sounds sloppy.",
      })
    }
  }

  // 3. Chord voicing (patterns used by audible tracks only).
  {
    const audiblePatterns = new Set<string>()
    for (const t of score.tracks ?? []) {
      if (!audibleTracks.has(t.id)) continue
      for (const c of t.clips ?? []) audiblePatterns.add(c.pattern)
    }
    let chords = 0, bad = 0, inversions = 0, extensions = 0, spread = 0
    for (const p of score.patterns ?? []) {
      if (!audiblePatterns.has(p.id)) continue
      const byAt = new Map<number, Note[]>()
      for (const n of p.notes ?? []) {
        let a = byAt.get(n.at)
        if (!a) { a = []; byAt.set(n.at, a) }
        a.push(n)
      }
      for (const notes of byAt.values()) {
        if (notes.length < 3) continue
        chords++
        const pcs = new Set(notes.map((n) => mod12(n.pitch)))
        const range = Math.max(...notes.map((n) => n.pitch)) - Math.min(...notes.map((n) => n.pitch))
        if (isRootPositionBlockTriad(notes)) bad++
        else if (pcs.size <= 3) {
          if (range > 12) spread++
          else inversions++
        } else extensions++
      }
    }
    if (chords === 0) {
      checks.push({
        id: "chordVoicing", status: "pass", evidence: "no stacked chord events detected (monophonic / arpeggiated)",
        suggestion: "If harmony is implied by arpeggios, still try an inversion or an added 7th/9th for colour.",
      })
    } else if (bad === chords) {
      checks.push({
        id: "chordVoicing", status: "fail",
        evidence: `all ${chords} chord event(s) are root-position block triads`,
        suggestion: "Move the third or fifth into the bass, spread the chord over two octaves, or add 7ths/9ths so the harmony stops sounding like a textbook exercise.",
      })
    } else {
      checks.push({
        id: "chordVoicing", status: "pass",
        evidence: `${chords} chords: ${bad} root-position block triad(s), ${inversions} inversion(s)/open, ${extensions} extension(s), ${spread} spread voicing(s)`,
        suggestion: "Mix inversions and extensions deliberately; let the inner voices move by step between chords.",
      })
    }
  }

  // 4. Arrangement contrast.
  let totalBars = 0
  let runs: { start: number; end: number; key: string }[] = []
  if (evs.length) {
    totalBars = Math.max(...evs.map((e) => Math.floor((e.at + Math.max(1, e.duration) - 1) / BAR) + 1))
    const barSets = new Map<number, Set<string>>()
    for (const e of evs) {
      const b0 = Math.floor(e.at / BAR) + 1
      const b1 = Math.floor((e.at + Math.max(1, e.duration) - 1) / BAR) + 1
      for (let b = b0; b <= b1; b++) {
        let s = barSets.get(b)
        if (!s) { s = new Set(); barSets.set(b, s) }
        s.add(e.track)
      }
    }
    for (let b = 1; b <= totalBars; b++) {
      const key = [...(barSets.get(b) ?? [])].sort().join("+") || "(none)"
      const last = runs[runs.length - 1]
      if (last && last.key === key) last.end = b
      else runs.push({ start: b, end: b, key })
    }
  }
  {
    if (!evs.length) {
      checks.push({
        id: "arrangementContrast", status: "fail", evidence: "no notes to arrange",
        suggestion: "Build at least two contrasting sections (for example a sparse intro, then a full drop).",
      })
    } else {
      const changeBars = runs.slice(1).map((r) => r.start)
      const longest = runs.length ? Math.max(...runs.map((r) => r.end - r.start + 1)) : 0
      if (runs.length <= 1) {
        checks.push({
          id: "arrangementContrast", status: "fail",
          evidence: `the same track set (${runs[0]?.key ?? "none"}) plays for all ${totalBars} bars`,
          suggestion: "Bring an instrument in or strip the drums out every 4–8 bars so each section has its own density and colour.",
        })
      } else if (longest > 8) {
        checks.push({
          id: "arrangementContrast", status: "warn",
          evidence: `${runs.length} arrangements over ${totalBars} bars, but one stretches ${longest} bars (changes at bars ${changeBars.join(", ")})`,
          suggestion: `Add a contrast move inside the ${longest}-bar block — drop the bass for 2 bars, double a hat, or open the filter.`,
        })
      } else {
        checks.push({
          id: "arrangementContrast", status: "pass",
          evidence: `${runs.length} arrangements over ${totalBars} bars, changes at bars ${changeBars.join(", ")} (longest run ${longest} bars)`,
          suggestion: "Keep contrasting density between sections; make sure each change serves the story of the track.",
        })
      }
    }
  }

  // 5. Register spread (bass / mid / high slots).
  {
    let bass = 0, mid = 0, high = 0
    for (const e of evs) {
      if (e.pitch < 48) bass++
      else if (e.pitch < 72) mid++
      else high++
    }
    const occupied = [bass > 0, mid > 0, high > 0]
    const count = occupied.filter(Boolean).length
    const missing = [!bass ? "bass (<C3)" : "", !mid ? "mid (C3–B4)" : "", !high ? "high (>=C5)" : ""].filter(Boolean)
    if (count === 3) {
      checks.push({
        id: "registerSpread", status: "pass",
        evidence: `bass ${bass}, mid ${mid}, high ${high} note events occupy all three register slots`,
        suggestion: "Keep the low end reserved for bass/kick and let the high slot carry air and sparkle.",
      })
    } else {
      checks.push({
        id: "registerSpread", status: count === 2 ? "warn" : "fail",
        evidence: `bass ${bass}, mid ${mid}, high ${high} note events; missing ${missing.join(" and ")}`,
        suggestion: missing.length === 1 && missing[0].startsWith("high")
          ? "Add an airy top layer — a high pluck, shaker or shimmer pad above C5 — so the mix has something to breathe up top."
          : missing.length === 1 && missing[0].startsWith("bass")
            ? "Anchor the track with a sub/bass part below C3 so the low end feels grounded."
            : "Fill out the empty register slot with a part that stays out of the way of the existing voices.",
      })
    }
  }

  // 6. Transitions (fills / changes in the last bar of sections).
  {
    const t = evaluateTransitions(score, evs)
    checks.push({
      id: "transitions", status: t.status, evidence: t.evidence,
      suggestion: t.status === "pass"
        ? "Fills and turnarounds are marking the phrase boundaries; keep them varied so they do not become a cliché."
        : "Add a drum fill, a reverse cymbal or a filter sweep in the last bar before each section change so the listener feels the turn coming.",
    })
  }

  // 7. Repetition of identical 4-bar blocks.
  {
    if (evs.length === 0 || totalBars < 8) {
      checks.push({
        id: "repetition", status: "pass", evidence: `only ${totalBars} bar(s); too short to repeat 4-bar blocks`,
        suggestion: "Reuse motifs, but vary them every few bars.",
      })
    } else {
      const barSig = new Map<number, string[]>()
      for (const e of evs) {
        const b = Math.floor(e.at / BAR) + 1
        if (!barSig.has(b)) barSig.set(b, [])
        barSig.get(b)!.push(`${e.track}|${e.at % BAR}|${e.pitch}|${e.velocity}|${e.duration}|${e.pattern}`)
      }
      for (const arr of barSig.values()) arr.sort()
      const counts = new Map<string, number[]>()
      for (let start = 1; start + 3 <= totalBars; start += 4) {
        const sig: string[] = []
        for (let b = start; b < start + 4; b++) sig.push((barSig.get(b) ?? []).join(";"))
        const key = sig.join("||")
        let at = counts.get(key)
        if (!at) { at = []; counts.set(key, at) }
        at.push(start)
      }
      let worst: number[] = []
      for (const at of counts.values()) if (at.length > worst.length) worst = at
      if (worst.length > maxRepeats) {
        checks.push({
          id: "repetition", status: "fail",
          evidence: `the same 4-bar block appears ${worst.length} times (starting bars ${worst.join(", ")}; max ${maxRepeats})`,
          suggestion: "Vary the repeated block: open the filter on the last pass, drop the hats for a bar, change the chord voicing or add an ear-candy fill.",
        })
      } else {
        checks.push({
          id: "repetition", status: "pass",
          evidence: `max identical 4-bar block occurrence is ${worst.length} (limit ${maxRepeats})`,
          suggestion: "Repetition is fine as long as each return adds a small twist.",
        })
      }
    }
  }

  // 8. Signature sound: an audible device whose sound is actually authored
  // (stock params meaningfully changed, non-library or retuned dsl, or a
  // plugin with non-default params / saved state).
  {
    const devices = score.devices ?? []
    if (!devices.length) {
      checks.push({
        id: "signatureSound", status: "fail", evidence: "no devices defined",
        suggestion: "Design at least one signature instrument or effect instead of relying on bare composition.",
      })
    } else {
      const authored: string[] = []
      const details: string[] = []
      const unknown: string[] = []
      for (const d of devices) {
        if (!audibleDevices.has(d.id)) {
          const why = options.audibleDevices
            ? "not in an audible chain"
            : audibility.deviceReason.get(d.id) ?? "not in an audible chain"
          details.push(`${d.id}(${d.type}): ${why}`)
          continue
        }
        const params = d.params ?? {}
        if (d.type === "dsl") {
          const source = d.source ?? ""
          const patch = libraryPatchSource(source)
          if (!patch) {
            let kind: string | undefined
            try { kind = describeDsl(source).kind } catch { /* invalid source */ }
            if (!kind) {
              details.push(`${d.id}(dsl): invalid or uncompilable source`)
              continue
            }
            const diff = diffParams(params, {})
            authored.push(`${d.id}(dsl custom ${kind} source${diff.changed.length ? `; ${formatDiff(diff, params)}` : ""})`)
            details.push(`${d.id}: custom dsl source authored`)
          } else {
            let defaults: Record<string, unknown> = {}
            try {
              const specs = describeDsl(patch.source).params
              defaults = Object.fromEntries(specs.map((p) => [p.name, p.default]))
            } catch { /* unreachable for a library patch */ }
            const diff = diffParams(params, defaults)
            if (isMeaningful(diff)) authored.push(`${d.id}(dsl library patch ${patch.name}: ${formatDiff(diff, params)})`)
            else details.push(`${d.id}(dsl): library patch ${patch.name} at defaults`)
          }
          continue
        }
        if (d.type === "plugin") {
          const state = typeof d.state === "string" && d.state.length > 0
          if (state) {
            authored.push(`${d.id}(plugin ${d.plugin ?? "?"}: saved state)`)
            continue
          }
          const defaults = options.pluginDefaults?.(d.plugin ?? "")
          if (defaults === undefined) {
            unknown.push(`${d.id}(plugin ${d.plugin ?? "?"}): defaults unavailable; authorship unknown`)
            continue
          }
          const diff = diffParams(params, defaults)
          if (diff.changed.length > 0)
            authored.push(`${d.id}(plugin ${d.plugin ?? "?"}: ${formatDiff(diff, params)})`)
          else
            details.push(`${d.id}(plugin ${d.plugin ?? "?"}): defaults, no saved state`)
          continue
        }
        const def = defaultsLookup?.(d.type)
        if (!def) {
          details.push(`${d.id}(${d.type}): ${defaultsLookup ? "unknown stock type" : "no defaults lookup"}`)
          continue
        }
        const diff = diffParams(params, def)
        if (isMeaningful(diff)) authored.push(`${d.id}(${d.type}: ${formatDiff(diff, params)})`)
        else details.push(`${d.id}(${d.type}): ${diff.changed.length ? `${diff.changed.length} changed, below threshold` : "at defaults"}`)
      }
      const unknownNote = unknown.length ? ` | unknown: ${unknown.join("; ")}` : ""
      if (authored.length) {
        checks.push({
          id: "signatureSound", status: "pass",
          evidence: `audible authored sounds: ${authored.join("; ")}${details.length ? ` | not counted: ${details.join("; ")}` : ""}${unknownNote}`,
          suggestion: "Keep at least one from-scratch signature sound per track and reuse it as a motif across the project; make sure the device sits in an audible chain.",
        })
      } else if (unknown.length) {
        checks.push({
          id: "signatureSound", status: "unknown",
          evidence: `cannot establish plugin defaults: ${unknown.join("; ")}${details.length ? ` | not counted: ${details.join("; ")}` : ""}`,
          suggestion: "Scan/describe the installed plugins so param defaults are known, or save plugin state / supply verified defaults before re-running critique.",
        })
      } else {
        checks.push({
          id: "signatureSound", status: "fail",
          evidence: `no audible authored device (${details.join("; ")})`,
          suggestion: "Put a redesigned device in a chain on an audible, routed track: change 3+ params or a character param (waveform, mode, osc2, unison, filter env), write custom dsl or edit a library patch, or give a plugin non-default params/saved state.",
        })
      }
    }
  }

  return checks
}
