# Soundloop: an agent-native audio workstation

See [Rewriting Soundloop in Blood](BLOODYSOUND.md) for the proposed host
migration, compatibility tests and release criteria. The current host uses Bun.

**Goal:** Give a coding agent a persistent, editable music project it can
compose, render, critique, revise and hand to a producer. The first demo is
a 16-bar house groove at 128 BPM with two alternative drops. A listener
should be able to choose one, reopen it, and change a single musical decision.

**Design constraint:** The existing agent supplies the musical reasoning.
Core production and perception must work offline on CPU after provisioning,
with no extra model, embeddings provider, subscription, GPU or Python runtime.
A text-only agent must be able to complete the loop. Measure CPU time, memory
and response size: local analysis and agent context still have a cost.

## Confirmed product decisions

| Decision | Requirement |
|---|---|
| 1B · Playback | Support real-time playback while editing **and** offline rendering in v1. Headless export must work without an audio device. |
| 2B · Licensing | MIT for Soundloop code. Use permissive dependencies such as MIT, Apache-2.0, BSD and ISC. Review bundled binaries and content separately. |
| 3C · Platforms | Linux first, then macOS and Windows. Keep audio devices, plugin paths and package builds platform-specific behind common interfaces. |
| 4B · Handoff | Editable Soundloop project, WAV mix, aligned WAV stems and MIDI. |
| 5B · Installation | Minimal core. Agents can discover, download and install instruments and effects on demand. Installed packages work offline. |
| 6C · Scope | General-purpose audio workstation. Music production first, then sound effects, podcasts, dialogue, film scoring and game audio. |

| Status | Direction |
|---|---|
| Agreed | Agent-native, headless production from a blank project through an editable arrangement, mix, master and WAV export. CLI and MCP share the same operations. |
| Agreed | PsychoScript is the agent language; Bun is the trusted host. The existing agent interprets project facts and local DSP measurements. No dependency on a second model, including a local one. |
| Design target | The house demo uses only downloadable first-party packs. House/EDM is the first test, not a restriction on genres. |
| To validate | Test UAPMD for both playback and export. FFmpeg runs the current proof; evaluate its build and licensing before any distribution. |

Keep beat-based and absolute time independent. A dialogue clip or film cue
anchored to a sample frame must stay there when tempo changes. Musical clips
follow the tempo map. Share the mixer, processing and analysis across workflows.

## Where the opportunity is

MCP is a way to connect an agent. The distinction is whether the agent can
own the entire session lifecycle, including recovery and evaluation, without
a human operating a desktop app.

