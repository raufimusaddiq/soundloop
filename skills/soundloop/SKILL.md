---
name: soundloop
description: "Agent-native audio workstation playbooks. Use when working in a Soundloop project to compose, edit, render, analyze, mix, master or deliver music: project setup, genre briefs, sound design, mixing, mastering and handoff."
---

# Soundloop

A persistent, editable music project: the agent composes, renders, critiques,
revises and hands it to a producer. The agent supplies the musical reasoning;
the native `soundloop` host owns project history, jobs and measurements. CLI and MCP share
the same operations. PsychoScript scripts see only bounded project operations
and asset IDs: no shell, no plugin loading.

- Musical time: bars start at 1; ranges exclude the end. Integer ticks, 960
  per quarter note; a note's `at` is relative to its pattern. An empty session
  starts at 128 BPM in 4/4. With `tempoMap` or `meterMap`, use the score-aware
  `music.barTick(bar,score)` and `plan`, not constant-BPM arithmetic.
  `sections` can name musical roles. Honor explicit intent over conventions.
- Revisions: edits validate against a base revision, commit atomically.
  Snapshot A before editing, name B after; restore creates a new revision.
  A stale base returns `STALE_REVISION`. `diff` returns `changes` with
  `kind`, `id`, `path`, `op`, `from` and `to`, for example
  `{"changes":[{"kind":"pattern","id":"lead","path":"notes.l1.duration","op":"change","from":960,"to":480}]}`;
  `affected` lists the mixer nodes touched.
- Errors: CLI stderr and MCP `structuredContent.error` give `code` and
  `message`; some add `entity`/`entities`, `expected`, `actual` and
  `suggestions`. `OVERLAPPING_NOTES` names the first same-pitch overlap
  (pitch, track, tick, pattern and note IDs) and counts the rest; fix them in
  one edit.
- Measurements: keep project facts, measured features and estimates separate;
  `unknown` is never a pass. Warnings cite shared rules (metric, threshold,
  reason): run `rules`. Name section intent in `impact` or
  `review.sectionIntents` so deliberate quiet or steady sections are not
  judged as failed lifts.
- Availability is not readiness: `inventoryEntries` is the current inventory
  count and `supportedEntries` counts digest-verified candidates. CLAP and
  VST3 need their hosts; LV2 is discovery-only. `packages` searches only
  `SOUNDLOOP_REGISTRY`; an empty list does not prove a library is absent.
  Probe before relying on a device; `status.ready` and `deliver.ready` cover
  technical checks, not taste.
- For recorded takes use `audioClips` (comp lanes, fades, warp) and
  `consolidate`. For SFZ instruments use `stock.multisampler` with exactly one
  of `preset`, inline `sfz`, locked `pack` or SFZ `asset`; see
  [sound design](references/sound-design.md) for valid examples.
- Never bounce a user's project without a request.

## Design-first instrument choice

Design sound before writing parts (`guide design`, `guide instruments`). For
realistic acoustic instruments prefer recordings when the user allows external
material: check the licence and ask before large downloads. Otherwise use
`dsl` for synths, textures, effects and special colours. Offer the user the
choice; `guide acoustic` has the details. Every project needs a brief-specific
signature sound (usually the hook, low end or drums): an authored or adapted
`dsl` voice or a shaped recorded instrument. [DSP primitives](../../docs/dsp.md)
has the tables.

Only use external sample libraries, SFZ packs or assets, plugins, downloads or
user-supplied material when the brief or user permits them. Do not scan
plugins, install packages, download banks or ask for outside setup unrequested.
Report a missing capability as a gap (IDs and versions).

Use `offline` or `null` for `transport.swap`. The default hardware device
returns `AUDIO_UNAVAILABLE`. Judge audio from rendered files.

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
   across register and velocity with `probe` before arranging. Compare
   attack, sustain and release. Pick one change to test.
2. One decision per change set: stage all edits against the same base,
   commit once. Stale or failed edits leave the project untouched.
3. **Score first.** Before the first bounce, run `preflight` with a read-only
   PsychoScript check for the brief. Compare intentional returns with
   `arrangement`. Fix missing attacks, unintended repeats or competing roles
   in the score first. For rhythm, inspect two bars of anchor tracks, count
   competing fills, align bass with the beat and account for samples' internal
   attacks; parallel writers share one `groove` map. Pass optional `groove`
   to `preflight`/`critique` for written-timing evidence only: no automatic
   edits and no blocking unless custom `source` requests it. Do not humanize
   notes to pass a check; keep intentional swing, triplets or exact grid, and
   assess the rendered percussion. Before writing a sparse score, reserve whole
   bars for the beat. Count the lead and all replies together. Keep intentional
   repeats and check whether a tail covers a written rest. Try removing a part
   before adding one. Pass `phrasing` with explicit roles to `preflight`,
   `critique` and `review`; repeat the same options on every call. Read the
   bar map and check the WAV passage selected by `review.phraseAudio.audition`.
   See [subtractive review](references/subtractive-review.md) and
   [score and listening checks](references/score-first.md).
4. After each authorized preview, inspect `sheet` (included in `review`).
   Open the PNG or use the numeric peak/RMS bins. Look for level plateaus,
   gaps, missing attacks and unexpected tails; check the spectrogram against
   the intended register changes. Text-only MCP clients can request
   `textOnly:true` and inspect `sheet.spectrogram.timeline`. Don't claim
   visual or auditory review from IDs or measurements. An audio critic must
   explicitly consume the rendered audio; if none is available, report the
   review as `unlistened`.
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
| Test a full section by subtracting foreground and answers | references/subtractive-review.md |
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
