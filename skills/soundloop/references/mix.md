# Mix

Check routing, kick/bass timing, gain structure, mono compatibility and
masking; return before/after measurements and the changed IDs.

## Inputs

- Score with tracks, buses, sends, returns and sidechain keys.
- The problem to solve (muddiness, level, mono fold-down, ducking).

## Tool calls

0. Mark which tools initiate renders: `phase`, `masking`, `mix`,
   `contribution`, `translation`, `audition`, `inspect` and `review` need or
   render audio. A score-only request should not trigger `phase`, `mix` or
   `contribution`; answer from written parts and `layers` instead.
1. Read routing first: input → trim → ordered inserts → fader → pan → bus.
   A `postInsert` send taps after inserts and before fader and pan; a
   `postFader` send follows level and pan; mute silences both. Solo must
   preserve necessary keys, buses and returns.
2. Timing: compare kick and bass energy around attacks (aligned stems).
   Overlap alone does not prove masking; check whether ducking is triggered
   by the sidechain key, not by level alone.
3. Gain: trim/fader per track; meter input, post-insert, post-fader and
   master separately. Sum in floating point, no automatic normalization.
   Track gain automation is absolute. `mix` meters the requested range;
   detector activity can persist through a rest if the sidechain is active.
   Inspect quiet passages in `sheet` for persistent broadband noise.
   `stock.tape.hissLevel` adds white noise after tone filtering, even in
   silence; check automation as well as the base value, and 0.025 is about
   −37 dBFS RMS. `stock.reverb.dampingDb` low-passes early reflections and
   the late tail; `highCutHz` filters the whole wet signal. For dark or ambient
   mixes set `highCutHz` 5000–7000; `erMix` sets early reflections, and
   changing `decayS` leaves their level stable.
4. Mono: check both broadband and bass loss on fold-down. A wide bass can
   disappear while the midrange keeps the full-band meter nearly unchanged.
   Track pan is stereo balance: it attenuates the opposite side without
   boosting the selected side; a dual-mono signal loses 3 dB of total power
   at hard pan. Compare both channels before discarding one, and test stereo
   sends with centered and one-sided impulses. Check the first two echoes
   separately, and check parallel paths with modulation disabled to distinguish
   fixed latency from deliberate pitch movement.
5. Masking: level-matched A/B of the same range with and without the fix
   (`compare` with explicit `alignMs`). Use `mix.bandLeaders`, `masking` (read
   both directions; `aMaskedByB` names the part to check) and `contribution`
   on the strongest window. A negative `contribution.bands[].fullMinusWithoutDb`
   can be cancellation or gain reduction; downstream processing is included, so
   never sum tap levels to predict a mix. For room depth compare
   `probe.impulseResponse` with `contribution.depth`; a wet-only impulse
   excludes the dry source.
6. Commit with `edit` or `script` against one base revision; buses use
   `kind:"bus"` in the same transaction as their routes and chains. `mix`
   reports per-node loudness, peak, clip and dynamics; `master {session, base,
   requestId, targetLufs}` assists the master chain. `mix.dynamics` and `master.gainReduction.dynamics`
   give rows `[startMs, grDb, atMs, triggerMs]` in latency-aligned time from the
   selection start and master peak `clusters`; use `triggerMs` to find what
   demanded reduction, fix the source or gain staging rather than raising the
   ceiling, and treat a window list as evidence of where, not audibility.
   True-peak figures use a 4x meter matching FFmpeg `ebur128=peak=true`.
   Scores take up to 128 tracks; `masking` compares at most 16 (pass
   `tracks` or narrow the bars) and `midi` exports at most 16. `blockCache`
   counters report cumulative host-lifetime cache stats; a zero or unchanged
   counter is not proof that rendering was cold or that all reuse is absent.
7. Re-render the affected range with `bounce` (use `fromFrame`/`untilFrame`
   or `maxSeconds` to bound it) and re-measure with `inspect`/`compare`.
   A `tap` is quick, but it reports faults only in that part and what feeds
   it. Never reuse approximate preview audio for delivery.

## One master across playback systems

Use `translation` with `detailed:true` on the same short passage before and
after mastering; compare `original`, `mono`, `phone`, `laptop` and
`bassLight` at the reported time. Ask for a timestamp and playback path if
the problem cannot be reproduced. Do not ask a listener to provoke speaker
breakup. Start at comfortable volume; stop if there is buzzing, rattling or
discomfort.

1. Compare `truePeakDbtp`, `samplePeakFrame`, `crestDb`, `levelChangeDb` and
   tone peaks. Check `monoTones.channels.left` and `.right` as well as the mono
   average: a hard-panned or out-of-phase note can be quiet in mono but loud
   on one side, and whole-file RMS can hide one exposed note. Repeat on the
   same short selection before drawing conclusions.
2. Run `mix` with `monoTones:true` on the affected frames and compare each
   node's frequency, timing and RMS against the output, accounting for the WAV
   offset on excerpts. Confirm candidates with `contribution` or a muted A/B;
   a printed stereo mix cannot expose its original instruments.
3. Check source level, register, doubling and sends before changing the master;
   compare at matched loudness against the unmodified version. These linear
   profiles are not a listening verdict or a specific device; no speaker
   playback is implied.
4. Check `master.mastering.monoTones` before and after the master rack, then
   run `review` with `detailed:true` on the actual bounce. Compare the decoded
   delivery copy and audition on available speakers and headphones. Report
   untested devices explicitly: these linear profiles cannot reproduce a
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
- Whether the evidence is a listening judgment; if nobody consumed the audio,
  mark it `unlistened`.
