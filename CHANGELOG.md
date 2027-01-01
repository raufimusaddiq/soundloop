# Changelog

All notable changes to Soundloop are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.3.1] - 2027-01-02

### Added

- Browse 240 procedural sounds with `sounds` and render reusable one-shot
  assets using `generate` with a sound ID and seed.
- `stock.physical` adds eleven pitched instruments and six drum kits.
- `stock.dynamicEq` and `stock.transientShaper` add level-dependent EQ
  and focused attack and sustain control.
- `repair` exports a separate WAV for clipping or crackle removal.

### Changed

- Use Blood Sound v0.3.0 with Blood 0.0.30. Run `tools/blood-deps --fetch`
  after upgrading a source checkout.
- Correct the default latency reported for `stock.convolver` and
  `stock.limiter`. Existing signal paths and compensation are unchanged.

## [0.3.0] - 2027-01-01

### Added

- `groove-audio` compares written and rendered attacks on two tracks.
  Optional `pairCheck` reports masking candidates and exports a preview.
- `playability` checks labelled hands and solo parts. `music.motif` and
  `motif` create variations of a phrase in score ticks.
- `transcribe` drafts notes from a melody or rhythm. `prosody` estimates
  speech timing and can align a supplied English transcript.
- `match-modes` fits a PsychoScript voice to a resonant strike. `perceptual`
  measures texture, repeated hits, stereo timing and impulse responses.
  `loop-check` checks the join between the end and start of a WAV.
- `stock.physical` provides six acoustic instrument models. `room` places
  track sources and microphones in a shared space for a stereo export.
- Pin the pure Blood `sounds` and `sounds.verify` libraries to Blood Sound
  `3b5b9b3`. Run `tools/blood-deps --fetch` when upgrading a source checkout.

### Changed

- Upgrade the compiler and official packages to Blood 0.0.30. On non-Windows
  ARM64, builds require Clang 18+ or Apple Clang 17+.
- Export MIDI with the native Blood Sound writer. Keep Soundloop’s 960 ticks
  per quarter, note ordering, bend ranges, tempo changes and meter events.
- Run Linux and Windows tests in parallel groups and check their combined
  coverage. Verify both release archives against the build jobs’ checksums.

## [0.2.10] - 2027-01-01

### Changed

- Pin Blood, audio, flac, regex and verify to the 0.0.29 release. Native audio
  now supplies the K-weighting coefficients for loudness analysis and
  writes float32 WAVs for mono DSP generators. All eleven `music.scale`
  types use Blood's native key and scale-degree lookup.
- Use Blood's native polyphase resampler for sample-rate conversion in
  audio clips, SFZ instruments and render preparation. Converted assets keep
  their frame counts but may sound different. Re-bounce projects with
  rate-converted assets and recheck peaks and loudness. Varispeed is unchanged.
- Decode FLAC through Blood's native decoder. Corrupt checksums and malformed
  streams now stop decoding. Multichannel imports retain their channel order.

## [0.2.9] - 2026-12-31

### Fixed

- Named DSP effects now receive the same impulse as their inline source
  during `probe`. Range tests explain when a track needs a full bounce.
- `lab` and `capabilities` use the plugin inventory and report host readiness.
- Restore structured repairs for overlapping notes, missing patterns and
  invalid note ramps. Keep actionable errors in both CLI and MCP.
- Keep package credits in the DAWproject returned by `deliver`, including
  notices carried by imported bundles.
- Restore multichannel FLAC playback and `generate` support for DSP voices
  and effects using the native interpreter.
- Reuse unchanged blocks of audio tracks with supported inserts across
  edits in a persistent host. Report actual cache hits and state restores.
- Validate transport loops against the loaded window. Distinguish the
  score being reviewed from the revision that produced an audio file.

### Added

- `guide recovery`, `guide groove` and `guide phrasing`, plus CLI and MCP
  instructions for safe retries, reversible edits and exact WAV handoff.
- Optional `deliver.expectedLimits` checks the full set of agreed limits.
  Pass the same object used in `verify` to catch changed delivery criteria.
- Reports show changed verification limits and preflight rubrics. Repeat
  review and verification after bouncing again, even for identical audio.
- Instrument search explains the source of each suggestion and identifies
  synthesized approximations. Velocity feedback allows deliberate repetition.
- Native Windows x86-64 support: Windows CLAP and VST3 plugin host loading
  (`LoadLibraryExW`, `GetProcAddress`, `FreeLibrary`, `InitDll`/`ExitDll`,
  `x86_64-win` VST3 bundles, COM GUID byte order), portable path/lock/temp
  handling, PowerShell build and release staging scripts (`tools/build-blood.ps1`,
  `tools/release-stage.ps1`), and a Windows candidate workflow. The release workflow publishes
  `soundloop-<version>-windows-x64.zip` alongside the Linux archive.

