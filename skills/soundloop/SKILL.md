---
name: soundloop
description: Agent-native audio workstation playbooks. Use when working in this repo to compose, edit, render, analyze, mix, master or deliver a Soundloop music project — project setup, genre briefs, sound design, mixing, mastering and handoff.
---

# Soundloop

A persistent, editable music project: the agent composes, renders, critiques,
revises and hands it to a producer. The agent supplies the musical reasoning;
the native `soundloop` host owns project history, jobs and measurements. CLI and MCP share
the same operations. PsychoScript scripts see only bounded project operations
and asset IDs — no shell, no plugin loading.

## Facts first

- Cold start: call `capabilities` first. Filter by sound, role or effect with `query`, and include `session` for project assets. Read `describe` for
  tool capabilities: operation names, input schemas (required fields and
  optional inputs such as `query?` and `session`), `music` helper signatures
  and local-only CLI commands. Run `guide` with no topic to list topics, then
  `guide design` for sound identity and `guide instruments` for instrument
  design and selection. Use `workflow` for the
  evidence loop, `lab` for modeling primitives and host status, and
  `status {session}` when resuming. `guide metrics` explains quantities, signs
  and missing measurements. Test a custom source, stock chain, preset or
  scanned CLAP or VST3 device with `probe` before committing.
  Compare written parts in `layers`, then use `contribution` to audition a
  track, return or insert in the context of the full mix.
  Use `audibility` for numeric evidence of a buried part or return and
  `vocalSpace` to compare central occupancy in verses and hooks. See
  `guide vocals` and `guide drums`. `help phase` and `help transients`
  include concrete request examples.
  Capabilities: run `soundloop describe` (machine-readable): `tools`
  (operation names + input schemas), `music` (helper signatures and return
  shapes) and `local` CLI-only commands. Call `schema` for the exact score and
  `script` return JSON Schema; unknown fields are rejected. `device {}` lists
  stock device types, params and summaries; unknown types error with
  `UNKNOWN_DEVICE`. Never guess names.
- Checks when changing Soundloop itself: `tools/check-blood` and
  `tools/check-candidate`. Never bounce a user's project without a request.
- Musical time: bars start at 1; ranges exclude the end. Integer ticks, 960
  per quarter note; a note's `at` is relative to its pattern. `bpm` and
  4/4 are defaults. With `tempoMap` or `meterMap`, use the score-aware
  `music.barTick(bar,score)` and `plan`, not constant-BPM arithmetic.
  `sections` can name musical roles. Honor explicit intent over conventions.
- Revisions: edits validate against a base revision, commit atomically.
  Snapshot A before editing, name B after; restore creates a new revision.
  A stale base returns `STALE_REVISION`. Diffs show by ID, e.g.
  `drop-bass/answer: +240 ticks`.
- Errors: CLI stderr and MCP `structuredContent.error` give `code`,
  `message`, the offending `entity`/`entities`, `expected`, `actual` and
  `suggestions`. `OVERLAPPING_NOTES` lists every same-pitch overlap (up to 25)
  with track, pattern, note, clip, bar and a fix; correct them in one edit.
- Measurements: keep project facts, measured features and estimates separate;
  `unknown` is never a pass. Warnings cite shared rules (metric, threshold,
  reason): run `rules`. Name section intent in `impact` or
  `review.sectionIntents` so deliberate quiet or steady sections aren't
  judged as failed lifts.
- Availability is not readiness. `lab.plugins.installed` reports host
  binaries present; `inventoryState` distinguishes unscanned, invalid and scanned inventories;
  `inventoryEntries` is historical and `supportedEntries` counts digest-verified candidates; confirm playback using `probe`. CLAP and VST3 need their respective native hosts; VST3
  without its host and all LV2 entries are discovery-only. Plugin
  `scan-plugins` roots come from `SOUNDLOOP_PLUGIN_PATH` or the local
  `scan-plugins` CLI command, never agent path arguments; use
  `plugins.list`/`plugins.describe`/`plugins.state`. A `packages` result
  reflects only the host-configured registry (`SOUNDLOOP_REGISTRY`), not
  installed assets; an empty list is not proof a library is absent locally.
  `samples` searches project audio. Use `capabilities` with `session` for SFZ mappings. A preset, pack or plugin
  being present does not prove it fits the brief or sounds good; probe it.
  `status.ready` and `deliver.ready` cover technical checks only, not taste
  or listening.
  `freeze`/`thaw`, `preset.save`/`preset.list`/`preset.apply`, `generate`,
  `dsl`, `patches`/`patch`, `mix`, `timbre`, `palette`, `critique` and `master`
  exist. Use `kind:"bus"` in `edit` or `script`. For large CLI requests use
  `edit @request.json`, `--file request.json` or `--stdin`; `new` and `dsl`
  also take raw PsychoScript files, and `device stock.eq` / `patch <name>`
  take a bare word (CLI only; MCP always takes JSON). Genre palettes and template songs were removed; the
  taste reference is principles-only.
