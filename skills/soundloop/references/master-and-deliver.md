# Master and deliver

Render from the pre-master tap, verify requested targets on the exported
file, and package the handoff.

## Inputs

- Chosen revision (A/B decision from audition, not from a meter alone).
- Delivery targets: loudness (LUFS), true-peak ceiling (dBTP), format
  (e.g. 24-bit PCM stereo WAV master; 32-bit float pre-master/stems).

## Tool calls

1. Snapshot the chosen revision before delivery; name it. Restore by creating
   a new revision referencing the selected score — both branches survive.
2. Render the full range from the pre-master tap; apply the master rack.
   Export pre-master before the master rack; nonlinear master processing is
   not applied per stem.
3. Stems: include returns separately, render in full routing context, sum at
   the pre-master tap; verify alignment against the pre-master sum.
4. MIDI: export type-1 SMF at 960 PPQ with tempo/time signatures, named
   tracks, expanded patterns, note timing and velocities; report unmapped
   automation. Reimport and compare tempo events and note positions.
5. Verify on the exported file, not the setting: `audio.verify` for each
   requested limit (loudness, true peak after conversion, tail handling).
   Flag truncated tails at the export cap.
6. Pack the project: reachable revisions, permitted assets, hashes, plugin
   requirements. Verify on import; report missing assets by hash; never
   bundle plugin binaries implicitly.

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