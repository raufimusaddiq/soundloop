# Master and deliver

Render the full master, verify the exported file and package the requested
stems and project files.

## Inputs

- Chosen revision (A/B decision from audition, not from a meter alone).
- Delivery targets: loudness (LUFS), true-peak ceiling (dBTP), format
  (e.g. 24-bit PCM stereo WAV master; 32-bit float pre-master/stems).

## Tool calls

1. Save a named `snapshot` of the mix; `snapshot` can replace an existing
   name, so use a unique name. If a pre-master is requested, bounce
   `tap:"premaster"` before the master rack. To restore a snapshot later,
   pass `session`, the current `base`, a fresh `requestId` and its `name`
   to `restore`; this creates a new revision. Diff it against the named
   snapshot and restore only while head is still the expected base. On
   `STALE_REVISION` or `CONFLICT`, inspect `diff` and coordinate; never
   retry a restore against another writer's head. If an authorized `edit`
   times out and the exact request is available, resend it unchanged (same
   session, base, request ID and payload), then read head: replay returns the
   original result, which may not be head.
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
   last bar. A custom `dsl` voice can still be ringing at the cut: set
   `untilFrame` past its release (check `plan` `scoreEndFrame`/`tailFrames`)
   and inspect the ending. Allow at least 31 frames of limiter lookahead (1 ms
   gives 48 frames at 48 kHz) for true-peak detection. Zero lookahead limits
   sample peaks only.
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
   lanes are ignored, and it returns only `revision`, `id` and `name`.
   `stripRamps:true` removes per-note expression/pitch ramps (lossy; not
   tempo ramps). For DAW handoff use `dawproject` and review
   `skippedLanes`. Use `includeStems:true` to carry audio clips and insert
   sounds; check the stem tracks separately to avoid doubling note tracks.
   When package credits exist, verify they are present in standalone and
   delivered DAWproject metadata, and keep the credit list with the bundle for
   offline handoff.
6. Run `review` on the full master; compare its waveform, spectrogram, section
   levels, translation profiles and score critique with the brief. It includes
   `sheet`, with numeric peak and RMS bins in `sheet.waveform` for clients
   without images. Pass the same `sectionBars`, `groove` and `phrasing` as
   preflight; `review.source` is advisory, including `{pass:false}`. Check
   both the score revision and the audio revision/origin; if they differ, treat
   audio claims as `unknown` and re-render on the current head. Compare the
   same note at matched levels before attributing a change to mastering; a gain
   increase alone can raise absolute levels. Run `verify` with the same
   `session` and `audio` ID. Include explicit limits for the brief, e.g.
   `{"minLufs":-15,"maxLufs":-13,"maxTruePeakDbtp":-1,"minDurationMs":30000,"maxDurationMs":60000,"maxEndPeakDbfs":-60}`,
   plus any tail or trailing-silence bound (`help verify`). `minDurationMs`
   and `maxEndPeakDbfs` are needed to catch a truncated or still-ringing
   ending; a failed true-peak test is not replaced by a later weaker
   sample-peak test. LRA is not a direct `verify` limit (and `maxLraLu` is
   rejected): measure it separately with `master.lraLu` or reference
   dynamics and report it alongside the verified file.
7. Run `deliver {session,audio}`; if `ready` is false use `missing`,
   `blockers` and `next`. `status` reflects saved evidence and may omit the
   full brief; after any change repeat the brief's original checks and compare
   `verify.limits` with the request rather than accepting a weaker later
   pass. A ready receipt is technical readiness, not creative approval. Get the
   exact local path with `soundloop artifact-path SESSION WAV_ID --raw` using
   `deliver.artifact.id`; without `--raw` the command prints a `<home>`
   display path, not a filesystem path. MCP-only clients cannot call
   `artifact-path`: return the session, revision, audio ID and artifact name
   and ask the host to resolve the path. `pack` the project: reachable
   revisions, permitted assets, hashes, plugin requirements (CLAP and VST3
   hosts separate; LV2 discovery only; check locked packages via `ensure`;
   use `freeze`/`thaw` for plugin-free recall). Reopen with local
   `unpack <bundle.json>`, verify on import, report missing assets by hash,
   and never bundle plugin binaries implicitly.

## Stopping conditions

- Finish when `deliver.ready` is true, `verify.limits` still covers the
  brief, and the exported file path resolves. Mark audio nobody consumed as
  `unlistened`; a technical receipt is not creative approval.
- A limit fails → report pass/fail/unknown per limit; unknown is never a
  pass. Do not chase loudness past the agreed target.
- Nondeterministic device → offer frozen audio, read-only until thawed.

## Outputs

- WAV master, aligned WAV stems, MIDI, packed editable project.
- Verification report: per-limit pass/fail/unknown, separate LRA
  measurement, tempo, sample rate, bar boundaries, score and audio revision
  IDs, analyzer version, and either a listening judgment or `unlistened`.
- Snapshot pair (before/after) so either version restores without replaying
  scripts.
