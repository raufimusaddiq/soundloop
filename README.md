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
bun run soundloop workflow
bun run soundloop help probe
```

Use `bun run soundloop <command>` or build `artifacts/soundloop` with
`bun run build:cli`. For MCP, run `bun studio/cli.ts mcp` over stdio.
Sessions live in `.soundloop/` by default. CLAP and VST3 processing require
their [native hosts](REFERENCE.md#capabilities-and-limits); LV2 is discovery-only.
Run `bun run soundloop lab` to check local availability.

Beyond scoring: `diagnose` and `denoise` inspect and clean WAV/asset IDs, and
`asset.adopt` adds an exported take to the sample library. `encode` writes a
measured AAC (`.m4a`) or MP3 copy. `baku` packages aligned 48 kHz float stems with
content-digest names, `ops.json` and `cues.json` for a Baku cut
(`ba edit apply --ops @ops.json`).
Use `bounce` with `verifyCache:true` to compare cached output against a fresh
render before publishing. See the [reference](REFERENCE.md#restoration-encode-and-baku-handoff).

## Prompt for your agent

Replace the bracketed brief and paste this into an agent with CLI or MCP access.

```text
Produce one finished original track in Soundloop.
Brief: [duration, style, mood, intended use, and any delivery constraints]

Use Soundloop's MCP tools or `bun run soundloop` from the repo root.
Start with guide, workflow and lab. Check tool schemas before guessing.
Use PsychoScript for the score and custom DSP. Design original sounds;
use external audio or plugins only if I ask for them.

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
