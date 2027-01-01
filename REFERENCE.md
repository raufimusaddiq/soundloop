# Soundloop reference

See the [quick start and agent prompt](README.md). In the examples below,
`soundloop` means the native executable (`artifacts/soundloop-blood` in a source
checkout; see [install](README.md#install)).

## From a performance to a score

These tools work on a session WAV asset or export. Supply its ID, not a
path. Use `import` for a recording or `bounce` with `tap` for an isolated
track. Use a mono or stereo WAV at 16–96 kHz, up to 30 seconds and 24 MiB.
`match-modes` accepts up to 10 seconds. The tools leave the score unchanged.

```sh
soundloop transcribe '{"session":"ID","audio":"WAV_ID","mode":"melody"}'
soundloop transcribe '{"session":"ID","audio":"WAV_ID","mode":"taps","startTick":3840}'
soundloop prosody '{"session":"ID","audio":"WAV_ID","transcript":"Pause here. Then go."}'
soundloop match-modes '{"session":"ID","audio":"WAV_ID","maxModes":6}'
```

- **Transcription:** start with a single hummed or sung line. For a rhythm,
  choose `taps` for object strikes or `beatbox` for vocal percussion. The
  returned `pattern` is a draft. Check short notes, slides, repeated pitches
  and percussion assignments against the recording. Timing follows the
  session tempo map; `startTick` locates the beginning of the take. Preserve
  intentional timing when editing. Assign unique IDs before combining
  patterns. A key or tempo estimate is a hint; a full mix or several
  simultaneous voices can give misleading results.
- **Speech:** use syllable centers to place accents, and find pauses for
  replies. The suggested `cuePattern` places timing notes at pitch 60.
  Word timing requires supplied text (up to 1,024 bytes of printable ASCII,
  256 words and 65,536 word–syllable combinations) and uses English syllable
  estimates. Check estimates against the voice, especially proper names and
  contractions. This tool does no speech recognition.
- **Sound design:** give `match-modes` one clean, decaying hit with a short
  lead-in. It fits resonances and returns editable `source`. `gain` and
  `decayS` describe the fit; `voiceGain` and `voiceDecayS` give the
  coefficients used in the generated voice. Test with
  `dsl` and `probe`; check level and decay at several pitches before placing
  the voice on a track. The fitted modes capture ringing, and may leave out
  the attack or a noisy scrape.

## Score variation and playability

In PsychoScript use `music.motif(notes, options)` or pass the same values
to the `motif` tool. Times are integer ticks. Choose `invert` around
`pivot`, `retrograde` within `length`, `scale` by `factor`, or `arpeggiate`
by `step` with optional `duration`. Use an explicit phrase length to mirror
rests at the ends of a phrase. Rename note IDs when keeping both versions.

```sh
soundloop motif '{"notes":[{"id":"n","at":120,"duration":240,"pitch":64,"velocity":90}],"options":{"op":"retrograde","length":960}}'
soundloop playability '{"session":"ID","parts":[{"track":"keys-L","role":"left","fingers":{"n1":5,"n2":3}},{"track":"keys-R","role":"right"},{"track":"horn","role":"wind"}],"spanSemitones":12,"breathSeconds":10}'
```

Label each hand on a separate track. Finger numbers go from thumb (1) to
little finger (5). Use `mono` to check a solo line without imposing breath
limits. Review the reported bars for sustained overlaps, leaps, stretches
and pedal conflicts. A player's reach, breathing and intended articulation
can change which passages work. Passing the checks cannot certify a score
as playable. A role applies across its selected tracks. Finger checks are
partial when only some notes have assigned fingers. The report lists up to
128 findings; `counts` covers the whole selection. Pedal timing follows
score ticks; each track may have up to 4,096 pedal points.

## Built-in sounds

`sounds` searches 240 procedurally synthesized presets. It needs no session
and writes no files. Use `query` for words in the ID or category, or
`category` to restrict the results. Pages start at `offset:0` with
`limit:24` by default (maximum 100). For example:

```sh
soundloop sounds "finger snap"
soundloop sounds '{"query":"snap","limit":8}'
soundloop sounds '{"category":"impact","offset":0,"limit":12}'
soundloop generate '{"session":"ID","base":"REVISION","requestId":"snap-1","kind":"oneshot","sound":"finger_snap","seed":17,"velocity":100,"size":0.5,"seconds":0.25}'
```

Use a current `base` and a unique `requestId`. Supply exactly one of `sound`
or `source`. The `sound` route is for `oneshot` only. `seed` is an integer
from 0 through 2147483647 (default 17), `velocity` is 1–127 (default 100)
and `size` is 0–1 (default 0.5). Presets differ in which controls they use.
Omit `seconds` for the preset duration. Some engines add a tail; use the
returned `meta.frames` at 48 kHz for the actual length. Assets are limited
to 10 seconds. Check asset timing and level with `inspect`. Assign the returned
`asset` to `stock.sampler` on the device itself, outside `params`:

```json
{"id":"snap","type":"stock.sampler","asset":"ASSET_ID","params":{"rootPitch":60}}
```

Use `bounce` on the track to check the sampler with its asset. The project
retains the rendered WAV by digest. Keep the returned revision
for the next edit. For a mapped set of recordings use `import-instrument`
or import an SFZ file and choose `stock.multisampler`.

## Dynamic EQ, transient shaping and repair

`stock.dynamicEq` uses four internally detected bands: a low shelf, two
bells and a high shelf. Bands are off by default. Set `band1Enabled` to
`1` to activate the low shelf, or use the corresponding number for any
other band. Each band has `Hz`, `Q`, `GainDb`, `ThresholdDb`, `Ratio`,
`RangeDb`, `AttackMs` and `ReleaseMs` controls after the `bandN` prefix.
Static gain applies continuously. Above threshold a negative range cuts,
while a positive range boosts. For example, control a harsh attack around
2.8 kHz and shorten its tail with these inserts:

```json
[
  {"id":"presence","type":"stock.dynamicEq","params":{"band3Enabled":1,"band3Hz":2800,"band3ThresholdDb":-28,"band3RangeDb":-4,"band3AttackMs":3}},
  {"id":"shape","type":"stock.transientShaper","params":{"attack":0.2,"sustain":-0.3,"focusHz":1800,"speed":0.6,"softClip":1}}
]
```

`stock.transientShaper` adjusts attack and sustain from −1 to 1. Use
`focusHz:0` for full range or 40–12000 for a focused detector. Speed
runs from 0 to 1. `softClip` is 0 or 1. Both inserts support `mix` and
`outputDb`. Set parameters in the score; these inserts do not accept
automation or an external sidechain. Existing `stock.eq` and
`stock.transient` keep their original controls.

`repair` exports a float WAV from a mono or stereo 48 kHz session asset
or export up to 30 seconds long. It leaves the score and input intact.

```sh
soundloop repair '{"session":"ID","audio":"WAV_ID","mode":"declip"}'
soundloop repair '{"session":"ID","audio":"WAV_ID","mode":"decrackle","sensitivity":5}'
```

Declip detects flattened peaks automatically. Set `threshold` to a manual
amplitude from 0.5 to 0.999 when you know the clipping level. Decrackle
targets short impulses; `sensitivity` runs from 0 (off) to 10. Run one
mode at a time. Inspect the report and compare the returned `id` against
the input before `asset.adopt`. Reconstructed peaks are estimates; check
that attacks and consonants survived.

`device stock.convolver` reports its fixed 512 frames (10.67 ms at 48 kHz).
`device stock.limiter` reports the default 4 ms lookahead (192 frames at
48 kHz). Use `plan` for the actual total latency after changing settings.

## Physical instruments and rooms

Put `stock.physical` first in a track's chain. Choose one `instrument`:

| Family | IDs |
| --- | --- |
| Bowed strings | `bowed_cello`, `solo_violin`, `viola`, `erhu` |
| Bass and plucked strings | `upright_bass`, `electric_bass`, `nylon_guitar`, `concert_harp`, `dan_tranh` |
| Winds and brass | `trumpet`, `concert_flute`, `clarinet` |
| Keys and pitched percussion | `jazz_grand`, `marimba`, `steel_drum`, `handpan` |
| Kits | `jazz_kit`, `studio_tight`, `jazz_brush`, `breakbeat`, `lofi_dusty`, `afro_latin`, `dub_reggae` |

Use a fixed `seed` for repeatable comparisons. These are synthesized models.
Use `probe` and then `bounce` to check the intended register and release.
Set the instrument and seed when opening the device. Bowed strings and
trumpet support `detuneCents` and note expression curves for pressure,
brightness and tuning. Use velocity and CC64 sustain on the piano.
The kits use one-shot hits (36 kick, 38 snare, 42 closed hat, 44 pedal,
46 open hat, 49 crash, 51 ride). Durations do not truncate drum tails.
Use track pan. Per-note pan, explicit legato, articulation labels,
`bendCents` ramps and gain ramps on notes are unsupported on this device.

```sh
soundloop probe '{"session":"ID","chain":[{"id":"cello","type":"stock.physical","params":{"instrument":"bowed_cello","seed":7}}],"seconds":1,"textOnly":true}'
soundloop room '{"session":"ID","fromBar":1,"untilBar":3,"room":"club","sources":[{"track":"keys","x":2,"y":3,"z":1.2},{"track":"horn","x":4,"y":3,"z":1.5}],"mics":[{"x":2.8,"y":1,"z":1.4},{"x":3.2,"y":1,"z":1.4}],"tailSeconds":1.5}'
```

`room` renders the selected post-fader tracks together. Each stereo track
folds to a mono point source. Place one to eight sources and two microphones
(left, right) inside the room. Coordinates in metres are width `x`, depth
`y` and height `z`. The origin is the floor center. Both `x` and `y` may
be negative; keep them within half the corresponding dimension. Room dimensions are 29 × 17.5 × 14.5 for `studio`,
11.5 × 7.8 × 2.95 for `club` and 4 × 3.5 × 2.6 for `booth`. Select up to
30 seconds of bars, excluding `untilBar`, and allow 0–6 seconds for decay.
Use `artifact-path` on the returned `id` for the stereo float32 WAV.
The result is a separate room recording. The original routes stay intact.

## Check the rendered attacks and timbre

```sh
soundloop groove-audio '{"session":"ID","tracks":["kick","bass"],"fromBar":1,"untilBar":3,"toleranceMs":5,"windowMs":45,"pairCheck":true}'
soundloop perceptual '{"session":"ID","audio":"WAV_ID","mode":"hits","hitsMs":[25,525,1025,1525],"windowMs":160}'
soundloop loop-check '{"session":"ID","audio":"WAV_ID","maxStep":0.02}'
```

`groove-audio` compares scheduled and measured attacks in two isolated tracks.
Use a range of at most 30 seconds. Positive offsets mean late. Check for a
slow envelope or a sample lead-in before moving notes. Ambiguous matches,
legato, heavy reverb and overlapping hits need manual review. The optional
`pairCheck` uses both taps from the same render. It reports possible masking
near written attacks, pre-attenuation loudness when measurable, and a
24-bit WAV preview under `pairCheck.preview`. Preview gain only prevents
sample clipping in that file. Use `verify` on the final master.

Use `perceptual` with `texture` on a held sound, `space` on a stereo render,
`hits` on 3–24 isolated repetitions, or `ir` on an impulse response. Select
comparable hit lengths and leave enough room for each window. Regularity
may be intentional. A sparse echo tail or a band with a long decay suggests
where to investigate. `loop-check` measures the wrap of the whole WAV, so
export the exact loop first. Its step limit uses linear sample amplitude.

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

`import` resolves local SFZ sample files within the mapping's directory and
commits the mapping and media together. Project mappings use asset IDs, not
local file paths. For MCP, send inline SFZ with project/imported sample
hashes for custom material; inline SFZ using only built-in `gen/` sample names
is a stock placeholder (not authored material). Use `sfz.import` to save such
text as a mapping in the current project. `#include` is unsupported. Inspect
parser warnings.

### Import a folder of recordings

The local CLI can build an SFZ mapping without a hand-written file:

```sh
soundloop import-instrument SESSION ./sustains ./shorts --pattern '{note}_{layer}_{rr}'
soundloop import-instrument SESSION ./takes --note 'takes/low*.wav=A2'
```

Use one or more folders and a filename pattern that matches the takes.
Without `--pattern`, names are recognized automatically. Repeat `--note`
to supply names or MIDI pitches for individual files, `FOLDER/FILE` or
quoted wildcard matches. Inspect `recordingsUsed`, `leftOut`, `gaps` and
`problems`. Check attacks, tuning, loops and velocity transitions before
arranging. Use `guide acoustic` and `guide instruments` for the details.
Folder import allows 1,024 recordings; local SFZ import allows 256 sample
files. The limits include 128 MiB per recording, 1 GiB total input samples
and 1 GiB converted samples. The session asset limit still applies.

### SoundFont import

SoundFont import selects one zero-based bank/program, translating sample
zones into an SFZ asset and WAV files; local commands are
`soundfont-list <bank.sf2|bank.sf3>` and
`soundfont-import <session> <bank.sf2|bank.sf3> <bank> <program>`. Only the
local CLI accepts paths.
Choose assets you are authorized to use and redistribute. SF3 Vorbis decoding
needs FFmpeg, at most 256 decodes and 10 s per decode, with 256 MiB decoded
and output caps and 8,000,000 decoded frames. This is sample-zone conversion,
not a complete SoundFont synthesizer. Inspect conversion warnings and test
with `probe` before arranging. Bank files are limited to 256 MiB. Converted
samples play through `stock.multisampler` without a SoundFont player.

For `music.chord`, use `C` for C major and `Cm` for C minor. `Cmajor`,
`Cmaj` and `Cminor` are also accepted.

## Start a project without rendering

`describe` lists command inputs, `music` helper signatures and local CLI
commands. `schema` gives the full score and `script` edit schemas. Unknown
fields are rejected. MCP takes JSON objects and IDs. In the CLI:

- Pass JSON inline, through `@request.json` or `--file request.json`, or
  on stdin with `-` or `--stdin`. `create` and `dsl` also take raw PsychoScript.
- `new` accepts a PsychoScript score or plain score JSON. `create` without
  `source` starts one empty track at 128 BPM. See `soundloop guide starter`
  for a complete score.
- For `script` and `generate`, put reusable code in a `.js` file and pass
  the remaining fields as a separate request. Omit `source` from that
  request. The CLI reads the file; MCP still takes `source` as text.
- Short forms include `device stock.eq`, `patch NAME`, `patches QUERY`,
  `packages QUERY`, `plugins.describe ID`, `preset.list QUERY`, `rules TOOL`
  and session commands such as `status ID`, `read ID`, `graph ID` and
  `critique ID`.

CLI files and stdin accept UTF-8, or UTF-16LE and UTF-16BE with a byte
order mark. A UTF-8 byte order mark is optional. Requests are limited to
8 MiB before and after decoding. A score script gets 1 s; source and result
are limited to 2 MiB each. `generate` has separate limits below.

The `script` tool passes an isolated score copy and `music` helpers to
PsychoScript. Only the returned changes are committed, in one transaction.
`edit` and `script` can also replace `tempoMap`, `meterMap` and `sections`.
Omit a field to keep it, or pass `[]` to clear it. A tempo point at tick
zero takes precedence over `bpm`. Thaw frozen tracks before changing tempo
to avoid shortening the captured audio. Use `diff` and `restore` for timing
edits as for note edits.

To delay the second bass note in `examples/drop.js`, replace `ID` with the
session and `REV` with its current revision from `read`.

```sh
soundloop script '{"session":"ID","base":"REV","requestId":"delay-01","source":"const p=score.patterns.find(p=>p.id===\"drop-bass\"); p.notes[1].at+=240; return {replace:[{kind:\"pattern\",...p}]}"}'
```

For a reusable edit, save the following as `rename.js`. PsychoScript
v0.22.0 can decode UTF-16 labels supplied as bytes inside a script. This
example decodes the name “弦” with a strict decoder, so a malformed label
stops the edit before it commits.

```js
const label = new TextDecoder("utf-16le", { fatal: true })
  .decode(new Uint8Array([0x26, 0x5f]))
const track = score.tracks[0]
return { replace: [{ kind: "track", ...track, name: label }] }
```

```sh
soundloop script rename.js '{"session":"ID","base":"REV","requestId":"name-01"}'
```

Use the resulting revision as `base` for the next edit. A generator
works the same way: `soundloop generate plate.js @request.json`, with
`session`, `base`, `requestId`, `kind` and optionally `seconds` in the JSON.

## Recover an edit

`status` shows saved progress. Get the latest score and `revision` with
`read {session}`. If a write response was lost, replay the authorized
`edit` with its original `session`, `base`, `requestId` and payload. Read
head again: the result can be an earlier revision if a collaborator edited
afterward. Never guess a missing request ID or assume the last writer was you.

`CONFLICT` means the request ID was reused with a different payload.
`STALE_REVISION` means the base no longer matches head. Compare revisions
with `diff {session,before,after}` and reconcile the changes first.
Use a new ID for a new operation. An entity in `replace` is complete:
copy it from `read` and change only the desired fields.

Snapshot names can move. Use unique names, check `read {session,snapshot:"A"}`
and save the current head before restoring. Call
`restore {session,base:approvedHead,requestId:freshId,name:"A"}`. This creates
a revision. Compare it with A using `diff`. If another writer advances
head, stop and confirm the intended restore. `guide recovery` summarizes
this sequence.

## Production guidance for any client

Run `soundloop guide` for the current topic list and `soundloop guide TOPIC`
for actions, evidence and next tools. `workflow.productionLoop` suggests
where to revisit a decision; `workflow.stages` lists delivery checks.

For MCP, `textOnly:true` omits attachments on `probe`, `sheet`, `review`,
`audition` and `contribution`; measurements and artifact IDs are unchanged.
CLI JSON is already text-only. Audio-capable clients can use `audition` for
the original or simulated playback profile; levels and bands refer to the clip
before any preview attenuation.

`review.findings` separates observation, numerical or score evidence,
interpretation and next tools; it prioritizes stuck output, then issues to
investigate and context. `review.source` is an optional, read-only
PsychoScript rubric with `score`, `music` and `review` globals; its result is
advisory, distinct from a blocking `preflight.source` or failed delivery
limit. `deliver.creative` makes the limits of a technical receipt explicit.

## Instrument lab

Run `soundloop lab` for PsychoScript modeling functions, score helpers and
plugin capabilities. Build an instrument from excitation, waveguide and
resonant modes, or a stereo processor with independent reflection paths. See
[DSP primitives](docs/dsp.md#modeling-and-space).

`probe` runs a short experiment through the production renderer without
editing the score or designating a master. `--stdout` returns WAV bytes
locally; MCP sends a WAV inline. Supply `function voice(v,p,s,d)` or
`process`; the stimulus defaults to A4, held for half the probe, and `notes`
accepts score notes in ticks at session tempo. `params` vary controls;
`chain` accepts up to 16 complete device objects after the optional source,
including stock processors and scanned CLAP or VST3 instruments and effects.
Use `bounce` for project assets, keys, sends and automation.

For a range test, choose one of `source`, `chain` or a project `track`
ID with explicit inserts. A device ID is different from a track ID. If
the track uses a key from another track, render the passage with `bounce`
to retain the key, or test the instrument alone and label the isolation.
An effect-only probe sends an impulse. A processor that samples only every
few frames may miss that impulse; try a known source followed by the effect.
Check `stimulus` and `integrity` before interpreting the numbers.

Impulse example:

```sh
soundloop probe '{"session":"ID","seconds":1,"source":"const delays={m:3}; function process(l,r,p,s,d,ctx){const y=resonate(d.m,l,440,0.6);return [y,y]}"}'
```

`probe.harmonics` and `timbre.tracks[].harmonics` sample isolated written
gates. Reference pitch is MIDI A4=440, not detected pitch; overlapping gates
and notes too short for six cycles are excluded. A shared peak can be a body
resonance, common harmonic or leftover tail; impulse tests can distinguish
some cases. `palette.intentionalPairs` accepts `[{"a":"left","b":"right"}]`
to keep deliberate doublings out of the distance report.

In a score script, `music.players(pattern, seed, options)` creates independent
performances; assign returned patterns and pan positions to tracks and wire
`cents` to `tune()`. `music.modulate(base, routes)` combines signed curves
into linear automation points; `describe` lists helper signatures, options and
returns. `music.barTick(bar, score)` follows `meterMap` (`music.bar` stays
4/4); meter changes must land on bar lines of the preceding meter, and
`METER_NOT_ON_BAR_LINE` reports adjacent starts (after one 4/4 bar, 3/4 at tick
3840 makes the next bar start at 6720). Custom section roles start with a
lowercase letter and use up to 64 lowercase letters, digits or hyphens; use
`sections`, `expectLift:false` and `sectionIntents`. See [the rule
reference](#rules-section-intent-and-error-recovery).

`layers` also appears under `review.layers` in preflight scripts. It reports
shared instrument code, register, coincident attacks, relative pitch motion,
`density` per register, chorus/drop unison/parallel `pairs` as
`intentionalDoubling: true`, `sectionRole` at `fromBar`, and accepts up to
128 tracks. `mix.bandLeaders` ranks post-fader tracks by estimated band RMS.
`contribution` plays the full mix, a 250 ms gap, then the passage with the
named track, bus or return removed (or `effect` to bypass one insert);
bypassing a wet insert on a return can expose dry input. Both passes use the
same playback gain and require deterministic live plugins; a measured
difference is not a noticeability verdict. `contribution.bands` gives signed
full-minus-without change and difference-signal power separately; negative
values can come from cancellation or downstream processing, and null means
no numerator or denominator energy.

## Per-note expression, audibility and vocal space

`soundloop guide performance` explains per-note `bendCents` and `expression`;
see the [gesture and fixed-array examples](docs/dsp.md#independent-note-gestures-and-dsp-arrays).
`guide drums` explains MIDI pitch, velocity, noise and stacked hits on
`stock.drum`. `help phase`, `help transients`, `help probe` and
`help vocalSpace` include JSON examples in `inputSchema.examples`.

**Audibility** (`audibility`, `contribution`) renders the full and bypassed
master over up to 8 seconds. `node` removes outgoing audio from a track, bus
or return; `effect` bypasses one insert; choose exactly one. `audibility`
returns numbers only, while `contribution` includes the same estimates and a
playable A/B. `profile` applies to the estimate, not the A/B WAV. The residual
includes downstream processing; tiny changes can come from a quiet source, a
gap or routing. Compare `relativeToRestDb`, `atRiskShare` and
`exposedWindowShare` before changing gain. The masking model compares channels
independently; test mono if separation relies on panning. Results are
hypotheses, not proof.

**Vocal space** reads a mono/stereo instrumental WAV, up to 32 seconds per
selection; the default 250–4000 Hz region is adjustable. Compare `centerDbfs`
and `centerShareOfBand` over 250 ms windows relative to the selection; center
is the mid signal, so even a hard-panned sound contributes. Use `audioStartBar`
when frame zero is an excerpt. Optional `vocalAudio` is a different,
time-aligned isolated vocal WAV at the same rate and intended mix level;
`vocalAgainstBed` estimates full-band masking of its center channel, null
without a vocal; no intelligibility or genre score is assigned.

## Perceptual analysis

`probe`, `timbre.tracks[]` and `review` include `hearing`; for a short
passage use `audition.beforePreviewGain.hearing`. `contribution.hearing`
compares full and bypassed signals. These are deterministic, relative estimates
without playback calibration.

- **Timbre:** a 2,048-sample Hann spectrum feeds overlapping bands one
  equivalent rectangular bandwidth (ERB) apart; power compression (exponent
  0.23) reduces strong-partial dominance. `centerErb` and `spreadErb` give
  position and spread on that scale; `upperExcitationShare` measures compressed
  excitation above 3 kHz; `motion` is the mean change in normalized band shape
  between adjacent active frames (0..1). Compare matched passages.
- **Depth:** `spatial` reports stereo coherence, unsigned lag and the energy
  share of inverted-correlation windows from up to 32 windows with ±1 ms lag.
  Mono or insufficient evidence returns null. For a return node compare
  `depth.returnChangeVsRestDb` with bypassed coherence and timbre; the
  difference includes downstream processing. No distance in meters is implied.
- **Impulse probe:** supply only an effect or chain. `impulseResponse` reports
  first arrival, energy center time, clarity (first 80 ms vs later energy),
  definition (first 50 ms fraction) and T60 from the integrated −5 to −25 dB
  decay. Lengthen `seconds` if the tail is cut. A wet-only path excludes the
  direct signal; use a linear, stationary system for room interpretation.
- **Masking:** `masking.pairs[].aMaskedByB` and `bMaskedByA` separate
  simultaneous and forward-only risk as target-energy fractions. Thresholds
  start 6 dB below the masker, spread up/down by 10/20 dB per ERB and fall
  12 dB per 50 ms. `strongest.atMs` is relative to the selection; include
  lead-in. Null means insufficient target energy. No spatial release or
  absolute hearing threshold is assumed; confirm with `contribution` or
  listening.

## Check the space between phrases

`preflight`, `critique` and `review` accept `phrasing`. Name the foreground
tracks and any answers. Include the other roles when you want their activity
in the same report. Repeat the roles on every request; the delivery receipt
does not store them. Use one role per track
and up to 16 written-note tracks per role. Thaw frozen tracks; use `audition`
to check recorded audio.

```sh
soundloop preflight '{"session":"ID","phrasing":{"foreground":["lead"],"answers":["reply"],"accompaniment":["keys"],"atmosphere":["air"],"anchors":["kick","bass"],"fromBar":1,"untilBar":9,"maxConsecutiveBars":2}}'
```

Choose the limit for the brief. Without it, the `phrasing` check leaves the
verdict `unknown` and returns the measurements. With a limit, it warns when
the combined foreground and answers occupy too many consecutive bars. A
completely inactive group stays `unknown`. Only a custom assessment can
block delivery. A continuous solo or a repeating vamp can be intentional.

- `fromBar` starts at 1 by default. `untilBar` is exclusive and defaults
  to the bar after the last audible written note, counting its duration.
  Set it explicitly to count a silent ending. Check at most 1,024 bars
  and 200,000 expanded events per request.
- In `checks`, find `id: "phrasing"`. Its `context.barMap` uses one
  character per bar: `C` foreground, `A` answer, `+` both, `-` neither.
  A sustained note occupies each bar it touches. A note ending exactly
  at a bar line leaves the next bar clear. A rest can still have drums,
  bass, other parts, delay and reverb.
- `roles` counts active bars per group and track. `activeBars`, `restBars`,
  `longestRun` and `longestRest` cover the union of foreground and answers.
  Check for muted, soloed-out and empty tracks before treating zero counts
  as deliberate rests. The separate `arrangementContrast` advisory considers
  every track, so alternating hats can change the lineup in a lead-free bar.
  `simultaneous` counts ticks covered by any of those lines and ticks
  where two distinct tracks overlap, and locates the first overlap. Two
  voices in the same chord on one track count once. A shared bar alone
  does not establish overlap or masking.
- Each run of foreground bars is one call. An answer-only bar immediately
  after it or after one clear bar counts as a response. The report lists
  up to eight `unansweredEndBars` within the selected range. An unanswered
  phrase is a choice. Try leaving it that way before adding another part.
- `motifs` groups foreground bars of equal length with at least two
  distinct onset ticks. It compares relative pitch intervals and exact
  onset positions, ignoring clip and pattern IDs, velocities and lengths.
  `repeatedBars` counts returns after the first occurrence, with up to
  eight examples and their transposition in semitones. This detects written
  patterns; a listener may recognize variations the exact comparison misses.

`review.phraseAudio` measures the actual master WAV. It compares full-mix
RMS across complete bars with and without written foreground activity.
`restMinusOccupiedDb` appears when both groups have signal. `partial`
means only complete bars inside the render were used. Mismatched revisions,
unidentified renders and isolated taps cannot establish the comparison.
The result locates the loudest rest and, for a render from frame zero,
can include a ready `audition` request for up to 12 seconds.

Send that request to an audio-capable client. Compare the same passage with
the foreground and answers muted together. Ask what carries the hook, where
the reply enters and whether a tail obscures the next attack. Record the WAV
IDs, bars, audible difference and uncertainty. A client that receives only
JSON must leave listening `unknown`. See the
[subtractive review](skills/soundloop/references/subtractive-review.md).

## Check the written rhythm

`preflight`, `critique` and `review` accept an optional `groove` object.
It applies to the whole score for that call. Without a target, `microTiming`
is `unknown`: a straight grid and a loose performance are both valid choices.

```sh
soundloop preflight '{"session":"ID","groove":{"grid":"1/16","anchorTracks":["kick","snare"],"lockedPairs":[["kick","bass"]],"maxTimingDeviationMs":5}}'
```

Name at least one anchor track or pair, using track IDs. Choose `1/8`,
`1/16` (default), `1/32`, `1/8t` or `1/16t`. Grid positions start at each
bar. The limit is 200,000 expanded notes. `swing` defaults to zero
and follows `music.swing` within each bar: a ratio of 1/3
delays offbeat eighths by 160 ticks. The default tolerance is 5 ms.
`wideTolerance` warns when it reaches half a straight grid step at the
fastest tempo. Thaw frozen tracks before testing their note timing.

`microTiming.context.tracks` gives onset counts, attacks outside tolerance
and the worst signed offset in milliseconds (positive means late).
`shortGaps` counts consecutive onsets less than ¾ of a grid step apart.
`quarterVelocity` and `otherVelocity` compare mean accents. These last
three figures describe the part; rolls or offbeat accents alone do not
trigger warnings.

Pairs match distinct attacks one to one in time order, independently of
the grid. `firstGapMs` is B minus A at the first mismatch, when both
times exist. Chord tones starting together count once, using their highest
velocity. Tracks without audible written notes appear in `noOnsets`.
Sample lead-ins, internal hits and effect tails need separate audio checks.
The check never moves notes and never blocks delivery by itself.

## From draft to checked master

`workflow` lists production stages; `status` reports completed and missing
checks, blockers and the next command. Evidence stays in the session, outside
the score and portable bundle. A successful `master` creates a new revision.
Run `preflight` on that revision before the full `bounce`, then `review`,
`verify` and `deliver` on the same WAV ID. Repeat the audio checks for a new
WAV, even if a new bounce has the same ID. Check `status.staleEvidence`
for steps to repeat. A custom preflight returning `false`, `{ok:false}`
or `{pass:false}` blocks delivery. Omitting its source on a later preflight
of that revision also blocks delivery. Resubmit the rubric and inspect
`preflightRubric` for changes to its identity or result.

`reconsider:true` alone is advisory. Repeat the brief's rubric and the same
`groove` and `phrasing` roles on each relevant call. See `guide groove`
and `guide phrasing`. A comparison with `preflight` takes `fromBar`,
`untilBar` and `againstBar` together. For a window without a comparison
use `music.tickToFrame(music.barTick(bar,score),score)` in `source`.

After an edit, pass the revision returned by the bounce when reviewing
earlier audio. Check `scoreRevision`, `audioRevision`, `tap` and the frame
range in `review` or `sheet`. If `match` is `mismatch` or `unknown`, use
the WAV measurements on their own. Bounce a full master of the intended
revision before relating those measurements to written parts.
For a new master, render and review the new head. `status.ready` records
previous checks; `deliver` reads and verifies the WAV again.

Send the **complete** set of limits with every `verify`. A later check
replaces the earlier set. Example for a −14 LUFS target with ±0.3 LU
and a −1 dBTP ceiling:

```sh
soundloop verify '{"session":"ID","audio":"WAV_ID","limits":{"minLufs":-14.3,"maxLufs":-13.7,"maxTruePeakDbtp":-1,"maxEndPeakDbfs":-60}}'
```

Inspect `status.warnings` for checks added, changed or dropped.
`verify.limitsId` identifies the saved limits; `creative.reviewRubricId`
identifies a supplied review script. A review rubric is advisory.

Use the ending limit for a requested quiet ending. `lufsTolerance` defaults
to zero; avoid adding it again to bounds that already include the tolerance.
Check `master.lraLu` separately for a loudness-range target. Sample peaks
do not establish true-peak compliance. Confirm `deliver.verify.limits`
against the brief and resolve `deliver.artifact.id` with
`soundloop artifact-path SESSION WAV_ID --raw`. On MCP return the session,
revision, artifact name and ID to the local host. An unheard file remains
`unlistened` even when technically ready.

To prevent a weaker check replacing the intended targets between calls,
pass `expectedLimits` to `deliver`. Use the entire `limits` object from
the intended request. Key order does not matter. A ready candidate with
different limits returns `LIMITS_CHANGED` without an artifact. If any
workflow step is missing, complete it first.

```sh
soundloop deliver '{"session":"ID","audio":"WAV_ID","expectedLimits":{"minLufs":-14.3,"maxLufs":-13.7,"maxTruePeakDbtp":-1,"maxEndPeakDbfs":-60}}'
```

`review` includes waveform, spectrogram, stereo scope, section energy, level
and tone measurements, translation simulations and score critique. The
spectrogram uses log-frequency rows, a relative −80…0 dB scale and overlapping
windows over the whole WAV; `sheet.spectrogram.timeline` summarizes cells as
time ranges and peak dB per adjacent `bandEdgesHz` pair, distinct from average
band energy shares. Pass `sectionBars` to measure each supplied boundary.
`review` and `sheet` send an inline PNG to MCP clients; the CLI prints an SVG
reference, a PNG reference and up to 64 bins of peak and RMS values across
both channels. Get a PNG with `sheet --stdout`, or a raw path with
`artifact-path ID PNG_ID --raw`.

`deliver` rechecks the file and returns an existing artifact only for a
frame-zero master covering all scheduled notes, bounced after preflight,
reviewed and verified with a peak ceiling and no failed or unknown limits.
Craft warnings are advisory; these checks don't establish listening or
creative quality. Specify duration and loudness limits for your brief.
`review.integrity` reports channel DC means and up to 16 spans of nearly
constant nonzero signal; `deliver` rechecks stuck output in 100 ms windows,
even on older verified files. A DC offset alone is advisory.

## Restoration, encode and film handoff

**Diagnose and denoise.** `diagnose` and `denoise` accept an exported WAV ID
or library asset digest; bytes are SHA-256 verified before analysis.
`diagnose` returns an advisory `report` (clipping, DC, noise floor and tonal
candidates) with the original `source` ID; evidence, thresholds and Welch
metadata are included, while raw `report.welch.psdDbfs` bins require
`includeSpectrum:true` (on `diagnose` or `denoise`). A sustained note can
resemble hum; compare quiet and active passages. `denoise` applies adaptive
spectral reduction on mono/stereo audio: `strength` 0..1 (0 bypasses; output is
the matching float32 WAV) and optional `floorDb` bounds attenuation. It writes
a new float32 WAV artifact (`source`, `id`, `name`, `frames`, `sampleRate`,
`report`) without changing the score or source; the cleaned WAV must not
exceed 128 MiB. Diagnosis fields in a denoise report concern the INPUT;
`report.processing` reports changes. Run `diagnose` on the new output ID;
listen to both at matched level and check attacks, tails and quiet words.
`asset.adopt` adds an exported WAV ID (verified, exported-only) to the session
library as a content-addressed asset using `base` and `requestId`; repeating
the same request is idempotent, an asset already in the library is rejected,
and existing clips are untouched. Point selected clips at the new digest with
`edit`.

**Compressed copies.** `encode` creates an AAC (`.m4a`) or MP3 copy of a
WAV or asset. It leaves the verified WAV and its delivery status unchanged.
Run `soundloop help encode` for inputs, retry limits and decoded checks.
FFmpeg is required for this step (`SOUNDLOOP_FFMPEG` or `PATH`); each call
defaults to 15 s. Set `SOUNDLOOP_FFMPEG_TIMEOUT_MS` to 50..300000 to override.
Missing FFmpeg returns `FFMPEG_UNAVAILABLE`.

- Both codecs accept 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100
  and 48000 Hz. AAC also accepts 7350, 64000, 88200 and 96000 Hz. Default
  bitrate: 192 kbps.
- Specify `ceilingDbtp` and optionally `targetLufs` (±0.5 LU). Sources above
  0 dBTP are attenuated to at most `min(-1, ceilingDbtp - 0.1)` dBTP. A
  loudness target on silence or a clip under 400 ms returns
  `CODEC_LUFS_UNMEASURABLE`. On `CODEC_LIMITS_UNMET`, inspect `history` for
  decoded peaks and loudness before changing the target.
- Check `report.alignment` for `lagFrames` (positive means delayed), `lagMs`,
  `confidence`, `zeroLagCorrelation`, `runnerUpCorrelation` and `reason`.
  The check searches ±4096 frames across up to four active windows. Silence,
  short clips or competing peaks can give `ambiguous` with null lag. That
  result can pass; it does not establish sample-accurate alignment.
- `CODEC_TIMING_MISMATCH` means a reliable nonzero offset, wrong rate or
  channel count, truncation or excessive padding (over 2048 frames for AAC
  or 2304 for MP3). An alignment failure alone stops retries. With a peak
  or loudness miss, the encoder can try another gain.

Use `artifact-path SESSION ID --raw` to locate the result (`id`, `name`,
`size`, `source`, `report`). The same command resolves WAV, MIDI, SVG, PNG,
JSON, DAWproject and ZIP artifacts.

**Film handoff.** `film` renders one aligned 48 kHz stereo float32 pass and
packages a self-contained ZIP. Omit `tracks` for the master tap, or supply
distinct post-fader track IDs (no downstream buses, returns or master; max
256 MiB of stems). `fps` is a rational such as `24000/1001` (default `24/1`).
`startTimecode` (`HH:MM:SS:FF`) is the absolute timeline position of sample
zero and sets stem placement and cue timecodes; drop-frame `;` is only valid
at fractional 29.97 (`30000/1001`) or 59.94 (`60000/1001`). `roles` maps
selected IDs to non-empty labels (default `music`); `maxSeconds` caps the
window. The ZIP holds safe content-digest stem names
(`sl-<index>-<sha256>.wav`) and `cues.json` (manifest with `files`, original
input track IDs and per-stem `stems[]` metadata matching
`source`/`filename`/`sha256`, plus package attributions). There is no
host-specific operation file or fixed role vocabulary; use `cues.json` in any
editor. The result returns manifest `stems` and `files` beside the archive ID.

## Score first, then check a transition

`phase` and `masking` render aligned track taps. `masking` compares 2–16
tracks per call; above 16 tracks with no `tracks` argument it uses the 2–16
tracks sounding in the range (reported in `selection`), otherwise fails with
`TOO_MANY_TRACKS`. `translation` defaults to the whole WAV. `critique`,
`preflight` and `fingerprint` take `sectionBars` starting with 1; entries
may be bar numbers or `{bar, role}` objects, and quiet roles suppress false
lift warnings in `review`/`critique`.

`translation` and `review.translation` measure unmatched RMS change across
playback profiles and scan the mono sum for persistent tones. `detailed:true`
adds `truePeakDbtp`, `samplePeakDbfs`, `samplePeakFrame` (WAV-relative
position), `crestDb` (sample peak minus RMS) and per-channel tones. Check
`monoTones.channels.left` and `.right`; `input` identifies the channel.
Speaker simulations are linear filters; neither a clean simulation nor a
true-peak pass establishes how a device sounds at a given volume. The
peak-finding method is `monoToneMethod`.

`monoTones.peaks` reports `relativeToRmsDb` against selection RMS. An exposed
short note can yield `unknown` with an `intermittent` timestamp; when a loud
peak fails the prominence gate, `maskedPeak` identifies the ambiguous window.
A mono-only result cannot rule out a hard-panned source. Use `windowFrames`,
`spanFrames` and `sampleRate` for durations. The `translation.monoTone` rule
is a listening prompt, never a delivery limit; compare the same frequency and
time across taps or versions.

For a timeline-aligned master, inspect `[fromFrame,untilFrame)` with
surrounding context using `mix` with `monoTones:true`. `nodes[].monoTones` and output
`monoTones` use session frames; for excerpts add the WAV start offset.
`master.mastering.monoTones` reports premaster and master separately; its
`matched` field measures the master peak's bin path on the aligned premaster
minus overall RMS gain, or is null without alignment or signal. Use
`contribution` for source attribution.

`compare` accepts `a`/`b` aliases for `audio`/`other`; `summaryOnly:true`
omits envelope frames (like `fingerprint`/`transients`).

`audition` returns a WAV artifact ID and an MCP audio block (up to 12 seconds);
`--stdout` pipes WAV bytes to a player of your own. To analyze outside files
without importing or opening a project:

```sh
soundloop inspect-file master.wav
soundloop verify-file master.wav '{"maxTruePeakDbtp":-1,"maxEndPeakDbfs":-70}'
soundloop compare-files take-a.wav take-b.wav
```

`compare-files` and `compare` report the original levels under `raw` in
A, B order. When `matched:true`, `delta` compares B after applying
`applied.gainDb` against A. For example, a 3.8 LU drop can produce a
matched delta of 0 LU. Use the raw pair to check an intentional gain edit.

`inspect-file` and `inspect` report header facts in `file`: `encoding`
(`pcm` or `float`), `format` (`pcm16`, `pcm24`, `float32`, ...), `bitDepth`,
`channels`, `sampleRate`, `blockAlign`, exact `frames`, `dataBytes`,
unrounded `durationMs` and whether the header is `extensible`. Files with
duplicate `fmt `/`data` chunks, a mismatched block alignment or a partial
final frame are rejected.

[How to interpret these checks](skills/soundloop/references/score-first.md).

## Rules, section intent and error recovery

Every advisory warning from `impact`, `review`, `translation`, `masking`
and `master` cites a shared rule (`metric`, `comparison`, `threshold`, `unit`,
`reason`, next `check`). `soundloop rules` lists them all; `rules master` or
`rules '{"tool":"master"}'` filters by tool. Results carry evaluated evidence
(`impact.rules`, `translation.profiles[].evidence`, `masking.pairs[].evidence`,
`master.mastering.evidence`) with `status` `pass`, `warn` or `unknown` (null
means unmeasurable, never success). Rules are engineering heuristics, not
taste or genre targets.

`rules reference`, `rules vocal` and `rules section` list the comparison
and section checks. Section checks use `sectionIntents` first, then
`expectLift`, then a change in `energyTarget`, then role defaults; outro
endings are described without requiring a fade. Rules that do not apply to the
intent are listed in `suppressed`. In `preflight` and `critique`, a `sustain`
bar without an onset cue counts as intended continuation, and `arrangement`
accepts repeated parts for a sustained section. `review` measures every intent
bar, even outside `sectionBars`, and warns when an intent bar lies past the WAV.

**Mastering evidence.** `master.mastering` compares premaster and master from
the final measurement render; its method fields give alignment, crest and
transient windows, and `rules master` lists warning thresholds. Warnings never
block the commit.

**Recoverable errors.** CLI failures print one JSON object on stderr; MCP
returns the same object as `structuredContent.error` and as a second text
item after the message. Fields include `entity`/`entities`, `expected`,
`actual`, `suggestions` and `total`/`truncated` (bounded lists: at most 25
overlaps, 20 other entities). Codes include `MISSING_ARGUMENT`,
`UNKNOWN_ARGUMENT`, `INVALID_ARGUMENT`, `BAD_JSON`, `UNKNOWN_COMMAND`,
`UNKNOWN_FIELD`, `NOTE_RANGE`, `MISSING_PATTERN`, `OVERLAPPING_NOTES`,
`INVALID_MIX`, `BAD_TRACKS`, `BAD_BAR_RANGE`, `BAD_PROFILE`, `BAD_AUDIO_ID`,
`BAD_INTENT`, `UNKNOWN_DEVICE` and `UNKNOWN_PATCH`. Store errors keep their codes (`STALE_REVISION`
adds `expected.base`; `CONFLICT`, `NO_ENTITY` and others add a correction).
Edits are all-or-nothing: a rejected edit never moves the head. Host paths
become `<home>`, `<repo>` or `<tmp>` in every message and detail.

## Capabilities and limits

- Under `SOUNDLOOP_HOME` (default `.soundloop/`), `sessions/<id>/` holds
  `assets/<sha256>` and `exports/`. The shared directories are `packages/`,
  `plugins/` (including `inventory.json`) and `presets/`.
- `pack` collects reachable score revisions and available assets; reopen with
  `soundloop unpack <bundle.json>`. `midi` exports an editable score.
- `soundloop import ID sample.wav` adds media by digest. Set a
  `stock.sampler` device's `asset` to that digest. FLAC files can be indexed
  into the sample library (8-24-bit, up to eight channels); sampler playback
  currently requires WAV at the session rate (48 kHz).
  Audio clips and SFZ instruments can play FLAC. The decoder checks the
  frame CRCs and any supplied stream MD5. A checksum error calls for a new
  copy of the source. Header inspection alone cannot verify audio integrity.

### Plugins and frozen tracks

Scan only trusted, authorized roots. `SOUNDLOOP_PLUGIN_PATH` overrides
the usual search roots, which include `CLAP_PATH`, `VST3_PATH` and `LV2_PATH`.
To select directories explicitly, use the local `scan-plugins` command.
`plugins.scan` looks for hosts next to the executable first, then under
`$SOUNDLOOP_HOME/plugins-build/`. Use `lab` and `capabilities` for readiness,
`plugins.list` for the inventory and `plugins.describe` for individual IDs.
An inventory match alone does not prove a device can process the intended
notes; use an authorized `probe`. LV2 supports discovery only.

- **Trust.** Each device runs in a separate process. This isolates crashes
  but imposes no network or resource sandbox. Root and digest failures
  return `PLUGIN_UNTRUSTED` or `PLUGIN_MISMATCH` before loading the binary.
- **Routing.** CLAP and VST3 support mono/stereo buses, up to two inputs
  and eight outputs. A sidechain `key` requires a second input. Bounce
  available auxiliary outputs with `tap:"aux:<deviceId>#<bus>"` for buses
  1..7. These taps run the plugin live and cannot feed other tracks.
- **Events.** CLAP receives tempo, time signature, sample rate and song
  position. Fixed parameters are flushed before the block. Note-offs within
  that block stay in its event list. Reported tails and note outputs do not
  extend the render or route events. VST3 CC and pitch bend need
  `IMidiMapping`. VST3 has no GUI here; preset loading returns `UNSUPPORTED`.
- **State.** Set `params` by parameter ID using finite values in native units.
  Explicit parameters override restored state and clamp to the advertised
  range. Unknown IDs return `NOT_FOUND`. State over 256 KiB uses a private
  temporary file, removed after transfer. The limit is 64 MiB (`STATE_TOO_LARGE`).
- **Limits.** Host requests allow 1,024 events per block, up to 4,096 frames
  and 4,096 outstanding note-offs (`PLUGIN_EVENT_LIMIT`). Startup, activation,
  presets and state transfers have a 30 s timeout; other calls have 2 s.

Multi-pass `master` and multi-tap `timbre` require deterministic plugins.
A scan alone cannot establish determinism. On `NONDETERMINISTIC_MULTIPASS`,
freeze affected tracks, including keyed compression, or try `master` with
`maxIterations:1` and check `committed`. `freeze` captures the post-insert,
pre-fader signal, including incoming sends and their automation, in a
`stock.sampler` asset. It counts the baked tail once. `thaw` restores the
original chain.

### Instruments and effects

- `dsl` checks [PsychoScript DSP](docs/dsp.md) and accepts CRLF. Errors
  include `line:col`. On success it returns
  `work { perFrameOps, spawnOps, limit, usage, warning? }` plus `memoryBytes`.
  `usage` is `perFrameOps / limit` (50,000 ops/sample); `warning` appears at
  `usage >= 0.8` or when `perFrameOps + spawnOps` exceeds the limit, flagging
  short-chunk spawn risk; a short chunk can reject a one-frame chord onset, so
  render longer and trim. `patches`/`patch` list and return reference DSP
  patches to read and adapt.
- `generate` creates a 48 kHz float32 WAV asset up to 10 s long. Limits:
  64,000 UTF-16 code units after newline normalization, 5 s execution and
  a 16 MiB script result. `generate` also renders a DSL `function voice`
  as a one-shot or `function process` as an impulse response in the native
  interpreter. Use `dsl` to compile-check these first. A wavetable still
  requires a sample-returning generator. Native DSL output reports
  `meta.engine:"dspvm"`. Supply `params` for patch parameters. For a mono
  voice, `pitch` defaults to MIDI 60, `velocity` to 100 and `gateS` to the
  render length. For an effect choose `channels:1` to retain just the left channel.
  Generator scripts receive `sampleRate()` and `length()` and return a mono
  array, `[left, right]`, or flat or nested 2,048-sample wavetable frames.
  With top-level `await`, return the buffer explicitly (`return samples`).
- A `dsl` device may reference a built-in patch by name:
  `{id:"keys", type:"dsl", patch:"rhodes_tine",
  params:{...}}`, or `source:"patch:rhodes_tine"` / `source:"rhodes_tine"`.
  Committing the device (edit, script, preset apply, project creation) stores
  the patch's exact source in `source` and drops `patch`; read it back to see
  the pinned text and write it again to move to a newer built-in. Revisions
  committed before this keep their reference and render the current built-in;
  freeze pins a chain's references and thaw pins any that an older freeze left.
- `master` reuses a pre-limiter capture to propose a gain when safe; a full
  render decides compliance and supplies the reported dynamics. When the
  limiter is automated, `master` skips the pre-limiter capture and renders
  each attempt. `master` reports `lraLu` (EBU Tech 3342 Loudness
  Range: p95 − p10 of gated 3 s short-term loudness). Optional `midSideEq`
  (stock.eq band params with `mid`/`side` channels) and `multiband`
  (`"gentle"`/`"glue"` or stock.multiband params) insert pre-limiter stages
  committed with the master. Always verify the exported WAV.
- `stock.multiband` is a 3/4-band Linkwitz-Riley compressor; `stock.transient`
  is an attack/sustain shaper. `stock.reverb` is an 8x8 modulated FDN with an
  early-reflection bank; `dampingDb` low-passes early reflections and the late
  tail; `highCutHz` (default 20000 = off) filters the whole wet signal. `stock.eq` bands can
  be dynamic (`bandNDynRangeDb`, optional sidechain key), and
  `stock.saturation` has `tube`/`softClip`/`hardClip` modes and `oversample`
  1|2|4 (linear-phase, reports latency; legacy `true`/`false` = 2/1).
- Notes support `articulation`, `legato`, `detuneCents`, `pan` and `bendCents`.
  `expression` takes a gain ramp or curves for `bend`, `pressure` and
  `brightness`. See `guide performance` and `schema`. `cc1`, `cc11`,
  `cc64` and `pitchBend` lanes become MIDI CC / pitch-bend events (also in
  `midi` export, CLAP and `stock.synth`); `cc64` or `allowOverlap` permits
  same-pitch overlap. Patches `bowed_string`, `nylon_guitar` and `blown_flute`
  are calibrated stereo physical models (~-20 LUFS at velocity 100).
- `stock.multisampler` plays SFZ v1/v2 (`preset` `stock.keys`/`stock.kit`,
  inline `sfz`, locked `pack` or `sfz` asset; WAV/FLAC rate-converted). It
  honors `detuneCents`/`pan`/`expression.bend`, `pitchBend`, CC11 (gain) and
  CC64 sustain; `articulation` selects a keyswitch by `sw_label` or note name.
  Audio packs (`instrument-pack`, `ir-pack`, `sample-pack`) may use CC0-1.0,
  CC-BY-4.0, CC-BY-3.0 or Unlicense; code packages stay permissive-code only.
  CC-BY packs need `attribution`, carried into `deliver` and `pack`.

### Editing and rendering

- `edit` and `script` accept `kind: "bus"`; a single `replace` array can
  reference tracks, buses, patterns and devices defined later in that array.
  The complete transaction must validate before the revision advances.
  Expanded clips allow up to 100,000 notes. `stock.gain.fadeDb` is a separate
  −96…0 dB attenuation; automate it from 0 to −96 for a fade-out, while a fixed
  value lowers the entire signal.
- `bounce` defaults to the full master in float32. For a 24-bit WAV pass
  `format:"pcm24"`. A track, bus or return `tap` reports faults only on
  that path and its inputs. Use `premaster` for the sum before mastering.
  `maxSeconds` caps the render window. Its absolute end cannot exceed
  7200 s. The stereo buffer has a separate 512 MiB limit (67,108,864
  frames, about 23 min 18 s at 48 kHz). On `RENDER_MEMORY`, shorten the
  window with `fromFrame` and `untilFrame`. Check the range with `plan`.
  Default tails can miss a custom voice's release. Set `untilFrame` past
  the release and check the end. See `help bounce` for warnings and fields.
- `verifyCache:true` requires deterministic plugins. It compares the WAV
  and non-finite findings with an independent render and adds
  `verification: {identical: true, warmId, coldId}`. A mismatch returns
  `RENDER_MISMATCH` and withholds the WAV. `blockCache` reports cumulative
  host counters; it does not establish that this bounce reused a block.
  In a persistent MCP host, compare `hitFrames` and `stateRestores`
  before and after editing a later clip. Unchanged leading PCM windows
  can reuse the output and effect state of an audio-only track with static
  gain, filter, minimum-phase EQ, gate or bitcrusher inserts. A change to
  the input invalidates that window and the rest of the chain. Keyed and
  automated chains skip this optimization. A whole-track hit can bypass
  the block cache entirely.
- See `help verify` for the accepted `limits`. `maxTailMs` is an alias for
  `maxTrailingSilenceMs`, the maximum trailing time at or
  below −60 dBFS across **all** channels; zero forbids trailing silence, and
  `maxEndPeakDbfs` checks a quiet last 20 ms. At zero lookahead the stock
  limiter controls sample peaks only; allow at least 31 frames of lookahead
  for full detector support (1 ms at 48 kHz). A final lookahead limiter on
  `master` can trim the entire export to catch peaks at the cut; the trim
  depends on the window and is not applied to stems. Compare summed float
  stems to `premaster`.
- A score holds 1–128 tracks; `masking` compares 2–16, `midi` exports up to 16 and
  `layers` filters up to 128 tracks. None truncates silently.
- The MCP server returns `structuredContent` alongside text content in
  `tools/call` results and rejects request lines over 8 MiB with JSON-RPC
  error `-32600`.
- There is no speaker playback. `transport.swap` takes `device` `offline` or
  `null` (also `SOUNDLOOP_MONITOR_DEVICE`); the default hardware device fails
  with `AUDIO_UNAVAILABLE`. Use a persistent MCP connection for
  `transport.swap`, `transport.play`, `transport.seek`, `transport.loop` and
  `transport.status`; separate CLI invocations cannot share a transport.
  Use `device:"offline"` for simulation. Keep `startBar` and exclusive
  `endBar` inside the swap range, or pass `clear:true`. For a seek,
  give exactly one of `tick`, `bar` and `frame`.
  `transport.status` reports `swapQuantum`: `bar` for uniform bars, `loop`
  for unequal bars.
- `SOUNDLOOP_REGISTRY` points at a host-managed JSON catalog. Installation caches
  digest-checked artifacts, not arbitrary executable code. There is no hosted
  catalog bundled here. Each `<id>/<version>` is a pointer to an immutable,
  digest-named object, and a new pointer replaces the old in one atomic rename.
- `engine` reports UAPMD binaries on PATH. For the built-in native plugin
  hosts use `lab`, `plugins.scan` and `plugins.list` instead.

## Audio clips, comping and warp

A track may carry MIDI `clips`, `audioClips`, or both; an audio-only track
(`clips: []`) needs no instrument. Audio renders ahead of the track's insert
chain. `asset` is a sha256 asset id (WAV 8/16/24/32/float or FLAC). From
0.2.10, clips and SFZ instruments use Blood's polyphase rate converter.
Output lengths still round down to whole frames. Re-bounce and check earlier
mixes that convert sample rates: the new filter changes high frequencies
and may take longer to render. Same-rate sources bypass rate conversion.

- `anchor.tick` follows `tempoMap`/`meterMap`; `anchor.frame` is a session-rate
  frame that survives tempo changes. `sourceStartFrame`/`sourceEndFrame` are
  native asset frames. Fades are output frames; curves are `linear`,
  `equalPower` (default) and `exp`.
- Comping: unmuted takes on any lane sound. Partial overlaps crossfade
  (equal power default). A contained take wins if its `lane` is higher (ties:
  later in the array); the take underneath ducks with a 10 ms crossfade at each
  edge, and a contained take on a lower lane is hidden. `muted: true` removes a
  take; adjacent non-overlapping takes are not crossfaded.
- `warp.mode`: `none`; `repitch` (varispeed, pitch follows the stretch, or
  `pitchSt` without `targetTicks`); `beats` (onset-segmented WSOLA keeping
  attacks); `vocal` (phase vocoder, spectral envelope kept when pitch-shifting,
  `formantPreserve` default true); `poly` (phase vocoder sharing one phase
  rotation across channels so the stereo image survives; `formantPreserve`
  default false). `targetTicks` makes the clip exactly that long under the
  tempo map; stretch ratio is 0.1..10, `pitchSt` ±24.
- `warp.warpMarkers`: tempo-locked anchors `{sourceSec, beat}`; source seconds
  from selection start land on that beat (quarter notes from clip start).
  Between markers the stretch follows the piecewise rate, preserving transients
  on the beat grid across tempoMap ramps/steps. When omitted and `targetTicks`
  crosses a tempoMap change, anchors derive from the tempoMap automatically.
- `consolidate {track}` bounces the AudioClip layer (comp, crossfades, warp,
  reverse, gain, fades) into one float32 WAV asset from a single frame-anchored
  clip; inserts and fader stay, and the baked clip no longer follows tempo.
  `freeze`/`thaw` also handle audio tracks. `layers` counts each unmuted clip
  as one gate and reports `audioClips`/`audioAssets` per track.
- Limits: a muted or soloed-out track drops its audio (no detector-only copy for
  sidechain keys); the rendered clip layer is held in memory per track.

## Reference and vocal metrics

- `reference {audio, reference}` (or `compare` with `mode: "reference"`) reports
  tonal balance, PLR/LRA, per-band stereo width and loudness arc of a mix
  against a reference render. `vocal {audio, bed?}` reports a YIN pitch
  contour, sibilance (`sibilanceThresholdDb`) and vocal-to-bed intelligibility.
  Both take mono or stereo audio at one sample rate; they are relative cues,
  not target curves or perceived-quality scores. `review` and `rules section`
  cover section-role checks.

## Export MIDI

Edit `examples/house.js` for kick and bass patterns. The host validates the
score, expands clips and writes type-1 MIDI; assign instruments after import.
The default grid is 4/4 at `bpm`, 960 ticks per quarter; use `tempoMap` and
`meterMap` for changes. MIDI export is limited to 16 tracks
(`MIDI_TRACK_LIMIT`; channels never wrap); scores hold up to 128 tracks. MIDI
approximates each linear tempo segment with up to 128 steps using mean tempo.
Above 8192 tempo events exports fail with `MIDI_TEMPO_EVENTS`. Use
`.dawproject` to preserve continuous ramps. For per-note bend or expression
ramps that MIDI 1 cannot preserve, use `stripRamps:true` only if losing them
is acceptable. Inspect `strippedRamps` and `warnings`. This leaves the
editable score untouched. Same-pitch overlaps need explicit
overlap or sustain handling. MIDI 1 controllers are channel-wide: use separate
tracks for independently bent voices. For exact playback, export WAV and `pack`.

## Timing, space and loudness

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

## Export to a DAW (.dawproject)

`dawproject` exports a revision as an open-standard `.dawproject` (ZIP with `metadata.xml`,
`project.xml`, optional `audio/*.wav`) that Bitwig, Studio One and other DAWproject 1.0 hosts
open. Tracks, buses, returns and master keep gain, pan, mute/solo, sends and routing (buses
nest their inputs); tempo and meter maps become `TempoAutomation` / `TimeSignatureAutomation`;
sections become markers; each score clip becomes a note clip in beats (960 PPQ) with CC1,
CC11, CC64 and pitch-bend lanes, plus gain, pan and send automation. Device-parameter lanes
have no portable target and are listed in `skippedLanes`. `includeStems: true` renders each
track's post-fader tap from frame 0 (`maxSeconds` caps it; stems are capped at 1 GiB) and
embeds aligned 32-bit float WAV stems on their own audio tracks. The archive is written
without any zip tool, with fixed timestamps. The session-derived title and package
notices can differ even for equal scores. The artifact name is
`exports/<sha256>.dawproject` (`soundloop artifact-path <session> <id> --raw`
resolves it). The result carries `bytes` (archive size in bytes), track/clip/note/marker
counts and a verification that decompresses and parses every entry. `deliver` takes `includeDawproject: true` to
add the same export.

## Per-window dynamics

`mix` returns `dynamics` and `master` returns `gainReduction.dynamics` when a
compressor or limiter reduced gain by 0.1 dB or more. `devices` lists the 12
strongest devices (≤24 rows each, `truncated` when cut); `clusters` merges
adjacent active windows on `premaster` and `master`, strongest first. The final
window can be shorter than 100 ms. Node telemetry `max`, `mean` and `activeShare`
are block statistics, not averages of window peaks; `dynamics.devices[]`
reports `maxDb` and `activeWindows`.
