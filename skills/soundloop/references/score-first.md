# Score first, then listen

Write down what the listener should notice, **before** choosing a loudness
target. Identify the exact bars and which sounds carry the change. If a
part should feel like an entrance, decide what stops or recedes before it.

## Before audio

1. Write the PsychoScript score and `create` the session. Use `read` for the
   actual revision and IDs. List the role of each part, not just its name.
2. Call `preflight`. Its optional `source` is a read-only PsychoScript
   program. It sees `score`, `music`, `review.checks`, and, when all three
   bar arguments are supplied, `review.arrangement`. It can return observations
   or a brief-specific decision. It cannot apply edits. `arrangement` also
   runs separately without rendering.
3. For example, if the second hook should add a new layer and a distinct
   attack on the downbeat, use the actual IDs and bars in place of these:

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
`critique` and `fingerprint` to use your own form. The checklist examines
note activity inside long patterns. A missing cue is a prompt to listen,
not a requirement to insert a fill. Add `sectionIntents`, e.g.
`{"21":"breakdown","29":"lift"}`, when a boundary should do something
specific; a `sustain` bar without a cue then counts as intended continuation.

Check pitches, timing, gaps, sustains and velocity. Inspect the actual device
chains. A tap bounce checks the full graph but renders only the tap's
dependency closure; do not use it to prove a fault-free full mix. Does a long
tail overlap the next attack? Is one slow sub voice being
asked to supply both weight and punch? A single voice can work if its
transient carries the rhythm. Do not impose a kit or a numeric grade on every
brief. `repeated` compares written notes, not automation or effects; `varied`
may reflect only a velocity change. Frozen audio is `unknown`.

Resolve unintended issues with `edit`/`script` against the checked revision.
Recheck it. Don't substitute extra notes for a deliberate change in texture.

## Preview the critical moment

Use a WAV of the checked revision, either from frame zero or from an exact
bar boundary. For a preview starting at bar N set `audioStartBar: N` on
each audio check. Bars are one-based; `untilBar` is exclusive. Use `plan`
for timing and `bounce` for the authorized range. Keep the previous bar
and the whole first bar of the new section. Pass the same `revision` and
`audio` digest; the host cannot infer the musical origin of an arbitrary WAV.

- `impact`: for the first bar of the new section, inspect the preceding
  bar vs this bar and the last 55 ms vs the first 30 ms. Look at both
  full-band and bass deltas. If the build is louder and the attack dips,
  try shortening a tail or leaving space before increasing level. Use
  `baselineBars` for the whole build. Compare `baseline.full.barLiftDb`
  (excludes the trailing gap) with `downbeat.full.deltaDb` (includes it).
  A large attack after silence alone doesn't imply a stronger hook.
  Pass `intent` (`lift`, `contrast`, `reduction`/`breakdown`, `sustain`,
  `release`) to judge the bar against its purpose: a deliberate breakdown is
  not told to be louder. `impact.rules` lists each metric, threshold and
  status; `suppressed` names rules that don't apply. `rules` lists them all.
- `transients`: give a track ID and range. Compare the strongest intended
  hits against their immediate context in the **mix**. Other simultaneous
  sounds also contribute. Compare ghost notes separately using velocity.
  Null deltas mean silence or insufficient context. `excludeEntry` skips
  the first bar; `skipGaps` skips hits after quiet lead-ins. `summaryOnly`
  suppresses individual hits.
- `phase {session,a,b,bar}`: compare low-band interaction for two track IDs
  over 100 ms either side of the downbeat. Check `before` for an overlapping
  tail and `onset` for destructive summation. The test measures aligned
  post-fader signals, not the master. A null level means digital zero or an
  RMS level below the `levelFloorDbfs` reporting floor (-144.49 dBFS); it is
  not reported, which is not proof of silence.
- `masking`: render a bounded range of selected track taps. Inspect the
  shared band, time together and level difference. A positive `bMinusADb`
  means B is stronger in that band. Test suspected masking by changing
  timing, register or gain and comparing matched alternatives.
- `translation`: compare unnormalized levels in `original`, `mono`,
  `phone`, `laptop` and `bassLight`. Try `impact` on the simulated profile.
  These are simple filters, not measurements of a specific device.
- `audition`: compare the original passage and a filtered one. MCP returns
  actual WAV audio for an audio-capable client/model, not a listening verdict.
  On the CLI pipe `--stdout` to a WAV player, or use
  `artifact-path` to open the generated clip. If audio input
  isn't available, say so and ask for a listening judgment. Do not claim
  a drop hits or a snare is audible from meter readings alone.
- `sheet`: MCP returns a PNG alongside JSON. `sheet <json> --stdout` emits
  PNG bytes locally. Compare the peak envelope with RMS across the timeline;
  a thin spike followed by the same RMS is not sustained energy. Use
  `review` for the sheet and combined diagnostics of the full master.

Only after the musical checks should `master` and `verify` decide technical
delivery readiness. Preserve alternatives as revisions, not extra deliveries.
