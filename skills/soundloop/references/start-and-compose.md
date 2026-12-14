# Start and compose

Inspect the project and inventory, set tempo, draft a motif, prove it with a
two-bar preview.

## Inputs

- Brief or reference (genre, tempo, mood, length).
- Session or project to open; `describe` output for available operations.
- Inventory from `packages.list` (installed instruments/effects).

## Tool calls

1. Open/attach the session; read the score (`project.head`).
2. Check inventory with `packages.list`; install what is missing with
   `packages.ensure` (offline afterwards; report gaps, do not guess).
3. Set tempo and meter on the score. Bars start at 1; 960 ticks per quarter;
   ranges exclude the end.
4. Draft a motif as a pattern: notes with `id`, `at` (ticks, pattern-relative),
   positive `duration`, `pitch` 0–127 (C4 = 60), `velocity` 1–127. Use
   `music.scale`, `music.chord`, `music.swing`, `music.humanize` for material;
   materialize once (rendering never randomizes).
5. Place clips on tracks (pattern, tick, repeats, transpose). Musical clips
   follow the tempo map; frame-anchored clips stay put.
6. Render a two-bar preview pinned to the new revision; inspect it.

## Stopping conditions

- Preview renders, measurements are sane, notes are editable → done.
- Missing package or capability → report the gap (IDs, versions), stop.
- Two motifs both fit the brief → keep both, audition, do not over-tune.

## Outputs

- Editable pattern/clip IDs and the motif's musical description in ticks and
  bars (e.g. "bar 9 starts at frame 720000 at 128 BPM/48 kHz").
- Two-bar preview WAV plus its `audio.inspect` measurements.
- Next hypothesis for the arrangement playbook.