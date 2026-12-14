# Sound design

Inspect parameters, snapshot the patch, vary exactly one control, and compare
level-matched previews.

## Inputs

- Target device/track ID (from the score or `device {}` catalog).
- The musical intent to serve (e.g. "darker drop bass"), not a parameter
  number.

## Tool calls

1. `device {}` lists all stock device types with one-line summaries and param
   names. External plugin hosting and `plugins.*` ops are planned, not
   available yet; `engine` only reports installed UAPMD binaries and
   `packages`/`install`/`ensure` search/lock host registry artifacts.
2. `device {type}` for the chosen stock device: parameter names, units,
   min/max ranges, defaults, automation support (`auto: true | "step"`), kind,
   channels, latency/tail and meters. Never guess parameter names; bind
   automation to device and parameter IDs, never display names.
3. Snapshot the current patch (`snapshot` then `restore` by name); load a
   different patch via `script`/`edit` against one base revision, leaving
   project automation lanes intact unless intentionally changed (`schema` has
   the automation fields).
4. Vary one control. Render a one-shot or short range twice with `bounce`
   (same revision pair, `fromFrame`/`untilFrame` or `maxSeconds`), solo and in
   context; level-match with `compare`.
5. Accept physical units only where `device {type}` supplies them; step
   discrete controls (`auto: "step"` requires step curves). Unsupported
   LFO/envelope routing → editable `automation` lane or `UNSUPPORTED` with the
   missing capability (`device {}` shows which stock devices exist).
6. Keep ordered insert chains and bus sends intact (`chains`/`sends` fields
   in `schema`); test sidechain routing when the patch feeds a compressor key
   (`key: {track, tap}` on the device).

## Stopping conditions

- One varied control produces the intended change, level-matched previews
  agree → done.
- Absent parameter, unsupported format, or crashed scan → identify the
  affected device; no silent replacement, no half-committed edit.
- Both variants fit the brief and differ in taste → preserve both for
  audition.

## Outputs

- Changed parameter ID with old → new value and unit.
- Solo and in-context previews, loudness-matched, same revision pair.
- Measurement deltas (level, tone bands, timing) between the two variants.
- Snapshot ID to restore the previous patch.