## [0.2.8] - 2026-12-30

### Changed

- Use Blood's native `audio` package for mono PCM WAV decoding and named
  notes in scores and SFZ instruments. Preserve Soundloop's numeric key syntax.
- Read frame-aligned WAV streams with both sizes marked unknown. Check RIFF
  boundaries, final padding and extensible sample precision during import.

## [0.2.7] - 2026-12-30

### Added

- `critique` can compare paired attacks against an explicit groove target
  across tempo changes. Without a target it reports timing neutrally.
- Assign musical roles to measure foreground entries, rests, overlap,
  answers and repeated motifs by bar. Inspect rendered phrase evidence
  and compare a passage with selected parts removed.

### Changed

- Upgrade Blood, regex and verify to 0.0.28. Simplify the CLAP and VST3
  hosts and use standard UTF-16 conversion and stable sorting.
- Reuse track and pattern data during audibility checks.

### Fixed

- Redact both relative and resolved Windows paths on the same drive in
  error reports.

## [0.2.6] - 2026-12-30

### Added

- `script` and `generate` can read a local `.js` file separately from the
  request, for example `soundloop script edit.js @request.json`.
- Local request files and stdin accept UTF-8 with an optional byte order
  mark and UTF-16LE or UTF-16BE with a byte order mark.

### Changed

- Upgrade PsychoScript to 0.22.0 for UTF-16 `TextDecoder` support and a
  fix that keeps Unicode literals alive during garbage collection.
- Generators that use top-level `await` and return no audio now explain
  when to add an explicit `return`.

## [0.2.5] - 2026-12-29

### Changed

- Build with Blood 0.0.26. Share cached track audio across master bounces,
  mixing and mastering. Reduce memory use in analysis and mastering.
- Preserve generated audio beyond 65,536 frames. Add DSP work estimates,
  beat positions for phase checks, bar windows for timbre and palette,
  active-track masking and optional ramp removal for MIDI export.

## [0.2.4] - 2026-12-28

### Changed

- Build with Blood 0.0.25.
- Film export plans the render once. Film and DAWproject exports avoid
  copying WAV buffers and compute each ZIP entry's checksum once.
- Plugin processing reads parameters and events directly from each block
  and sorts automation by index to avoid copying event data.

## [0.2.3] - 2026-12-27

### Changed

- Build with Blood 0.0.24. SoundFont import avoids copying decoded samples
  between staging lists. Sidechain alignment reuses its output buffers.
- Stereo time stretching shares interpolation weights between channels.
  Polyphonic mode also computes the shared phase rotation once per bin.
- Reduce copying when saving projects, sending plugin requests, writing
  CLI and MCP replies, and exporting MIDI, DAWproject and film files.

### Removed

- Removed migration notes for the retired app and the `examples/mix.js`
  demo that depended on its scripting host.

## [0.2.2] - 2026-12-26

### Changed

- `bounce` with `tap` renders only what that track, bus or return needs, so
  exporting one instrument is much faster: in our test songs a flute took 5
  seconds instead of 60. The audio is identical to 0.2.1. A part that needs
  most of the song, such as a shared reverb, gains little.
- The whole score is still checked, so a broken script or missing recording in
  another track is refused as before. Non-finite audio and cut-off voices are
  now reported only for the parts that feed the tap.
- `import-instrument` leaves out more quiet, noisy layers, because raising them
  would add hiss. `leftOut` now lists every one with its reason.

### Fixed

- Imported instruments go smoothly from soft to loud. Before, recordings with
  very different loudness could jump by about 30 dB between two neighbouring
  velocities. A layer that cannot be raised without hiss stays quieter and is
  listed in `leftQuiet`. Instruments imported earlier do not change.
- `import-instrument` no longer retunes recordings on weak evidence. It corrects
  a note only when two measurements agree within 12 cents; otherwise the tuning
  is left alone and listed in `tuningLeftAlone`.
- All recordings of one drum get the same tuning correction. A recording
  measured more than 100 cents from its given note is not corrected; it is
  reported with a `--note` hint.

## [0.2.1] - 2026-12-25

### Changed

- Most songs render about a fifth to a quarter faster, with about the same
  memory or less. In our test songs the audio is identical to 0.2.0.
- Some custom PsychoScript instruments and effects that rendered before are now
  refused with a `limit` error. Loops written inside `{ }` blocks, nested loops
  included, were not fully counted against the limit of 50000 operations per
  sample; they are now. If a script is refused, the message gives its estimate:
  lower the loop counts, move work out of the inner loop, or lower `polyphony`
  until the estimate is under the limit. A saved song that uses such a script
  does not render until the script is changed.

## [0.2.0] - 2026-12-25

