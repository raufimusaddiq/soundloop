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

## Start, resume, recover, hand off

- Empty project: `capabilities {"query":"bass"}` (substitute the requested
  role), `schema` for score/edit shape, `guide` then `guide instruments`
  and `guide design`. Use `patches {query}` and `device {}` for actual
  names. CLI: `soundloop describe`, `soundloop help TOOL`. MCP:
  `tools/list`, then `tools/call`; `describe`, `help`, `new` and
  `artifact-path` are local-only, so use `tools/list`, `guide`, `schema`,
  `capabilities` and `create` there. Skip `status` and `probe` until a
  session exists. For setup only, report inventoryState, inventoryEntries
  and supportedEntries without running a plugin. Once authorized, probe
  before relying on a device. A render cannot establish how it sounds.
- Resume: `status {session}` and `read {session}`. `status` has
  `revision`, not a head field or snapshot list. After a timeout on an
  authorized `edit`, if the exact request is available, resend it unchanged
  (same `session`, `base`, `requestId`, payload). Read head again: replay
  returns the original result, which may no longer be head. For
  `STALE_REVISION` or `CONFLICT`, inspect `diff` and coordinate; never
  retry a restore against another writer's head automatically.
  `read {session,snapshot:"A"}` resolves a named snapshot; `snapshot
  {session,name}` can replace an existing name, so use a unique name.
  `restore {session,base:approvedHead,requestId:freshId,name:"A"}` creates a
  revision; diff it against A and restore only when head is still the expected
  base.
- Final: after the last committed change run `preflight` with the brief, full
  `bounce`, `review` (`textOnly:true` for text clients), then `verify`
  with the agreed true peak, LUFS interval,
  duration and ending, then `deliver` on the same WAV ID. Require
  `ready:true`. Pass all agreed limits as `deliver.expectedLimits` and
  check that the score and audio revisions match. Repeat the same `groove`
  and `phrasing` options across preflight, critique and review. Re-run after any edit or master.
  CLI: `soundloop artifact-path SESSION WAV_ID --raw` using
  `deliver.artifact.id`; without `--raw` it prints a `<home>` display path.
  MCP-only: return the session, revision, ID and name; ask the host to resolve
  the path. Mark unheard audio `unlistened`; a technical receipt is not
  creative approval.

## Performance tools (0.3.1)

Check `help TOOL` or the MCP schema for each operation.

- `transcribe` drafts a pattern from an isolated melody, taps or beatboxing.
  Inspect pitches and timing before editing. `prosody` locates stresses and
  pauses; supply an English transcript for estimated word timing.
- Vary a phrase with `music.motif(notes, options)` or `motif`. Label hand,
  wind and mono tracks for `playability`. Check `groove-audio` on two
  rendered tracks alongside the written groove. Use `pairCheck:true` for
  a preview and possible frequency conflicts.
- `sounds {query}` searches procedural presets. To make a sampler asset,
  use `generate` with `session`, `base`, `requestId`, `kind:"oneshot"`,
  `sound:"finger_snap"` and a fixed `seed`. Omit `source` for this route.
  Check `meta.frames` for the actual duration including the tail.
- `device stock.physical` lists 16 pitched models and seven kits.
  `match-modes` fits a voice from a single ringing hit. Always `probe`
  before arranging. `room` creates a separate stereo WAV from track taps.
- Use `perceptual` on sustained sounds, repeated hits, stereo or impulse
  responses. Use `loop-check` on the exact loop export. A measurement
  cannot establish whether a performance feels right.
- For level-dependent EQ try `stock.dynamicEq` with `band3Enabled:1`.
  For attack and tail balance use `stock.transientShaper`. Set these
  inserts when opening the chain. For damaged 48 kHz WAVs, `repair`
  exports a separate result with mode `declip` or `decrackle`.
  Compare before `asset.adopt`; neither mode recovers the original take.

## Project rules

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
  `message`; some add `entity`/`entities`, `expected`, `actual`,
  `suggestions` and bounded records with `total` and `truncated` when long.
  `OVERLAPPING_NOTES` identifies same-pitch overlaps; read every returned
  record, expand repeated clips and check all same-pitch intervals on each
  track, then fix them together in one edit. Failed edits leave head unchanged.
- Measurements: keep project facts, measured features and estimates separate;
  `unknown` is never a pass. Warnings cite shared rules (metric, threshold,
  reason): run `rules`. Name section intent in `impact` or
  `review.sectionIntents` so deliberate quiet or steady sections are not
  judged as failed lifts.
- Availability is not readiness: `inventoryState` distinguishes unscanned,
  invalid and scanned inventories; `inventoryEntries` is the current inventory
  count and `supportedEntries` counts digest-verified candidates. CLAP and
  VST3 need their hosts; LV2 is discovery-only. Readiness summaries in `lab`
  and `capabilities` describe the same scanned inventory as `plugins.list`
  and `plugins.describe`; an invalid or missing read is not a first scan.
  `packages` searches only `SOUNDLOOP_REGISTRY`; an empty list does not
  prove a library is absent. Probe an authorized device before relying on it;
  `status.ready` and `deliver.ready` cover technical checks, not taste or
  listening.
