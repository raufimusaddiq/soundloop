# Start and compose

Inspect the project and inventory, set tempo, draft a motif, prove it with a
two-bar preview.

## Inputs

- Brief or reference (genre, tempo, mood, length) and what external material,
  downloads, scans or installs it authorizes.
- Cold-start capability discovery: `describe` (tool input schemas, including
  optional `query?` and required `session` fields, `music` helpers and local
  CLI commands), `guide`, `guide design` and `guide instruments`, `workflow`, `lab`,
  `device {}`, `patches` and, only when authorized, `packages`.
- Session or project to open; `schema` output for exact score and `script`
  return fields; `describe`'s `music` section for helper signatures.

## Tool calls

1. Open/attach the session; read the score and head revision with `read` (omit
   `revision` for head; it returns `{revision, score}`).
2. Design sound before arranging. Run `capabilities`, `guide design`,
   `guide instruments`, `lab`, `patches` and `device {}`. For realistic
   acoustic instruments prefer recordings when the user allows external material
   (check the licence, ask before large downloads); use `dsl` for synths,
   textures, effects and special colours, or when no recordings are allowed.
   Offer the user the choice. Start a brief-specific `dsl` voice from the
   [sound design starter](sound-design.md) and compile it with `dsl`. Probe the
   signature sound (usually the hook, low end or drums) across register and
   velocity before arranging. Built-in `patches` are reading references for synthesis
   techniques to adapt, not defaults to leave unchanged; use stock FX
   (`stock.eq`, `stock.compressor`, `stock.saturation`, `stock.reverb`,
   `stock.delay`, ...) for mix and master; `generate` makes original material.
   Generated SFZ presets on `stock.multisampler` (`stock.keys`, `stock.kit`,
   `stock.strings`, `stock.winds`, `stock.brass`) and inline SFZ using `gen/`
   samples use procedurally generated samples, not recordings: treat them as
   references or placeholders only when the brief asks for them or a sound is
   not needed, and test them with `probe` before claiming any quality. See
   [sound design](sound-design.md) for valid examples.
   Only when the brief or user authorizes external material: check `packages`
   (searches the host-configured registry via `SOUNDLOOP_REGISTRY`; an empty
   result is not proof that no library exists locally), `install` pinned
   artifacts, then lock them with `ensure`; `samples` searches only imported
   project assets. Use `lab` before relying on a plugin: installed native hosts,
   scanned inventory and supported entries are separate facts. CLAP and VST3
   need their native hosts; VST3 without its host and all LV2 entries are
   discovery-only. `plugins.list`/`plugins.describe` query the host-configured
   inventory (roots come from `SOUNDLOOP_PLUGIN_PATH` or the local
   `scan-plugins` command, never agent path arguments). Do not scan, install,
   download or request outside setup unrequested; report gaps instead.
3. Set tempo and meter on the score. Bars start at 1; 960 ticks per quarter;
   ranges exclude the end. For variable timing supply `tempoMap` and
   `meterMap` at creation or replace either array with `edit` or `script`.
   Change meter only on a bar line of the preceding meter.
   `music.barTick(bar,score)` follows the meter,
   while `music.bar(bar)` assumes 4/4. Declare authored `sections` if known.
   Use `audioClips` for imported takes: frame anchors stay fixed, tick
   anchors follow tempo. Check comp lanes, fades and warp before using
   `consolidate`, which bakes the clip layer into a frame-anchored asset.
4. Draft a motif as a pattern: notes with `id`, `at` (ticks, pattern-relative),
   positive `duration`, `pitch` 0–127 (C4 = 60), `velocity` 1–127. Call
   `schema` for the exact entity fields; unknown fields are rejected.
   Music helpers (`describe.music` has signatures and return shapes):
   - `music.chord(symbol, {duration?, octave?, inversion?, voicing?})` →
     Note[] at tick 0 (default 960 ticks, close voicing); qualities include
     major, m, 7, maj7, 6, 6/9, 9, 11, 13, add9, add11, m9, m11, maj9,
     dim7, m7b5, aug, sus2, sus4, 7sus4; voicings close/open/drop2/spread.
   - `music.note("D3", {duration?, velocity?})` → single Note at tick 0.
   - `music.scale(tonic, mode)` → Note[] over two octaves plus the top tonic
     (15 notes for a seven-note mode) on eighth notes (i*480 ticks); tonic
     accepts pitch class "F", note name "F3" or
     MIDI number 53.
   - `music.bar(bar)` → tick (bar 1 = 0, 3840 ticks/bar).
   - `music.barTick(bar, score)` → tick honoring `meterMap` (4/4 → 3/4 → 4/4);
     same as `music.bar` when the meter is 4/4.
   - `music.swing(notes, ratio?)` delays offbeat eighths (ratio 0..0.5,
     default 1/3).
   - `music.humanize(notes, seed, {atTicks?, velocity?}?)` deterministic
     seeded timing/velocity spread (defaults 12 ticks, 6 velocity).
   - `music.groove(notes, template, amount?)` pocket micro-timing + velocity
     contour per 16th (`mpc16 dilla shuffle bossa neoSoul tightPush laidBack`).
   - `music.strum(chordNotes, {spreadMs?|spreadTicks?, direction?, velTilt?, curve?})`
     rolls simultaneous chord tones; `music.voiceLead(["Dm7","G7","Cmaj7"], {range?, style?})`
     returns one smooth voicing per chord; `music.phrase(notes, {arc?, accentBeats?,
     breatheTicks?, seed?})` shapes a line's dynamics (compose before `players`).
   - Notes may carry `articulation`, `legato`, `detuneCents`, `pan` and
     `expression:{bend,pressure,brightness}` curves (offsetTick from note
     start). Track lanes `{kind:"track",parameter:"cc1"|"cc11"|"cc64"|"pitchBend"}`
     (units "cc" 0..127, "semitones") play mod wheel, expression, sustain pedal
     and bend; build their points with `music.modulate`. A cc64 lane or
     `allowOverlap` on a track/pattern permits same-pitch overlap.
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
- Missing package or capability → report the gap (IDs, versions), stop;
  do not install, scan or substitute outside the brief.
- Preset, pack or plugin is present but untested → availability only; probe
  before treating it as usable, and never equate `ready` with taste.
- Two motifs both fit the brief → keep both, audition, do not over-tune.

## Paths

Host state defaults to `.soundloop/` (or `$SOUNDLOOP_HOME`): sessions in
`sessions/<id>`, digest assets in `sessions/<id>/assets/<sha256>`, exports in
`sessions/<id>/exports/`, packages in `packages/`, plugin inventory in
`plugins/inventory.json`, native hosts in `plugins-build/` and presets in
`presets/`. Resolve an export with `artifact-path SESSION ARTIFACT_ID`. MCP
takes IDs; local `new`, `import`, `unpack`, `scan-plugins` and
`artifact-path` take paths. Local `import` reads SFZ with its relative samples;
`sfz.import` accepts text referencing project hashes or `gen/` samples.
Use the local `soundfont-list` and `soundfont-import` commands for SF2/SF3.

## Outputs

- Instrument choice, the brief-specific `dsl` voice or recordings used, and
  why any placeholder or external source was chosen or explicitly authorized.
- Editable pattern/clip IDs and the motif's musical description in ticks and
  bars (e.g. "bar 9 starts at frame 720000 at 128 BPM/48 kHz").
- Two-bar preview WAV ID plus its `inspect` measurements.
- Next hypothesis for the arrangement playbook.