- For recorded takes use `audioClips` (comp lanes, fades, warp) and
  `consolidate`. For SFZ instruments use `stock.multisampler` with exactly one
  of `preset`, inline `sfz`, locked `pack` or SFZ `asset`; see
  [sound design](references/sound-design.md) for valid examples. There is no speaker
  playback: `transport.*` works only with device `offline` or `null`; judge audio
  from rendered files.
- Use `reference` for a supplied mix and `vocal` for an isolated vocal
  with an optional bed. For DAW handoff use `dawproject` with `includeStems`
  if there are audio clips or non-portable processors. `pack` retains
  Soundloop's editable source and history. For recorded takes use `diagnose`
  and `denoise`, then `asset.adopt`; `encode` makes a verified AAC/MP3 copy;
  `film` makes a self-contained stem/cue ZIP of aligned 48 kHz float WAVs
  named by content digest plus `cues.json` timeline metadata (drop-frame is
  only available at 30000/1001 or 60000/1001). `encode` needs local FFmpeg
  via `SOUNDLOOP_FFMPEG` or PATH and verifies decoded output before publishing.

## Design-first instrument choice

Design sound before writing parts. Start from the brief, `capabilities`,
`guide design` and `guide instruments`.

For realistic acoustic instruments, prefer recordings when the user allows
external material: check the licence and ask before large downloads. Use `dsl`
(PsychoScript) for synths, textures, effects and special colours, or when no
recordings are allowed. Offer the user the choice; `guide acoustic` has the
details.

Every project has at least one brief-specific signature sound (usually the
hook, low end or drums): an authored or adapted `dsl` voice, or a chosen and
shaped recorded instrument. Probe it across register and velocity before
arranging. For measured behaviour with tested examples use `guide resonance`
(waveguide, svf), `guide envelopes` (adsr, legato, note endings),
`guide budget` (operations, polyphony), `guide acoustic` (winds, noise) and
`guide sections`; [DSP primitives](../../docs/dsp.md) has the full tables.
Copyable `dsl` starter (trim to the brief; `dsl` compile-checks it,
`lab` lists modeling primitives, return `[left,right]` from `voice` for
stereo):

```js
const params = {
  cutoff: { default: 1200, min: 80, max: 12000, unit: "Hz" },
  drive:  { default: 0.6,  min: 0,  max: 4,     unit: "x" },
}
const state = { phase: 0 }
const delays = { flt: 8 }
function voice(v, p, s, d) {
  s.phase = fract(s.phase + v.freq / v.sr)
  const x = saw(s.phase, v.freq / v.sr)
  const y = svf(d.flt, x, p.cutoff, 0.35, 0)
  return Math.tanh(y * (1 + p.drive * 3)) * adsr(v, 0.005, 0.15, 0.6, 0.25) * v.vel
}
```

- **Patches are reading references.** `patches`/`patch` return built-in
  sources for synthesis techniques (FM, additive, modal, Karplus-Strong,
  formant, wavefolding, granular-style delay clouds). Read them, then adapt
  character, envelope and partials in your own `dsl` voice rather than
  leaving one unchanged as your signature.
- **Stock FX for mix and master.** `stock.eq`, `stock.compressor`,
  `stock.saturation`, `stock.reverb`, `stock.delay` and the rest of
  `device {}` handle mixing and mastering; `generate` makes original
  one-shots, wavetables and impulses.
- **Stock SFZ presets are references or placeholders.** `stock.keys`,
  `stock.kit`, `stock.strings`, `stock.winds`, `stock.brass` on
  `stock.multisampler` and inline `gen/` SFZ use procedurally generated
  samples, not recordings. Use them only when the brief asks for them or a
  sound is not needed, and never claim their quality until probed (and
  listened to where possible).

Only use external sample libraries, SFZ packs or assets, plugins, downloads or
user-supplied material when the brief or user permits them. Do not scan
plugins, install packages, download banks or ask for outside setup
unrequested. If a needed capability is absent, report the gap (IDs and
versions) rather than substituting silently.

Paths: host state lives under `.soundloop/` or `$SOUNDLOOP_HOME`, with
sessions in `sessions/<id>`, digest assets in `sessions/<id>/assets/<sha256>`,
exports in `sessions/<id>/exports/`, packages in `packages/`, plugin inventory
in `plugins/inventory.json`, native hosts in `plugins-build/` and presets in
`presets/`. Resolve an export with `artifact-path SESSION ARTIFACT_ID`. MCP
takes IDs; local `new`, `import`, `unpack`, `scan-plugins` and
`artifact-path` take paths. Local `import` supports SFZ plus relative WAV/FLAC files.
Use `soundfont-list` and `soundfont-import` locally for SF2/SF3 conversion.
Use `sfz.import` with project hashes or generated names over MCP.

