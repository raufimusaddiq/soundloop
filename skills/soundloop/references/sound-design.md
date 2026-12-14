# Sound design

Inspect parameters, snapshot the patch, vary exactly one control, and compare
level-matched previews.

## Inputs

- Target device/track ID (from the score or `plugins.list`).
- The musical intent to serve (e.g. "darker drop bass"), not a parameter
  number.

## Tool calls

1. `plugins.list` for format, version, ports, headless capability.
2. `devices.describe({id, query})` for parameter IDs, labels, units, ranges,
   defaults, current values, discrete choices, automation support. Page large
   lists. Never guess parameter names; bind automation to instance and
   parameter IDs, never display names.
3. Snapshot the current patch (versioned blob; loading a preset leaves project
   automation intact).
4. Vary one control. Render a one-shot or short range twice: solo and in
   context, loudness-matched.
5. Accept physical units only where the adapter supplies a conversion; step
   discrete controls. Unsupported LFO/envelope routing → editable lane or
   `UNSUPPORTED` with the missing capability.
6. Keep ordered insert chains and bus sends intact; test sidechain routing
   when the patch feeds a compressor key.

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