Soundloop is now one native program written in Blood, with new tools for
designing sounds.

### Added

- `probe` with `test` plays an instrument over its whole range and reports
  tuning, attack, level, noise, clicks, cut-off voices and cost.
- `import-instrument SESSION FOLDER` turns a folder of recordings into a tuned,
  levelled and looped instrument. Recordings whose note is uncertain are left
  out and listed.
- Warnings for hiss, for voices cut off by the polyphony limit and for a limiter
  that works too hard. Each is a measurement, not a verdict.
- `new song.json` opens a plain JSON score. `help new` and `guide starter` show
  a complete starter score.
- Guide topics `acoustic`, `resonance`, `envelopes`, `budget` and `sections`:
  measured behaviour of the DSP functions with tested example instruments. The
  full tables are in [docs/dsp.md](docs/dsp.md).

### Changed

- `mix` on a short passage renders tracks in parallel and keeps their audio. On
  a five-minute orchestral score an identical call is answered at once, and
  another window takes about a tenth of the time. A first call still takes about
  as long as a bounce up to that point.
- Multisamplers load only the recordings their notes can reach. The limit for
  loaded recordings is now 1 GiB.
- `review` lists its warnings in the findings, accepts partial renders and gives
  the `mix` call that names the source of a hiss.
- The guidance now prefers recordings for realistic acoustic instruments when
  the user allows them, and `dsl` for synths, textures and special colours.
- The CLI, MCP server, renderer, analysis, CLAP and VST3 hosts are native. The
  release archive needs no Bun, Node or Rust.
- The first native release is **Linux x86-64 only**. **Windows and macOS users
  stay on v0.1.0 for now.**
- Projects and tool schemas are shared with v0.1.0. Audio matches it within
  1e-6 per sample, except instruments that feed their output back, which may
  differ more.

### Removed

- The TypeScript app, its Bun tooling and its tear tests. They stay in git
  history at commit `381f247d5531446839d8bae8982cc57468af4630`.
- Speaker playback: the `monitor` command, `--play` and the miniaudio daemon.
  `transport.*` works only with the `offline` and `null` devices.
- The `bun run render` demo and the render speed benchmark gate.

## [0.1.0] - 2026-12-20

First release of the Soundloop agent-native audio workstation.

### Added

- **DAW core and project model:** editable, revisioned scores and patterns;
  tempo, meter and section maps; deterministic offline rendering; preflight,
  bounce, review, verify and deliver workflow with artifact digests.
- **Sound design and PsychoScript engine:** `dsl` custom voices, stock
  instruments and effects, patch library, presets, layered sourcing, vocal and
  reference analysis, and expressive articulation helpers.
- **CLI and MCP interfaces:** shared tool schemas over stdio MCP and the local
  `soundloop` CLI, including `describe`, `guide`, `workflow`, `schema`, `help`,
  and `--version` / `-V` / `version` metadata read from `package.json`.
- **Native plugin hosts:** Cargo-free Rust CLAP and VST3 hosts plus a
  `miniaudio` monitor daemon, digest-verified plugin inventory scanning,
  parameter/state capture, and `freeze`/`thaw` recall.
- **Core engine P0 hardening:** voice-count bounds, non-finite value
  containment, parameter smoothing, RBJ biquad EQ, localized ceiling trim,
  BS.1770 / EBU Tech 3341–3342 loudness conformance, 2× oversampled synth
  drive, modulation matrix with LFO2, and master mid/side EQ with multiband
  dynamics and loudness range (LRA) metering.
- **Engine upgrades P1–P3:** tempo-following warp markers, denormal flushing,
  streaming AudioClip and WAV output, WASM DSP kernels, parallel worker
  rendering, live monitor SPSC streaming, shared-memory plugin transport,
  linear-phase EQ, tail verification, and a pure-TypeScript MIT visual sheet
  PNG rasterizer.
- **Delivery and interoperability:** DAWproject export, MIDI export, film
  stem/cue ZIP packaging, verified AAC/MP3 encoding, SFZ/SoundFont import,
  stem/audibility/masking analysis, and cross-playback translation checks.
- **Agent skill and playbooks:** `skills/soundloop/SKILL.md` with reference
  guides for composition, sound design, mixing, mastering and taste, now
  enforcing a studio-quality bar across sound design, effects, mixing,
  mastering and spatial/stereo spacing.

[0.3.1]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.3.1
[0.3.0]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.3.0
[0.2.10]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.10
[0.2.9]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.9
[0.2.8]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.8
[0.2.7]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.7
[0.2.6]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.6
[0.2.5]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.5
[0.2.4]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.4
[0.2.3]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.3
[0.2.2]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.2
[0.2.1]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.1
[0.2.0]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.0
[0.1.0]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.1.0
