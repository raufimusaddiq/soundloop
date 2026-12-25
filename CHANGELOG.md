# Changelog

All notable changes to Soundloop are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `bounce` with a single `tap` now renders only the nodes that tap depends on
  (its audio inputs, sends into it, active sidechain sources and choke-group
  partners), in the original order. Latency, alignment, tail, choke and freeze
  planning still use the full graph, and the output is bit-identical to 0.2.1.
  Recordings used only by nodes outside that closure are still validated
  (existence, hash, format and decode, plus clip-compile checks where the full
  graph would compile them) and charged to the input budget; their decoded
  clip, sampler and IR audio is not kept for rendering, while DSL table assets
  are still collected. Omitted DSL devices are still compiled and checked (source,
  params, operation limit, polyphony) but create no voices or state and are
  never run. Runtime non-finite audio faults and stolen-voice warnings cover
  only the nodes that feed the tap; structural, device, sidechain and input
  validation still covers the whole score. Telemetry and node-cache paths
  still render the full graph; stem-cache paths keep the full graph when the
  cache is active; multi-tap collection renders the union of its taps'
  closures.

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
- The `bun run render` demo (`examples/mix.js` is kept, but not runnable) and
  the render speed benchmark gate.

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

[0.2.1]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.1
[0.2.0]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.2.0
[0.1.0]: https://github.com/raufimusaddiq/soundloop/releases/tag/v0.1.0
