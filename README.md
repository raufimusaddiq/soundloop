# Soundloop

Soundloop is a headless recording studio for agents. Use the CLI or MCP to
write a score, design instruments and effects in **PsychoScript**, and export
a mix. Sessions keep an editable history. Analysis runs locally and returns
measurements, images and files. There is no live playback.

The app, audio engine, PsychoScript runtime and CLAP and VST3 hosts are
written in [Blood](https://github.com/anomalyco/blood).

Run `soundloop sounds clap` to browse built-in procedural sounds.
Use `generate` to [save a one-shot for the sampler](REFERENCE.md#built-in-sounds)
or `device stock.physical` to choose a playable model. The
[new processing tools](REFERENCE.md#dynamic-eq-transient-shaping-and-repair)
include dynamic EQ, transient shaping and repair for clipping and crackles.

Run `soundloop guide studio` to [turn a take into editable notes](REFERENCE.md#from-a-performance-to-a-score),
[check a part's playability](REFERENCE.md#score-variation-and-playability),
[place modeled instruments in a room](REFERENCE.md#physical-instruments-and-rooms)
or [compare written and rendered attacks](REFERENCE.md#check-the-rendered-attacks-and-timbre).
The new audio tools use the pinned native libraries from
[Blood Sound](https://github.com/anomalyco/blood-sound).

## Install

Download `soundloop-<version>-linux-x64.tar.gz` or
`soundloop-<version>-windows-x64.zip` from the
[latest release](https://github.com/raufimusaddiq/soundloop/releases/latest).
The Linux native build requires **Linux x86-64**, an x86-64-v3 CPU and glibc
at least as new as the build host's. The Windows native build requires
**Windows 10/11 x86-64**. For macOS, use
[v0.1.0](https://github.com/raufimusaddiq/soundloop/releases/tag/v0.1.0).

On Linux, unpack the archive and keep `soundloop`, `clap-host` and `vst3-host`
together. From the unpacked directory, run `export PATH="$PWD:$PATH"`. On
Windows, unpack the zip and keep `soundloop.exe`, `clap-host.exe` and
`vst3-host.exe` together; run `$env:Path = "$PWD;$env:Path"` from the unpacked
directory. Install FFmpeg to encode AAC/MP3 or import SF3.

To build from source, install Git, Clang 16+ (Clang 18+ or Apple Clang 17+
on non-Windows ARM64) and the Blood toolchain named in
`blood/workspace.blood`, then run:

```sh
tools/blood-deps --fetch
tools/build-blood
export PATH="$PWD/artifacts:$PATH"
alias soundloop=soundloop-blood
```

On Windows, install Clang 16+, `lld-link` and the Visual Studio C++ Build
Tools with a Windows 10/11 SDK, stage the dependencies once in Git Bash with
`tools/blood-deps --fetch`, then run `pwsh -File tools/build-blood.ps1` and add
`artifacts` to `PATH`; the binaries are `artifacts\soundloop-blood.exe`,
`clap-host.exe` and `vst3-host.exe`.

## Quick start

Using the older v0.1.0 archive? Its `bun run soundloop` examples assume a
source checkout. Use the extracted `soundloop` executable instead. For
v0.2.0 and later, replace `monitor` and `--play` with a rendered WAV or `audition`.
On Linux check `ldd --version` if startup fails; the v0.2.8 release binary
requires glibc symbols through 2.38.

From the unpacked directory or source checkout, start the 16-bar example:

```sh
soundloop new examples/drop.js
```

Replace `SESSION` below with the returned `session`. Check the score, then
render a WAV. Replace `WAV_ID` with the `id` from `bounce`.

```sh
soundloop preflight SESSION
soundloop bounce SESSION
soundloop artifact-path SESSION WAV_ID --raw
```

Keep working in the same directory: sessions live in `.soundloop/` unless
you set `SOUNDLOOP_HOME`. `artifact-path` normally hides that directory
behind `<home>`; `--raw` prints a path you can open. Use `soundloop read SESSION`
to see the score and current revision. `new` starts a separate project.

For MCP, run `soundloop mcp` over stdio. Use `tools/list` to discover
schemas and `tools/call` to invoke `create`, `read` and the other tools.
Pass IDs and JSON objects. The CLI provides `describe`, `help COMMAND`,
`new` and `artifact-path`; an MCP-only client hands the session and
artifact ID to the local host for path resolution.

For an existing session, start with `status` and `read`. If an edit
response goes missing, use [the recovery steps](REFERENCE.md#recover-an-edit).

## Design-first workflow

1. Describe the sound that should stand out. Run `soundloop capabilities`
   and `soundloop guide instruments` to choose a source. For realistic
   acoustic parts, see `soundloop guide acoustic`. Get authorization before
   scanning plugins, installing packages or downloading samples.
2. Test the sound across pitches and velocities with `probe`. Compile-check
   custom voices with `dsl`. For recordings, `import-instrument SESSION FOLDER`
   builds an SFZ from WAV or FLAC files. See [sound design](skills/soundloop/references/sound-design.md)
   and [SoundFont import](REFERENCE.md#discover-instruments-before-arranging).
3. Arrange, mix and check the export against the brief. `soundloop workflow`
   gives the steps; `soundloop status SESSION` shows what's missing.
   `deliver.ready` covers technical checks. Use the [agent skill](skills/soundloop/SKILL.md)
   for musical decisions and the [reference](REFERENCE.md#from-draft-to-checked-master)
   for the delivery requirements.

## Prompt for your agent

Replace the bracketed brief and paste this into an agent with CLI or MCP access.

```text
Produce one finished original track in Soundloop.
Brief: [duration, style, mood, intended use, and any delivery constraints]

Use Soundloop's MCP tools or the `soundloop` command. Start with capabilities,
schema, guide design and guide instruments. Check the available tools with
MCP tools/list or CLI describe and help. Decide what should stand out in
each passage. Keep the pulse intentional. For a sparse arrangement, count
the lead and replies together and leave whole bars clear.

For realistic acoustic parts, prefer recordings when I allow them.
Use external libraries, samples or plugins only
with permission, including scans and installs. Report missing capabilities.
For synths and effects, write or adapt a PsychoScript voice or processor.
Adapt patches to the brief. Use generated SFZ presets only as placeholders
unless requested. Probe the main sounds across pitch and velocity.

Write the score in PsychoScript. Use preflight and layers to check the
arrangement. Bounce a preview. Inspect review findings, waveform and
spectrogram. Check mix, masking and translation. Compare an important
layer or effect with and without it using contribution. Revise as needed.
If you cannot hear audio, use textOnly:true on MCP media calls and say
what remains unheard.

Master to the agreed loudness and peak ceiling. Check that master committed.
On that revision, run preflight again and bounce the full master with
format:"pcm24" (48 kHz stereo). Allow time for the final release. Use the
same WAV ID for review, verify and deliver. Verify the peak ceiling,
duration and ending. Resolve blockers. Return the playable WAV path or
artifact ID, editable session and revision, and a short listening guide.
```

## Explore

- [CLI and MCP reference](REFERENCE.md) · [Production workflow](REFERENCE.md#from-draft-to-checked-master)
- [Instrument modeling](docs/dsp.md#modeling-and-space) · [Sound identity playbook](skills/soundloop/references/taste-and-sound-identity.md) · [Perceptual analysis](REFERENCE.md#perceptual-analysis)
- [Rules, section intent and error recovery](REFERENCE.md#rules-section-intent-and-error-recovery)
- [Agent skill and playbooks](skills/soundloop/SKILL.md) · [MIDI export](REFERENCE.md#export-midi)
- [Example scores](examples/README.md)
- [Dependencies and licenses](THIRD_PARTY.md)
