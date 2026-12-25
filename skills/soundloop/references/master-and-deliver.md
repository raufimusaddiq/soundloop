# Master and deliver

Render from the pre-master tap, verify requested targets on the exported
file, and package the handoff.

## Inputs

- Chosen revision (A/B decision from audition, not from a meter alone).
- Delivery targets: loudness (LUFS), true-peak ceiling (dBTP), format
  (e.g. 24-bit PCM stereo WAV master; 32-bit float pre-master/stems).

Quality bar for mastering: hit the brief's target loudness (LUFS) and loudness
range (LRA), obey the true-peak ceiling with margin, preserve tonal balance
and translation across playback systems, and verify these limits on the exact
exported WAV before delivery.

## Tool calls

1. Snapshot the chosen revision before delivery with `snapshot`; name it.
   Restore by creating a new revision referencing the selected snapshot —
   both branches survive (`restore` takes the current `base`, `requestId` and
   snapshot `name`).
2. Render the full range (`bounce`) from the pre-master tap (`tap:
   "premaster"`); apply the master rack (`tap: "master"`). A single-node tap
   renders only the nodes it depends on, with full-graph latency, tail and
   alignment planning; its audio is bit-identical to a full render. Runtime
   non-finite faults and stolenVoices warnings in nodes outside that tap's
   dependency closure are not reported for that tap (omitted DSL devices are
   still compiled and checked but never run); structural, device, sidechain and
   input errors still refuse the whole score. Export pre-master before the master rack; nonlinear master
   processing is not applied per stem. `bounce` returns `frames`,
   `durationMs`, `tailFrames` and warns when
   the default tail exceeds the last bar by > 5 s; cap long tails with
   `maxSeconds` or `untilFrame`. If `master` reports
   `NONDETERMINISTIC_MULTIPASS`, freeze the affected tracks first, including
   keyed compression. Scanning alone does not certify determinism. For a
   plugin on a bus or master, use a single attempt (`maxIterations: 1`)
   and check `committed` before proceeding. Read `master.mastering`:
   `alignment.lagFrames` should be 0; `crest`, `transients` and `evidence`
   show peak and transient loss and sustained limiting with each rule's
   threshold. These warnings are advisory: audition the listed windows and
   decide whether the density serves the brief. Allow at least 31 samples
   of lookahead for the full true-peak detector (1 ms is enough at 48 kHz).
   Zero lookahead limits sample peaks only. Track and bus limiters do not
   receive the final master trim. Check the actual output of each path.
3. Stems: include returns separately (`tap` a return id), render in full
   routing context, sum at the pre-master tap; verify alignment against the
   pre-master sum with `compare`. Use the same `untilFrame` across all
   exports. A final lookahead limiter can trim the entire master window to
   meet its ceiling at the cut; this gain is not applied to the stems.
   For a compressed review copy use `encode` (optional local FFmpeg via
   `SOUNDLOOP_FFMPEG` or PATH). It verifies up to 4 primary attempts plus
   up to 2 alternate gains after a loudness boost overshoots. Check decoded
   peaks, optional loudness target (±0.5 LU), alignment and padding; it does not
   replace the verified WAV. For a picture cut or timeline handoff use `film`
   (master or explicit track stems): extract the ZIP and place the aligned WAV
   stems and markers using `cues.json` filenames, placement, roles and sha256
   digests.
4. MIDI: `midi` exports type-1 SMF at 960 PPQ with tempo/time signatures,
   up to 16 tracks, expanded patterns, note timing and velocities; report
   unmapped automation. For DAW handoff use `dawproject` and review
   `skippedLanes`. Use `includeStems:true` to carry audio clips and insert
   sounds; check the stem tracks separately to avoid doubling note tracks.
5. Run `review` on the full master; compare its waveform, spectrogram,
   section levels, translation profiles and score critique with the brief.
   It includes `sheet`; clients without images can inspect `sheet.waveform`
   numeric peak and RMS bins. Check transitions with the same `sectionBars`
   used for preflight. Then `verify` on the exported file with the returned
   WAV ID and `limits` (`minLufs`, `maxLufs`, `maxTruePeakDbtp`,
   `maxSamplePeakDbfs`, `minDurationMs`, `maxDurationMs`, `maxEndPeakDbfs`,
   `maxTrailingSilenceMs` (formerly `maxTailMs`, zero forbids silence),
   `lufsTolerance`) for each requested limit (loudness, true peak after
   conversion, tail handling). Every checked limit reports pass/fail/unknown;
   `unknown` is never a pass. Flag truncated tails at the export cap.
6. Run `deliver {session,audio}`; if `ready` is false use `missing`,
   `blockers` and `next`. Use `artifact-path SESSION ID --raw` in shell
   substitution. `pack` the project: reachable revisions, permitted assets, hashes, plugin
   requirements (CLAP and VST3 hosts are separate; LV2 discovery only;
   check locked packages via `ensure`; use `freeze`/`thaw` for
   plugin-free recall). Reopen with local `unpack <bundle.json>`; verify on
   import; report missing assets by hash; never bundle plugin binaries
   implicitly.

## Cross-playback check

Compare `master.mastering.monoTones.premaster` and `.master` along with
gain reduction. Compare the same note at matched levels before attributing
a change to mastering. A gain increase alone can raise absolute levels. Run the [mix playback checks](mix.md#one-master-across-playback-systems)
on the final WAV. Verify encoded copies separately. A true-peak pass gives
file headroom evidence; record physical listening separately.

## Stopping conditions

- Every requested target passes verification on the exported file → done.
- A limit fails → report pass/fail/unknown per limit; unknown is never a
  pass. Do not chase loudness past the agreed target.
- Nondeterministic device → offer frozen audio, read-only until thawed.

## Outputs

- WAV master, aligned WAV stems, MIDI, packed editable project.
- Verification report: per-limit pass/fail/unknown, tempo, sample rate, bar
  boundaries, revision ID, analyzer version.
- Snapshot pair (before/after) so either version restores without replaying
  scripts.
