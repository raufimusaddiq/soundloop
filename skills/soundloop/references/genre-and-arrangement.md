# Genre and arrangement

Map a brief or reference to rhythm, instrumentation and phrase hypotheses;
return a section map with evidence and honest unknowns.

## Inputs

- Brief and/or reference track (metadata-free references are allowed).
- Current score and any prior renders to measure.

## Tool calls

1. Measure the reference (after importing it as an asset or bouncing a WAV
   ID): `inspect` for level (LUFS/true peak), tone (centroid, band splits at
   60/250/2000/6000 Hz), timing (onset offsets vs grid, autocorrelation tempo
   candidates including half/double time) and chroma/key; `fingerprint` for
   section boundaries; `compare` for level-matched A/B against a candidate.
   Analysis results are cached by WAV digest (+ options).
2. Separate facts: a scheduled note is a fact, a detected attack is a
   measurement, an inferred genre is an estimate. Keep `kind` fields distinct.
3. Propose hypotheses as candidates, not answers:
   - Rhythm: kick placement, offbeat hats, syncopation, tempo range.
   - Instrumentation: roles per stem; do not attribute instruments in a mix
     without stems.
   - Phrasing: bar-length sections (intro/build/drop/outro), boundaries.
4. Cross-check candidates against the reference per feature; report differences,
   not compliance. Overlap alone does not prove masking.
5. Write the section map onto the arrangement: clip placements at bar
   boundaries via `edit` or `script` against one base revision (call `schema`
   for entity fields; unknown fields are rejected).

## Palette-first section planning

Before arranging, pick the genre's palette in `studio/palettes/<genre>.js` (see
`studio/palettes/README.md`) and read its `feel`, `identity` and `avoid` lists. Use the
palette's role variants as hypotheses for the section map, then apply the contrast recipe
and humanization amounts in `references/taste-and-sound-identity.md`:

- A 12-bar seed: A (sparse/verse, 4 bars) → B (full/hook, 4 bars, fill at bar 8) → C
  (breakdown or build, 4 bars, fill/transition at bar 12).
- Map each 4-bar block to concrete parts, energy 1–5 and one changed element per boundary
  (added/removed part, pattern variation, filter/automation move, voicing/key change).
- Reserve transitions on the last bar before a boundary: snare/hat roll, `noise_riser`,
  `reverse_swell`, delay/reverb throw, or filter sweep (`exp`/`scurve` automation).
- Keep section plans honest: if the pattern/device/automation data is identical between
  two blocks, they are the same section — change something audible.

Reference implementations: `studio/examples/<genre>.js` (stock-only, validates now) and
`studio/examples/<genre>.dsl.js` (same arrangement with one embedded DSL patch device).

## Stopping conditions

- Section map covers every requested section with cues and uncertainties →
  done.
- Evidence is ambiguous (short windows, silence) → return `unknown` with the
  reason; never present an estimate as a pass.
- Two interpretations both plausible (e.g. half-time vs double-time) → keep
  both with their measurements.

## Outputs

- Section map: bar ranges, intended content, supporting cues per section.
- Uncertainty list: which features are measured vs estimated vs unknown, and
  why.
- Reference-comparison table (per-feature deltas), not a single score.