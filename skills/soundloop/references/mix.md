# Mix

Check routing, kick/bass timing, gain structure, mono compatibility and
masking; return before/after measurements and the changed IDs.

## Inputs

- Score with tracks, buses, sends, returns and sidechain keys.
- The problem to solve (muddiness, level, mono fold-down, ducking).

Quality bar for every mix: clean frequency separation, disciplined sub/low end,
dynamic contrast and headroom, sidechain/masking clarity and a clear stem
hierarchy. Shape an intentional stereo image with front-to-back depth (direct
sound, early reflections, reverb/delay separation) and crisp pan placement;
keep sub/bass centered and verify mono compatibility and fold-down loss.

## Tool calls

1. Read routing first: input → trim → ordered inserts → fader → pan → bus.
   Pre-fader sends tap after inserts; post-fader follows level and pan; mute
   silences both. Solo must preserve necessary keys, buses and returns.
2. Timing: compare kick and bass energy around attacks (aligned stems).
   Overlap alone does not prove masking; check whether ducking is triggered
   by the sidechain key, not by level alone.
3. Gain: trim/fader per track; meter input, post-insert, post-fader and
   master separately. Sum in floating point, no automatic normalization.
   Track gain automation is absolute. `mix` meters the requested range;
   detector activity can persist through a rest if the sidechain is active.
   Inspect quiet passages in `sheet` for persistent broadband noise.
   `stock.tape.hissLevel` adds white noise after the tone filter, even on
   silence. Check automation as well as the base value; 0.025 is about
   −37 dBFS RMS. Set both to zero to isolate its contribution.
   Reverb onsets stay bright because `stock.reverb.dampingDb` darkens only
   the later tail. For dark or ambient mixes set `highCutHz` 5000–7000.
   Set `erMix` for early reflections. Changing `decayS` leaves their level stable.
4. Mono: check both broadband and bass loss on fold-down. A wide bass can
   disappear while the midrange keeps the full-band meter nearly unchanged.
   Track pan is stereo balance: it attenuates the opposite side without
   boosting the selected side. A dual-mono signal loses 3 dB of total power
   at hard pan. Compare both channels before discarding one.
   Test stereo sends with a centered impulse and a one-sided impulse. Check
   the first two echoes separately, and check parallel paths with modulation
   disabled to distinguish fixed latency from deliberate pitch movement.
5. Masking: level-matched A/B of the same range with and without the fix
   (`compare` with explicit `alignMs`; raw levels preserved, matched tonal
   deltas separate).
   Use `mix.bandLeaders` to select candidate tracks. Compare simultaneous
   overlap with `masking` before concluding they compete. Check the sign
   of `contribution.bands[].fullMinusWithoutDb`: a negative value can be
   cancellation or gain reduction. The difference signal includes downstream
   processing. Never sum independent tap levels to predict a final mix.
   Read both directions in `masking`. A high `aMaskedByB` means A is the
   part to check. Compare the strongest window with the score and test the
   proposed change with `contribution`. Look at decay and spacing for
   forward masking; for simultaneous risk try balance or register.
   For room depth, compare `probe.impulseResponse` on the effect with
   `contribution.depth` for its return. A wet-only impulse excludes the dry
   source. Neither correlation nor a tail time proves perceived distance.
6. Commit the edit as one change set against one base revision with `edit` or
   `script` (fields in `schema`): replaces, chains, sends, returns; reject
   external routing cycles; feedback below unity for stock delay. Buses use
   `kind:"bus"` in the same transaction as their routes and chains.
   `device {}` lists stock device types; `device {type}` gives param
   names, ranges, units. `mix` gives per-node loudness, peak, clip flag and
   dynamics telemetry in one call; `master {targetLufs}` assists the master
   chain.
   `mix.dynamics` (and `master.gainReduction.dynamics`) shows where a
   compressor or limiter reduced gain: rows `[startMs, grDb, atMs, triggerMs]`
   in latency-aligned time from the selection start, plus peak `clusters`
   on the master chain. Use `triggerMs` to find the part that demanded the
   reduction (check it with `mix` on that range or `contribution`), then fix
   the source or gain staging rather than raising the ceiling. A window list is
   evidence of where, not proof of audibility.
   True-peak figures use a 4x meter that matches FFmpeg `ebur128=peak=true`;
   re-measure old renders, which the earlier meter under-read by up to ~1.4 dB.
   Scores take up to 128 tracks; `masking` compares at most 16 per call (pass
   `tracks`, or narrow the bars so the sounding set fits) and `midi` exports
   at most 16.
7. Re-render the affected range with `bounce` (use `fromFrame`/`untilFrame`
   or `maxSeconds` to bound it) and re-measure with `inspect`/`compare`.
   A `bounce` with one `tap` executes only that tap's dependency closure, so
   runtime non-finite faults and stolenVoices warnings outside it are not
   reported for that tap (omitted DSL devices are still compiled and checked
   but never run); `mix` and `review` still render and meter the full graph,
   while multi-tap collection runs the union of its taps' closures. Never reuse
   approximate preview audio for delivery.

## One master across playback systems

Use `translation` with `detailed:true` on the same short passage before
and after mastering. Compare `original`, `mono`, `phone`, `laptop` and `bassLight` at the reported time.
Ask for a timestamp and playback path if the problem cannot be reproduced.
Do not ask a listener to provoke speaker breakup. Start at comfortable volume;
stop if there is buzzing, rattling or discomfort.

1. Compare `truePeakDbtp`, `samplePeakFrame`, `crestDb`, `levelChangeDb`
   and the tone peaks. Check `monoTones.channels.left` and `.right` as well as the mono
   average. A hard-panned or out-of-phase note can be quiet in mono but loud
   on one side. Whole-file RMS can hide a single exposed note. The strongest peak in each register can occur at a different
   time. Repeat on the same short selection before drawing conclusions.
2. Run `mix` with `monoTones:true` on the affected session frames. Compare
   each node's frequency, timing and RMS against the output. Account for the
   WAV offset on excerpts. Test candidates with `contribution` or a muted
   A/B; a common frequency alone cannot identify an instrument. A printed
   stereo mix cannot expose its original instruments. Return to the stems.
3. Check source level, register, doubling and sends before changing the
   master. Try automation on the specific notes. Compare at matched loudness
   against the unmodified version. Keep intentional solo tones and contrast.
4. Check `master.mastering.monoTones` before and after the master rack, then
   run `review` with `detailed:true` on the actual bounce. Compare the decoded
   delivery copy and audition on available speakers and headphones. Report
   untested devices explicitly. These linear profiles cannot reproduce a
   specific amplifier, speaker excursion, enclosure resonance or volume DSP.

## Stopping conditions

- Requested check passes (masking resolved, mono-safe, levels within target)
  → stop; do not optimize a proxy metric further.
- Missing device, port or capability → report the gap with IDs.
- Two mixes meet the technical brief but differ in taste → preserve both.

## Outputs

- Changed IDs: effects, chains, sends, returns, automation lanes.
- Before/after measurements per requested feature (LUFS, true peak,
  correlation, band energy, gain reduction where exposed).
- Which tap was measured; no inference of internal plugin state from master.
