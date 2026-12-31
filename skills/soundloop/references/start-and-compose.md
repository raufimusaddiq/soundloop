# Start and compose

Inspect the project and inventory, set tempo, draft a motif, prove it with a
two-bar preview.

## Tool calls

1. Cold start: run `soundloop describe`, `soundloop guide`, then
   `soundloop help TOOL` (or MCP `tools/list` and `tools/call`; local
   `describe`, `help`, `new` and `artifact-path` are not MCP tools). Start
   with `soundloop new examples/drop.js` or your own score file (PsychoScript
   or plain JSON). In MCP, use `create` with a PsychoScript `source` or omit
   it for an empty session; do not call `status` or `probe` before a session
   exists. Use `read` with the returned `session` ID to get the head
   `revision` and `score`. When resuming, `status {session}` reports
   `revision` (not a head field) and `read` resolves named snapshots.
2. Set tempo and meter on the score. For variable timing supply `tempoMap` and
   `meterMap` at creation or replace either array with `edit` or `script`.
   Bars start at 1; 960 ticks per quarter; ranges exclude the end. Change
   meter only on a bar line of the preceding meter. Declare authored
   `sections` if known; `music.barTick(bar,score)` follows meter changes while
   `music.bar(bar)` assumes 4/4. Use `audioClips` for imported takes: frame
   anchors stay fixed, tick anchors follow tempo; check comp lanes, fades and
   warp before `consolidate`.
3. Draft a motif as a pattern: notes have `id`, `at` (pattern-relative
   ticks), positive `duration`, `pitch` (C4 = 60) and `velocity`. `schema`
   has exact entity fields and `describe.music` has helper signatures, options
   and returns for harmony, scales, swing, humanize, groove, strum, voice
   leading and modulation. Place clips on tracks (`pattern`, `at`, `repeats`,
   `transpose`). Edit against one base revision with `edit` or `script`; `diff`
   lists changed fields by kind and ID.
4. Run `preflight` against this revision. Write the check in PsychoScript
   from the brief, then fix the score or explain deliberate exceptions
   ([score-first.md](score-first.md)). For section comparison pass all three
   bar arguments (`fromBar`, `untilBar`, `againstBar`); a custom check
   returning `false`, `{"ok":false}` or `{"pass":false}` blocks delivery,
   while `reconsider:true` is advisory.
5. Render a two-bar preview from the new revision with `bounce` (e.g.
   `fromFrame`/`untilFrame` or `maxSeconds`); analyze it with `inspect`.
   For frame math use `plan` or `music.barTick`/`music.tickToFrame` with
   the score's tempo and meter maps, not constant-BPM arithmetic.

## Stopping conditions

- Preview renders, measurements are sane, notes are editable → done.
- Missing package or capability → report the gap (IDs, versions), stop;
  do not install, scan or substitute outside the brief. If the brief already
  asks for synthesis with no external assets, proceed without asking again at
  every instrument.
- Preset, pack or plugin is present but untested → availability only; probe
  before treating it as usable, and never equate `ready` with taste.
- Two motifs both fit the brief → keep both, audition, do not over-tune.

## Outputs

- Instrument choice, the brief-specific `dsl` voice or recordings used, and
  why any placeholder or external source was chosen or explicitly authorized.
- Editable pattern/clip IDs and the motif's musical description in ticks and
  bars (e.g. "bar 9 starts at frame 720000 at 128 BPM/48 kHz").
- Two-bar preview WAV ID plus its `inspect` measurements. For a local file
  path use `soundloop artifact-path SESSION ID --raw`; MCP-only clients return
  the ID and ask the host to resolve it. Mark unheard audio `unlistened`.
- Next hypothesis for the arrangement playbook.
