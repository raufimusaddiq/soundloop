# Soundloop

A programmable recording studio for agents. Write scores, build instruments
and effects, mix, and export audio using **PsychoScript** through the CLI or
MCP. Projects are editable and versioned. Analysis runs locally without an
AI service, and text-only clients get the same measurements.

**Written in [Blood](https://github.com/anomalyco/blood).** The app, its audio engine and its
CLAP and VST3 hosts are all Blood, compiled to native programs. PsychoScript
runs on Blood too.

## Install

Soundloop runs natively on **Linux x86-64**. The first native release is for
Linux x86-64 only. **Windows and macOS users stay on
[v0.1.0](https://github.com/raufimusaddiq/soundloop/releases/tag/v0.1.0) for
now**; macOS arm64 is an unpublished, unverified candidate and native Windows is
unverified.

Unpack `soundloop-<version>-linux-x64.tar.gz` from a native release (the
releases after v0.1.0) and keep `soundloop`, `clap-host` and `vst3-host`
together. It needs an x86-64-v3 CPU and a glibc at least as new as the one it
was built with. FFmpeg is optional, for `encode` and SF3 import.

To build from source, install Git, Clang 16+ and the Blood toolchain named in
`blood/workspace.blood`, then run:

```sh
tools/blood-deps --fetch
tools/build-blood
export PATH="$PWD/artifacts:$PATH"
alias soundloop=soundloop-blood
```

## Quick start

```sh
soundloop guide
soundloop guide design
soundloop guide instruments
soundloop workflow
soundloop describe
soundloop lab
soundloop help probe
soundloop new examples/drop.js
```
`describe` is the cold-start tool-capability map: it lists tools and input
schemas (required fields and optional inputs such as `query?` and
`session`), `music` helpers and local CLI commands. Start with `guide` and
`guide instruments` instead of guessing names or assuming a library exists.

Run `soundloop <command>`. For MCP, run `soundloop mcp` over stdio. There is
no live playback: render audio and judge it from the files and measurements.
Sessions live in `.soundloop/` by default, or under
`$SOUNDLOOP_HOME`: sessions in `sessions/<id>`, digest assets in
`sessions/<id>/assets/<sha256>`, exports in `sessions/<id>/exports/`, packages
in `packages/`, plugin inventory in `plugins/inventory.json`, native hosts in
`plugins-build/` (only if the hosts are not next to the executable) and
presets in `presets/`. Resolve an export with
`soundloop artifact-path SESSION ARTIFACT_ID`. MCP takes IDs and
assets, not paths; local-only `new`, `import`, `unpack`,
`scan-plugins` and `artifact-path` accept paths.

## Design-first workflow

Design sound from the brief after discovering capabilities, not from memory.
Read `capabilities`, `guide design`, `guide instruments` and the
[taste and sound identity playbook](skills/soundloop/references/taste-and-sound-identity.md).
For realistic acoustic instruments, prefer recordings when the user allows
external material: check the licence and ask before large downloads. Use `dsl`
(PsychoScript) for synths, textures, effects and special colours, or when no
recordings are allowed. Offer the user the choice; `guide acoustic` has the
details.
Probe the signature sound (usually the hook, low end or drums) across register
and velocity before arranging. For a `dsl` voice, start from this copyable starter and
trim it to the brief (`lab` lists modeling primitives,
[DSP primitives](docs/dsp.md) documents the syntax; return
`[left,right]` from `voice` for stereo):

```js
const params = {
  cutoff: { default: 1200, min: 80, max: 12000, unit: "Hz" },
  drive:  { default: 0.6,  min: 0,  max: 4,     unit: "x" },
}
const state = { phase: 0 }
const delays = { flt: 8 }
function voice(v, p, s, d) {
  s.phase = fract(s.phase + v.freq / v.sr)
  const x = saw(s.phase, v.freq / v.sr)
  const y = svf(d.flt, x, p.cutoff, 0.35, 0)
  return Math.tanh(y * (1 + p.drive * 3)) * adsr(v, 0.005, 0.15, 0.6, 0.25) * v.vel
}
```

`dsl` compile-checks source without editing the score; `probe` tests it with
notes or a device chain. Built-in `patches` are reading references for
synthesis techniques (FM, additive, modal, Karplus-Strong, formant,
wavefolding, granular-style delay clouds): read them, then adapt character,
envelope and partials in your own voice instead of dropping one in unchanged.
Use stock FX (`stock.eq`, `stock.compressor`, `stock.saturation`,
`stock.reverb`, `stock.delay` and the rest of `device {}`) for mix and master.
Every delivery must meet the studio-quality bar across all five pillars:
designed, layered timbres; purposeful, gain-staged, musically timed FX chains
free of mud, clicks and aliasing; clean mixing with frequency separation,
sub/low-end discipline, dynamic contrast, headroom and masking clarity;
mastering to target loudness (LUFS)/LRA under a true-peak ceiling with
verified exports and translation; and intentional stereo image, front-to-back
depth and verified mono compatibility.

Generated SFZ presets on `stock.multisampler` — `stock.keys`, `stock.kit`,
`stock.strings`, `stock.winds`, `stock.brass` — and inline SFZ using
built-in `gen/` sample names use procedurally generated samples, not
recordings. Treat them as reading references or placeholders, used only when
the brief asks for them or a sound is not needed. Probe register and velocity
before claiming how they sound; presence is not tested quality.

```json
{"id":"kit","type":"stock.multisampler","preset":"stock.kit","params":{}}
```

```json
{"id":"keys-inline","type":"stock.multisampler","params":{},"sfz":"<region> sample=gen/key_60_mid.wav lokey=0 hikey=127 pitch_keycenter=60 ampeg_release=0.25"}
```

Inline `gen/` names are generated samples, not filesystem paths; `#include` is
rejected. Inline SFZ can reference imported sample IDs or hashes. Use
`import SESSION file.sfz` locally or `sfz.import` for project-backed text.
`import-instrument SESSION FOLDER...` builds the SFZ from a folder of WAV/FLAC
recordings (levelled velocity layers, smooth `amp_veltrack`, and tuning only
where the periodicity measurement agrees with a harmonic check or drum modes
agree; uncertain tuning is reported in `tuningLeftAlone`), and `probe` with
`test` measures any instrument over its range.
For SF2/SF3, use the [local conversion commands](REFERENCE.md#discover-instruments-before-arranging).

Use external samples, banks, plugins or downloads only when the brief or user
authorizes them. Do not scan plugins, install packages, download assets or ask
for outside setup unrequested; report gaps (IDs and versions) instead.
`packages` searches only the configured host registry (`SOUNDLOOP_REGISTRY`),
not installed assets; an empty result does not prove local absence. `samples`
searches project audio; `capabilities` with `session` lists SFZ mappings.

Presence is not readiness. `lab.plugins.installed` reports host binaries,
`inventoryState` distinguishes unscanned, invalid and scanned inventories and `supportedEntries` counts digest-verified candidates; confirm playback using `probe`. CLAP and VST3 need their [native hosts](REFERENCE.md#capabilities-and-limits);
LV2 is discovery-only; VST3 without its host is discovery-only. `deliver.ready`
and `status.ready` cover technical checks only, never taste or listening.

Beyond scoring: `diagnose` and `denoise` inspect and clean WAV/asset IDs, and
`asset.adopt` adds an exported take to the sample library. `encode` writes a
measured AAC (`.m4a`) or MP3 copy. `film` packages aligned 48 kHz float stems
with content-digest names and `cues.json` timeline metadata for any picture or
timeline tool.
Use `bounce` with `verifyCache:true` to compare cached output against a fresh
render before publishing. See the [reference](REFERENCE.md#restoration-encode-and-film-handoff).

## Prompt for your agent

Replace the bracketed brief and paste this into an agent with CLI or MCP access.

```text
Produce one finished original track in Soundloop.
Brief: [duration, style, mood, intended use, and any delivery constraints]

Use Soundloop's MCP tools or the `soundloop` command.
Cold start with capabilities, guide design, guide instruments, workflow,
describe and lab. Check tool schemas and capabilities before guessing. Design
first. For realistic acoustic instruments prefer recordings if I allow external
material: check the licence, ask me before large downloads and offer me the
choice. For synths, textures, effects and special colours author or adapt a
brief-specific dsl voice. Probe the sounds; read built-in patches for technique and use stock FX
for mix and master. Generated SFZ presets stock.keys, stock.kit,
stock.strings, stock.winds, stock.brass and inline gen/ SFZ use generated
samples, not recordings; use them as references or placeholders only when the
brief asks or a sound is not needed. Probe and listen before claiming quality.
Use PsychoScript for the score and custom DSP. Only when I authorize them, use
external libraries, packs, samples, plugins or downloads; never scan, install
or request outside setup unrequested. Report gaps instead. Availability is
not readiness: separate present tools/assets from tested/usable ones.

Decide what should stand out in each passage. Probe the main sounds across
pitch and velocity. Write expressive parts, then use preflight and layers
to check the arrangement against the brief before rendering.

Bounce a preview. Inspect review findings, waveform and spectrogram.
Check mix, masking and translation. A/B an important layer or effect with
contribution. Revise based on evidence and musical intent. If you cannot
hear audio, use textOnly:true on MCP media calls and say what remains
unheard. Don't optimize a metric at the expense of the music.

On the final revision run preflight, full master bounce (48 kHz stereo
PCM24), review, verify and deliver on the same WAV ID. Check duration,
peak ceiling and ending. Resolve blockers. Return the playable WAV path
or artifact ID, editable session and revision, and a short listening guide.
```

## Explore

- [CLI and MCP reference](REFERENCE.md) · [Production workflow](REFERENCE.md#from-draft-to-checked-master)
- [Instrument modeling](docs/dsp.md#modeling-and-space) · [Sound identity playbook](skills/soundloop/references/taste-and-sound-identity.md) · [Perceptual analysis](REFERENCE.md#perceptual-analysis)
- [Rules, section intent and error recovery](REFERENCE.md#rules-section-intent-and-error-recovery)
- [Agent skill and playbooks](skills/soundloop/SKILL.md) · [Development and tests](REFERENCE.md#develop-and-export-midi)
- [Example scores](examples/README.md)
- [Dependencies and licenses](THIRD_PARTY.md)