- [Reaper Daemon](https://github.com/wretcher207/reaper-daemon) controls an
  existing REAPER instance and uses its undo stack.
- [Synkopa](https://github.com/miskibin/synkopa/blob/HEAD/docs/cli.md) already
  supports headless project edits, bounces and analysis. Its file mode lacks
  the running app's undo history.
- [Cochlea](https://github.com/richer-richard/cochlea) already implements
  score → offline render → probe → verify.
- [DSPark Studio](https://cristianmoresi.com/dspark-studio) explicitly offers
  a proprietary headless DAW for agents via MCP.

The hypothesis to test is whether producers value **reversible musical
experiments** combining confined scripting, persistent sessions, professional
instrument and effects hosting, and comparable renders from any revision.
Do not claim first-of-kind status.

## Working proofs

Implementation uses strict TypeScript on Bun. `bun run soundloop describe`
lists the currently connected operations; the signatures below are design
targets. See README for native integration and verification limits.

**Delivery status:** See [the reference](REFERENCE.md#capabilities-and-limits)
for current plugin, platform and runtime support. Custom DSP runs as
in-process WebAssembly. The FAUST front end, worker isolation for custom DSP
and a hosted package catalog remain proposals. Genre palettes and song
templates were intentionally removed.

**Acceptance still to verify:** rerun the six producer briefs with fresh
agents and conduct a producer listening review. Track render benchmarks
separately from correctness checks.

Run `bun run test:tear` for the local models without audio playback. The
separate `bun run render` demo uses PsychoScript for the score,
render decisions, measurement-driven gain correction and rollback checks.
Bun exposes bounded host calls. FFmpeg is the baseline renderer. This demo
uses fixed stems and session-local snapshots. The earlier Python synth is
historical only; it is not a runtime dependency or a planned backend.

## Proposed system architecture

```mermaid
flowchart TD
    Agent["Existing AI agent + production skills"] --> API["CLI or MCP"]
    subgraph Host["Bun host"]
        API --> Sessions["Session service"]
        Sessions --> VM["Confined PsychoScript"]
        VM -->|Bounded calls| Project["Project API · validate and commit edits"]
        VM -->|Search and install| Packs["Package manager · local inventory"]
        Packs -->|Pinned devices and assets| Store
        Sessions --> Transport["Play, seek, loop and live edits"]
        Project <--> Store["Score, revisions, snapshots and assets"]
        Project -->|Pinned revision and range| Jobs["Render scheduler"]
        Jobs <--> Cache["Reusable audio blocks"]
    end
    subgraph Worker["Isolated audio worker"]
        Engine["Sequencer · UAPMD candidate"] --> Sources["Instruments and sample playback"]
        Sources --> Mixer["Tracks, inserts, sends and returns"]
        Mixer --> Master["Master rack"]
        Mixer -->|Pre-master and stems| Audio["Audio outputs"]
        Master -->|Master WAV| Audio
    end
    Jobs -->|Render changed paths| Engine
    Transport -->|Scheduled events| Engine
    Master -->|Real-time output| Device["Audio device"]
    Device --> Listener
    Audio -->|Completed blocks| Cache
    Audio --> DSP["Model-free perception · CPU DSP"]
    Store -->|Score facts and reference audio| DSP
    DSP --> Reports["Measurements, comparisons and optional plots"]
    Reports -->|Inspect and revise| Agent
    Audio -->|Audition and choose a take| Listener["Producer"]
    Listener -->|Preference| Agent
```

The agent makes musical decisions. Bun owns project history and schedules
renders. The worker produces audio, and the perception layer returns evidence
the agent can read as text. See §7 for the mixer’s signal-routing diagram.

## Proposed runtime

1. CLI and MCP call the same session service. Give each project a warm worker,
   an immutable revision history and a queue of render jobs pinned to revisions.
2. [PsychoScript](https://github.com/anomalyco/psychoscript) sees only bounded
   project operations and asset IDs. Stage edits against an expected revision;
   validate ranges, routing cycles and resources before committing atomically.
   Stale or failed edits leave the project untouched.
3. Persist tempo maps, clips, notes, track IDs, instrument state, sends,
   automation and master settings. Hash assets and record engine and plugin
   versions, random seeds and sample rate. Snapshots reference these records.
4. Evaluate [UAPMD](https://github.com/atsushieno/uapmd) first. Its core is MIT;
   check licenses of enabled modules, dependencies and bundled assets separately.
   Test `uapmd-apply` for offline WAV export and the sequencer for interactive
   edits from Bun. Verify headless Linux operation, MIDI scheduling, automation,
   delay compensation, plugin recall, stem alignment, export precision and
   short preview latency. Keep FFmpeg as the baseline and independent meter.
   Engine selection remains open until these tests pass.
5. Isolate native plugins from the session service. Pin results to revisions
   but reuse unchanged audio across revisions (§6). Return a WAV preview, stems, a spectrogram and JSON
   with integrated LUFS, true peak, dynamics and timing. Compare loudness-matched
   previews for artistic decisions; keep delivery measurements separate.

**Real-time transport (v1).** Expose play, pause, stop, seek, loop and status
through the same host API. Report playhead, active revision, sample rate,
buffer size and underruns. Keep the native audio callback free of blocking
I/O, downloads and Bun/PsychoScript execution. Prepare graph changes off the
audio thread. Apply them at the next block or requested beat/bar boundary;
smooth parameter changes. A failed update leaves the current loop playing.
Use a separate graph instance for revision-pinned offline jobs so a bounce
never moves the playhead or changes live plugin state.

**Agent-managed packages (v1).** Install only the host, core engine, session
tools, mixer routing and basic meters by default. Expose `packages.search`,
`packages.list`, `packages.install` and `packages.ensure` via the host to
PsychoScript, CLI and MCP. An agent can fetch a missing instrument or effect
itself. Resolve registry IDs to compatible platform builds; verify manifest,
license metadata and artifact digest, stage and scan, then activate atomically.
Record exact versions and hashes in the project lock. Reuse cached packages
offline. An unavailable package returns missing IDs and versions without
changing the project. Keep the working version on a failed update.

**Session lifecycle.** Expose create, list, attach, inspect, checkpoint and
close through both transports. Creating returns a fresh session ID. Attaching
never resets a project. Scope script execution, jobs and artifacts to explicit
sessions. After idle eviction or a worker crash, reopen the last committed
revision and report interrupted jobs. Never promote partial renders. Test two
projects with identical track names, disconnect one client during a bounce,
then reconnect by ID and verify the other project's revisions are untouched.
Budget script time, host calls, render duration and concurrent workers. Publish
CLI help, machine-readable schemas and an OpenCode setup example with the skill.

## Design walkthrough: two versions of one drop

These are **proposed v1 interfaces**, not commands in the current demo. Use
the same project for all seven designs: 128 BPM, 4/4, 48 kHz, eight bars of
build and eight bars of drop. A and B share the kick, hats, chords and bass
patch. Only B delays the second bass note by a sixteenth. The agent must be
able to explain what changed and supply comparable audio for a listener.

### 1. Composition API

PsychoScript describes music. Bun resolves IDs, validates a complete change
set and commits it once. CLI and MCP pass the same operations to the host.
Example against an existing project with `bass` and `drop-bass` IDs:

```js
const a = await project.head()
const part = await project.pattern({ revision: a, id: "drop-bass" })
const notes = part.notes.map(n =>
  n.id === "answer" ? { ...n, at: n.at + 240 } : n
)
const b = await project.edit({
  base: a, requestId: "drop-b-delay-01",
  replace: [{ ...part, notes }]
})
const range = { fromBar: 9, untilBar: 17 }
const before = await audio.render({ revision: a, range, tap: "premaster" })
const after = await audio.render({ revision: b, range, tap: "premaster" })
return await audio.diff({ before, after, match: "integrated-loudness" })
```

- **Musical time:** bar numbers start at 1; all intervals exclude the end. Store
  integer ticks from zero at 960 ticks per quarter. A note's `at` is relative
  to its pattern. Start with constant tempo and meter; represent changes as
  ordered map entries at bar boundaries. Convert absolute positions to the
  nearest sample once, never accumulate rounded beat lengths.
- **Material:** a note has `id`, `at`, positive `duration`, MIDI `pitch`
  (0–127, C4 = 60) and `velocity` (1–127). A pattern owns notes and length;
  a clip places a pattern at a tick with repeat count and transpose. Replace
  a pattern to change every use; explicitly clone and relink for one occurrence.
  Reject dangling references, duplicate IDs and out-of-range pitches.
- **Writing tools:** `music.scale("F", "minor")`, `music.chord("Fm7")`,
  `music.swing` and `music.humanize` return editable notes. Swing delays
  alternate subdivisions; humanization takes a seed and bounds in ticks and
  velocity. Materialize results once; rendering never randomizes the score.
- **Sampling:** import through the host to get an asset ID. Anchor each audio
  clip by musical tick or absolute project frame. Audio clips specify
  source frame bounds, fades, gain and either playback rate
  or a target tick length for stretching. Support slicing, looping, tuning
  and bouncing a selection back to an immutable sample.
- **Sample library:** index local WAV/FLAC by content hash, source, user tags,
  duration, channels and optional BPM, key and instrument role. Separate supplied
  tags from estimates. Filter by those fields, audition one-shots or loops,
  and rank similar sounds by explicit features such as attack time, spectral
  centroid and decay. No embedding search. Support reverse, non-destructive
  chops, pitch adjustment and velocity-mapped playback. Enumerate missing
  media instead of silently substituting a different sample.

**Check:** at 128 BPM, bar 9 starts at frame 720,000. The 240-tick edit moves
the scheduled event by 5,625 frames. Verify every repetition and confirm the
build and the other tracks' source events are unchanged.

### 2. Sound design API

**Stock-first path.** Have the agent install the first-party instrument pack.
Start empty with no third-party plugins or user sample library.
Proposed minimum: a polyphonic synth (oscillators, unison/detune, filter,
ADSR, LFO and glide), a drum voice (pitch envelope, tone and seeded noise),
and a sampler with per-pad tuning, envelope and choke groups. Provide editable
starting patches for kick, hats, clap, sub, chords and lead. Let the agent
design a patch, render a one-shot, map it to a pad, save a preset and reuse it
in another project. Keep parameters discoverable just like external devices.

**Plugin path.** Start with an installed instrument and the host's inventory. Never guess a
plugin's parameter names. `plugins.list` reports format, version, ports and
headless capability. `plugins.describe({id, query:"cutoff"})` returns matching
native parameter IDs, labels, unit, range, default, current value, discrete
choices and automation support. Page large lists. For example, after discovery:

```js
const lane = {
  kind: "automation", id: "bass-open", device: "bass-synth",
  parameter: cutoff.id, unit: "normalized", curve: "linear",
  points: [{ tick: 30720, value: 0.25 }, { tick: 34560, value: 0.65 }]
}
```

- Bind automation to instance and parameter IDs, never display names. Accept
  physical units only where the adapter supplies a conversion. Step discrete
  controls. A lane overrides the patch from its first point and holds its last
  value. Expose LFO/envelope routing only when supported; otherwise generate
  an editable lane or return `UNSUPPORTED` with the missing capability.
- Store ordered instrument/insert chains, bus sends, tap positions and explicit
  sidechain ports. Test kick → bass compressor routing. Preview changes solo
  and in context, loudness-matched. Store preset state as a versioned blob;
  loading a preset leaves project automation intact.
- Scan installed CLAP candidates in a worker (VST3/LV2 are detected and
  reported `UNSUPPORTED` until a C++ toolchain / `lilv` is available). The
  host installs pinned, digest-verified packages from a registry.
  PsychoScript gets IDs, not native loading or shell access. Custom
  PsychoScript DSP (`dsl`) exists now; FAUST/worker-isolated WASM processors
  come later, using the same port, parameter, state and latency contract.

**Check:** after restart, recall the patch and sweep. An absent parameter,
unsupported format or crashed scan must identify the affected device without
silently replacing a sound or committing half an edit.

### 3. Portable project and revisions

Use a directory for editing and a packed copy for handoff. Soundloop's
versioned JSON is authoritative. UAPMD projects are generated by an adapter.

```text
song.soundloop/
  project.json                # format version, active head, named snapshots
  revisions/<sha256>.json     # parent and immutable score reference
  objects/<sha256>            # canonical score JSON, audio, patch/freeze blobs
```

- A score holds tempo/meter maps, sample rate, track order, entities keyed by
  stable IDs, routing, mix settings and an engine/plugin lock with versions
  and digests. Names are editable. Persist array order where audible. Hash
  canonical JSON (RFC 8785) and original binary bytes. Keep caches, worker
  handles and machine-specific paths outside the portable project.
- Validate edits against a base revision. Write objects and revision first,
  then atomically replace the manifest under a single writer lock. Record
  request ID, payload hash and result with the commit. Retry returns that
  result; changed payloads conflict. A stale base returns `STALE_REVISION`
  and current head. A no-op returns its base.
- Snapshot A before editing, name B after editing. Restore by creating a new
  revision referencing the selected score; retain both branches. Show musical
  diffs by ID, e.g. `drop-bass/answer: +240 ticks`. Do not replay scripts on open.
- Pack reachable revisions and permitted assets, hashes and plugin requirements.
  Verify on import. Report missing assets by hash and allow relinking. Offer
  frozen audio for unavailable or nondeterministic devices; mark it read-only
  until thawed. Never bundle plugin binaries implicitly. Migrate a copy and
  reject unsupported newer schemas without overwriting the source.

**MIDI handoff.** Export a type-1 Standard MIDI File at 960 PPQ with tempo
and time signatures, named tracks, expanded patterns, note timing, velocities
and supported controllers. Report unmapped automation. WAV stems preserve
the rendered sound; the Soundloop project preserves the complete edit graph.
Reimport the MIDI and compare tempo events and note positions to the score.

**Check:** copy to a second directory, clear caches, reopen A and B and compare
renders. Simulate interruption before manifest replacement, a duplicate edit,
a stale writer and a missing plugin. The last committed project must open.

### 4. Agent skills

Ship short, on-demand Markdown playbooks with the CLI. Each declares inputs,
tool calls, stopping conditions and outputs. Keep parameter schemas in the
runtime; use `describe` to discover capabilities. The existing agent reads
the relevant playbook. No secondary agent or model is required.

| Playbook | What the agent does | Evidence to return |
|---|---|---|
| Start and compose | Inspect project and inventory, set tempo and draft a motif | Editable notes and a two-bar preview |
| Genre and arrangement | Map a brief or reference to rhythm, instrumentation and phrase hypotheses | Section map, supporting cues, uncertainties |
| Sound design | Inspect parameters, snapshot patch, vary one control | Level-matched solo and in-context previews |
| Mix | Check routing, kick/bass timing, gain, mono and masking | Before/after measurements and changed IDs |
| Master and deliver | Render from pre-master, verify requested targets on the exported file | WAV, aligned stems, MIDI, project and verification report |

Default to one baseline and two candidate previews per decision. Stop sooner
when the requested check passes. On timeout resume the job by ID; on missing
capability report the gap. If two options meet the technical brief and differ
in taste, preserve both for audition rather than optimizing a proxy indefinitely.

**Check:** give a fresh text-only agent the house brief, CLI guide and local
assets. It should deliver A/B, describe the edit and restore either version
without consulting source code or an external model.

### 5. Model-free perception specification

`audio.inspect` accepts a render or asset ID, tap, range and feature list.
Read project facts separately from measurements and estimates. A scheduled
note, a detected attack and an inferred genre answer different questions.
Example abbreviated response for a **rendered bass stem**:

```json
{
  "source": "bass-B", "frames": [720000, 1440000], "sampleRate": 48000,
  "analyzer": "dsp-v1",
  "features": {
    "peak": {"kind":"measured","value":-4.1,"unit":"dBTP","method":"BS.1770"},
    "tempo": {"kind":"unknown","reason":"insufficient_onsets"}
  }
}
```

| Feature | Initial method and interpretation |
|---|---|
| Level | BS.1770 gated integrated LUFS and oversampled true peak in dBTP. Report RMS dBFS and sample crest factor in dB separately. |
| Tone | Hann-windowed 4096-frame FFT, 1024-frame hop at 48 kHz. Sum channel powers. Report centroid in Hz and fractions of 20 Hz–20 kHz energy split at 60, 250, 2000 and 6000 Hz. |
| Timing | Positive spectral flux, 1024-frame window, 128-frame hop, local median threshold. Return onset offsets in ms against the grid. Use autocorrelation for tempo candidates including half/double time. |
| Harmony and structure | Score pitch classes first. For recordings, compare chroma to key templates; use beat-synchronous chroma and spectral repetition for candidate boundaries. |
| Stereo and interaction | Channel correlation and mid/side energy ratio. Compare aligned kick and bass stem energy around attacks. Overlap alone does not prove masking. |

Estimates include method, evidence count and a relative candidate score, never
an uncalibrated probability. Return `unknown` for silence, invalid denominators,
short windows or ambiguous evidence. Avoid attributing individual instruments
to a mixed reference without stems. A text agent can propose house from a
regular kick, offbeat hats and tempo, and explain alternative interpretations.

`audio.fingerprint` aggregates by section. `audio.diff` aligns selected passages
by beat or explicit markers, preserves raw levels and reports matched tonal
deltas separately. `audio.verify` returns pass/fail/unknown for each requested
limit. Default to a compact summary (4 KiB target); offer paged beat details,
spectrograms, piano rolls and energy plots. Cache by PCM digest, sample format,
range, settings and analyzer version; add grid identity for beat-derived results.

**Listening at different scales.** For a one-shot, summarize attack, decay,
pitch when stable, flatness and spectral rolloff. For an instrument or group,
report note/onset timing, syncopation and interactions. For a section or whole
track, show repetition, energy changes and contrasts between buildup and drop.
Include device telemetry such as gain reduction when exposed. Report which
tap was measured; do not infer internal plugin settings from the master.
For a supplied reference, compare equivalent sections and show per-feature
differences rather than treating the reference as a mandatory target.

`audio.contactSheet` optionally renders aligned spectrogram, waveform, piano
roll, stereo scope and section-energy panels on a common timeline. Skip views
without data. Offer the same underlying observations as JSON for text agents.

**Check:** use silence, impulses, a known sine, a polarity-inverted stereo pair,
a gain-only edit and a metadata-free reference. Compare loudness to independent
test fixtures. A timing estimate carries window uncertainty; exact event timing
comes from the score. Never treat an unknown as a pass.

### 6. Incremental rendering

First implement a full, deterministic reference bounce. Then cache whole
tracks and buses. Enable partial-range reuse only after equivalence tests pass.

1. Compile a dependency graph including inserts, sends, sidechains, returns
   and master. Reject unsupported feedback cycles. Pin jobs to immutable
   revisions. `audio.render` waits on a job; long jobs expose status, cancel
   and resume-by-ID through CLI/MCP.
2. Key each cached block by node configuration, input audio/event hashes,
   relevant tempo and automation, initial processor state, engine/plugin
   digests, seed, frame range, sample rate, channels, block size and quality.
   Keep revision IDs on results, outside reusable block keys.
3. For B, invalidate changed bass occurrences and dependent mix paths.
   Reuse drums and chords unless affected by routing. Editing the kick also
   invalidates the sidechained bass. Renaming a track invalidates no audio.
4. Start before the requested range for active notes, lookahead and delay
   compensation. Restore a proven processor checkpoint or replay from start.
   Extend affected output through release and effect tails. Unknown state,
   unbounded tails or global normalization require a full affected-path render.
   Never reuse approximate preview audio in a final export.
5. Publish completed artifacts atomically. Deduplicate identical in-flight work;
   cancellation releases only that caller's interest. Evict least-recently-used
   derived audio under a byte budget, never project assets or frozen tracks.

**Check:** compare cached and cold PCM for the two drops, a tempo change, a
sidechain edit, a sustained note and reverb across a range boundary. Require
bit identity for deterministic fixtures. Log reused nodes, recomputed frames,
wall time and peak memory. Disable reuse for any failing processor class.

### 7. Mixer and built-in effects

Publish a downloadable stock effects pack with stable Soundloop IDs. Once
installed, it must mix down offline. Test the engine's native processors
against the contracts below; fill gaps with permissively licensed DSP behind
the same interface. These are Soundloop requirements, not assumed UAPMD features.

**Signal path.** Each track has an input or instrument, trim, ordered inserts,
fader, pan/balance, meter and output bus. Buses and stereo FX returns use the
same strip. Sum in floating point without automatic normalization. A mono
source uses equal-power pan; stereo uses balance by default. Declare channel
layout, latency, tail and sidechain ports per processor.

```text
Kick ──────────────────────→ Drums ───────────┐
  └─ post-insert key ──→ Bass compressor      │
Bass → Saturation → EQ → Compressor → Music ──┼→ Pre-master → Master → Export
Lead → EQ → Fader ──────────────────→ Music   │
              ├─ send → Delay return ─────────┤
              └─ send → Reverb return ────────┘
```

- Pre-fader sends tap after inserts; post-fader sends follow level and pan.
  Mute silences both. A sidechain feeds a detector, never a second audible
  copy. Solo preserves necessary keys, buses and returns for audition.
- Inserts process in order. Set time effects on shared returns to 100% wet;
  adjust each instrument's contribution with send gain. For parallel processing,
  align dry and wet paths by reported processing latency, preserving intentional
  echoes and pre-delay. Maintain latency during bypass and smooth transitions.
- Meter input, post-insert, post-fader and master separately. Export pre-master
  before the master rack. For reconstructable stems include returns separately,
  render in full routing context and sum at the pre-master tap. Nonlinear master
  processing is not independently applied to each stem.

**Stock rack v1.** Controls use explicit units. `devices.describe` exposes
defaults, valid ranges, automation support and per-instance metering.

| Device | Agent controls | What to inspect |
|---|---|---|
| Gain / stereo utility | Trim dB, polarity per channel, width, mono | Peak, correlation, mono fold-down |
| Parametric EQ / filters | HP/LP, bell and shelf bands, Hz, Q, gain dB, slope | Before/after band energy |
| Compressor | Threshold dBFS, ratio, knee dB, attack/release ms, makeup dB, external key, detector HPF, mix | Gain reduction over time, transient loss and release |
| Delay | Free ms **or** synced note division, dotted/triplet feel, feedback, ping-pong, HP/LP, wet mix | Echo spacing, decay and stereo placement |
| Reverb | Algorithmic room/plate, pre-delay ms, decay seconds, damping, low cut, width, wet mix | Tail length, low-frequency buildup and mono compatibility |
| Distortion / saturation | Soft or hard clip, drive dB, tone, oversampling, output trim dB, mix | Added harmonics, aliasing and level-matched comparison |
| True-peak limiter | Input gain, ceiling dBTP, lookahead and release ms | Reduction and independently measured exported true peak |

Next rack: gate/expander, chorus, flanger, phaser, bitcrusher, de-esser,
multiband compression and convolution reverb with a hashed impulse response.
Use the same state and automation format for stock and third-party processors.

**Example: duck the bass and give the lead space.** Proposed edit against
existing `bass`, `lead`, `kick` and `premaster` IDs. Replace the bass insert
order deliberately; inspect the previous chain before doing so.

```js
await project.edit({
  base: await project.head(), requestId: "drop-mix-01",
  replace: [
    { kind: "device", id: "grit", type: "stock.saturation",
      params: { mode: "soft", driveDb: 5, outputDb: -3, mix: 0.35 } },
    { kind: "device", id: "duck", type: "stock.compressor",
      key: { track: "kick", tap: "postInsert" },
      params: { thresholdDbfs: -18, ratio: 4, attackMs: 2, releaseMs: 120 } },
    { kind: "chain", id: "bass-inserts", owner: "bass", order: ["grit", "duck"] },
    { kind: "device", id: "echo", type: "stock.delay",
      params: { time: { division: "1/8." }, feedback: 0.28, mix: 1 } },
    { kind: "return", id: "echo-bus", output: "premaster" },
    { kind: "chain", id: "echo-inserts", owner: "echo-bus", order: ["echo"] },
    { kind: "send", id: "lead-echo", from: "lead", to: "echo-bus",
      tap: "postFader", gainDb: -15 }
  ]
})
```

**Automation and recall.** Automate send level on the last word or lead note
for a delay throw. Returning the send to silence must let existing repeats
decay. Save processor version, parameters, order, routing and automation with
the score. Bound feedback below unity for stock delay, reject external routing
cycles and reset invalid DSP output. Flag truncated tails at the export cap.
Use faster preview quality only when explicitly requested.

**Acceptance checks:**

- At 128 BPM a dotted eighth is 351.5625 ms (16,875 frames at 48 kHz).
  Verify the first wet echo with an impulse. Check reverb pre-delay and decay
  through a section boundary and compare cached and cold tails.
- A steady −6 dBFS detector level, −18 dBFS threshold, 4:1 ratio and hard knee
  should settle at 9 dB reduction with makeup off. Confirm that the external
  kick triggers reduction without leaking into the isolated bass output.
- Compare distortion on a sine sweep with oversampling on/off, compensating
  gain and latency. Check bypass nulls against aligned dry audio. Verify
  exported true peak after conversion, not just the limiter setting.
- Send two tracks to one reverb. Change only one send; the other dry track
  remains reusable. Sum aligned post-fader bus stems plus FX returns against
  the pre-master within floating-point tolerance. Restore and repeat.

## Build order

Define the smallest portable score (§3) and composition fixture (§1) alongside
the engine spike (§2). Prove the mixer, sidechain and shared returns (§7)
before adding measurements (§5) to full bounces, then teach the
workflow (§4). Optimize repeated renders (§6) against those reference outputs.
The first end-to-end test is the delayed bass note; the envelope experiment
below is a separate check of plugin automation and recall.

## Milestones and acceptance checks

1. **Engine spike.** Render the same 16-bar kick, bass, hats and chord project
   twice on Linux. Include a MIDI instrument, kick-triggered bass ducking and
   one filter sweep. Save, restart, reopen and report timing, render cost and
   any waveform differences. Require exact audio for deterministic fixtures;
   freeze nondeterministic plugins to stems when exact recall matters. Record
   cold start, warm two-bar preview latency, peak RAM and full render time
   relative to song duration. Report stock-device and external-plugin results
   separately; one passing does not establish the other. On a Linux audio
   device, loop the drop while changing notes and sweeping the cutoff. Bounce
   the previous revision concurrently. Verify playback continuity, record
   latency and underruns, and compare the bounce to an isolated render.
2. **One session API.** Implement open, inspect, edit, snapshot, restore,
   render and compare. Fork two drops from the same groove. Reject a bad edit
   and survive a failed render without losing either version. Run the whole
   sequence from a CLI with no GUI before exposing it through MCP. Repeat
   from a minimal install: have the agent download the instrument and effects
   packs, disconnect the network, compose, synthesize, resample, mix, export, reopen
   and change one note. A fixed-stem demo does not satisfy this test.
3. **Text-only listening loop.** With network and model services disabled,
   change the bass envelope in one version. Compare kick
   transients, low-end overlap and mono compatibility over the same bars.
   Provide a level-matched A/B to a listener. Record preference and rationale;
   a meter alone cannot decide which groove feels better. Test a known timing
   shift, a gain-only change, silence and a reference without metadata. Require
   correct deltas or explicit unknowns and verify repeat requests hit the cache.
4. **DJ-ready trial.** Expand the chosen arrangement with phrase-aligned intro,
   breakdown, drop and outro. Deliver editable project, MIDI, aligned stems, pre-master
   and master. Verify tempo grid, tail handling, audible transitions and
   user-selected loudness and true-peak limits on the exported files. Test
   24-bit PCM stereo WAV delivery and 32-bit float pre-master/stems. Include
   tempo, sample rate, bar boundaries, revision and verification report. The
   proof's −16 LUFS setting is a fixture, not a universal mastering target.

**First engineering decision:** select the engine from live and offline trial
results. The v1 download registry can be a static package index; a marketplace
and GUI are outside the first milestone.
