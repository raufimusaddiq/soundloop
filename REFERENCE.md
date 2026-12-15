# Soundloop reference

See the [quick start and agent prompt](README.md). In the examples below,
`soundloop` means `bun run soundloop` or the compiled CLI.

## Start a project without rendering

```sh
bun install
bun run typecheck
bun run soundloop guide
bun run soundloop workflow
bun run soundloop describe
bun run soundloop new studio/drop.js
bun run soundloop list
```

Use the returned session ID in place of `ID`. Commands take one JSON object;
`describe` lists the inputs shared by the CLI and MCP, the `music` helper
signatures and the local-only CLI commands. `schema` returns JSON Schema for
the full score and for `script`'s `{replace, remove, bpm}` return value;
unknown fields are rejected. The host stores sessions under `.soundloop/` or
`SOUNDLOOP_HOME`. Run `bun run build:cli` for a standalone `artifacts/soundloop`
with the DSP library and plugin bridge worker embedded. CLAP processing also
requires the native `clap-host` executable in `$SOUNDLOOP_HOME/plugins-build/`
(default `.soundloop/plugins-build/`). `soundloop help` and `soundloop help <command>` list usage.

Shared CLI/MCP tools accept CLI requests as inline JSON,
`@request.json`, `--file request.json`, `-` or `--stdin`. Use the file and
stdin forms for large edits instead of putting JSON on the command line.
`new` and `dsl` also take raw PsychoScript inline, as a file path, `@file`,
`--file file` or stdin; JSON `{"source": ...}` works too. A few commands
take one bare word: `device stock.eq`, `patch ks_pluck`, `patches pad`,
`packages <query>`, `plugins.describe <id>`, `preset.list <query>`, and
tools whose only required input is a session (`status ID`, `read ID`,
`graph ID`, `critique ID`). The request limit is 8 MiB; PsychoScript source
and result are each limited to 2 MiB. Files and bare words are local CLI
conveniences only; MCP receives JSON objects, never paths.

```sh
bun run soundloop new --file studio/drop.js
cat voice.js | bun run soundloop dsl --stdin
bun run soundloop dsl voice.js
bun run soundloop device stock.eq
bun run soundloop edit @edit.json
```

```sh
bun run soundloop read '{"session":"ID"}'
bun run soundloop snapshot '{"session":"ID","name":"A"}'
bun run soundloop read '{"session":"ID","snapshot":"A"}'
bun run soundloop plan '{"session":"ID","tap":"premaster"}'
bun run soundloop device '{}'
bun run soundloop device '{"type":"stock.delay"}'
bun run soundloop schema '{}'
```

To create take B, use the current revision from `read` in place of `REV`.
The `script` tool passes an isolated score copy and `music` helpers to
PsychoScript. Only the returned changes are committed, in one transaction.

```sh
bun run soundloop script '{"session":"ID","base":"REV","requestId":"delay-01","source":"const p=score.patterns.find(p=>p.id===\"drop-bass\"); p.notes[1].at+=240; return {replace:[{kind:\"pattern\",...p}]}"}'
bun run soundloop diff '{"session":"ID","before":"REV","after":"NEW_REV"}'
```

For MCP, start `bun studio/cli.ts mcp` from this directory. `create` takes
PsychoScript source directly. Local-only commands `new`, `import`, `unpack`
and `monitor` accept paths or device controls outside the MCP interface.
See [the agent skill](skills/soundloop/SKILL.md) for production playbooks.

## Production guidance for any client

`guide` ships in the CLI and MCP server. No model, network, external skill,
audio hardware or image decoder is required. `workflow.productionLoop` suggests
where to revisit a decision; `workflow.stages` lists the delivery checks.

```sh
soundloop guide synthesis
soundloop guide '{"topic":"layering"}'
soundloop guide metrics
soundloop review '{"session":"ID","audio":"WAV","textOnly":true,"source":"return review.findings.map(f=>f.id)"}'
```

Guide topics: `brief`, `synthesis`, `performance`, `layering`, `spatial`,
`mixing`, `evaluation`, `delivery` and `metrics`. Each gives a question,
actions, evidence to inspect and the next tools. MCP `textOnly:true` omits
media attachments on `probe`, `sheet`, `review`, `audition` and
`contribution`. Measurements and artifact IDs are unchanged. CLI JSON is
already text-only. Audio-capable clients can use `audition` for the original
or simulated playback profile; levels and bands refer to the clip before any
preview attenuation.

