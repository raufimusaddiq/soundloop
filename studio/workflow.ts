// Evidence lives outside the score: running a check never advances the head.
// Separate markers keep parallel CLI calls from overwriting other checks.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project } from "./project.ts"
import { TRUE_PEAK_VERSION, type Limits, type Verdict } from "./perception.ts"

const reviewChecks = ["sheet", "inspect", "fingerprint", "translation", "critique"]
export const stages = [
  { tool: "preflight", purpose: "Check the written score, layers and brief before rendering", optional: ["lab", "probe", "layers", "arrangement", "critique"] },
  { tool: "bounce", purpose: "Render the full master from frame zero after preflight", optional: ["plan", "mix"] },
  { tool: "review", purpose: "Inspect the waveform, spectrogram, dynamics and musical checks together. Use detailed:true to compare tones and true peaks across playback profiles, then isolate the passage using mix with monoTones:true. sectionBars entries may be {bar, role}; role is a free lowercase name (intro, breakdown, outro, interlude, verse, prechorus, chorus, drop, bridge have defaults; custom names like hook or build carry none) and quiet defaults suppress lift warnings; explicit intents, expectLift and energyTarget always win. compare accepts a/b aliases and summaryOnly.",
    includes: reviewChecks,
    optional: ["impact", "transients", "phase", "masking", "audibility", "vocalSpace", "vocal", "contribution", "audition", "compare", "reference"] },
  { tool: "verify", purpose: "Check the reviewed WAV against delivery limits including a peak ceiling" },
  { tool: "deliver", purpose: "Check readiness and return the existing master by ID", optional: ["pack", "dawproject"] },
]

// A creative loop distinct from the four mandatory evidence markers.
export const productionLoop = [
  { topic: "brief", tools: ["guide", "schema"] },
  { topic: "design", tools: ["guide", "patches", "dsl", "lab", "generate", "probe"], note: "design playbook: skills/soundloop/references/taste-and-sound-identity.md; studio bar: layered intentional sound design, purposeful gain-staged FX" },
  { topic: "synthesis", tools: ["lab", "dsl", "probe"] },
  { topic: "instruments", tools: ["capabilities", "device", "patches", "packages", "probe"] },
  { topic: "performance", tools: ["create", "script", "edit"] },
  { topic: "layering", tools: ["layers", "preflight"] },
  { topic: "spatial", tools: ["bounce", "sheet", "contribution"], note: "studio bar: intentional stereo image, front-to-back depth and verified mono compatibility" },
  { topic: "mixing", tools: ["mix", "timbre", "palette", "masking", "phase", "audibility", "vocalSpace", "translation"], note: "studio bar: frequency separation, sub/low-end discipline, dynamics, headroom, masking clarity and stem hierarchy" },
  { topic: "evaluation", tools: ["review", "audition", "compare"], revise: "Return to the cause before mastering." },
  { topic: "delivery", tools: ["master", "preflight", "bounce", "review", "verify", "deliver"], note: "studio bar: target LUFS and LRA, true-peak ceiling compliance, tonal translation and verified export" },
]

type Master = { audio: string; frames: number; format: string; afterPreflight: boolean }
type Verification = { limits: Limits; verdicts: Verdict[]; truePeakVersion: number }
type Review = { sheet: string; png: string; warnings: string[]; railWindows?: number; findingIds?: string[]; rubricRun?: boolean }
type Evidence = {
  preflight: { blocked: boolean }
  latest: { audio: string }
  bounce: Master
  partialBounce: { audio: string; frames: number; scoreEndFrame: number }
  review: Review
  verify: Verification
  sheet: { png: string }
  inspect: boolean
  translation: boolean
  fingerprint: boolean
  impact: boolean
  transients: boolean
  audition: boolean
  compare: boolean
  vocal: boolean
  arrangement: boolean
  critique: boolean
  mix: boolean
  phase: boolean
  masking: boolean
  plan: boolean
  layers: boolean
  contribution: boolean
  audibility: boolean
  vocalSpace: boolean
}

export class Progress {
  constructor(private project: Project, readonly revision: string) {
    if (!/^[a-f0-9]{64}$/.test(revision)) throw Error("Invalid revision digest")
  }

