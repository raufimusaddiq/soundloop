// Craft checklist computed purely from score JSON (PLAN §2e). No audio, no
// imports from mixer.ts: device schema defaults are injected by the caller.
import type { Note, Pattern, Score } from "./types.ts"

export type DefaultsLookup = (deviceType: string) => Record<string, unknown> | undefined
export interface CritiqueOptions {
  /** Identical 4-bar blocks repeated more than this are flagged (default 4). */
  maxRepeats?: number
}
export type CritiqueStatus = "pass" | "warn" | "fail"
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

function expandEvents(score: Score, cap = 200000): Ev[] {
  const patterns = new Map<string, Pattern>()
  for (const p of score.patterns ?? []) patterns.set(p.id, p)
  const evs: Ev[] = []
  for (const t of score.tracks ?? []) {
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
 * @param options optional thresholds
 */
export function critiqueScore(score: Score, defaultsLookup?: DefaultsLookup, options: CritiqueOptions = {}): CritiqueCheck[] {
  const maxRepeats = options.maxRepeats ?? 4
  if (!Number.isInteger(maxRepeats) || maxRepeats < 1)
    throw new TypeError(`maxRepeats must be an integer >= 1, got ${String(options.maxRepeats)}`)
  const evs = expandEvents(score)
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

  // 3. Chord voicing.
  {
    let chords = 0, bad = 0, inversions = 0, extensions = 0, spread = 0
    for (const p of score.patterns ?? []) {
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

  // 8. Signature sound (params substantially different from schema defaults).
  {
    const devices = score.devices ?? []
    if (!devices.length) {
      checks.push({
        id: "signatureSound", status: "fail", evidence: "no devices defined",
        suggestion: "Design at least one signature instrument or effect instead of relying on bare composition.",
      })
    } else if (!defaultsLookup) {
      // Without a defaults lookup we cannot judge stock params; params are still
      // evidence of intent if any device carries non-trivial values.
      const shaped = devices.filter((d) => Object.keys(d.params ?? {}).length >= 2)
      checks.push({
        id: "signatureSound", status: shaped.length ? "warn" : "fail",
        evidence: `no defaults lookup supplied; ${shaped.length}/${devices.length} device(s) carry 2+ params`,
        suggestion: "Pass the device-schema defaults lookup so stock presets can be distinguished from custom-designed sounds; meanwhile design at least one sound from scratch.",
      })
    } else {
      const details: string[] = []
      const substantial: string[] = []
      for (const d of devices) {
        const def = defaultsLookup(d.type)
        if (!def) {
          substantial.push(`${d.id}(${d.type}: custom)`)
          details.push(`${d.id}: custom type`)
          continue
        }
        let diff = 0
        for (const [k, v] of Object.entries(d.params ?? {})) {
          if (!(k in def) || def[k] !== v) diff++
        }
        details.push(`${d.id}: ${diff} changed`)
        if (diff >= 2) substantial.push(`${d.id}(${diff} params)`)
      }
      if (substantial.length) {
        checks.push({
          id: "signatureSound", status: "pass",
          evidence: `designed sounds: ${substantial.join(", ")} (${details.join("; ")})`,
          suggestion: "Keep at least one from-scratch signature sound per track and reuse it as a motif across the project.",
        })
      } else {
        checks.push({
          id: "signatureSound", status: "fail",
          evidence: `no device departs substantially from stock defaults (${details.join("; ")})`,
          suggestion: "Pick one sound and redesign it: detune two oscillators, drive the filter, shape the envelope or add saturation so the track has a signature texture.",
        })
      }
    }
  }

  return checks
}
