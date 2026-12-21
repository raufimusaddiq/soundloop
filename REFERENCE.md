# Soundloop reference

See the [quick start and agent prompt](README.md). In the examples below,
`soundloop` means `bun run soundloop` or the compiled CLI.


## Discover instruments before arranging

`capabilities` is the read-only entry point for agents. It does not scan,
activate a plugin, download a bank or edit a session. Use `capabilities bass`
or `capabilities '{"query":"pluck","session":"ID"}'`. The default view
lists built-ins, local package pointers, registry offers, and plugin checks.
Supply a session for SFZ mapping IDs and lock entries. Registry and cache
inventory are distinct; use `ensure` before relying on a lock. The plugin inventory state is
`unscanned`, `invalid` or `scanned`. Host header checks and binary verification
do not certify successful audio processing. Use `probe` with the intended
notes and velocities. Only scan trusted roots when authorized.

`guide design`, `guide instruments` and `guide samples` cover design-first
sound selection. Every project authors or adapts at least one brief-specific
`dsl` voice for its signature sound (hook, low end or drums) and probes it
before arranging; built-in `patches` are reading references to adapt and stock
FX handles mix and master. All delivered audio must meet the studio-quality bar:
designed, layered timbres; purposeful, gain-staged, timed FX chains free of mud,
clicks and aliasing; clean frequency separation, sub/low-end discipline,
headroom and masking clarity in the mix; target loudness (LUFS)/LRA under a
true-peak ceiling verified on the export; and intentional stereo spacing,
front-to-back depth and verified mono compatibility. Built-in SFZ presets use procedurally generated
multisamples, not recordings; treat them as references or placeholders only
when the brief asks for them or a sound is not needed. Choose by sound and
register; no genre is selected automatically. Use `device stock.multisampler`
to see the complete preset list. Specify exactly one of `preset`, `sfz`,
`asset`, `pack` on the device, **outside** `params`.

```sh
soundloop capabilities delay
soundloop probe '{"session":"ID","chain":[{"id":"keys","type":"stock.multisampler","params":{},"preset":"stock.keys"}],"textOnly":true}'
soundloop import ID path/to/instrument.sfz
soundloop soundfont-list path/to/bank.sf2
soundloop soundfont-import ID path/to/bank.sf2 0 40
```

`import` resolves local SFZ sample files within the mapping's directory and
commits the mapping and media together. Project mappings use asset IDs, not
local file paths. For MCP, send inline SFZ with project/imported sample
hashes for custom material; inline SFZ using only built-in `gen/` sample names
is a stock placeholder (not authored material). Use `sfz.import` to save such
text as a mapping in the current project. `#include` is unsupported. Inspect
parser warnings.

SoundFont import selects one zero-based bank/program, translating its
sample zones into an SFZ asset and WAV files. Only the local CLI accepts
paths. Choose assets you are authorized to use and redistribute. SF3 Vorbis
decoding needs FFmpeg. This is sample-zone conversion, not a complete
SoundFont synthesizer. Inspect conversion warnings and test the result with
`probe` before arranging. Bank files are limited to 256 MiB. Conversion targets sample regions,
not modulation matrices or effects. SF3 uses at most 256 decodes and a
60-second decode budget. Converted samples play through `stock.multisampler`
without a SoundFont player.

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
the full score and for `script`'s edit return value;
unknown fields are rejected. The host stores sessions under `.soundloop/` or
`SOUNDLOOP_HOME`. Run `bun run build:cli` for a standalone `artifacts/soundloop`
with the DSP library and plugin bridge worker embedded (`artifacts/soundloop.exe`
on Windows). CLAP and VST3 processing use separate native executables,
`clap-host` and `vst3-host` (add `.exe` on Windows), in `$SOUNDLOOP_HOME/plugins-build/`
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

On Windows PowerShell 5.1, inline JSON quoting mangles double quotes; prefer
a file or stdin instead of command-line JSON (this applies to the single-quoted
examples below, including `review` with a `source` rubric):

```powershell
'{"type":"stock.eq"}' | soundloop device -
soundloop device --file req.json
```

(Lengthy example: `$req = @{ session = "ID" } | ConvertTo-Json -Compress; $req | soundloop read -.`)
Positional arguments such as `soundloop guide synthesis` are PowerShell-safe.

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
`edit` and `script` can also replace `tempoMap`, `meterMap` and `sections`.
Omit a field to keep it, or pass `[]` to clear it. A tempo point at tick
zero takes precedence over `bpm`. Thaw frozen tracks before changing tempo
to avoid shortening the captured audio. Use `diff` and `restore` for timing
edits as for note edits.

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

