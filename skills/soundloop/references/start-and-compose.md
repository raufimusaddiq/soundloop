# Start and compose

Inspect the project and inventory, set tempo, draft a motif, prove it with a
two-bar preview.

## Inputs

- Brief or reference (genre, tempo, mood, length).
- Session or project to open; `describe` output for available operations.
- Inventory from `packages` (search the host registry; `engine` lists local UAPMD binaries).
- `schema` output for exact score and `script` return fields; `describe`'s `music` section for helper signatures.

## Tool calls

1. Open/attach the session; read the score and head revision with `read` (omit
   `revision` for head; it returns `{revision, score}`).
2. Check inventory with `packages`; install pinned artifacts with `install`,
   then lock them with `ensure` (offline afterwards; report gaps, do not guess).
   Plugin hosting is CLAP-only (VST3/LV2 report `UNSUPPORTED`); `plugins.list`/
   `plugins.describe` query the host-configured scan inventory (roots come from
   host config such as `SOUNDLOOP_PLUGIN_PATH` or the local `scan-plugins`
   command, never path arguments). Otherwise use stock devices from `device`
   or custom `dsl` sources checked with `dsl`.
3. Set tempo and meter on the score. Bars start at 1; 960 ticks per quarter;
   ranges exclude the end.
4. Draft a motif as a pattern: notes with `id`, `at` (ticks, pattern-relative),
   positive `duration`, `pitch` 0–127 (C4 = 60), `velocity` 1–127. Call
   `schema` for the exact entity fields; unknown fields are rejected.
   Music helpers (`describe.music` has signatures and return shapes):
   - `music.chord(symbol, {duration?, octave?, inversion?, voicing?})` →
     Note[] at tick 0 (default 960 ticks, close voicing); qualities include
     major, m, 7, maj7, 6, 6/9, 9, 11, 13, add9, add11, m9, m11, maj9,
     dim7, m7b5, aug, sus2, sus4, 7sus4; voicings close/open/drop2/spread.
   - `music.note("D3", {duration?, velocity?})` → single Note at tick 0.
   - `music.scale(tonic, mode)` → 15-note Note[] over two octaves on eighth
     notes (i*480 ticks); tonic accepts pitch class "F", note name "F3" or
     MIDI number 53.
   - `music.bar(bar)` → tick (bar 1 = 0, 3840 ticks/bar).
   - `music.barTick(bar, score)` → tick honoring `meterMap` (4/4 → 3/4 → 4/4);
     same as `music.bar` when the meter is 4/4.
   - `music.swing(notes, ratio?)` delays offbeat eighths (ratio 0..0.5,
     default 1/3).
   - `music.humanize(notes, seed, {atTicks?, velocity?}?)` deterministic
     seeded timing/velocity spread (defaults 12 ticks, 6 velocity).
   Materialize once (rendering never randomizes).
5. Place clips on tracks (pattern, tick, repeats, transpose). Edit with
   `edit` or `script` against one base revision; `diff` shows by ID.
6. Run `preflight` against this revision. Write the check in PsychoScript
   from the brief, then fix the score or explain deliberate exceptions
   ([score-first.md](score-first.md)).
7. Render a two-bar preview from the new revision with `bounce` (e.g.
   `fromFrame`/`untilFrame` or `maxSeconds`); analyze it with `inspect`.

## Stopping conditions

- Preview renders, measurements are sane, notes are editable → done.
- Missing package or capability → report the gap (IDs, versions), stop.
- Two motifs both fit the brief → keep both, audition, do not over-tune.

## Outputs

- Editable pattern/clip IDs and the motif's musical description in ticks and
  bars (e.g. "bar 9 starts at frame 720000 at 128 BPM/48 kHz").
- Two-bar preview WAV ID plus its `inspect` measurements.
- Next hypothesis for the arrangement playbook.
