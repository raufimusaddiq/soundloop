// Craft checklist computed purely from score JSON (PLAN §2e). No audio, no
// imports from mixer.ts: device schema defaults are injected by the caller.
import type { Note, Pattern, Score } from "./types.ts"
import { barAtTick, barStartTick, isQuietSection, MAX_TICK, normalizeSectionBars, scoreTickToSeconds } from "./score.ts"
import { allWarn, judge, type RuleEvidence } from "./rules.ts"
import { describeDsl, normalizeNewlines } from "./dsp/compiler.ts"
import { getPatch, listPatches } from "./dsp/patches.ts"
import { dslSourceOf } from "./mixer.ts"
import { parseSfz } from "./sfz.ts"

export type DefaultsLookup = (deviceType: string) => Record<string, unknown> | undefined
export interface CritiqueOptions {
  sectionBars?: Array<number | { bar: number; role?: string }>
  /** Optional bar → intent ("lift", "contrast", "reduction", "sustain", "release"). */
  sectionIntents?: Map<number, string>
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
// level or timing: a change to any of these counts as adapting a library
// patch even when fewer than three params changed. Stock device tweaks never
// count as an authored signature sound.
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
  /** Rules behind the status (id, metric, measured value, comparison, threshold). */
  rules?: RuleEvidence[]
  /** Measurements and the expectation that selected the rules. */
  context?: Record<string, unknown>
}

/** Notes starting within this window form one chord (strums, humanization). */
export const STRUM_WINDOW_SECONDS = 0.045
/** Placements checked per pattern when converting strum gaps to seconds. */
const STRUM_PLACEMENTS = 64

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
    if (t.audioClips?.some((c) => !c.muted)) return true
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

