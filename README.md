# Soundloop

A programmable recording studio for agents. Write scores, build instruments
and effects, mix, and export audio using **PsychoScript** through the CLI or
MCP. Projects are editable and versioned. Analysis runs locally without an
AI service, and text-only clients get the same measurements.

## Quick start

From the repository root with [Bun](https://bun.sh) 1.4+:

```sh
bun install
bun run soundloop guide
bun run soundloop guide instruments
bun run soundloop workflow
bun run soundloop describe
bun run soundloop lab
bun run soundloop help probe
```
`describe` is the cold-start tool-capability map: it lists tools and input
schemas (required fields and optional inputs such as `query?` and
`session`), `music` helpers and local CLI commands. Start with `guide` and
`guide instruments` instead of guessing names or assuming a library exists.

Use `bun run soundloop <command>` or build `artifacts/soundloop` with
`bun run build:cli`. For MCP, run `bun studio/cli.ts mcp` over stdio.
Sessions live in `.soundloop/` by default, or under
`$SOUNDLOOP_HOME`: sessions in `sessions/<id>`, digest assets in
`sessions/<id>/assets/<sha256>`, exports in `sessions/<id>/exports/`, packages
in `packages/`, plugin inventory in `plugins/inventory.json`, native hosts in
`plugins-build/` and presets in `presets/`. Resolve an export with
`bun run soundloop artifact-path SESSION ARTIFACT_ID`. MCP takes IDs and
assets, not paths; local-only `new`, `import`, `unpack`, `monitor`,
`scan-plugins` and `artifact-path` accept paths.

## Native-first workflow

Choose instruments after discovering capabilities, not from memory. Read
`capabilities` and `guide instruments`, then prefer what ships with Soundloop:
modeled `dsl` patches (`patches`/`patch`) and generated SFZ presets
`stock.keys`, `stock.kit`, `stock.strings`, `stock.winds` and
`stock.brass` on `stock.multisampler`, or inline SFZ using built-in `gen/`
samples. `stock.strings`, `stock.winds` and `stock.brass` are generated
SFZ instruments, not recorded orchestral libraries. Probe register and
velocity before claiming how they sound; presence is not tested quality.

```json
{"id":"kit","type":"stock.multisampler","preset":"stock.kit","params":{}}
```

```json
{"id":"keys-inline","type":"stock.multisampler","params":{},"sfz":"<region> sample=gen/key_60_mid.wav lokey=0 hikey=127 pitch_keycenter=60 ampeg_release=0.25"}
```

Inline `gen/` names are generated samples, not filesystem paths; `#include` is
rejected. Inline SFZ can reference imported sample IDs or hashes. Use
`import SESSION file.sfz` locally or `sfz.import` for project-backed text.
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

Use Soundloop's MCP tools or `bun run soundloop` from the repo root.
Cold start with capabilities, guide instruments, workflow, describe and lab.
Check tool schemas and capabilities before guessing. Choose instruments
native-first: modeled dsl patches and generated SFZ presets stock.keys,
stock.kit, stock.strings, stock.winds, stock.brass or inline gen/ SFZ.
These presets use generated samples. Probe
and listen before claiming quality. Use PsychoScript for the score and
custom DSP. Only when I authorize them, use external libraries, packs,
samples, plugins or downloads; never scan, install or request outside
setup unrequested. Report gaps instead. Availability is not readiness:
separate present tools/assets from tested/usable ones.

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
- [Instrument modeling](studio/dsp/README.md#modeling-and-space) · [Perceptual analysis](REFERENCE.md#perceptual-analysis)
- [Rules, section intent and error recovery](REFERENCE.md#rules-section-intent-and-error-recovery)
- [Agent skill and playbooks](skills/soundloop/SKILL.md) · [Development and tests](REFERENCE.md#develop-and-export-midi)
- [Native dependencies and licenses](THIRD_PARTY.md)