Guide topics: `instruments`, `design`, `restoration`, `timeline`,
`plugins`, `brief`, `synthesis`, `performance`, `drums`, `vocals`,
`layering`, `spatial`, `mixing`, `evaluation`, `delivery`, `film` and
`metrics`. Each gives a question,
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
editing the score or designating a master. A copyable instrument starter
(probe with `{"session":"ID","source":"...","textOnly":true}`; return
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

This example excites a single mode with an impulse and measures its decay:

```sh
soundloop probe '{"session":"ID","seconds":1,"source":"const delays={m:3}; function process(l,r,p,s,d,ctx){const y=resonate(d.m,l,440,0.6);return [y,y]}"}'
```

Append `--play` or `--stdout` for local audio. MCP sends a WAV inline.
To test a voice, supply `function voice(v,p,s,d)` instead. The stimulus
defaults to A4, held for half the probe. `notes` accepts score notes in ticks
at the session tempo. Pass `params` to vary controls. `chain` accepts up to
16 complete device objects in signal order after the optional source,
including stock processors and scanned CLAP or VST3 instruments and effects. Use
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
`music.groove(notes, template, amount)` applies a timing/velocity feel
(`GROOVE_TEMPLATES`), `music.strum(chord)` rolls chord tones low->high or
high->low, `music.voiceLead(chords)` picks the smoothest voicing per chord, and
`music.phrase(notes)` shapes a line (dynamic arc, accents, closing breath).
`music.barTick(bar, score)` is the meterMap-aware `music.bar`: with a 4/4 -> 3/4 -> 4/4
`meterMap` it returns the true tick of any bar (`music.bar` stays 4/4 only).
Place meter changes on bar lines of the preceding meter (initially 4/4).
`METER_NOT_ON_BAR_LINE` reports the adjacent bar starts. For example, after
one 4/4 bar, switch to 3/4 at tick 3840; the next bar starts at 6720.
Custom roles such as `hook` or `build` are valid without implied review
expectations. Start with a lowercase letter and use up to 64 lowercase
letters, digits or hyphens.
Use `sections` to describe roles, `expectLift:false` for a deliberate
pullback and `sectionIntents` for specific expectations. See [the rule
reference](#rules-section-intent-and-error-recovery).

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
register. In chorus/drop sections, unison/parallel `pairs` carry
`intentionalDoubling: true`, and `layers.sectionRole` reports the section
role at `fromBar`. `layers` accepts up to 128 tracks. `mix.bandLeaders` ranks post-fader tracks by estimated band RMS.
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

## Restoration, encode and film handoff

**Diagnose and denoise.** `diagnose` and `denoise` accept an exported WAV ID
or a library asset digest; bytes are SHA-256 verified before analysis.
`diagnose` returns an advisory `report` (clipping, DC, noise floor and tonal
candidates) with the original `source` ID. Evidence, thresholds and Welch
metadata are included by default; the raw `report.welch.psdDbfs` bins are
omitted unless `includeSpectrum:true` (on `diagnose` or `denoise`). A
sustained musical note can resemble hum, so compare quiet and active passages
before acting. `denoise` runs adaptive spectral reduction on mono/stereo
audio: `strength` 0..1 (0 bypasses; the output is the matching float32 WAV),
optional `floorDb` bounds attenuation. It writes a new float32 WAV artifact
(`source`, `id`, `name`, `frames`, `sampleRate`, `report`) without changing
the score or source. The diagnosis fields in a denoise report concern the
INPUT; `report.processing` reports what denoising changed. Run `diagnose` on
the new output ID for after diagnostics. Listen to both at matched level and
check attacks, tails and quiet words. `asset.adopt` adds an exported WAV ID (verified, exported-only) to the
session library as a content-addressed asset using `base` and `requestId`;
repeating the same request is idempotent, an asset already in the library is
rejected, and existing clips are untouched. Point selected clips at the new
digest with `edit`.

**Compressed copies.** `encode` takes a WAV or asset ID, `format` (`aac`
produces `.m4a`, `mp3` produces `.mp3`), required `ceilingDbtp` and optional
`targetLufs` and `bitrateKbps`. FFmpeg is optional locally: the host looks
for `SOUNDLOOP_FFMPEG` or `PATH` at call time and without a binary `encode`
fails with recoverable `FFMPEG_UNAVAILABLE` without publishing anything.
Each FFmpeg invocation has a 15 s timeout; set `SOUNDLOOP_FFMPEG_TIMEOUT_MS`
to an integer from 50 to 300000 ms to override it. Sources whose true peak
exceeds 0 dBFS are preattenuated before the first encode so staged true peak is
at most `min(-1, ceilingDbtp - 0.1)` dBTP, and out-of-range retry gain stays at
or below that preattenuated gain. In-range sources keep their scale and may take
positive retry gain only up to a 0 dBFS staged true peak and the available
decoded headroom below `ceilingDbtp`. The safety margin on a peak cut is
not deducted again on a loudness retry. Digital silence is never boosted. Encoder
internals are not guaranteed; decoded output is independently measured and
verified. The encoder decodes the candidate and verifies
sample rate/channels, decoded true peak against `ceilingDbtp`, integrated
loudness within ±0.5 LU of `targetLufs` when requested, codec padding (decoded
frames must be at least the source length and no more than 2048 frames longer
for AAC or 2304 longer for MP3; truncation fails), and signal alignment.
Alignment is measured on the decoded PCM vs the staged source by bounded FFT
normalized cross-correlation (±4096 frames over up to 4 active 4096-frame
windows; windows below 1e-4 RMS are skipped) and reported as
`report.alignment`: `status` `measured` or `ambiguous`, `lagFrames`/`lagMs`
(positive means decoded is delayed), `confidence` (normalized correlation
peak), `zeroLagCorrelation`, `runnerUpCorrelation`, `ok`/`aligned`, and
`reason`. A non-zero lag is reported `measured` only when the best correlation
is at least 0.5, at least 0.001 above the zero-lag correlation, and not within
0.03 of a competing peak; otherwise it is `ambiguous` (lag/confidence null)
with reason `near_zero_tie`, `periodic_or_competing_peaks`,
`low_correlation`, `silence_or_too_quiet` or `too_short`, and does not fail;
ambiguous means the measurement is uncertain, not proof that alignment is
present. A reliably measured non-zero lag on a candidate whose peak and loudness pass
throws `CODEC_TIMING_MISMATCH`, as do invalid sample rate/channels or decoded
duration/padding outside codec bounds. If peak or loudness miss, gain is
retried first (including any alignment failure) so a lossy near-tie or an
unstable encode at the current gain is not fatal before retries; if retries end
with peak or loudness still unmet, it throws `CODEC_LIMITS_UNMET` with the last
report including alignment. With `targetLufs`, digital silence and sources
shorter than 400 ms return `CODEC_LUFS_UNMEASURABLE` without a gain retry.
Codec padding cannot make a short source eligible. Below the −70 LUFS gate,
the solver estimates a retry gain from a peak-normalized copy of the decoded
audio, subtracting the analysis gain. It falls back to the source if the
codec rounded the signal to silence. A second gated result prompts a bounded
boost of at least 1 dB when headroom permits. Only measurements from the
decoded artifact count toward compliance. If loudness stays unmeasurable,
`CODEC_LUFS_UNMEASURABLE` includes the last report.
`checks.timing` requires both padding and alignment; each `history` attempt records
`alignmentOk`. Up to 4 primary attempts apply gain correction when peak/loudness limits
are missed; the peak retry margin starts at 0.1 dB and grows 4× per consecutive peak miss up to 1 dB, while never
trading the peak ceiling for loudness (when both peak and loudness are too loud,
the stronger cut is applied). Loudness retries aim at the requested target.
If the target lies at or beyond a limit, they aim midway through the feasible
portion of the ±0.5 LU band. If a boost overshoots the peak ceiling,
the next attempt uses the measured peak correction unless it would reach
or cross the predicted loudness minimum. In that case it bisects the
remaining gain interval. When the initial decode is both too quiet and over peak,
the solver can also probe this band within the staged-input cap: cutting
gain alone cannot resolve both errors. Every probe must pass the same
decoded limits. If all four attempts fail after a boost overshoots, the
solver can test up to two previously skipped midpoint gains (six attempts
total). These come from the predicted loudness band, are never repeated,
and each undergoes full decoded verification. Peak-only jobs stay capped at
four attempts. Lossy peaks can vary nonlinearly, so exhausting attempts
means no candidate passed, not that no solution exists. Loudness-only
retries track a feasible gain bracket bounded by staged-input gain, decoded
peak headroom, peak-failing gains and results already too loud/too quiet or
unmeasurable, stopping early (with fewer than 4 attempts) when the bracket is
empty or a gain would repeat; unmet or unattainable limits throw
`CODEC_LIMITS_UNMET` without returning bytes. Accepted deliveries always pass
strict true peak, duration/padding, LUFS tolerance and alignment (either a
measured zero lag or an honestly ambiguous result, never a reliably measured
non-zero lag). Supported sample rates
are AAC 7350–96000 Hz and MP3 8000–48000 Hz (the standard rates listed by
`SUPPORTED_SAMPLE_RATES`); bitrate defaults to 192 kbps. The result carries the
original `source`, compressed artifact `id`/`name`, `size` and `report`
(attempts/history, decoded loudness/peak, timing/padding, alignment and
checks). A compressed file does not satisfy or advance the WAV delivery checks;
verify decoded measurements separately because encoding changes peaks and
loudness. `artifact-path`
resolves `wav`, `mid`, `svg`, `png`, `json`, `dawproject`, `m4a`, `mp3` and
`zip` artifacts.

**Film handoff.** `film` renders one aligned 48 kHz stereo float32 pass and
packages a self-contained ZIP for any picture or timeline tool. Omit `tracks`
for the master tap, or supply distinct track IDs for post-fader track taps
(no downstream buses, returns or master; max 256 MiB of stems). Optional
`fps` is a rational such as `24000/1001` (default `24/1`). `startTimecode`
(`HH:MM:SS:FF`) is the absolute timeline position of sample zero and sets stem
placement and all cue timecodes; SMPTE drop-frame with `;` is only valid at
fractional 29.97 (`30000/1001`) or 59.94 (`60000/1001`), not at integer rates
or other fractions. `roles` maps selected IDs to arbitrary non-empty role
labels (default `music`); `maxSeconds` caps the window.
The ZIP contains safe, unique content-digest stem filenames
(`sl-<index>-<sha256>.wav`) and `cues.json` (the full timeline manifest with
`files`, original input track IDs and per-stem metadata in `stems[]`, each
with matching `source`/`filename` and `sha256`, plus package attributions).
There is no host-specific operation file and no fixed role vocabulary;
use `cues.json` to place the WAVs and markers in any editor. The tool result
returns the manifest `stems` and `files` alongside the archive ID.


**Cache verification.** `bounce` with `verifyCache:true` first rejects live
plugins not positively marked deterministic (freeze the tracks or use a
single-pass tool), renders through the normal scheduler, stem cache and
block cache, then renders an independent pass with no scheduler, stem or
block cache and compares encoded bytes. The result adds
`verification: {identical: true, warmId, coldId}`. A mismatch throws
`RENDER_MISMATCH` and publishes no WAV; without `verifyCache` no extra render
runs.

**Stateful block reuse cache.** A persistent `Soundloop` host keeps a private
16 MiB (`16 * 1024 * 1024` bytes) LRU block cache in memory. The cache is
host-wide and survives renders and sessions in that host; a new CLI process
or host starts empty, so persistent MCP/computer-use hosts benefit while
separate CLI invocations do not share it. Reuse is limited to 24576-sample
chunks (96 renderer blocks of 256 frames) of a supported track: a
non-frozen, audio-only track (no MIDI clips, at least one unmuted audio clip)
whose insert chain contains at least one insert from `stock.gain`,
`stock.eq`, `stock.filter`, `stock.bitcrusher` or `stock.gate`—and only those
effects, all with exact state snapshots—with no incoming output edge, no
sends or sidechain routing, no sidechain key, no automation on the track or
its inserts, and no plugins/DSL/other FX. Prefix chunks are reused only for
the same render window (`fromFrame`/`untilFrame`); a changed window, an edit
inside an earlier chunk, an unsupported node, or a missing state snapshot
falls back to the ordinary render path (stopping prefix reuse for that
node). Warm renders are bit-exact with cold renders; state snapshots restore
exact device state at the first changed chunk. `lab` and `bounce` expose
cumulative host-lifetime stats under `blockCache`:
`lifetime: "host"`, `budget`, `blockHits`, `blockMisses`, `stateRestores`,
`stateFallbacks`, `unsupported`, `hitFrames`, `residentBytes`,
`cachedBlocks`, `cachedStates` and `evictions`. These counts are not
per-render and do not reset between calls; they change only as renders run,
and `unsupported` counts ineligible track nodes encountered on ordinary
fallback.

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

`phase` and `masking` render aligned track taps. `phase` reports
`aDbfs`/`bDbfs`/`sumDbfs` as `null` for digital zero and, by convention, for
any window RMS level below `levelFloorDbfs` (-144.49 dBFS, RMS 2^-24, half
the 2^-23 pcm24 step), so decaying tails do not report values such as -700
dBFS. A null level is "not reported", not proof that the window is silent or
contains no audio; levels at or above the floor are reported as measured. `masking` compares 2–16
tracks per call; with more than 16 tracks and no `tracks` argument it uses the
tracks sounding in the range when that is 2–16 (reported in `selection`),
otherwise it fails with `TOO_MANY_TRACKS` and guidance. The other audio checks read
an existing WAV. For `critique`, `preflight` and `fingerprint`, supply
`sectionBars` starting with 1 for the intended form rather than estimated
boundaries. Entries may be plain bar numbers or `{bar, role}` objects
(`role`: `breakdown` | `outro` | `intro` | `drop` | `bridge` | `chorus` | …);
quiet roles suppress false-positive lift warnings in `review`/`critique`.
`impact.baseline.full.barLiftDb` excludes the quiet gap at the
end of the build. `translation` defaults to the whole WAV.

`translation` and `review.translation` measure unmatched RMS change across
the playback profiles and scan the mono sum for persistent tones. Set
`detailed:true` on `translation` or `review` to measure `truePeakDbtp`,
`samplePeakDbfs`, `samplePeakFrame` (WAV-relative sample position),
`crestDb` (sample peak minus RMS) and tones across playback profiles.
For quicker checks, limit detailed analysis to the passage in question:

```sh
bun run soundloop translation '{"session":"ID","audio":"WAV","fromBar":2,"untilBar":4,"detailed":true}'
```

On stereo profiles check `monoTones.channels.left` and `.right` for
hard-panned or opposite-polarity tones. Their `input` identifies the channel.
Speaker simulations are linear filters. Neither a clean simulation nor a
true-peak pass establishes how a device will sound at a given volume.

`monoTones.peaks` reports persistent narrow peaks across 400–6000 Hz
(limited by Nyquist). A peak must stand at least 12 dB above equal-bandwidth
background in the surrounding third octave on either side in each
half-overlapping Hann window. The first and last window centers must be at
least 120 ms apart. Tracking allows about 50 cents per hop and 100 cents
total excursion (both rounded up to FFT bins). Interpolated start and end
pitches must be within 65 cents, to exclude moving chromatic lines. `relativeToRmsDb` compares the peak with
the selection RMS. An exposed short note can yield `unknown` with an
`intermittent` timestamp. When a loud peak fails the prominence gate,
`maskedPeak` identifies the ambiguous window. A mono-only result cannot
rule out a hard-panned source. The window length depends on sample rate; use
`windowFrames`, `spanFrames` and `sampleRate` for exact durations.
The `translation.monoTone` rule is a listening prompt, never a delivery limit.
Compare the same frequency and time: different taps or versions can have
different strongest notes.

For a timeline-aligned master, inspect the reported `[fromFrame,untilFrame)`
with surrounding context using `mix`:
`bun run soundloop mix '{"session":"ID","fromFrame":96000,"untilFrame":192000,"monoTones":true}'`.
`nodes[].monoTones` and output `monoTones` use session frames. For excerpts
add the WAV's start offset. `master.mastering.monoTones` reports premaster
and master separately. Its `matched` field measures the master peak’s bin
path on the aligned premaster and subtracts the overall RMS gain. Missing
alignment or insufficient signal can leave `matched` null. Use `contribution`
to test source attribution.

`compare` accepts `a`/`b` as aliases for `audio`/`other` and `summaryOnly:true`
to omit the ~100 KB envelope frame array (like `fingerprint`/`transients`).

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

`rules reference`, `rules vocal` and `rules section` list the comparison
and section checks. Review findings include the measurements behind their
priority. Section checks use `sectionIntents` first, then `expectLift`,
then a change in `energyTarget`, then role defaults. Outro endings are
described without requiring a fade.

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
- The out-of-process **CLAP** and **VST3** hosts are Cargo-free Rust (pure
  `std`, no Cargo), compiled directly with `rustc --edition 2024 -O`; both
  `clap-host` and the sibling `vst3-host` binary use the same compiler.
  A prebuilt CLAP host works without Rust; if `vst3-host` is missing,
  VST3 is discovery-only until built. LV2 is always discovery-only. Check `lab`
  for installed hosts, then scan and check each inventory entry before use.
  VST3 supports one mono/stereo main bus in each direction, no plugin GUI or
  native preset loading. See [plugin integration](studio/plugins/INTEGRATION.md)
  and [native source provenance](THIRD_PARTY.md).
  `plugins.scan` roots are configured by the host, e.g.
  `SOUNDLOOP_PLUGIN_PATH` or the local `scan-plugins` CLI command (not path
  arguments from agent tools); agents see plugin IDs, never paths.
  `plugins.list` / `plugins.describe` query the inventory, `plugins.state`
  captures state, `freeze`/`thaw` render and restore a track through its chain,
  and `preset.save` / `preset.list` / `preset.apply` save and reuse device
  presets. CLAP transport (tempo, time signature, sample rate and
  song position are forwarded to the plugin), MIDI CC / pitch-bend
  automation, and native preset discovery/load (`plugins.presets` /
  `plugins.presetLoad`) are supported for CLAP devices. VST3 devices receive
  CC / pitch bend only when the plugin's controller implements `IMidiMapping`.
- Multi-pass `master` and multi-tap `timbre` require deterministic plugins.
  Scanning alone does not establish determinism. On `NONDETERMINISTIC_MULTIPASS`,
  freeze affected instrument tracks first (including any keyed compression),
  or use `master` with `maxIterations: 1` for a single measurement attempt.
  `thaw` restores live processing. The default export length survives
  freeze/thaw (the baked tail is counted once); pass an explicit `untilFrame`
  only to override the window.
- Custom sound and analysis: `dsl` compile-checks PsychoScript DSP source
  (CRLF/`\r\n` tolerated; descriptive `line:col` errors on failure), and on
  success returns `work { perFrameOps, spawnOps, limit, usage, warning? }`
  plus `memoryBytes`. `usage` is `perFrameOps / limit` (50,000 ops/sample);
  `warning` appears at `usage >= 0.8` or when `perFrameOps + spawnOps`
  exceeds the limit, flagging short-chunk spawn risk.
  `patches`/`patch` list and return reference DSP patches to read and adapt
  (not defaults), and `generate` runs
  confined generator code into a WAV asset. A `dsl` device may reference a
  built-in patch by name without inlining source:
  `{id:"keys", type:"dsl", patch:"rhodes_tine", params:{...}}`, or equivalently
  `source:"patch:rhodes_tine"` / `source:"rhodes_tine"`. Inline `source` keeps
  working unchanged. A reference is a shorthand for authoring: committing the
  device (edit, script, preset apply, project creation) stores the patch's exact
  source in `source` and drops `patch`, so a revision keeps its sound when the
  built-in library changes. Read the device back to see the pinned text; write
  the device again to move it to a newer built-in. Revisions committed before
  this keep their reference and still render the current built-in (stem
  caches follow it); freeze pins a chain's references and thaw pins any that an
  older freeze left. `mix`, `timbre`, `palette`,
  `critique` and `master` provide one-call mix analysis, timbre
  fingerprints/similarity, the craft checklist and loudness assist.
  `master` reuses a pre-limiter capture to propose a gain when safe.
  A full render of the candidate revision decides compliance and supplies
  the reported dynamics. An automated limiter skips the optimization.
  `master` reports `lraLu` (EBU Tech 3342 Loudness Range: p95 − p10 of gated
  3 s short-term loudness). Optional `midSideEq` (stock.eq band params with
  `mid`/`side` channels) and `multiband` (`"gentle"`/`"glue"` or
  stock.multiband params) insert pre-limiter stages committed with the
  master; omitted, the default master is unchanged.
  Always verify the exported WAV. `tempoMap`, `meterMap` and `sections` describe timing and
  structure on scores of up to 128 tracks. `device {}` lists stock processors,
  including `stock.filter`, `stock.flanger`, `stock.phaser` and
  `stock.convolver`; `stock.synth` v2 adds `filter`/`flanger`/`phaser`
  sections. Voice-mode DSP supports stereo `voice()` (`[outL,outR]`),
  `v.voiceId`, `whiteNoise()`, `pinkNoise()`, `expAdsr()`, `svf()` and
  `ladder()`; see the [DSP primitives](studio/dsp/README.md).
- P1 devices: `stock.multiband` (3/4-band Linkwitz-Riley compressor),
  `stock.deesser`, `stock.transient` (attack/sustain shaper) and
  `stock.multisampler` (below). `stock.reverb` is an 8x8 modulated FDN with an
  early-reflection bank; `dampingDb` darkens only the later tail, `highCutHz`
  (default 20000 = off) low-passes the whole wet signal. `stock.eq` bands can
  be dynamic (`bandNDynRangeDb`, optional sidechain key), and
  `stock.saturation` has `tube`/`softClip`/`hardClip` modes and `oversample`
  1|2|4 (linear-phase, reports latency; legacy `true`/`false` = 2/1).
- Expressive notes: `Note` accepts `articulation`, `legato`, `detuneCents`,
  `pan` (-1..1) and `expression` (`bend` semitones, `pressure`, `brightness`
  breakpoints). Track automation lanes `cc1`, `cc11`, `cc64` and `pitchBend`
  become MIDI CC / pitch-bend events (also in `midi` export, CLAP and
  `stock.synth`); a `cc64` lane (or `allowOverlap`) permits same-pitch overlap.
  Patches `bowed_string`, `nylon_guitar` and `blown_flute` are calibrated stereo
  physical models (~-20 LUFS at velocity 100).
- `stock.multisampler` plays SFZ v1/v2 instruments (`preset` `stock.keys` /
  `stock.kit`, inline `sfz`, a locked `pack`, or an `sfz` asset; WAV and FLAC,
  rate-converted). It honors `detuneCents`/`pan`/`expression.bend`,
  `pitchBend`, CC11 (gain) and CC64 (sustain pedal holds released voices);
  `articulation` selects a keyswitch by `sw_label` name or note name.
  Audio packs (`instrument-pack`, `ir-pack`, `sample-pack`) may use CC0-1.0,
  CC-BY-4.0, CC-BY-3.0 or Unlicense; code packages stay permissive-code only.
  CC-BY packs must record `attribution`, which `deliver` and `pack` carry into
  the attribution list.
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
  `bun run soundloop artifact-path ID ARTIFACT_ID` (including `.m4a`, `.mp3`
  and `.zip` artifacts). `bounce` with `verifyCache:true` checks cached bytes
  against an uncached render before publishing. Use `inspect`, `fingerprint`, `compare`, `verify` or `sheet`
  on WAV IDs; inspect/fingerprint/compare are cached per WAV digest in memory
  and under the session's `exports/` directory. `verify` accepts `minLufs`,
  `maxLufs`, `maxTruePeakDbtp`, `maxSamplePeakDbfs`, `minDurationMs`,
  `maxDurationMs`, `maxTrailingSilenceMs`, `maxEndPeakDbfs`, `lufsTolerance`.
  `maxTailMs` is a compatibility alias for the maximum trailing time at or
  below −60 dBFS across **all** channels. A zero limit forbids trailing silence;
  use `maxEndPeakDbfs` for a quiet last 20 ms. Check the exported WAV with
  `verify` for true peak. At zero lookahead the stock limiter controls sample
  peaks only. Allow at least 31 frames of lookahead for full detector
  support (1 ms at 48 kHz). A final lookahead limiter on `master` can trim the entire export
  to catch peaks at the cut. The trim depends on the window and is not applied
  to stems. Compare summed float stems to `premaster`. `plan` only computes
  metadata.
- The MCP server returns `structuredContent` alongside text content in
  `tools/call` results and rejects request lines over 8 MiB with JSON-RPC
  error `-32600`.
- `monitor ID 9 17` previews a rendered loop. The native miniaudio daemon
  handles playback when available, with a player fallback. Use a persistent
  MCP connection for `transport.swap`, `transport.play`, `transport.seek`,
  `transport.loop` and `transport.status`; separate CLI invocations cannot
  share an in-process transport. Offline `bounce` needs no playback hardware.
  `transport.status` reports `swapQuantum`: `bar` for uniform bars, `loop`
  for unequal bars. In the latter case set a loop before swapping during
  playback, or use `atBar:false` for an immediate crossfade. Changing the
  tempo or meter map restarts the transport on the new grid.
- `SOUNDLOOP_REGISTRY` points at a host-managed JSON catalog (see
  `studio/packages.ts`). Installation caches digest-checked artifacts, not
  arbitrary executable code. There is no hosted catalog bundled here.
  Each `<id>/<version>` is a pointer to an immutable, digest-named object.
  On Linux/macOS a new pointer replaces the old in one atomic rename. Windows
  uses directory junctions, which cannot be replaced in place: first install
  is still one rename, but re-pointing an installed version to a different
  digest parks the old junction and moves the new one in. During that
  gap, readers retry for up to a second. A synchronous read during a local
  swap uses the immutable object verified against the requested lock. A path
  held from `Installed.dir` can briefly see ENOENT. A crash inside the gap
  leaves no pointer but never touches objects; the next `install` or `ensure`
  recreates it without downloading. Pointers are never removed recursively.
- `engine` reports UAPMD binaries on PATH. For the built-in native plugin
  hosts use `lab`, `plugins.scan` and `plugins.list` instead.

## Audio clips, comping and warp

A track may carry MIDI `clips`, `audioClips`, or both; an audio-only track
(`clips: []`) needs no instrument. Audio renders ahead of the track's insert
chain. `asset` is a sha256 asset id (WAV 8/16/24/32/float or FLAC, any rate;
converted to the session rate with the windowed-sinc SRC used by the sampler).

```json
{ "id": "vox", "asset": "<sha256>", "anchor": { "tick": 3840 },
  "sourceStartFrame": 0, "sourceEndFrame": 96000, "gainDb": -3,
  "fadeInFrames": 240, "fadeOutFrames": 480, "fadeCurve": "equalPower",
  "warp": { "mode": "vocal", "targetTicks": 3840, "pitchSt": -2 }, "lane": 1 }
```

- `anchor.tick` follows `tempoMap`/`meterMap`; `anchor.frame` is a session-rate
  frame that survives tempo changes. `sourceStartFrame`/`sourceEndFrame` are
  in the asset's native frames. Fades are in output frames; curves are
  `linear`, `equalPower` (default) and `exp`.
- Comping: unmuted takes on any lane sound. Where two takes overlap partially
  they crossfade over the overlap (equal power by default). A take contained in
  another wins if its `lane` is higher (ties: later in the array): the take
  underneath ducks with a 10 ms crossfade at each edge. A contained take on a
  lower lane is hidden. `muted: true` removes a take. Adjacent takes that do not
  overlap are not crossfaded; overlap them or use fades.
- `warp.mode`: `none`; `repitch` (varispeed, pitch follows the stretch, or
  `pitchSt` without `targetTicks`); `beats` (onset-segmented WSOLA that keeps
  attacks); `vocal` (phase vocoder, spectral envelope kept when pitch-shifting,
  `formantPreserve` default true); `poly` (phase vocoder sharing one phase
  rotation across channels, so the stereo image survives; `formantPreserve`
  default false). `targetTicks` makes the clip exactly that long under the
  tempo map; stretch ratios are limited to 0.1..10, `pitchSt` to ±24.
- `warp.warpMarkers`: tempo-locked anchors `{sourceSec, beat}` — the source
  position (seconds from the selection start) lands exactly on that beat
  (quarter notes from the clip start). Between markers the stretch follows
  the piecewise rate, so a clip spanning a tempoMap ramp/step keeps its
  transients on the beat grid. When omitted and `targetTicks` crosses a
  tempoMap change, anchors are derived from the tempoMap automatically.
- The warp engine is `studio/warp.ts`: pure TypeScript, deterministic,
  content-addressed result cache keyed on asset, source range, mode, ratio,
  pitch, formant flag, sample rate and warp map. It is **not** Signalsmith
  Stretch (no upstream headers are vendored — see THIRD_PARTY.md);
  `setWarpBackend` lets a native build replace the kernels without touching
  callers.
- `consolidate {track}` bounces the track's AudioClip layer (comp, crossfades,
  warp, reverse, gain, fades) into one float32 WAV asset and replaces the clips
  with a single frame-anchored clip. Inserts and fader stay. The baked clip no
  longer follows tempo. `freeze`/`thaw` also handle audio tracks (MIDI tracks
  go through `freeze`). `layers` counts each unmuted clip as one gate and
  reports `audioClips`/`audioAssets` per track.
- Limits: a muted or soloed-out track drops its audio (no detector-only copy for
  sidechain keys); the rendered clip layer is held in memory per track.

## Wavetables, reference/vocal metrics, CLAP multi-out

- DSL v3 wavetables: a `dsl` source declares `const tables = { wt: ... }` and
  reads them with `readTable(t, phase)` or `readTable2D(t, morph, phase)`
  (identical in WASM and the interpreter). Bind each name per device with
  `tables: { wt: "builtin:analog_morph" | "<sha256>" | [samples] }`. Built-in
  banks: `analog_morph`, `vocal_formant`, `glass_bell`. `library.tableInputs`
  resolves bindings; patch `morph_wavetable` is a worked example. Limits: 1024
  frames per table, 8192 inline samples, tables share the DSP memory budget.
- `reference {audio, reference}` (or `compare` with `mode: "reference"`) reports
  tonal balance, PLR/LRA, per-band stereo width and loudness arc of a mix
  against a reference render. `vocal {audio, bed?}` reports a YIN pitch
  contour, sibilance (`sibilanceThresholdDb`) and vocal-to-bed intelligibility.
  Both take mono or stereo audio at one sample rate; they are relative cues,
  not target curves or perceived-quality scores. `critique` also checks section
  roles (`critiqueSectionRoles`).
- CLAP multi-out and sidechain: a plugin hosts main and sidechain inputs and
  1..8 stereo output buses. Bus 1..7 is a bounce tap `aux:<deviceId>#<bus>`
  (that node's plugin renders live, not from the stem cache). Plugin state
  transfers through a binary temp file up to 64 MiB.

## Develop and export MIDI

```sh
bun install
bun run typecheck
bun run test:tear:list
bun run test:tear
bun run compose studio/house.js house.mid
```

Run these commands from the repository root with Bun 1.4+. The Tear models
and MIDI example need no audio device or FFmpeg. The full suite compiles the
Cargo-free Rust CLAP/VST3 hosts and local Rust fixtures directly with `rustc
--edition 2024 -O` (Rust 1.85+ with a native linker; no Cargo or C++ compiler).
Set `SOUNDLOOP_RUSTC` to a compiler path or `none` to use prebuilt hosts only.
The native monitor daemon
(`studio/audio/monitor-daemon.c` + `miniaudio.h`) stays on C and uses the
existing C compiler detection: GCC, then Clang (or `cc`) on Linux/macOS; on
Windows MinGW GCC when it is on `PATH`, then Visual Studio C++ Build Tools
(MSVC `cl.exe`, auto-detected via `vswhere`), then Clang. `SOUNDLOOP_COMPILER`
(`gcc`, `clang` or `msvc`) prefers one toolchain when it is available. On Windows,
separate multiple directories in `SOUNDLOOP_PLUGIN_PATH`, `CLAP_PATH`,
`VST3_PATH` and `LV2_PATH` with `;` (instead of `:`). For the compiled CLI, run
`scan-plugins <dir...>` once from the source checkout with the same
`SOUNDLOOP_HOME` to build the hosts.

The CI workflow (`.github/workflows/ci.yml`) is configured for Ubuntu (GCC), Windows (MSVC) and macOS (Clang) with
Bun 1.4.5 and rustc 1.93.1: typecheck, a native toolchain check
(`.github/scripts/native-ci.ts`), the property and host tests
(`studio/instrument-sources.property.test.ts`, `studio/mcp-protocol.property.test.ts` included), Tear models at 100 runs,
CLAP/VST3 crash and timeout isolation, and a standalone CLI build and smoke test.
`.github/workflows/release.yml` builds the CLI and native hosts on the same three platforms,
smoke-tests the packaged binaries, generates `SHA256SUMS.txt` and publishes a GitHub Release
for `v*` tags (or on manual dispatch when `publish` is enabled; dry-run otherwise).

Use `bun run test:tear:list` to list suites by kind and see replay pins.
Filter by feature or kind, e.g. `bun run test:tear:list synth` or
`bun run test:tear:list generated`. Counts are files, including conditional tests.
CI checks Tear suites for missing pin files, direct Bun test imports and ticket-style filenames.

Name each suite for the feature it exercises. Register every TypeScript test through Tear:

- In `<feature>.property.test.ts`, use `propTest` from `@anomaly/tear/pbt/bun` for
  generated inputs. Keep names descriptive and stable: Tear keys saved failures by name.
- For a fixed fixture, use `exampleTest` from `studio/tear-example.ts`. It runs one
  explicit Tear example even under the nightly profile. Rerun it by file and name
  with `bun test studio/cli-version.property.test.ts -t "CLI version flags"`.
  Bun provides the runner, assertions, grouping and lifecycle hooks.
- Use `<feature>.tear.ts` for stateful models. Keep model IDs and pinned paths stable.

`bun run test:tear:properties` runs generated properties and fixed examples.
`bun run test:tear` runs those suites, then discovers `*.tear.ts` models and runs
100 trials each. `bun run test:tear:faults` separately checks worker isolation
using deliberately crashing and hanging CLAP and, when available, VST3 fixtures. For a model failure, run the printed
replay command with `bunx tear` and append `--twice` to check reproducibility.

Edit `studio/house.js`
to change the kick and bass patterns. The host validates the score, expands
clips and writes type-1 MIDI. Assign instruments after importing into a DAW.
The default grid is 4/4 at `bpm`, 960 ticks per quarter. Use `tempoMap`
and `meterMap` for changes. MIDI export is limited to 16 tracks (`MIDI_TRACK_LIMIT`
names the count; channels never wrap); scores themselves hold up to 128 tracks.
MIDI approximates each linear tempo segment with up to 128 steps, using the
mean tempo over each interval. Above 8192 tempo events export fails with
`MIDI_TEMPO_EVENTS`. Use `.dawproject` to preserve continuous tempo ramps.
Same-pitch overlaps require explicit overlap or sustain handling. MIDI 1
controllers are channel-wide: use separate tracks for independently bent
voices. For exact playback of expressive scores, export WAV and `pack`.

### Timing, space and loudness

- `stock.delay` with `pingPong:true` sends the first echo left and alternates
  feedback. The dry path stays stereo. The wet input is `(L + R) / 2`: centered material keeps its level,
  a single channel contributes half, and opposite signals cancel.
- Delay divisions and `stock.synth` LFO divisions read the mapped tempo at
  the start of each processing block, adjusted for upstream latency. A step
  inside a block takes effect at the next block. Delay changes glide.
- Default bounce windows reserve effect tails using automation extrema,
  the slowest effective tempo and feedback estimates. These are estimates,
  especially for resonant filters. Inspect the end and extend `untilFrame`
  where needed. Explicit ranges still take precedence.
- Idle `stock.tape` at default tone is transparent. The graph compensates the
  fixed center delay of active tape using maximum automated modulation depth.
  Wow and flutter still move around that center, by design.
- `stock.reverb` applies decay normalization to the late field only. Use
  `erMix` to set early reflections independently of `decayS`.
- `translation.monoBass` checks stereo-to-mono loss separately below 120 Hz.
  More than 6 dB of loss prompts investigation if the bass reaches both
  −60 dBFS RMS and −30 dB relative to the original broadband RMS. Check
  `monoBass.evidence` even when broadband translation passes.
- LUFS uses sample-rate-specific K weighting at 8 kHz and above. Below
  8 kHz loudness is unknown. The original 48 kHz coefficients are unchanged.

## Export to a DAW (.dawproject) and compiled DSP kernels

`dawproject` exports a revision as an open-standard `.dawproject` (ZIP with `metadata.xml`,
`project.xml`, optional `audio/*.wav`) that Bitwig, Studio One and other DAWproject 1.0 hosts
open. Tracks, buses, returns and master keep gain, pan, mute/solo, sends and routing (buses
nest their inputs); tempo and meter maps become `TempoAutomation` / `TimeSignatureAutomation`;
sections become markers; each score clip becomes a note clip in beats (960 PPQ) with CC1,
CC11, CC64 and pitch-bend lanes, plus gain, pan and send automation. Device-parameter lanes
have no portable target and are listed in `skippedLanes`. `includeStems: true` renders each
track's post-fader tap from frame 0 (`maxSeconds` caps it) and embeds aligned 32-bit float
WAV stems on their own audio tracks. The archive is written without any zip tool, with fixed
timestamps, so equal scores give byte-identical files; the artifact name is
`exports/<sha256>.dawproject` (`soundloop artifact-path <session> <id>` resolves it). The
result carries size, track/clip/note/marker counts and a verification that decompresses and
parses every entry. `deliver` takes `includeDawproject: true` to add the same export.

`stock.convolver`, `stock.reverb` and `stock.multiband` run their inner loops as WebAssembly
kernels emitted at startup by `studio/dsp/kernels.ts` (no binary is checked in). Set
`SOUNDLOOP_KERNELS=ts` to use the pure-TypeScript reference instead; outputs match within 1e-5.
`bounce` reports the effective `kernels` mode. Use the same mode for byte-level
comparisons; the job and stem caches keep the two modes separate.
`bun run bench` prints before/after wall time and a 64-track mixed stress.
Set `SOUNDLOOP_BENCHMARKS=1` to enforce speed targets on an idle benchmark
machine. Normal tests enforce output parity without timing the shared runner.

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

## Native monitor (P3-A)

`studio/audio/monitor-daemon.c` (vendored miniaudio 0.11.26, MIT-0/public domain) is a playback daemon: newline-JSON on stdin/stdout (`init load play pause seek loop swap gain mute status quit`; test aids `pump`, `stall`). Devices: `default` (WASAPI/CoreAudio/PipeWire-Pulse-ALSA), `null` (headless, real-time clocked; `--null` forces it), `offline` (deterministic, driven by `pump`); `transport.swap` takes `device` (default `SOUNDLOOP_MONITOR_DEVICE`, else `default`). `studio/audio/build.ts` compiles it with the toolchain from `plugins/build.ts` (cl.exe/gcc/clang), cached by digest; `SOUNDLOOP_NATIVE_MONITOR=0` disables it. `NativeTransport` (studio/transport.ts) drives it: play/pause/seek/setLoop/hotSwapRevision (bar-quantized, click-free)/solo/mute/status; host tools `transport.status|play|seek|loop|swap`. `monitor` and `--play` use it and fall back to aplay/paplay/ffplay. Offline `bounce` never touches it. Solo/mute auditions layer over the authored flags: audition mutes add to authored mutes (never lift them), a non-empty audition solo list replaces authored solos while active, and clearing restores the authored mix. `monitor` opens the native transport before its first render (a failed open does not render twice). A head with a different tempo/meter map restarts the transport: loop and play are re-established and the playhead returns to `fromBar`; the solo/mute audition carries over. Same-timing heads hot-swap on the bar and keep the playhead.

## True peak, 128 tracks and per-window dynamics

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

**Track capacity.** A score holds 1–128 tracks (`MAX_TRACKS` in
`studio/score.ts`, the `tracks` schema `maxItems`, validation message
`track count must be an integer in 1..128`). Render state, delay lines and the
streaming meters scale with node count inside the existing render memory budget
(`planRenderMemory` still rejects over-budget requests; the cap was raised from 64 to 128). Limits that stay lower
are explicit: `masking` 2–16 tracks (pairwise), `midi` 16 tracks, `layers`
`tracks` filter 128. Neither tool truncates silently.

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