const normalizedPatchSource = (source: string): string => normalizeNewlines(source).trim()
const nonemptyText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
let patchSourceCache: Map<string, string> | undefined
function libraryPatchSource(source: string): { name: string; source: string } | undefined {
  if (patchSourceCache === undefined) {
    patchSourceCache = new Map()
    for (const p of listPatches()) {
      const text = getPatch(p.name).source
      patchSourceCache.set(normalizedPatchSource(text), p.name)
    }
  }
  const name = patchSourceCache.get(normalizedPatchSource(source))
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

// Inline SFZ that only plays built-in generated samples is a stock placeholder,
// not authored sampled material; custom SFZ must reference project/imported samples.
function hasAuthoredSfzSamples(sfz: string): boolean {
  try {
    return parseSfz(sfz).regions.some((r) => !r.sample.startsWith("gen/"))
  } catch {
    return false
  }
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

function evaluateTransitions(
  evs: Ev[], totalBars: number, provided?: Array<number | { bar: number; role?: string }>, score?: Score, intents?: Map<number, string>,
): CritiqueCheck {
  // A transient track entering for a single bar isn't a new section. Look at
  // rhythmic changes inside clips, independently of how a producer split them.
  const normalized = provided ? normalizeSectionBars(provided, totalBars) : undefined
  const authored = score?.sections?.map(s => s.startBar)
  const base = normalized ? normalized.slice(1).map((s) => s.bar)
    : authored?.length ? authored.slice(1)
    : Array.from({ length: Math.max(0, Math.floor((totalBars - 1) / 4)) }, (_, i) => 5 + i * 4)
  // Intent bars are transitions too, even between estimated phrase starts.
  const starts = [...new Set([...base, ...[...(intents?.keys() ?? [])].filter(b => b <= totalBars)])].sort((a, b) => a - b)
  const roles = new Map((normalized ?? []).map(s => [s.bar, s.role]))
  const continued: number[] = []
  const bars = new Map<number, Map<string, Set<number>>>()
  for (const e of evs) {
    const bar = score ? barAtTick(e.at, score) : Math.floor(e.at / BAR) + 1
    const barLen = score ? barStartTick(bar + 1, score) - barStartTick(bar, score) : BAR
    if (!bars.has(bar)) bars.set(bar, new Map())
    const parts = bars.get(bar)!
    if (!parts.has(e.track)) parts.set(e.track, new Set())
    // Ignore tiny humanization offsets and stacked notes on a chord attack.
    parts.get(e.track)!.add(Math.round(((e.at - barStartTick(bar, score ?? {})) / (barLen / 32))))
  }
  const marked: string[] = [], unmarked: number[] = [], quietSuppressed: number[] = []
  for (const start of starts) {
    const prev = bars.get(start - 2), last = bars.get(start - 1), next = bars.get(start)
    const cues: string[] = []
    for (const [id, hits] of last ?? []) {
      const prior = prev?.get(id)
      if (hits.size >= (prior?.size ?? 0) + 2) { cues.push("fill"); break }
      if (prior && [...hits].some(h => h >= 24 && !prior.has(h))) { cues.push("turnaround"); break }
    }
    const endsEarly = (parts?: Map<string, Set<number>>) =>
      !parts?.size || [...parts.values()].every(set => [...set].every(h => h < 28))
    if (next?.size && endsEarly(last) && !endsEarly(prev))
      cues.push("onset gap")
    if ([...(next?.keys() ?? [])].some(id => !last?.has(id))) cues.push("entry")
    if ([...(last?.keys() ?? [])].some(id => !next?.has(id))) cues.push("exit")
    const intent = intents?.get(start)
    if (cues.length) marked.push(`${start}: ${cues.join("+")}${intent ? ` (${intent})` : ""}`)
    // A sustained section is meant to continue without a cue.
    else if (intent === "sustain") continued.push(start)
    else if (intent === "release" || intent === "reduction" || (!intent && isQuietSection(score ?? {}, start, roles.get(start)))) quietSuppressed.push(start)
    else unmarked.push(start)
  }
  const basis = provided || score?.sections?.length ? "authored sections" : "estimated four-bar phrases"
  return { id: "transitions", status: !starts.length ? "unknown" : unmarked.length ? "warn" : "pass",
    evidence: `${marked.length}/${starts.length} ${basis} with onset cues` +
      (marked.length ? ` (${marked.slice(0, 24).join("; ")})` : "") +
      (continued.length ? `; intended continuation at bars ${continued.slice(0, 24).join(", ")}` : "") +
      (unmarked.length ? `; no cue at bars ${unmarked.slice(0, 24).join(", ")}` : "") +
      (quietSuppressed.length ? `; quiet-role sections (intro/breakdown/outro/interlude/bridge, expectLift:false, or lower energyTarget) not penalized at bars ${quietSuppressed.slice(0, 24).join(", ")}` : ""),
    suggestion: "Check these entrances with impact or audition. Onset gaps are not proof of silence. Supply sectionBars to follow the intended form." }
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
    // Pattern ticks become seconds where the pattern actually plays, so the
    // strum window follows tempoMap ramps and steps rather than the base bpm.
    const placements = new Map<string, number[]>()
    for (const t of score.tracks ?? []) {
      if (!audibleTracks.has(t.id)) continue
      for (const c of t.clips ?? []) {
        const len = score.patterns?.find((x) => x.id === c.pattern)?.length ?? 0
        const list = placements.get(c.pattern) ?? []
        for (let r = 0; r < Math.max(0, Math.floor(c.repeats ?? 0)) && list.length < STRUM_PLACEMENTS; r++) list.push(c.at + r * len)
        placements.set(c.pattern, list)
      }
    }
    const seconds = (tick: number) => scoreTickToSeconds(Math.max(0, Math.min(MAX_TICK, Math.round(tick))), score)
    /** Within the strum window at every placement (the strictest reading). */
    const strummed = (offsets: number[], from: number, to: number) =>
      (offsets.length ? offsets : [0]).every((o) => seconds(o + to) - seconds(o + from) <= STRUM_WINDOW_SECONDS + 1e-9)
    for (const p of score.patterns ?? []) {
      if (!audiblePatterns.has(p.id)) continue
      const offsets = placements.get(p.id) ?? []
      // Allow strums and humanization, but don't join successive short notes
      // or let a rolling arpeggio extend the window indefinitely.
      const groups: Note[][] = []
      let end = -1
      for (const n of [...p.notes].sort((a, b) => a.at - b.at)) {
        const current = groups.at(-1)
        if (!current || n.at >= end || !strummed(offsets, current[0].at, n.at)) {
          groups.push([n])
          end = n.at + n.duration
        } else {
          current.push(n)
          end = Math.min(end, n.at + n.duration)
        }
      }
      for (const notes of groups) {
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
        id: "chordVoicing", status: "pass", evidence: "no overlapping chord onsets within 45 ms in a single pattern",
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
    totalBars = Math.max(...evs.map((e) => barAtTick(e.at + Math.max(1, e.duration) - 1, score)))
    const barSets = new Map<number, Set<string>>()
    for (const e of evs) {
      const b0 = barAtTick(e.at, score)
      const b1 = barAtTick(e.at + Math.max(1, e.duration) - 1, score)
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
    checks.push(evaluateTransitions(evs, totalBars, options.sectionBars, score, options.sectionIntents))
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
        const b = barAtTick(e.at, score)
        if (!barSig.has(b)) barSig.set(b, [])
        barSig.get(b)!.push(`${e.track}|${e.at - barStartTick(b, score)}|${e.pitch}|${e.velocity}|${e.duration}|${e.pattern}`)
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

  // 8. Signature sound: an audible device whose sound is actually authored:
  // custom non-library dsl, a meaningfully adapted/retuned library patch,
  // original sampled material (stock.sampler with a project asset, or
  // stock.multisampler with a custom sfz/pack/asset), or a plugin with saved
  // state / non-default params. Stock devices (even with 3+ or character
  // param tweaks) are never authored: only stock tweaks yield a warn, while
  // stock devices at defaults fail. Built-in stock.multisampler presets are
  // stock devices, not authored.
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
      const stockTweaks: string[] = []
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
          const source = dslSourceOf(d) ?? d.source ?? "" // committed devices carry exact text; legacy ones may name a built-in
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
        if (d.type === "stock.sampler" && nonemptyText(d.asset)) {
          authored.push(`${d.id}(stock.sampler: project asset ${d.asset.trim()})`)
          continue
        }
        if (d.type === "stock.multisampler" && !nonemptyText(d.preset)) {
          if (nonemptyText(d.sfz)) {
            if (hasAuthoredSfzSamples(d.sfz)) {
              authored.push(`${d.id}(stock.multisampler: custom sfz)`)
              continue
            }
            // Inline SFZ using only built-in gen/ samples (or none) is stock.
          } else if (nonemptyText(d.pack)) {
            authored.push(`${d.id}(stock.multisampler: imported pack ${d.pack.trim()})`)
            continue
          } else if (nonemptyText(d.asset)) {
            authored.push(`${d.id}(stock.multisampler: custom sfz asset ${d.asset.trim()})`)
            continue
          }
        }
        const def = defaultsLookup?.(d.type)
        if (!def) {
          details.push(`${d.id}(${d.type}): ${defaultsLookup ? "unknown stock type" : "no defaults lookup"}`)
          continue
        }
        const diff = diffParams(params, def)
        if (diff.changed.length) {
          stockTweaks.push(`${d.id}(${d.type}: ${formatDiff(diff, params)})`)
          details.push(`${d.id}(${d.type}): stock parameter tweaks, not an authored sound (${formatDiff(diff, params)})`)
        } else details.push(`${d.id}(${d.type}): at defaults`)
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
      } else if (stockTweaks.length) {
        checks.push({
          id: "signatureSound", status: "warn",
          evidence: `no authored signature sound: stock device tweaks only, not counted as authored (${stockTweaks.join("; ")})${details.length ? ` | not counted: ${details.join("; ")}` : ""}`,
          suggestion: "Preset tweaks alone are not a signature sound. Write a custom dsl voice or adapt/retune a library patch, or give a plugin saved state or non-default params in an audible, routed chain.",
        })
      } else {
        checks.push({
          id: "signatureSound", status: "fail",
          evidence: `no audible authored device (${details.join("; ")})`,
          suggestion: "Put an authored sound in a chain on an audible, routed track: write custom dsl, adapt/retune a library patch, or give a plugin saved state/non-default params. Stock device presets at defaults or with tweaked params do not count.",
        })
      }
    }
  }

  return checks
}

// ---- Audio-side section-role critique -------------------------------------
// Each section gets an expectation, resolved from explicit intent first
// (sectionIntents, then expectLift, then energyTarget against the previous
// section) and only then from the role name as a default. A "lift" section is
// compared with the nearest preceding section not expected to lift; a "setup"
// section is only checked for near-full-scale peaks; prechorus/bridge are
// checked for preparation only when the next section is expected to lift.
// Thresholds live in rules.ts and are returned on every check. Advisory only:
// no ending shape, loudness or form is required.
export interface SectionRoleInput {
  fromMs: number; toMs: number; role?: string; lufs: number | null; centroidHz: number | null; fromBar?: number
  energyTarget?: number; expectLift?: boolean
}
export interface SectionRoleOptions {
  /** Bars whose section has expectLift:false (an intentional plateau or pullback). */
  noLiftBars?: Set<number>
  /** Bars whose section has expectLift:true. */
  liftBars?: Set<number>
  /** Bar → intent (lift, contrast, reduction, sustain, release). Overrides role defaults. */
  intents?: Map<number, string>
}
export type SectionExpectation = "lift" | "setup" | "none"
const QUIET_ROLES = new Set(["intro", "breakdown", "outro", "interlude"])
const PEAK_ROLES = new Set(["chorus", "drop"])
const PREP_ROLES = new Set(["prechorus", "bridge"])

/** Resolve what a section is expected to do, and which input decided it. */
export function sectionExpectation(s: SectionRoleInput, prev: SectionRoleInput | undefined, opts: SectionRoleOptions = {}):
  { expect: SectionExpectation; source: "intent" | "expectLift" | "energyTarget" | "role" | "default" } {
  const bar = s.fromBar
  const intent = bar !== undefined ? opts.intents?.get(bar) : undefined
  if (intent === "lift") return { expect: "lift", source: "intent" }
  if (intent === "reduction" || intent === "breakdown" || intent === "release") return { expect: "setup", source: "intent" }
  if (intent === "sustain" || intent === "contrast") return { expect: "none", source: "intent" }
  const lift = s.expectLift ?? (bar !== undefined && opts.noLiftBars?.has(bar) ? false : bar !== undefined && opts.liftBars?.has(bar) ? true : undefined)
  if (lift === false) return { expect: QUIET_ROLES.has(s.role ?? "") ? "setup" : "none", source: "expectLift" }
  if (lift === true) return { expect: "lift", source: "expectLift" }
  if (s.energyTarget !== undefined && prev?.energyTarget !== undefined && s.energyTarget !== prev.energyTarget)
    return { expect: s.energyTarget > prev.energyTarget ? "lift" : "setup", source: "energyTarget" }
  if (PEAK_ROLES.has(s.role ?? "")) return { expect: "lift", source: "role" }
  if (QUIET_ROLES.has(s.role ?? "")) return { expect: "setup", source: "role" }
  return { expect: "none", source: "default" }
}

export function critiqueSectionRoles(
  ch: Float32Array[], sr: number, sections: SectionRoleInput[], opts: SectionRoleOptions = {},
): CritiqueCheck[] {
  const dbOf = (x: number) => 20 * Math.log10(Math.max(x, 1e-9))
  const stats = sections.map(s => {
    const from = Math.max(0, Math.round(s.fromMs * sr / 1000)), to = Math.min(ch[0]?.length ?? 0, Math.round(s.toMs * sr / 1000))
    const n = to - from
    const rms = (a: number, b: number) => {
      let sum = 0, count = 0
      for (const c of ch) for (let i = from + Math.floor(a * n); i < from + Math.floor(b * n); i++) { sum += c[i] ** 2; count++ }
      return count ? dbOf(Math.sqrt(sum / count)) : -180
    }
    if (n < sr / 2) return null
    let peak = 0, mid = 0, side = 0
    for (let i = from; i < to; i++) {
      for (const c of ch) peak = Math.max(peak, Math.abs(c[i]))
      if (ch.length === 2) { mid += ((ch[0][i] + ch[1][i]) / 2) ** 2; side += ((ch[0][i] - ch[1][i]) / 2) ** 2 }
    }
    return { peakDbfs: dbOf(peak), widthDb: ch.length === 2 && mid > 0 ? 10 * Math.log10(Math.max(side, 1e-18) / mid) : null,
      whole: rms(0, 1), head: rms(0, 0.2), tail: rms(0.8, 1), last10: rms(0.9, 1), first25: rms(0, 0.25), last25: rms(0.75, 1) }
  })
  const f1 = (x: number) => +x.toFixed(1)
  const expectations = sections.map((s, i) => sectionExpectation(s, sections[i - 1], opts))
  const out: CritiqueCheck[] = []
  sections.forEach((s, i) => {
    const st = stats[i], role = s.role, { expect, source } = expectations[i]
    if (!st || (!role && source === "default")) return
    const label = role ?? "section"
    const id = `section-${label}-${s.fromBar ?? i + 1}`
    const where = `${label} at ${s.fromBar !== undefined ? `bar ${s.fromBar}` : `${Math.round(s.fromMs)} ms`}`
    const expectation = { expect, source }
    if (expect === "setup") {
      const peak = judge("section.setupPeak", st.peakDbfs)
      const exitDb = st.tail - st.head
      // Describe the exit; no ending shape is required.
      const exit = st.last10 <= -50 ? "decays to near silence" : exitDb <= -3 ? "fades" : exitDb >= 3 ? "rises" : "holds its level"
      const notes = [`peak ${f1(st.peakDbfs)} dBFS`, `ending ${exit} (last fifth ${f1(exitDb)} dB vs first fifth, final tenth ${f1(st.last10)} dBFS)`]
      out.push({ id, status: peak.status === "warn" ? "warn" : "pass",
        evidence: `${where}: low energy not penalized (${source === "role" ? "role default" : source}); ${notes.join("; ")}`,
        suggestion: peak.status === "warn" ? "Leave headroom here so the next lift has somewhere to go; check which element peaks."
          : "Setup sections may stay quiet; only a near-full-scale peak is flagged. The ending is described, not judged.",
        rules: [peak], context: { expectation, peakDbfs: f1(st.peakDbfs), exit, exitDb: f1(exitDb), finalTenthDbfs: f1(st.last10) } })
    } else if (expect === "lift") {
      const j = sections.slice(0, i).map((_, k) => k).reverse().find(k => expectations[k].expect !== "lift" && stats[k])
      if (j === undefined) {
        out.push({ id, status: "unknown", evidence: `${where}: lift expected (${source}) but no preceding section without a lift expectation to compare`,
          suggestion: "Supply sectionBars or score sections for the sections before this one.", context: { expectation } })
        return
      }
      const b = sections[j], bs = stats[j]!
      const dyn = s.lufs !== null && b.lufs !== null ? s.lufs - b.lufs : null
      const spec = s.centroidHz && b.centroidHz ? s.centroidHz / b.centroidHz - 1 : null
      const wide = st.widthDb !== null && bs.widthDb !== null ? st.widthDb - bs.widthDb : null
      const rules = [judge("section.liftLoudness", dyn), judge("section.liftBrightness", spec), judge("section.liftWidth", wide)]
      const axes = ["dynamic", "spectral", "stereo"]
      const lifts = rules.map((r, k) => r.status === "pass" ? axes[k] : "").filter(Boolean)
      const status = allWarn(rules)
      out.push({ id, status,
        evidence: `${where} vs ${b.role ?? "section"}${b.fromBar !== undefined ? ` at bar ${b.fromBar}` : ""} (lift expected from ${source}): loudness ${dyn === null ? "n/a" : `${f1(dyn)} dB`}, centroid ${spec === null ? "n/a" : `${f1(spec * 100)}%`}, width ${wide === null ? "n/a" : `${f1(wide)} dB`}` +
          (lifts.length ? `; lift: ${lifts.join("+")}` : status === "warn" ? "; no lift on any measured axis" : "; lift unmeasurable"),
        suggestion: status === "warn" ? "Add contrast over the previous section (level, brighter or denser top end, or width), or declare the plateau with expectLift:false or sectionIntents sustain." : "",
        rules, context: { expectation, comparedWith: { role: b.role ?? null, fromBar: b.fromBar ?? null }, lifts } })
    } else if (PREP_ROLES.has(role ?? "")) {
      if (i === sections.length - 1) return
      const next = expectations[i + 1]
      const build = st.last25 - st.first25, pull = st.last10 - st.whole
      const rules = [judge("section.prepBuild", build), judge("section.prepPullback", pull)]
      if (next.expect !== "lift") {
        out.push({ id, status: "pass", evidence: `${where}: next section is not expected to lift (${next.source}); preparation not judged; ${f1(build)} dB across the section`,
          suggestion: "", context: { expectation, next, buildDb: f1(build), pullDb: f1(pull) } })
        return
      }
      const status = allWarn(rules)
      out.push({ id, status,
        evidence: `${where}: ${f1(build)} dB across the section, final tenth ${f1(pull)} dB vs section level${status === "pass" ? (rules[0].status === "pass" ? "; building" : "; pulls back before the next section") : "; flat into the next section"}`,
        suggestion: status === "warn" ? "The next section is expected to lift. A ramp (filter, level, density) or a deliberate pull-back can prepare it; if a flat approach is intended, mark the next section with sustain or expectLift:false." : "",
        rules, context: { expectation, next, buildDb: f1(build), pullDb: f1(pull) } })
    } else if (source === "intent" || source === "expectLift") {
      const declared = source === "intent" ? `intent ${opts.intents?.get(s.fromBar!)}` : "expectLift is false"
      out.push({ id, status: "pass", evidence: `${where}: ${declared}; lift not required`, suggestion: "", context: { expectation } })
    }
  })
  return out
}