`review.findings` separates observation, numerical or score evidence,
interpretation and next tools. It prioritizes stuck output, then issues to
investigate and context. For example, a large low-band share suggests
checking the strongest taps in `mix`, not a mandatory EQ curve. `review.source`
is an optional, read-only PsychoScript rubric with `score`, `music` and
`review` globals. Its result is advisory, distinct from a blocking
`preflight.source` or failed delivery limit. `deliver.creative` makes the
limits of a technical receipt explicit.

## Instrument lab

Run `soundloop lab` for the PsychoScript modeling functions, score helpers
and plugin capabilities. You can build an instrument from an excitation
signal, a waveguide and resonant modes, or write a stereo processor with
independent reflection paths. See [DSP primitives](studio/dsp/README.md#modeling-and-space).

`probe` runs a short experiment through the production renderer without
editing the score or designating a master. This example excites a single
mode with an impulse and measures its decay:

```sh
soundloop probe '{"session":"ID","seconds":1,"source":"const delays={m:3}; function process(l,r,p,s,d,ctx){const y=resonate(d.m,l,440,0.6);return [y,y]}"}'
```

Append `--play` or `--stdout` for local audio. MCP sends a WAV inline.
To test a voice, supply `function voice(v,p,s,d)` instead. The stimulus
defaults to A4, held for half the probe. `notes` accepts score notes in ticks
at the session tempo. Pass `params` to vary controls. `chain` accepts up to
16 complete device objects in signal order after the optional source,
including stock processors and scanned CLAP instruments and effects. Use
`bounce` for project assets, keys, sends and automation.

`probe.harmonics` and `timbre.tracks[].harmonics` sample isolated written
gates across the passage. Compare early/late partial energy, pitch, velocity
and recurrent peaks. Reference pitch is MIDI A4=440, not detected pitch.
Overlapping gates and notes too short for six cycles are excluded. A shared
peak can be a body resonance, common harmonic or leftover tail. An impulse
test can distinguish some of these cases. `palette.intentionalPairs` accepts
`[{"a":"left","b":"right"}]` to keep deliberate doublings in the distance
report without flagging them as redundant.

In a score script, `music.players(pattern, seed, options)` creates independent,
editable performances. Assign the returned patterns and pan positions to
tracks and wire `cents` to `tune()` in the voice. `music.modulate(base, routes)`
combines signed control curves into linear automation points. `lab` lists
the exact arguments. No sample assets are required.

```sh
soundloop layers '{"session":"ID","fromBar":1,"untilBar":3}'
soundloop contribution '{"session":"ID","node":"hall","fromBar":1,"untilBar":3}' --play
```

`layers` also appears under `review.layers` in preflight scripts. It reports
shared instrument code, register, coincident attacks and relative pitch motion.
Use `mix` for individual levels and `contribution` for a controlled A/B at
the master. The latter plays the full mix, a 250 ms gap, then the same
passage with the named track, bus or return removed. To bypass a single
insert instead, supply `effect` with its device ID in place of `node`.
Bypassing a wet insert on a return can expose its dry input. Both passes
use the same playback gain and require deterministic live plugins. A measured
difference doesn't establish how noticeable the change is.

`layers.density` counts simultaneous written notes and note-ticks per
register. `mix.bandLeaders` ranks post-fader tracks by estimated band RMS.
`contribution.bands` reports the signed full-minus-without level change and
the power of the difference signal separately. A negative change is possible
through cancellation or downstream processing. A null dB ratio means the
numerator or denominator had no energy.

## Per-note expression, audibility and vocal space

`soundloop guide performance` explains per-note `bendCents` and `expression`.
Use the [gesture and fixed-array examples](studio/dsp/README.md#independent-note-gestures-and-dsp-arrays)
with `probe` or your own score. `guide drums` explains how MIDI pitch,
velocity, noise and stacked hits affect `stock.drum`. `help phase`, `help
transients`, `help probe` and `help vocalSpace` include JSON examples in
`inputSchema.examples`, also available through MCP `tools/list`.

```sh
soundloop audibility '{"session":"ID","node":"hall","fromBar":3,"untilBar":5}'
soundloop audibility '{"session":"ID","effect":"echo","fromBar":3,"untilBar":5,"profile":"phone"}'
soundloop vocalSpace '{"session":"ID","audio":"INSTRUMENTAL_ID","fromBar":3,"untilBar":11}'
soundloop vocalSpace '{"session":"ID","audio":"INSTRUMENTAL_ID","vocalAudio":"VOCAL_ID","fromBar":3,"untilBar":11,"lowHz":300,"highHz":5000}'
```

**Audibility** renders the full and bypassed master over up to 8 seconds.
`node` removes outgoing audio from a track, bus or return; `effect` bypasses
one insert. Choose exactly one. `audibility` returns numbers only;
`contribution` includes the same estimates and a playable A/B. `profile`
applies to the estimate, not the A/B WAV. The residual includes downstream
processing. A tiny change can come from a quiet source, a gap in its part
or routing. Compare `relativeToRestDb`, `atRiskShare` and `exposedWindowShare`
before changing gain. The masking model compares channels independently;
test mono if separation relies on panning. Results are hypotheses, not proof.

**Vocal space** reads a mono/stereo instrumental WAV, up to 32 seconds per
selection. The default 250–4000 Hz region is adjustable. Compare `centerDbfs`
and `centerShareOfBand` across 250 ms windows, relative to the selection.
The center is the mid signal, so even a hard-panned sound contributes.
Use `audioStartBar` when frame zero of the file is an excerpt. Optionally
provide a different, time-aligned isolated vocal WAV at the same sample rate
and intended mix level. `vocalAgainstBed` estimates full-band masking of its
center channel. Without a vocal this field is null; no intelligibility or
genre score is assigned.

## Perceptual analysis

`probe`, `timbre.tracks[]` and `review` include `hearing`. For a short
passage use `audition.beforePreviewGain.hearing`. `contribution.hearing`
compares the full and bypassed signals with the same method. These are
deterministic, relative estimates without playback calibration.

- **Timbre:** a 2,048-sample Hann spectrum feeds overlapping bands spaced
  one equivalent rectangular bandwidth (ERB) apart. Power compression
  (exponent 0.23) reduces the dominance of strong partials. `centerErb` and
  `spreadErb` describe position and spread on that auditory scale;
  `upperExcitationShare` measures compressed excitation above 3 kHz.
  `motion` is the mean change in normalized band shape between adjacent
  active frames, from 0 to 1. Compare matched passages, not universal targets.
- **Depth:** `spatial` reports stereo coherence, unsigned lag and the
  energy share of windows with inverted peak correlation. It samples up
  to 32 windows with ±1 ms lag. Mono or insufficient evidence returns null.
  For a return node, compare `depth.returnChangeVsRestDb` with bypassed
  coherence and timbre. The difference includes downstream processing.
  No distance in meters can be inferred from these measures alone.
- **Impulse probe:** supply only an effect or effect chain. `impulseResponse`
  reports first arrival, energy center time, clarity (first 80 ms versus
  later energy), definition (first 50 ms fraction) and a T60 estimate from
  the integrated −5 to −25 dB decay. Lengthen `seconds` if the tail is cut.
  A wet-only path excludes the direct signal. Use a linear, stationary
  system for room interpretation.
- **Masking:** `masking.pairs[].aMaskedByB` and `bMaskedByA` separate
  simultaneous and forward-only risk as fractions of target energy.
  Thresholds start 6 dB below the masker, spread up/down by 10/20 dB per
  ERB and fall 12 dB per 50 ms. `strongest.atMs` is relative to the selection.
  Include lead-in for preceding sounds. Null indicates insufficient target
  energy. No spatial release from masking or absolute hearing threshold is
  assumed. Confirm a suspected conflict with `contribution` or listening.

## From draft to checked master

`workflow` lists production stages. `status` reports completed and missing
checks, blockers and the next command. Evidence stays in the session, outside
the score and portable bundle. Every new revision starts fresh. A different
WAV, even from the same revision, requires its own audio checks.

```sh
bun run soundloop preflight '{"session":"ID"}'
bun run soundloop bounce '{"session":"ID","format":"pcm24"}'
# Use the returned id as WAV.
bun run soundloop review '{"session":"ID","audio":"WAV"}'
bun run soundloop verify '{"session":"ID","audio":"WAV","limits":{"maxTruePeakDbtp":-1}}'
bun run soundloop status '{"session":"ID","audio":"WAV"}'
bun run soundloop deliver '{"session":"ID","audio":"WAV"}'
```

`review` includes a waveform, spectrogram, stereo scope, section energy,
level and tone measurements, translation simulations and score critique.
The spectrogram uses log-frequency rows, a relative −80…0 dB color scale,
and overlapping windows over the whole WAV. `sheet.spectrogram.timeline`
summarizes the same cells as time ranges and peak dB per adjacent pair of
`bandEdgesHz`. These peaks are distinct from average band energy shares.
Pass `sectionBars` to measure the build and entrance at each supplied boundary.
Inspect the result before deciding whether to revise. `review` and `sheet`
send an inline PNG to MCP clients. The CLI prints an SVG reference, a PNG
reference and up to 64 bins of peak and RMS values across both channels.
`sheet` alone is useful for previews. To get an image or raw local path:

```sh
bun run soundloop sheet '{"session":"ID","audio":"WAV"}' --stdout > sheet.png
bun run soundloop artifact-path ID PNG_ID --raw
```

`deliver` rechecks the file and returns an existing artifact only for a
frame-zero master covering all scheduled notes, bounced after preflight,
reviewed and verified with a peak ceiling and no failed or unknown limits.
A custom preflight returning `false`, `{ok:false}` or `{pass:false}` blocks
delivery. Craft warnings are advisory; these checks don't establish listening
or creative quality. Specify duration and loudness limits for your brief.
You can still bounce a preview at any time.
`review.integrity` reports channel DC means and up to 16 spans of nearly
constant nonzero signal. `deliver` rechecks for stuck output in 100 ms
windows, even on older verified files. A DC offset alone is advisory.

## Score first, then check a transition

`preflight` runs the craft checklist and your own read-only PsychoScript on
the score. `arrangement` compares two sections without touching audio. For
example, check what changes at bar 17 compared with bar 5:

```sh
soundloop preflight '{"session":"ID","fromBar":17,"untilBar":21,"againstBar":5,"source":"return review.arrangement.tracks.filter(t=>t.onDownbeat).map(t=>t.name)"}'
soundloop arrangement '{"session":"ID","fromBar":17,"untilBar":21,"againstBar":5}'
```

Here `soundloop` means `bun run soundloop`. Substitute your own bars, session,
track IDs and WAV digest. For a partial bounce, specify `audioStartBar` (the
first bar of the WAV; default 1). Pin `revision` when checking a prior take.

```sh
soundloop impact '{"session":"ID","audio":"WAV","bar":17,"baselineBars":3}'
soundloop transients '{"session":"ID","audio":"WAV","track":"snare","fromBar":17,"untilBar":25,"excludeEntry":true,"skipGaps":true,"summaryOnly":true}'
soundloop phase '{"session":"ID","a":"kick","b":"bass","bar":17}'
soundloop masking '{"session":"ID","tracks":["snare","keys"],"fromBar":17,"untilBar":19}'
soundloop translation '{"session":"ID","audio":"WAV"}'
soundloop fingerprint '{"session":"ID","audio":"WAV","sectionBars":[1,5,13,17,29],"summaryOnly":true}'
soundloop audition '{"session":"ID","audio":"WAV","fromBar":16,"untilBar":18,"profile":"phone"}' --play
```

`phase` and `masking` render aligned track taps. `masking` compares 2–16
tracks per call; with more than 16 tracks and no `tracks` argument it uses the
tracks sounding in the range when that is 2–16 (reported in `selection`),
otherwise it fails with `TOO_MANY_TRACKS` and guidance. The other audio checks read
an existing WAV. For `critique`, `preflight` and `fingerprint`, supply
`sectionBars` starting with 1 for the intended form rather than estimated
boundaries. `impact.baseline.full.barLiftDb` excludes the quiet gap at the
end of the build. `translation` defaults to the whole WAV.

`audition` returns a clip ID and an MCP audio block (up to 12 seconds).
Use `--play` with an installed player or `--stdout` to pipe WAV bytes.
To analyze outside files without importing them or opening a project:

```sh
soundloop inspect-file master.wav
soundloop verify-file master.wav '{"maxTruePeakDbtp":-1,"maxEndPeakDbfs":-70}'
soundloop compare-files take-a.wav take-b.wav
```

`inspect-file` and `inspect` report header facts in `file`: `encoding`
(`pcm` or `float`), `format` (`pcm16`, `pcm24`, `float32`, ...), `bitDepth`,
`channels`, `sampleRate`, `blockAlign`, exact `frames`, `dataBytes`,
unrounded `durationMs` and whether the header is `extensible`. Files with
duplicate `fmt `/`data` chunks, a mismatched block alignment or a partial
final frame are rejected. Cached `inspect` and `compare` reports are
versioned (v3 follows the true-peak meter version), so older cache entries,
including those without `file` or measured with the 12-tap true-peak meter,
are recomputed.

[How to interpret these checks](skills/soundloop/references/score-first.md).

## Rules, section intent and error recovery

Every advisory warning from `impact`, `review`, `translation`, `masking`
and `master` cites a shared rule: `metric`, `comparison`, `threshold`,
`unit`, `reason` and a next `check`. `soundloop rules` lists them all;
`rules master` or `rules '{"tool":"master"}'` filters by tool. Results carry the evaluated
evidence (`impact.rules`, `translation.profiles[].evidence`,
`masking.pairs[].evidence`, `master.mastering.evidence`) with the measured
value and `status` `pass`, `warn` or `unknown` (null means unmeasurable, never
success). Rules are engineering heuristics, not taste or genre targets.

**Section intent.** Name what a boundary should do, and `impact` judges it
against that purpose instead of assuming every section must get louder:

| intent | expectation (vs active baseline) | warns when |
|---|---|---|
| (none) | legacy checks | gap, no lift, no attack lift, no bass attack lift |
| `lift` | bar and attack louder | `barLiftDb <= 0` or `attackLiftDb <= 0` |
| `contrast` | any band changes | largest band change `< 1.5 dB` in magnitude |
| `reduction` / `breakdown` | quieter section | `barLiftDb > -1 dB` (silence passes) |
| `sustain` | continuity | `|barLiftDb| >= 3 dB` |
| `release` | energy eases or holds | `barLiftDb > 1.5 dB` |

```sh
soundloop impact '{"session":"ID","audio":"WAV","bar":21,"baselineBars":3,"intent":"breakdown"}'
soundloop review '{"session":"ID","audio":"WAV","sectionBars":[1,9,21,29],"sectionIntents":{"21":"breakdown","29":"lift"}}'
soundloop preflight '{"session":"ID","sectionBars":[1,9,21,29],"sectionIntents":{"21":"sustain"}}'
```

Rules that do not apply to the intent are listed in `suppressed`. In
`preflight` and `critique`, a `sustain` bar without an onset cue counts as
intended continuation, and `arrangement` accepts repeated parts for a
sustained section. `review` measures every intent bar, even outside
`sectionBars`, and warns when an intent bar lies past the WAV.

**Mastering evidence.** `master.mastering` compares premaster and master from
the final measurement render. `alignment` cross-correlates the mono sums
within ±12 ms around the loudest premaster peak; the renderer
latency-compensates both taps, so `lagFrames` should be 0, and any measured
lag is used for the window comparison. `crest` reports whole-file peak-to-RMS
before and after. `transients` measures the 8 most transient active 100 ms
premaster windows and the same aligned windows in the master. Warnings
cover limiter peak reduction above 6 dB, limiting in at least half the blocks
with mean reduction of 2 dB or more, master-chain compression active half the
time at 3 dB mean, crest loss of 3 dB or more, median transient loss of 2 dB
or more and a centroid shift of 10% or more. They never block the commit.

**Recoverable errors.** CLI failures print one JSON object on stderr; MCP
returns the same object as `structuredContent.error` and as a second text
item after the plain message:

```json
{"code":"OVERLAPPING_NOTES","message":"Overlapping pitch 60 on track \"lead\" at tick 480: ... (+3 more same-pitch overlaps; see overlaps)",
 "overlaps":[{"track":"lead","pitch":60,"tick":480,"bar":1,"beat":1,"earlier":{"pattern":"p","note":"a","clip":0},"later":{"pattern":"p","note":"b","clip":1},"fix":"Shorten ..."}],
 "total":4,"truncated":false,"suggestions":["Apply each fix in one edit; ..."]}
```

Common fields: `entity` or `entities` (the offending argument, note, clip,
track, field or patch), `expected`, `actual`, `suggestions`, and `total` /
`truncated` for bounded lists (at most 25 overlaps, 20 other entities).
Codes include `MISSING_ARGUMENT`, `UNKNOWN_ARGUMENT`, `INVALID_ARGUMENT`,
`BAD_JSON`, `UNKNOWN_COMMAND`, `UNKNOWN_FIELD`, `NOTE_RANGE`,
`MISSING_PATTERN`, `OVERLAPPING_NOTES`, `INVALID_MIX`, `BAD_TRACKS`,
`BAD_BAR_RANGE`, `BAD_PROFILE`, `BAD_AUDIO_ID`, `BAD_INTENT`,
`UNKNOWN_DEVICE` and `UNKNOWN_PATCH`. Store errors keep their codes
(`STALE_REVISION` adds `expected.base`; `CONFLICT`, `NO_ENTITY` and others
add a correction). Messages keep their earlier wording. Edits are
all-or-nothing: a rejected edit never moves the head. Host paths are
replaced by `<home>`, `<repo>` or `<tmp>` in every message and detail.

## Capabilities and limits

- `pack` collects reachable score revisions and available assets. Reopen with
  `bun run soundloop unpack <bundle.json>`. `midi` exports an editable score.
- `bun run soundloop import ID sample.wav` adds media by digest. Set a
  `stock.sampler` device's `asset` to that digest. FLAC files can be indexed
  into the sample library; sampler playback currently requires WAV at the
  session rate (48 kHz).
- `device {}` lists every stock device type with a summary and param names;
  `device {"type":"stock.delay"}` returns ranges, defaults, units and meters.
  Unknown types fail with `UNKNOWN_DEVICE`.
- Plugin hosting is CLAP-only. VST3 and LV2 are detected and reported
  `UNSUPPORTED`; installing a compiler or `lilv` alone does not enable processing.
  `plugins.scan` roots are configured by the host, e.g.
  `SOUNDLOOP_PLUGIN_PATH` or the local `scan-plugins` CLI command (not path
  arguments from agent tools); agents see plugin IDs, never paths.
  `plugins.list` / `plugins.describe` query the inventory, `plugins.state`
  captures state, `freeze`/`thaw` render and restore a track through its chain,
  and `preset.save` / `preset.list` / `preset.apply` save and reuse device
  presets.
- Multi-pass `master` and multi-tap `timbre` require deterministic plugins.
  Scanning alone does not establish determinism. On `NONDETERMINISTIC_MULTIPASS`,
  freeze affected instrument tracks first (including any keyed compression),
  or use `master` with `maxIterations: 1` for a single measurement attempt.
  `thaw` restores live processing. The default export length survives
  freeze/thaw (the baked tail is counted once); pass an explicit `untilFrame`
  only to override the window.
- Custom sound and analysis: `dsl` compile-checks PsychoScript DSP source,
  `patches`/`patch` list and return reference DSP patches, and `generate` runs
  confined generator code into a WAV asset. `mix`, `timbre`, `palette`,
  `critique` and `master` provide one-call mix analysis, timbre
  fingerprints/similarity, the craft checklist and loudness assist.
- `edit` and `script` accept `kind: "bus"`. A single `replace` array can
  reference tracks, buses, patterns and devices defined later in that array.
  The complete transaction must validate before the revision advances.
  `stock.gain.fadeDb` is a separate −96…0 dB attenuation. Automate it from
  0 to −96 for a fade-out; a fixed value just lowers the entire signal.
- `bounce` explicitly requests stock DSP output. Select a track, return,
  `premaster` or `master` tap. Optional `maxSeconds` caps render length
  (default bound 600 s); the response reports `frames`, `durationMs`,
  `tailFrames` and warns when the default tail extends past the
  last bar. `bounce`, `midi`, `sheet` and `pack` return an artifact `id` and a
  session-relative `name`. Resolve a local path with
  `bun run soundloop artifact-path ID ARTIFACT_ID`. Use `inspect`, `fingerprint`, `compare`, `verify` or `sheet`
  on WAV IDs; inspect/fingerprint/compare are cached per WAV digest in memory
  and under the session's `exports/` directory. `verify` accepts `minLufs`,
  `maxLufs`, `maxTruePeakDbtp`, `maxSamplePeakDbfs`, `minDurationMs`,
  `maxDurationMs`, `maxTrailingSilenceMs`, `maxEndPeakDbfs`, `lufsTolerance`.
  `maxTailMs` is a compatibility alias for the maximum trailing time at or
  below −60 dBFS across **all** channels. A zero limit forbids trailing silence;
  use `maxEndPeakDbfs` for a quiet last 20 ms. Check the exported WAV with
  `verify` for true peak. At zero lookahead the stock limiter controls sample
  peaks only. A final lookahead limiter on `master` can trim the entire export
  to catch peaks at the cut. The trim depends on the window and is not applied
  to stems. Compare summed float stems to `premaster`. `plan` only computes
  metadata.
- The MCP server returns `structuredContent` alongside text content in
  `tools/call` results and rejects request lines over 8 MiB with JSON-RPC
  error `-32600`.
- `monitor ID 9 17` is an opt-in loop preview via `aplay`, `paplay` or `ffplay`. It prepares
  committed revisions in advance, not a native low-latency audio callback.
  Neither playback nor DSP output has passed audio acceptance tests yet.
- `SOUNDLOOP_REGISTRY` points at a host-managed JSON catalog (see
  `studio/packages.ts`). Installation caches digest-checked artifacts, not
  arbitrary executable code. There is no hosted catalog bundled here.
- `engine` reports UAPMD binaries on PATH. The adapter targets existing UAPMD
  projects. Full native sequencing, VST3/LV2 hosting, live transport and
  cross-platform device integration are pending; CLAP hosting is the
  delivered plugin path.

## Develop and export MIDI

```sh
bun install
bun run typecheck
bun run test:tear
bun run compose studio/house.js house.mid
```

Run these commands from the repository root with Bun 1.4+. The Tear models
and MIDI example need no audio device or FFmpeg. The full suite uses Linux
and GCC to build local CLAP fixtures. `bun run test:tear` runs Tear's
properties through its Bun adapter, then discovers `*.tear.ts` models and runs
100 trials each. `bun run test:tear:faults` separately checks worker isolation
using deliberately crashing and hanging CLAP fixtures. For a model failure, run the printed
replay command with `bunx tear` and append `--twice` to check reproducibility.

Edit `studio/house.js`
to change the kick and bass patterns. The host validates the score, expands
clips and writes type-1 MIDI. Assign instruments after importing into a DAW.
The first slice uses constant integer BPM, 4/4, 960 ticks per quarter and
one channel per track. MIDI export is limited to 16 tracks (`MIDI_TRACK_LIMIT`
names the count; channels never wrap); scores themselves hold up to 64 tracks.
Same-pitch overlaps on a track are rejected.

## Optional audio render demo

```sh
bun run render
```

Requires Bun 1.4+ and FFmpeg. Each run writes
three takes under `studio/out/<session>/`. The script measures the first mix,
adjusts both buses for headroom in take 2, then restores the original in take 3
and checks that the float mixes match byte for byte. Snapshots last one run.

## PsychoScript mixing and mastering

`studio/mix.js` runs in PsychoScript and calls `snapshot`, `bounce`, `restore`
and `sameMix`. The Bun host
resolves four supplied WAVs, builds track filters and two buses, renders a
float mix, then applies two-pass loudness normalization. It remeasures the
48 kHz, 24-bit stereo export. Exit code 2 means the delivery check failed.
Inspect `studio/out/<session>/take1/{master.wav,report.json,graph.txt}`.
To try a variation, edit the script and run with a new directory name:

```sh
cd studio
bun render.ts mix.js take2 pulse.wav air.wav sub.wav bells.wav
```

## Archived synth experiment (optional, separate from Soundloop)

The following commands describe the earlier experiment only.

Local prototype for a coding agent. Requires Python 3.10+, NumPy and ffmpeg on PATH.
Run `python3 example.py` in this directory for a render → measure → edit → render
loop targeting −2 dBFS sample peak, followed by a snapshot restore check.

```sh
python3 loop.py song load demo.json
python3 loop.py song snapshot take1
python3 loop.py song edit '{"tracks":{"bells":{"gain_db":-15}},"gain_db":-5}'
python3 loop.py song render take2
python3 loop.py song restore take1
```

Use a new render name each time. Inspect `renders/SESSION/NAME/` for WAV,
spectrogram, score and report. Peak and RMS are measured before hard clipping
and 16-bit conversion; null means silence. They do not measure perceived quality.
Track peaks exclude master gain.

Keep `python3 loop.py serve` running for warm requests over stdin/stdout.
Send one JSON array per line, e.g. `["song","edit",{"bpm":105}]`.
Responses are JSON objects; check `error` before continuing. Sessions and
immutable named snapshots persist in `soundloop.sqlite` in the working directory.
Use trusted local clients only: `load` reads local files.

Notes are `[startBeat, lengthBeats, midiPitch, velocity0to1]`. The end of
the score cuts tails. Voices: keys, bass, kick, hat (unpitched). Edits merge
objects, replace arrays and delete keys with null. Invalid edits roll back.
This is a small mono synth, not a plugin host or a perceptual listening model.

## True peak, 64 tracks and per-window dynamics

**True peak.** Every dBTP number (`inspect`, `inspect-file`, `verify`,
`compare`, `tapMetrics`, streaming `mix` taps, the stock limiter's detector and
the final `bounce` ceiling trim) now comes from one 4x polyphase meter
(`TRUE_PEAK_PHASES`, `TruePeakMeter` in `studio/perception.ts`): 128-tap
Kaiser(β=8) windowed sinc, 32 taps per phase, silence-padded at the end. The
earlier 12-tap meter rolled off near Nyquist and read dense masters about 1.4 dB
low (`Falling-Lights.wav` −1.03 dBTP). Calibration, all 48 kHz:

| File | Sample peak | New meter | FFmpeg `ebur128=peak=true` | 16x 64-tap reference |
| --- | --- | --- | --- | --- |
| Falling-Lights | −1.03 dBFS | +0.46 dBTP | +0.4 | +0.98 |
| Glasshouse-Sermon | −1.03 dBFS | −0.81 dBTP | −0.8 | −0.78 |

The meter agrees with FFmpeg within 0.1 dB on both files. The
high-resolution reference is higher on Falling-Lights because that render has
energy right at Nyquist, which any 4x BS.1770 meter, including FFmpeg's,
band-limits. On band-limited material the meter stays within 0.05 dB above and
0.25 dB below the reference in the tested cases. Results are chunk-size invariant and bit-identical
between whole-buffer and streaming use (`studio/truepeak.property.test.ts`).
At 48 kHz, limiter lookahead of 1 ms or more observes the whole 32-sample support.
`status` requires a new `verify` when a true-peak check used the old meter. Re-run
`master` or `bounce` on renders made before this change: the limiter now sees
the higher peaks and may reduce gain more. Opt-in calibration against FFmpeg:
`SOUNDLOOP_FFMPEG=/path/to/ffmpeg bun test studio/truepeak.property.test.ts`.

**Track capacity.** A score holds 1–64 tracks (`MAX_TRACKS` in
`studio/score.ts`, the `tracks` schema `maxItems`, validation message
`track count must be an integer in 1..64`). Render state, delay lines and the
streaming meters scale with node count inside the existing render memory budget
(`planRenderMemory` still rejects over-budget requests). Limits that stay lower
are explicit: `masking` 2–16 tracks (pairwise), `midi` 16 tracks, `layers`
`tracks` filter 64. Neither tool truncates silently.

**Per-window dynamics.** `mix` returns `dynamics` and `master` returns
`gainReduction.dynamics` when a compressor or limiter reduced gain by 0.1 dB or
more. The selection is cut into at most 64 windows of at least 100 ms. Rows are
`[startMs, grDb, atMs, triggerMs]` (`fields`): the strongest reduction in the
window, the output moment that carried it and the input moment that demanded it,
both aligned to the score timeline and relative to the selection start, so a
4 ms limiter lookahead does not displace the reduction from its peak. Limiter
triggers are the true-peak centre that last pulled the gain down; compressor
triggers are the loudest detector sample in the same 256-frame block. `key` names
a sidechain source. `devices` lists the 12 strongest devices (≤24 rows each,
`truncated` when cut); `clusters` merges adjacent active windows on `premaster`
and `master` into peak clusters, strongest first. The final window can be
shorter than 100 ms. Per-device `max`, `mean` and `activeShare` are still
block statistics, not averages of window peaks. Windows are stored with
cached stems, so cache hits, streaming `mix` and full renders report identical
values; a few hundred bytes per device are counted in `dynamicsBytes`.
