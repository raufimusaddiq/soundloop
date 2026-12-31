# Score first, then listen

Write down what the listener should notice, **before** choosing a loudness
target. Identify the exact bars and which sounds carry the change. If a
part should feel like an entrance, decide what stops or recedes before it.

## Before audio

1. Write the PsychoScript score and `create` the session. Use `read` for the
   actual revision and IDs. List the role of each part, not just its name.
2. Call `preflight`. Its optional `source` is read-only and sees `score`,
   `music`, `review.checks` and `review.layers.density`, plus
   `review.arrangement` when all three bar arguments are supplied. It cannot
   apply edits. `arrangement` also runs separately without rendering. For
   example, check that the second hook adds a new layer and a distinct attack
   on the downbeat:

```json
{
  "session": "ID",
  "fromBar": 17,
  "untilBar": 21,
  "againstBar": 5,
  "source": "const parts=review.arrangement.tracks; const added=parts.filter(t=>t.change==='entered'); const hit=parts.find(t=>t.track==='punch' && t.onDownbeat); return {added:added.map(t=>t.name), independentAttack:!!hit, reconsider:!hit || !added.length}"
}
```

Pass `sectionBars` (ordered section starts including 1) to `preflight`,
`critique` and `fingerprint` to follow your own form. A missing cue is a
prompt to listen, not a requirement to insert a fill. Add `sectionIntents`
(e.g. `{"21":"breakdown","29":"lift"}`) so an intended `sustain` bar is not
judged as a failed lift.

A complete preflight request with all three section arguments:

```json
{"session":"ID","fromBar":17,"untilBar":21,"againstBar":5,"source":"const parts=review.arrangement.tracks; const added=parts.filter(t=>t.change==='entered'); const hit=parts.find(t=>t.track==='punch' && t.onDownbeat); return {added:added.map(t=>t.name), independentAttack:!!hit, ok:!!hit && added.length>0}"}
```

`ok:false` (or `pass:false` or a bare `false`) blocks delivery;
`reconsider:true` is advisory. `review.source` is advisory even when it
returns `{pass:false}`. Write checks against the brief, not to make the
validator quiet.

Check pitches, timing, gaps, sustains, velocity and actual device chains. A
long tail may cover the next attack; one slow sub voice may be asked to carry
both weight and punch. Do not impose a kit or numeric grade on every brief.
`repeated` compares written notes, not automation or effects; `varied` may
reflect only a velocity change. Frozen audio is `unknown`.

## Phrase plan and negative space

For sparse material, plan phrases at bar level before writing: which bars the
foreground speaks, where an answer replies and which bars stay empty. Check releases
and delay tails separately from written rests. When several foreground and answer parts share the
texture, plan them together so they do not all occupy the same bars.

Pass optional `phrasing` to `preflight`, `critique` or `review`:

```json
{"session":"ID","phrasing":{"foreground":["lead"],"answers":["reply"],"accompaniment":["bow"],"atmosphere":["air"],"anchors":["kick"],"fromBar":1,"untilBar":35,"maxConsecutiveBars":2}}
```

Roles are explicit track IDs. Set one role per track. Each call takes a
1-based range `[fromBar,untilBar)` of at most 1,024 bars. Set `untilBar`
to include a silent ending. Supply the same options to each tool; delivery
does not save the role assignment. Only an explicit `maxConsecutiveBars`
sets a limit, and only a custom assessment can block delivery. Duplicate roles
and unknown anchors are rejected.

Find `id: "phrasing"` in `checks`. Read `context.barMap` starting at
`fromBar`: `C` for foreground, `A` for answers, `+` for both, `-` for
neither. Held notes count in every bar they touch. Muted, soloed-out or
empty parts can show zero coverage; inspect `roles` and `byTrack` before
treating that as intentional. `simultaneous.overlapTicks` counts actual
overlap across distinct tracks. A shared bar can also be a handoff.

`motifs.examples` identifies matching onset patterns and pitch intervals
across bars, including transposed returns. It ignores velocity and duration.
A reply-only bar following a run of foreground bars, immediately or after
one clear bar, counts as an answer. `unansweredEndBars` is directly under
`context` and lists up to eight call endings with no such response inside the
selection. A longer pause or an unchanged hook may be exactly right.

Use `review.phraseAudio` to compare complete bars in a matching master.
The levels include all instruments and effects. Pass the supplied
`audition.arguments` to `audition` when available. Compare what you hear
with the same passage after removing the lead and reply together. A rest need
not be silence; a tail can cover it. If the WAV comes from a different score
revision, `phraseAudio` is `unknown`; do not reuse it after a tempo edit.
`phraseAudio` cannot prove an attack was perceived or separate a tail from
the beat. See [subtractive review](subtractive-review.md).