## Studio-quality bar (non-negotiable)

Every deliverable is finished studio work, not a demo. All five pillars must be
addressed before `deliver`:

1. **Sound design:** intentional, layered, brief-specific timbre. Use
   crafted synthesis or well-chosen recordings with expressive articulation,
   velocity/register response and texture; no generic raw defaults or untouched presets as a
   signature sound.
2. **Effects:** purposeful, gain-staged, musically timed FX chains. Saturation,
   modulation, EQ shaping and dynamics serve the arrangement, with no mud,
   clicks, ringing, aliasing or uncontrolled noise.
3. **Mixing:** clean frequency separation, disciplined sub/low end, dynamic
   contrast, headroom, sidechain/masking clarity and a clear stem hierarchy.
   Fix gain staging and sources before limiting.
4. **Mastering:** hit the brief's target loudness (LUFS) and loudness range
   (LRA), obey the true-peak ceiling with margin, keep tonal balance
   translating across playback systems, and verify the exact delivered WAV.
5. **Spatial & stereo spacing:** intentional stereo image, front-to-back depth
   (direct sound, early reflections, reverb/delay tail separation), crisp pan
   placement and verified mono compatibility. Keep sub/low end centered and
   measure width, correlation and mono fold-down loss.

## Working loop

1. Inspect before editing: head revision, inventory, previous renders.
   State the intended foreground, contrasts, space and constraints in the
   brief, and read `guide design` for the design playbook. Choose
   recordings or `dsl` for each sound with the user, and test featured sounds
   across register and velocity with `probe` before arranging. Listen for or measure differences between attack,
   sustain and release. Choose a change to test rather than a target score.
2. One decision per change set: stage all edits against the same base,
   commit once. Stale or failed edits leave the project untouched.
3. **Score first.** Before the first bounce, run `preflight` with a read-only
   PsychoScript check for the brief. Compare intentional returns with
   `arrangement`. Fix missing attacks, unintended repeats or competing roles
   in the score first. See [score and listening checks](references/score-first.md).
4. After each authorized preview, inspect `sheet` (included in `review`).
   Open the PNG or use the numeric peak/RMS bins. Look for level plateaus,
   gaps, missing attacks and unexpected tails; check the spectrogram against
   the intended register changes. Text-only MCP clients can request
   `textOnly:true` and inspect `sheet.spectrogram.timeline`. Don't claim
   visual or auditory review from IDs or measurements.
5. Test the intended entrance on a short preview: `impact`, `transients`,
   `masking`, `translation`, then `audition` where audio input is supported.
   A loudness pass does not demonstrate musical impact.
6. Read `review.findings`. Follow `nextTools` to isolate the cause, then
   change one thing and compare the same window. Keep intentional deviations
   and explain why. `review.source` can evaluate the brief against the
   measurements without blocking technical delivery. Verify the artifact ID
   before using a result. Never promote a partial render.
7. Missing capability: report the gap (IDs and versions) instead of silently
   substituting.
8. Two options that meet the technical brief but differ in taste: preserve
   both for audition rather than optimizing a proxy indefinitely.
9. Final revision: `preflight` → full `bounce` → `review` → `verify` →
   `deliver`. Use `status` for missing steps. If `master` or another edit
   changes the revision, repeat on the new head. Deliver only the exact WAV
   identified in a ready receipt; distinguish technical readiness from taste.

For mixing and mastering, aim for one release across playback systems unless
the user requests variants. Run `translation` with `detailed:true` on the
passage to compare tones, peaks and level loss across playback profiles.
Trace exposed notes with `mix {monoTones:true}` and
`contribution` before adjusting the master. Follow the cross-playback steps
in [mix](references/mix.md). Device listening remains unknown until tested.

## Playbooks

Read only the relevant reference:

| Task | Reference |
|---|---|
| Start a project, set tempo, draft a motif | references/start-and-compose.md |
| Check the written score, then test how a section lands | references/score-first.md |
| Map a genre brief or reference to a section plan | references/genre-and-arrangement.md |
| Inspect, snapshot and vary a patch | references/sound-design.md |
| Check routing, kick/bass timing, gain, mono, masking | references/mix.md |
| Master, verify targets on the export, deliver | references/master-and-deliver.md |
| Give the track taste, a signature sound and voice-leading | references/taste-and-sound-identity.md |

Acceptance bar: a fresh text-only agent with the brief, `describe` output and
local assets delivers A/B audio, describes the edit and restores either
version without reading source code or consulting an external model. The A/B
must differ by deliberate musical choices, not just parameter noise: see
references/taste-and-sound-identity.md.
