# Master and deliver

Render the full master, verify the exported file and package the requested
stems and project files.

## Inputs

- Chosen revision (A/B decision from audition, not from a meter alone).
- Delivery targets: loudness (LUFS), true-peak ceiling (dBTP), format
  (e.g. 24-bit PCM stereo WAV master; 32-bit float pre-master/stems).

## Tool calls

1. Save a named `snapshot` of the mix. If a pre-master is requested, bounce
   `tap:"premaster"` before the master rack. To restore a snapshot later,
   pass `session`, the current `base`, a fresh `requestId` and its `name`
   to `restore`. This creates a new revision.
2. Run `master` with `{session, base, requestId, targetLufs}` and the agreed
   `ceilingDbtp`. Optional `midSideEq` and `multiband` run before the limiter.
   Check `committed`: `MASTER_NOT_COMPLIANT` leaves the mix unchanged. On
   `NONDETERMINISTIC_MULTIPASS`, freeze the affected tracks, including keyed
   compression. For a plugin on a bus or master, `maxIterations:1` allows
   just one measurement attempt. Recheck `committed` before proceeding.
   Inspect `master.mastering` for alignment (`lagFrames` should be zero),
   crest and transient loss and sustained limiting. Audition flagged windows
   when possible.
3. Snapshot the new revision and run `preflight` again. Bounce the full
   `master` from frame zero. Use `format:"pcm24"` for a 24-bit WAV; the
   default is `float32`. Default tails cover effects and can extend past the
   last bar. A custom `dsl` voice can still be ringing at the cut. Set
   `untilFrame` past its release and inspect the ending. Allow at least 31
   frames of limiter lookahead (1 ms gives 48 frames at 48 kHz) for true-peak
   detection. Zero lookahead limits sample peaks only.
4. Stems: include returns separately (`tap` a return id), render in full
   routing context, sum at the pre-master tap, and verify alignment against
   the pre-master sum with `compare`, using the same `untilFrame` across
   exports. A final lookahead limiter trim at the cut is not applied to stems.
   For a compressed review copy use `encode` (local FFmpeg via
   `SOUNDLOOP_FFMPEG` or PATH): up to 4 primary attempts plus 2 alternate
   gains, checking decoded peaks, optional loudness target (±0.5 LU),
   alignment and padding; it does not replace the verified WAV. For a picture
   cut or timeline handoff use `film` (master or explicit track stems):
   aligned 48 kHz stereo float32 WAV stems named by content digest plus
   `cues.json` placement, roles and sha256 digests; drop-frame timecode is
   only valid at 30000/1001 or 60000/1001.
5. MIDI: `midi` exports type-1 SMF at 960 PPQ with tempo and time signatures,
   up to 16 tracks, expanded patterns, note timing and velocities; non-track
   lanes are ignored, and it returns only `revision`, `id` and `name`. For DAW
   handoff use `dawproject` and review `skippedLanes`. Use
   `includeStems:true` to carry audio clips and insert sounds; check the stem
   tracks separately to avoid doubling note tracks.
6. Run `review` on the full master; compare its waveform, spectrogram, section
   levels, translation profiles and score critique with the brief. It includes
   `sheet`, with numeric peak and RMS bins in `sheet.waveform` for clients
   without images. Check transitions with the same `sectionBars` as preflight.
   Compare the same note at matched levels before attributing a change to
   mastering; a gain increase alone can raise absolute levels.
   Run `verify` with the same `session` and `audio` ID. Include a peak
   ceiling in `limits`, e.g. `{"maxTruePeakDbtp":-1}`, plus the other
   requested limits (`help verify`). Flag truncated tails at the export cap.
7. Run `deliver {session,audio}`; if `ready` is false use `missing`,
   `blockers` and `next`. Use `artifact-path SESSION ID --raw` in shell
   substitution. `pack` the project: reachable revisions, permitted assets,
   hashes, plugin requirements (CLAP and VST3 hosts separate; LV2 discovery
   only; check locked packages via `ensure`; use `freeze`/`thaw` for
   plugin-free recall). Reopen with local `unpack <bundle.json>`, verify on
   import, report missing assets by hash, and never bundle plugin binaries
   implicitly.

## Stopping conditions

- Finish when `deliver.ready` is true and the exported file meets the brief.
- A limit fails → report pass/fail/unknown per limit; unknown is never a
  pass. Do not chase loudness past the agreed target.
- Nondeterministic device → offer frozen audio, read-only until thawed.

## Outputs

- WAV master, aligned WAV stems, MIDI, packed editable project.
- Verification report: per-limit pass/fail/unknown, tempo, sample rate, bar
  boundaries, revision ID, analyzer version.
- Snapshot pair (before/after) so either version restores without replaying
  scripts.