## Written rhythm and groove

Check two bars of the anchored pulse (usually drums and bass) before worrying
about ornaments. Count fills and varied layers that compete with the pulse;
check bass attacks against the beat and samples whose internal attacks already
fall off-grid. When parallel writers split parts, give them one shared groove
map so hits stay together.

Pass the same optional `groove` to `preflight`, `critique` or `review`:

```json
{"session":"ID","groove":{"grid":"1/16","swing":0,"anchorTracks":["kick","sub","snare","clap"],"lockedPairs":[["kick","sub"],["snare","clap"]],"maxTimingDeviationMs":5}}
```

`grid` accepts `"1/16"`, `"1/8"`, `"1/32"`, `"1/8t"` or `"1/16t"`;
`swing` matches `music.swing` (0..0.5, delaying offbeat eighths);
`lockedPairs` names tracks that should attack together. Read `microTiming`
in the checks. Its `context` gives the worst offset, bar and short gap
count per anchor, plus unmatched counts and the first discrepancy per
pair. Reduce the tolerance if `wideTolerance` is true. Thaw frozen tracks
before checking their notes. The check covers written note starts
across the whole score, makes no edits and does not block delivery unless
your custom `source` asks it to. Intentional swing or triplets are not timing
errors, and perfect quantization is not a fault. Never add humanization to
silence a timing warning. Listen to the full percussion in the rendered mix
before deciding whether a groove is stiff or off-beat.

Resolve unintended issues with `edit`/`script` against the checked revision
and recheck it. Do not substitute extra notes for a deliberate texture change.

## Preview the critical moment

Use a WAV of the checked revision from frame zero or an exact bar boundary.
For a preview starting at bar N, pass `audioStartBar: N`, the same `revision`
and the WAV's `audio` ID to `impact`, `transients`, `translation` and `audition`.
Keep the preceding bar and the full first bar of the new section. Bars start
at 1; `untilBar` is exclusive. `phase` and `masking` render from the score.

- `impact`: inspect the preceding bar vs this bar and the last 55 ms vs the
  first 30 ms. Compare `baseline.full.barLiftDb` (excludes the trailing gap)
  with `downbeat.full.deltaDb` (includes it). If the build is louder and the
  attack dips, try shortening a tail or leaving space before raising level. A
  large attack after silence alone does not imply a stronger hook. Pass
  `intent`, e.g. `breakdown` or `sustain`, so the bar is judged against its
  purpose.
- `transients`: give a track ID and range. It compares the strongest intended
  hits against their context in the mix (55 ms before, 30 ms after). Other
  sounds also contribute. Null deltas mean silence or insufficient context.
- `phase {session,a,b,bar}`: render from the score and compare low-band
  interaction for two track IDs over 100 ms either side of the downbeat.
  Check `before` for an overlapping tail and `onset` for destructive
  summation. A null level means digital zero or an RMS level below the
  `levelFloorDbfs` reporting floor (-144.49 dBFS), not proof of silence.
- `masking`: render selected track taps over a bounded range (score-only
  requests should not trigger this render). A positive `bMinusADb` means B is
  stronger in the shared band. Test suspected masking by changing timing,
  register or gain and comparing matched alternatives.
- `translation`: compare unnormalized levels in `original`, `mono`, `phone`,
  `laptop` and `bassLight`. These are simple filters, not measurements of a
  specific device.
- `audition`: compare the original passage and a filtered one. MCP returns
  actual WAV audio, not a listening verdict. On the CLI pipe `--stdout` to a
  WAV player, or use `artifact-path SESSION ID --raw` to open the clip
  (without `--raw` it prints a display path). If audio input is not available,
  report the review as `unlistened`, ask for a listening judgment, and do not
  claim a drop hits or a snare is audible from meter readings alone. An audio
  critic must explicitly consume the actual WAV audio. A chart or `review`
  never certifies a whole track from two bars.
- `sheet`: MCP returns a PNG alongside JSON; `sheet <json> --stdout` emits PNG
  bytes locally. Compare the peak envelope with RMS across the timeline; a
  thin spike followed by the same RMS is not sustained energy. Use `review`
  for the sheet and diagnostics of the full master.

Keep alternatives as revisions. After an edit, reports can show the current
score revision beside measurements of an older WAV; compare score and audio
origins and treat unmatched claims as unknown. Use `deliver` to check the
final WAV after [mastering and verification](master-and-deliver.md).
