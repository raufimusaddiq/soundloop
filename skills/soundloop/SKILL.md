---
name: soundloop
description: Agent-native audio workstation playbooks. Use when working in this repo to compose, edit, render, analyze, mix, master or deliver a Soundloop music project — project setup, genre briefs, sound design, mixing, mastering and handoff.
---

# Soundloop

A persistent, editable music project: the agent composes, renders, critiques,
revises and hands it to a producer. The agent supplies the musical reasoning;
the Bun host owns project history, jobs and measurements. CLI and MCP share
the same operations. PsychoScript scripts see only bounded project operations
and asset IDs — no shell, no plugin loading.

## Facts first

- Start with `guide` for production decisions and `workflow` for the evidence
  loop. Use `status {session}` when resuming a project. `guide metrics`
  explains quantities, signs and missing measurements.
  `lab` lists modeling primitives and performance controls. Test a custom
  source, stock chain or scanned CLAP or VST3 device with `probe` before committing.
  Compare written parts in `layers`, then use `contribution` to audition a
  track, return or insert in the context of the full mix.
  Use `audibility` for numeric evidence of a buried part or return and
  `vocalSpace` to compare central occupancy in verses and hooks. See
  `guide vocals` and `guide drums`. `help phase` and `help transients`
  include concrete request examples.
  Capabilities: run `bun run soundloop describe` (machine-readable): `tools`
  (operation names + input schemas), `music` (helper signatures and return
  shapes) and `local` CLI-only commands. Call `schema` for the exact score and
  `script` return JSON Schema; unknown fields are rejected. `device {}` lists
  stock device types, params and summaries; unknown types error with
  `UNKNOWN_DEVICE`. Never guess names.
- Checks: `bun run typecheck` and `bun run test:tear`. Never bounce or monitor
  a user's project without a request.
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
- Check `lab` before choosing a plugin. CLAP and VST3 need their respective
  native hosts; VST3 without its host and all LV2 entries are discovery-only.
  `plugins.scan` roots are configured by the host (e.g.
  `SOUNDLOOP_PLUGIN_PATH` or the local `scan-plugins` CLI command), never by
  agent path arguments; use `plugins.list`/`plugins.describe`/`plugins.state`.
  `freeze`/`thaw`, `preset.save`/`preset.list`/`preset.apply`, `generate`,
  `dsl`, `patches`/`patch`, `mix`, `timbre`, `palette`, `critique` and `master`
  exist. Use `kind:"bus"` in `edit` or `script`. For large CLI requests use
  `edit @request.json`, `--file request.json` or `--stdin`; `new` and `dsl`
  also take raw PsychoScript files, and `device stock.eq` / `patch <name>`
  take a bare word (CLI only; MCP always takes JSON). Genre palettes and template songs were removed; the
  taste reference is principles-only.
- For recorded takes use `audioClips` (comp lanes, fades, warp) and
  `consolidate`; for SFZ instruments use `stock.multisampler`. Check asset
  and pack availability first. For playback use `transport.swap` then
  `transport.play` in a persistent MCP host; offline rendering is independent.
- Use `reference` for a supplied mix and `vocal` for an isolated vocal
  with an optional bed. For DAW handoff use `dawproject` with `includeStems`
  if there are audio clips or non-portable processors. `pack` retains
  Soundloop's editable source and history. For recorded takes use `diagnose`
  and `denoise`, then `asset.adopt`; `encode` makes a verified AAC/MP3 copy;
  `film` makes a self-contained stem/cue ZIP of aligned 48 kHz float WAVs
  named by content digest plus `cues.json` timeline metadata (drop-frame is
  only available at 30000/1001 or 60000/1001). `encode` needs local FFmpeg
  via `SOUNDLOOP_FFMPEG` or PATH and verifies decoded output before publishing.

## Working loop

1. Inspect before editing: head revision, inventory, previous renders.
   State the intended foreground, contrasts, space and constraints in the
   brief. Test featured sounds across register and velocity with `probe`
   before arranging. Listen for or measure differences between attack,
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
