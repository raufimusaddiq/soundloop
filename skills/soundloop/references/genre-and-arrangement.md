# Genre and arrangement

Map a brief or reference to rhythm, instrumentation and phrase hypotheses;
return a section map with evidence and honest unknowns.

## Inputs

- Brief and/or reference track (metadata-free references are allowed).
- Current score and any prior renders to measure.

## Tool calls

1. If a reference WAV or asset exists, run `inspect` on it. Read levels,
   tone, onset times, tempo candidates and chroma. Check half- and double-time
   interpretations against the grid. Use `fingerprint` for section boundaries
   and `compare` for a level-matched comparison with the draft. If the brief
   has no reference audio, skip `inspect` and `fingerprint`: derive a
   brief-only section map from the brief, `capabilities`, `patches` and
   `device {}` instead of asking for audio that does not exist.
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
   for entity fields; unknown fields are rejected). Genre and instrument
   inference are hypotheses: keep a measured candidate from `capabilities`
   distinct from a tested device/probe, and never turn absence of a suggestion
   into "unsupported".

## Stopping conditions

- Section map covers every requested section with cues and uncertainties →
  done. If the brief already specifies synthesis and no external assets,
  proceed without asking again at each part.
- Evidence is ambiguous (short windows, silence) → return `unknown` with the
  reason; never present an estimate as a pass.
- Two interpretations both plausible (e.g. half-time vs double-time) → keep
  both with their measurements.

## Outputs

- Section map: bar ranges, intended content, supporting cues per section.
- Uncertainty list: which features are measured vs estimated vs unknown, and
  why. Mark audio nobody consumed as `unlistened`; measurements do not prove
  a genre or a listening verdict.
- Reference-comparison table (per-feature deltas), not a single score.