- For recorded takes use `audioClips` (comp lanes, fades, warp) and
  `consolidate`. For SFZ instruments use `stock.multisampler` with exactly one
  of `preset`, inline `sfz`, locked `pack` or SFZ `asset`; see
  [sound design](references/sound-design.md) for valid examples.
- Never bounce a user's project without a request.

## Design-first instrument choice

Design sound before writing parts (`guide design`, `guide instruments`). For
realistic acoustic instruments prefer recordings when the user allows external
material. Otherwise use
`dsl` for synths, textures, effects and special colours. Offer the user the
choice; `guide acoustic` has the details. Every project needs a brief-specific
signature sound (usually the hook, low end or drums): an authored or adapted
`dsl` voice or a shaped recorded instrument. [DSP primitives](../../docs/dsp.md)
has the tables.

Only use external sample libraries, SFZ packs or assets, plugins, downloads or
user-supplied material when the brief or user permits them. Do not scan
plugins, install packages, download banks or ask for outside setup unrequested.
If the brief already specifies synthesis and no external assets, proceed
without asking the same choice at every instrument. Report a missing capability
as a gap (IDs and versions).

Use `device:"offline"` (or `null`) for offline transport simulation; the
default hardware device returns `AUDIO_UNAVAILABLE`. Keep a transport loop
inside the rendered slot and judge audio from rendered files. No speaker
playback is implied, and probe or meter readings never establish a listening
verdict.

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
3. **Score first: written checks before bounce.** Before the first bounce, run
   `preflight` with a read-only PsychoScript check for the brief. Compare
   intentional returns with `arrangement`; pass all three section arguments
   `fromBar`, `untilBar` and `againstBar` for that comparison. Fix missing
   attacks, unintended repeats or competing roles in the score first. For
   rhythm, inspect two bars of anchor tracks, count competing fills, align bass
   with the beat and account for samples' internal attacks; parallel writers
   share one `groove` map. Pass optional `groove` to
   `preflight`/`critique`/`review` for written-timing evidence only: no
   automatic edits and no blocking unless a custom preflight returns
   `false`, `{"ok":false}` or `{"pass":false}`; `reconsider:true` is
   advisory. Do not humanize notes to pass a check; keep intentional swing,
   triplets, exact grid or deliberately uniform parts. Before writing a sparse
   score, reserve whole bars for the beat and count the lead and all replies
   together. Keep intentional repeats. Pass `phrasing` with explicit roles to
   `preflight`, `critique` and `review`; repeat the same options on every
   call. Read the bar map. `review.source` is advisory, including
   `{pass:false}`. See [subtractive review](references/subtractive-review.md)
   and [score and listening checks](references/score-first.md).
4. **Rendered evidence after an authorized preview.** Inspect `sheet` (included
   in `review`). Assess rendered percussion and check whether a tail covers a
   written rest. Check the WAV passage selected by
   `review.phraseAudio.audition`, and treat `phraseAudio` `unknown` as
   unknown.
   Open the PNG or use the numeric peak/RMS bins. Look for level plateaus,
   gaps, missing attacks and unexpected tails; check the spectrogram against
   the intended register changes. Text-only MCP clients can request
   `textOnly:true` and inspect `sheet.spectrogram.timeline`. Don't claim
   visual or auditory review from IDs or measurements. An audio critic must
   explicitly consume the rendered audio; if none is available, report the
   review as `unlistened`.
5. Test the intended entrance on a short preview: `impact`, `transients`,
   `masking`, `translation`, then `audition` where audio input is supported.
   A loudness pass does not demonstrate musical impact. A rendering tool is
   not a listening judgment; linear playback profiles cannot reproduce a
   specific device.
6. Read `review.findings`. Follow `nextTools` to isolate the cause, then
   change one thing and compare the same window. For level changes, subtract
   `raw` values (B minus A). When `matched:true`, `delta` includes
   `applied.gainDb` on B. Keep intentional deviations
   and explain why. `review.source` can evaluate the brief against the
   measurements without blocking technical delivery. Verify the artifact ID
   before using a result. Never promote a partial render.
7. Missing capability: report the gap (IDs and versions) instead of silently
   substituting.
8. Two options that meet the technical brief but differ in taste: preserve
   both for audition rather than optimizing a proxy indefinitely.
9. Final revision: `preflight` → full `bounce` → `review` → `verify` →
   `deliver`. Use `status` for saved evidence and missing steps, then repeat
   the brief's original checks after any change; a weaker later test does not
   replace an earlier failure. If `master` or another edit changes the
   revision, repeat on the new head. Deliver only the exact WAV identified in
   a ready receipt; distinguish technical readiness from taste.

## Migration notes

- Legacy `generate` scripts using `function voice` or `function process`
  must return a bounded sample array; alternatively render the voice/effect on
  a track and adopt the WAV. `dsl` alone only checks a definition.
- Clip and multisampler paths accept mono/stereo WAV/FLAC; check multichannel
  FLAC early, choose an explicit channel mapping, preserve originals and verify
  an audible-length excerpt.
- Point `SOUNDLOOP_HOME` at a real directory, not a symlink. Preserve package
  credit lists separately and inspect standalone DAWproject metadata before
  sharing.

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