  private file(step: keyof Evidence, audio?: string) {
    if (audio !== undefined && !/^[a-f0-9]{64}$/.test(audio)) throw Error("Expected audio digest")
    return join(this.project.dir, "production", "v1", this.revision, audio ?? "score", `${step}.json`)
  }

  read<K extends keyof Evidence>(step: K, audio?: string): Evidence[K] | undefined {
    try { return JSON.parse(readFileSync(this.file(step, audio), "utf8")) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }

  record<K extends keyof Evidence>(step: K, value: Evidence[K], audio?: string) {
    const file = this.file(step, audio)
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${crypto.randomUUID()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: "wx" })
      renameSync(temp, file)
    } finally { rmSync(temp, { force: true }) }
  }

  master(master: Master) {
    this.record("bounce", master, master.audio)
    this.record("latest", { audio: master.audio })
  }

  status(audio = this.read("latest")?.audio) {
    if (audio !== undefined && !/^[a-f0-9]{64}$/.test(audio)) throw Error("Expected audio digest")
    const preflight = this.read("preflight")
    const master = audio ? this.read("bounce", audio) : undefined
    const review = audio ? this.read("review", audio) : undefined
    const saved = audio ? this.read("verify", audio) : undefined
    const stalePeak = saved?.limits.maxTruePeakDbtp !== undefined && saved.truePeakVersion !== TRUE_PEAK_VERSION
    const verify = stalePeak ? undefined : saved
    const missing: string[] = [], blockers: string[] = []
    if (!preflight) missing.push("preflight")
    if (preflight?.blocked) blockers.push("Preflight rubric rejected the score")
    if (!master?.afterPreflight || !existsSync(join(this.project.dir, "exports", `${audio}.wav`))) missing.push("bounce")
    if (!review || !existsSync(join(this.project.dir, "exports", `${review.png}.png`))) missing.push("review")
    if (review?.railWindows) blockers.push("Sustained DC rail in master; inspect review.integrity and repair the source")
    if (!verify) missing.push("verify")
    if (stalePeak) blockers.push("True-peak meter changed. Run verify again on the exact WAV.")
    if (verify) {
      if (!verify.verdicts.some(v => v.check === "truePeakDbtp" || v.check === "samplePeakDbfs"))
        blockers.push("Verify with maxTruePeakDbtp or maxSamplePeakDbfs")
      for (const v of verify.verdicts) if (v.status !== "pass") blockers.push(`${v.check}: ${v.status}`)
    }
    // A bounce that stopped (untilFrame/maxSeconds) before the score's end is recorded as partial, not as a master.
    const partial = missing.includes("bounce") ? this.read("partialBounce") : undefined
    const bounceNote = !missing.includes("bounce") ? undefined
      : partial ? `Only a partial bounce exists (${partial.frames} of ${partial.scoreEndFrame} frames; untilFrame ended before the score's last bar). Bounce again without untilFrame, or past the end`
      : "No bounce exists for this revision"
    const completed = new Set<string>()
    for (const k of ["plan", "arrangement", "critique", "mix", "masking", "phase", "layers", "contribution", "audibility"] as const)
      if (this.read(k)) completed.add(k)
    if (preflight) completed.add("preflight")
    if (!missing.includes("bounce")) completed.add("bounce")
    if (audio) {
      for (const k of ["sheet", "inspect", "fingerprint", "translation", "impact", "transients", "audition", "compare", "vocal", "vocalSpace"] as const)
        if (this.read(k, audio)) completed.add(k)
    }
    if (!missing.includes("review")) {
      for (const check of reviewChecks) completed.add(check)
      completed.add("review")
    }
    if (verify) completed.add("verify")
    const next = preflight?.blocked ? "preflight" : review?.railWindows ? "review" : missing[0] ?? (blockers.length ? "verify" : "deliver")
    return { revision: this.revision, audio: audio ?? null, completed: [...completed], missing, blockers, next,
      ready: !missing.length && !blockers.length, review, verify,
      ...(bounceNote ? { bounceNote } : {}),
      readinessScope: "Technical checks only. Findings and custom review assessments are advisory.",
      creative: { rubricRun: review?.rubricRun ?? false, listening: "unknown", approval: "not assessed" },
      listening: "Audio and images supplied by tools do not establish that anyone listened." }
  }
}
