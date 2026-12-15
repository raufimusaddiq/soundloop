# Soundloop improvement plan (audit + 6 agent field tests, 2026-12-15)

Evidence base: one code audit, one trap-beat render (two takes) and five black-box producer runs
(house, lo-fi, ambient, DnB, synthwave), all by `deepseek-v4.1-flash` agents without source
access, plus host-side reproduction of the key claims. "✔ repro" = reproduced on the host;
"✔ code" = confirmed by reading; "agent" = reported, not independently reproduced.

What already works and must not regress: atomic revisions, snapshots, restore and `diff`
(bit-identical restore re-render, ambient + synthwave); pack/unpack round trip to identical
digest; sidechain routing; sends/returns; sample-accurate sampler round trip (lo-fi, corr
0.999995); MIDI export (1064 notes, correct counts); MCP stdio (initialize, tools/list,
tools/call); fast bounces (~10 s for 60 s audio); precise device range errors.

---

## Candy Reaper: producer and listening-tool feedback

- The producer had to substitute stock devices to run standalone preflight.
  DSP sources are now embedded at build time. The isolated binary loaded
  all 22 patches and assessed a custom instrument without a patch directory.
- Large requests can use stdin or `@file`. A 192,209-byte edit with forward
  references and a bus committed once. A subsequent bus cycle left the head
  unchanged. `read` accepts `snapshot` for non-mutating comparisons.
- The producer and Opus both flagged quiet gaps and false section boundaries.
  At bar 17, the attack rose 60.15 dB from the preceding 55 ms. Removing the
  trailing 700 ms gap from the three-bar reference yielded only +0.30 dB of
  sustained lift. The revised transition check uses note cues, and the shared
  `sectionBars` input gives preflight and fingerprint the same section map.
- `phase` measures low-frequency summation; `transients` can skip the first
  bar and gaps; `translation` measures full songs. Read-only local WAV checks
  don't touch sessions. `audition --stdout` was decoded as a 180,000-frame
  mono phone excerpt. Local hardware playback still needs an installed player.
- The tail limit measures trailing quiet time, not leftover sound. Candy
  Reaper's last 20 ms are silent. Both channels now contribute to the last
  audible sample; use `maxEndPeakDbfs` for an ending-level requirement.

## Final gate review outcome

**Claude Opus Gate 6: engineering PASS at `9ffe138`.** Both Gate 5 conditions
were independently verified. No engineering blockers remain for that commit.
The six fresh producer briefs and a listening review are still pending.

- Typecheck, five Tear properties, 45 models × 100 trials, plugin fault
  isolation and the native sanitizer protocol passed. No plugin workers remained.
- The original dense CLAP probe rendered up to 60 lanes. Adding 40 lanes to
  1,140 overlapping notes produced identical output. Freezing either the
  ducked bass or its key and thawing preserved 90,011 frames with zero PCM
  difference. The multi-pass guard continued to reject unresolved determinism
  until both live plugin tracks were frozen.
- Follow-ups: optimize dense automation without losing timing; improve mastering
  convergence (consider iterating a stock limiter on one captured input);
  flag tempo changes while frozen; preserve reverb residue when extending an
  arrangement; and revisit very short DSP windows. Partial advancement if a
  later native sub-request fails is suspected, not reproduced.

**Gate 6 preparation:** Opus gate 5 measured the default length drifting
90,011 → 90,503 frames across a freeze. `freeze` now records the last
contributing note (`endTick`) and the planned tail through the capture tap
(`bakedTailMs`). Timing comes from the graph, not a silence threshold.
`freeze-default-duration` and `freeze-late-send-duration` exercise both
freeze orders with a keyed CLAP chain. Older frozen records without these
fields retain the previous behavior until thawed and frozen again.

The dense CLAP fixture now measures gain and note timing across request
boundaries. Non-finite offsets are rejected before any samples are sent.
Mastering tests cover the unknown-determinism guard, both outcomes of the
single-pass fallback, and multi-pass rendering after freezing a keyed track.

**Claude Opus gate 5 (`40b1ed1`): PASS WITH CONDITIONS.** Opus verified the
Gate 4 corrections. The following changes were made *after* that review:

- `clap-dense-automation` reproduced `BAD_REQUEST: invalid JSON` at seven
  simultaneous ramps. The pinned replay now processes two requests with
  identical PCM and checks `PLUGIN_EVENT_LIMIT` on a single-frame overflow.
  Opus's original one-second probe also rendered 6, 7, 8, 16 and 32 lanes.
- A keyed compressor inside a frozen chain no longer contributes a live
  sidechain edge. The original ducked bass probe measured zero difference on
  the overlapping range after freeze and thaw. Default lengths still differed
  (90,011 vs 90,503 frames); use an explicit common `untilFrame`.
- The agent guide documents multi-pass eligibility, single-pass mastering,
  and delivery trim. A CLAP automation check compares the gain ramp against
  the plugin input timeline to within 1e-6, including its 64-frame latency.
  Tiny windows remain subject to the DSP work limit.

**Claude Opus gate 4 (`1a4e3f7`): FAIL.** Follow-up evidence on `improvements`:

| Finding | Check |
|---|---|
| Automated chords exceeded the DSP budget | The `shimmer_pad` cutoff sweep now renders two and three notes. `automation-chord-eq-lane` also checks automation on a downstream insert. Excess work on a real short block still returns `DSP_WORK_LIMIT`. |
| Stem gain changed on export | Delivery trim is master-only. Opus's +6 dB probe measured +4.97 dBTP on both stem and unprocessed master. Use float stems for signals above full scale. |
| Per-sample IPC | CLAP receives parameter offsets in the audio block. The two-second linear automation probe took 0.37 s here vs 5.05 s in the review. Timings are observations, not test thresholds. |
| Delay resets | The same sweep now has echo energy 99.73 vs 99.60 static. Delay capacity uses the score tempo and automation maxima. |
| Freeze and mastering | Freeze and library imports publish under the project writer lock. Rejected edits do not publish new media. No retrospective garbage collection. Multi-pass mastering requires declared plugin determinism or frozen audio. |
| Coverage | `writer-lock-and-tempo` checks lock recovery and advertised tempo boundaries. `sidechain-alignment` caught a one-frame detector timing error; the pinned replay now has zero PCM difference. |

**Astra gate 3 (`52eddf2`): FAIL.** The second review also held the merge.
The 391-case Bun suite was retired after this review target. New checks start
from the production contracts. Run `bun run test:tear` for model trials.

| Review item | Evidence required or verified |
|---|---|
| Render memory — `a872166` | `planner-delay-aggregate-budget` rejected 545,310,256 bytes before rendering (512 MiB limit). The planner includes automated delay maxima, resident samples, WASM pages and streaming meters. Multi-pass analysis requires declared determinism; a single tap does not. These estimates do not cap total process RSS. |
| DSP work — fixed `7ec290c` | `dsp-work-gate` rejected 16 starts in 16 frames before WASM ran (90,065 estimated ops/sample; limit 50,000). Replay `tpbt1_VFBCVAEBsxiADk5zZUMBAAAEAAAAAL_65rw` and 100 trials passed. This is an operation budget, not a wall-clock deadline. |
| Export ceiling — fixed | `master-limiter-retained-window-ceiling` cut a 12.8 kHz tone at frame 755. Replay `tpbt1_VFBCVAEBsxiADk5zZUMBAAEEAAAAAFDKjaU`: −0.728 before, −1.001 dBTP after, matching streaming metrics. 100 trials passed. |
| Plugin identity — `7079bbc` | `preset-gates` passed all five replay cases: compatible pins preserved, invalid parameters and false frozen exemptions rejected, stale graph and preset save rejected. Offline metadata cannot certify installed binaries. |
| MCP — fixed `6cc0dc5` | `plugins-mcp-projection` replay `tpbt1_VFBCVAEBsxiADk5zZUMBAAABAAAAAGeuN6A` returned `LOAD_FAILED` in both response forms instead of a raw loader path. Engine reports capability booleans. 100 trials passed. |
| Freeze and thaw — `6209cc4` | `freeze-thaw-roundtrip` and `freeze-thaw-latency-72` passed 100 trials each at 120 and 72 frames of latency, comparing PCM within 1e-6 and checking canonical order. Failed edits leave immutable audio for later cleanup rather than unlinking potentially shared bytes. No concurrent rollback race was reproduced. |

Follow-up verification: 19 Tear checks × 100 trials passed, including fixed
one-step regressions and generated action sequences. `bun run typecheck` and
`make -C studio/plugins sanitize` passed. The CLAP checks require Linux and GCC.
The new suite is targeted; it does not establish coverage parity with the
retired suite or supersede the independent gate decision.

**Separate Tear finding, fixed in `81e5808`:** `subdivision-audio-equal`
failed on two simultaneous drum hits processed as 32 frames vs 32 one-frame
blocks (maximum difference 0.144794). Independent per-hit noise streams passed
the pinned replay and 1,000 trials. Replay from the repository root:

```sh
bunx tear test studio/devices.tear.ts --test stock-device-block-subdivision --replay tpbt1_VFBCVAEBsxiADk5zZUMDAAAJAAAAAAAACQAAAAAAAgkAAAAA1VJGiQ --twice
```

**First gate review: GATE FAIL.** Findings F1–F22 and the fixing workstreams:

| Workstream | Findings fixed |
|---|---|
| F1 dsp | F2, F3, F6 |
| F2 plugins | F9, F12, F16, F17, F18, F11-presets, F22-presets |
| F3 host | F1, F4, F10, F19, F22-freeze, F7/F8-master |
| F4 render | F5, F13, F14, F15, F11-pack, F8-telemetry |
| F5 devices | F7, F8-limiter, F20 |
| F6 critique/docs | F21, docs scope alignment |

Review findings are F1 (plugin scan paths/leaks), F2 (WASM budget/cycles), F3 (memory
arithmetic), F4 (freeze/plugin-free recall), F5 (plugin worker cleanup), F6 (branch-unsafe
DSP caching), F7 (limiter true peak), F8 (limiter telemetry sign), F9 (CLAP short-note
offs), F10 (freeze double automation), F11 (portable plugin state in pack/presets),
F12 (state transport/precedence), F13 (binary identity pinning/cache keys), F14 (render
memory budget), F15 (stale-lock race), F16 (multichannel plugin layouts), F17 (C JSON
parser cleanup/init tracking), F18 (plugin worker exit handling), F19 (schema vs
validation disagreement), F20 (sampler loop attack), F21 (critique signature-sound gate),
F22 (preset/freeze temp cleanup and asset refs). Gate conditions also require the
six-brief rerun with fresh agents plus producer listening review, docs aligned with
delivered scope, and wall-clock benchmarks kept separate from correctness tests.

## Status

**Done (delivered in this repo):**
- Score/revision core: create/read/edit/script/snapshot/restore/diff, strict schema and
  unknown-field rejection, device catalog, `music` helpers, pack/unpack, MIDI, strict
  `verify`, cached analysis, structured MCP responses.
- Stock DSP devices (synth, drum, sampler, gain/EQ/compressor/delay/reverb/saturation/
  limiter/gate/filter/chorus/tape/bitcrusher/flanger/phaser), buses/sends/returns,
  strip and device automation curves, `mix`/`timbre`/`palette`/`critique`/`master`.
- `dsl` PsychoScript DSP compilation to in-process WASM, `patches`/`patch` reference
  library, `generate` assets, `freeze`/`thaw`, `preset.save`/`preset.list`/`preset.apply`.
- CLAP-only plugin hosting surface (`plugins.scan`/`plugins.list`/`plugins.describe`/
  `plugins.state`, out-of-process CLAP worker, blocklist, state capture); VST3/LV2
  detection reports `UNSUPPORTED`.
- Skills/reference docs aligned to delivered scope; taste guide is principles-only
  (genre palettes and template songs removed at the producer's request).
- F6 workstream: F21 signature-sound check now requires an audible chain and authored
  changes vs defaults; other critique checks ignore muted/unrouted tracks; docs scope
  alignment.

**Partially done / pending other workstreams or integration:**
- Review open items F1–F22: mapped to the six workstreams above; F6 is delivered, the
  rest must be merged and re-verified together before the gate can pass.
- Custom DSP (`dsl`) is in-process WASM, not worker-isolated; FAUST front-end and
  per-block deadline enforcement remain open (F2/F3 workstream).
- Plugin hosting is CLAP-only; VST3/LV2 are detection + `UNSUPPORTED` adapters until a
  C++ toolchain (g++/cmake + VST3 SDK) / `lilv` is available.
- Freeze/thaw, presets, plugin state pack/import, limiter true-peak/telemetry and
  render memory budget exist but have open review fixes (F4, F7, F8, F10, F11, F14, F22).
- Monitoring is an opt-in Linux `aplay` preview; native low-latency callback and live
  transport are not delivered. Package registry is a host-managed local catalog
  (`SOUNDLOOP_REGISTRY`), with no hosted catalog bundled.
- **Pending acceptance:** rerun the six briefs with fresh agents and run the producer
  listening review (the first round's sound-sameness/taste feedback motivated Phase 2e).
  Wall-clock benchmarks must stay separate from correctness tests.

**Deferred:**
- VST3/LV2 hosting (requires C++ toolchain / lilv), FAUST compiler, worker-sandboxed
  WASM with wall-clock limits, hosted plugin package catalog, convolution reverb,
  transient shaper, multiband compressor, de-esser, UAPMD native sequencing/engine
  integration, Windows/macOS builds, live transport/native playback.
- Per-genre sound palettes, template songs and example scores: removed at the
  producer's request (agents copied them and converged); not planned to return. The
  `patches` library remains technique references only.

---

## Phase 0 — Correctness and trust (do first; small, high impact)

| # | Fix | Evidence |
|---|---|---|
| 0.1 | **Stale lock.** `project.ts:346-365`: write token atomically (temp + link/rename), treat empty or unparseable `.lock` older than N s as stale, report real errno instead of `LOCKED`, add `unlock` op with diagnostics. | ✔ repro: 1 h old empty `.lock` blocks forever; DnB + house hit it after EDQUOT |
| 0.2 | **Failed exports** leave 0-byte `.tmp` files: clean up on error, return a structured `DISK_FULL`. | agent (DnB, house) |
| 0.3 | **Compressor soft knee** boosts instead of reducing (`devices.ts:147-149`). Fix sign. | ✔ repro: −20 dBFS in → −19.5 out, GR −0.5 |
| 0.4 | **Limiter overshoot** with lookahead < ~4 ms (`devices.ts:375,388`): compute gain over the full lookahead window, force convergence within `look`; true-peak (4× oversampled) detector. | ✔ repro: ceiling −1 → −0.21 (0 ms), −0.89 (1 ms) |
| 0.5 | **Drum body decay** tied to `noiseDecayMs` (`devices.ts:496,513`). Separate `bodyDecayMs`. | ✔ repro: noise=0, body at 200 ms −∞ vs −10.6 dB |
| 0.6 | **Stereo width** formula (`devices.ts:170`) missing `/2`. | ✔ code |
| 0.7 | **True-peak meter** misses inter-sample peaks (`perception.ts:151`): implement BS.1770 48-tap 4-phase polyphase; then let `verify` pass/fail TP with a stated margin. | ✔ repro: full-scale 12 kHz sine reads −3.01 dBTP; all 6 runs got `truePeakDbtp: unknown` forever |
| 0.8 | **Chroma/key** wrong: 4096-pt FFT bins mapped by rounding put most bass energy on the wrong pitch class. Use a constant-Q or bin-weighted mapping above ~80 Hz, return `unknown` below confidence. | ✔ repro: C–E–G triad → "C minor" (peak on G); Fm7 → "C major" |
| 0.9 | **FLAC STREAMINFO** offsets 6 bytes early and last-block flag rejected (`samples.ts:94-105`); fix fixture too. README claims FLAC works. | ✔ code |
| 0.10 | **Overlapping notes/clips** accepted at commit, rejected only by `midi`. Run the same check in `validate`. | ✔ repro: `create` OK, `midi` → `Overlapping pitch 60 on Lead at tick 1920` |
| 0.11 | **Reverb**: wet return is ~+9.5 dB hotter than dry input and fully decorrelated; allpass stages 2–5 samples; `width` baked at construction. Normalize wet gain, real diffusion (5–15 ms allpasses), automatable width, damping hi/lo. | ✔ repro: +9.5 dB (width 1), +9.3 dB (0.5); ambient corr −0.74 |
| 0.12 | **Latency compensation** shifts a track's own clips when it also receives a send through a latent device (`mixer.ts:320-347`, `bounce.ts:431`). | audit probe, not re-run |
| 0.13 | `compare` with positive `alignMs` truncates/overruns (`perception.ts:469-485`); rename matched deltas (`delta.lufs` is 0 by construction, confused 3 agents). | audit + 3 agents |
| 0.14 | Small: registry prototype keys (`packages.ts:135`), WAV fmt fields unvalidated, MCP line-size cap, `restore`-to-head doc mismatch, saw/square aliasing (PolyBLEP), automation stepped per 256-frame block (per-sample interpolation). | audit |

## Phase 1 — Agent ergonomics (every run lost time here)

1. **`schema` op**: JSON Schema for the whole score (patterns, notes, clips, tracks, devices,
   chains incl. `owner:"master"`, sends, returns, automation curves/units) and for `script`'s
   return value (`{replace:[{kind,...}], remove, bpm}`). Reject unknown fields instead of silently
   dropping them (`master:{…}`, `buses`, `track.sends`, `masterRack` all silently ignored).
2. **Device catalog**: `device {}` lists every type with summary; unknown type is an error, not
   `null` with exit 0 (all 5 agents guessed names: `stock.gate/filter/chorus/saturate/fm`).
3. **`music` helper docs** in `describe` (`chord`, `scale`, `bar`, `swing`, `humanize`) with
   signatures; add `chord` voicing/inversion/duration options and `add9/11/13/sus` qualities.
4. **Strict `verify`**: reject unknown limit keys, document `minLufs/maxLufs/maxTruePeakDbtp/
   minDurationMs`, implement `maxDurationMs` and `tail`, report every checked limit including
   passes, distinct check names (`lufsMin`/`lufsMax`), tolerance option.
5. **Error messages name the cause**: "note `a` in pattern `p` ends at 3880, past pattern length
   3840" instead of `duration must be an integer in 1..96`; `repeats` errors with the clip ID.
6. **Fix skill/reference drift**: references use `audio.inspect`, `project.edit`,
   `devices.describe`, `plugins.list` — none exist. Generate op names from the runtime.
7. **Measurement speed**: cache `inspect` per WAV digest; `compare` 62 s files took > 120 s.
   Label `bandFractions` with Hz edges.
8. **Analysis that serves arrangement**: bar-grid `fingerprint` (sections every N bars from
   score tempo), per-section LUFS, tempo with half/double resolution using score BPM as prior,
   time-resolved envelope diff in `compare` (needed to judge sidechain pumping).
9. **Device telemetry in reports**: compressor/limiter gain reduction, clip flags per tap,
   returned by `bounce` (meters already exist in `device` descriptors but are unreadable).
10. MCP: return `structuredContent` alongside text. CLI: `new` with stdin should error, not
    create an empty session. `bounce` honors a requested max duration (ambient: default tail made
    68 s score render 84 s).

## Phase 2 — Agent-built sound engines (creativity, not presets or samples)

Goal: an agent designs an instrument from nothing, keeps it in the project, and reuses it.
Measured constraint: PsychoScript runs a sine voice at 197 ms per audio second vs 6 ms
native (~30×), so per-sample DSP cannot run in the interpreter for full renders.

**2a. Patch graph device (`patch`) — main path.** A declarative, validated graph the host
compiles to native block DSP:

```js
{ id: "reese", type: "patch", graph: {
  nodes: [
    { id: "o1", type: "osc", wave: "saw", detuneCents: -12 },
    { id: "o2", type: "osc", wave: "saw", detuneCents: +12 },
    { id: "sub", type: "osc", wave: "sine", octave: -1 },
    { id: "mix", type: "mix", inputs: ["o1", "o2", "sub"], gains: [0.5, 0.5, 0.7] },
    { id: "f", type: "filter", mode: "lp24", input: "mix", cutoffHz: 300, res: 0.4 },
    { id: "fenv", type: "env", a: 0.002, d: 0.25, s: 0.2, r: 0.2 },
    { id: "lfo", type: "lfo", shape: "sine", rate: "1/8", phase: 0 },
    { id: "ws", type: "shaper", curve: "fold", input: "f", drive: 0.4 },
    { id: "amp", type: "vca", input: "ws", env: "aenv" } ],
  mod: [ { from: "fenv", to: "f.cutoffHz", amount: 2400 }, { from: "lfo", to: "o1.detuneCents", amount: 6 } ],
  out: "amp", voices: 8, unison: { voices: 3, spread: 0.3 } } }
```

- Node vocabulary (v1): osc (sine/saw/square/tri/pulse+PWM, band-limited), wavetable (asset),
  noise (white/pink, seeded), FM/PM operator, sync, filter (SVF lp/hp/bp/notch, ladder), env,
  LFO (tempo-sync), shaper (tanh/fold/clip/bitcrush), delay line (comb/Karplus), sample-and-hold,
  mix, VCA, pan. Covers Reese, FM bells, plucks, pads, metallic hats, claps, risers.
- Every node parameter is a stable automatable ID (`f.cutoffHz`), discoverable via
  `device {type:"patch", id}` with ranges, like external plugins.
- Polyphony, voice stealing and portamento modes (legato/always) at patch level.
- Budget: per-graph node limit and a CPU estimate in `plan`; deterministic (seeded noise).
- Presets: `preset save/load` stores a patch as a content-addressed object reusable across
  projects; the agent's own library grows instead of a fixed factory bank.

**2b. Generated source material in PsychoScript.** `generate` op runs confined code that returns
short buffers (≤ 10 s by default): wavetables, one-shots, impulse responses, noise beds,
modulation curves. Saved as ordinary assets with provenance (`source: "generated", script hash`),
then played by sampler/wavetable/convolution. Fits the measured interpreter speed.

**2c. Custom DSP code as sandboxed WASM.** For processors the graph cannot express, agents
write FAUST (or a small Soundloop DSL) compiled to WASM by the host; runs in a worker with fixed
memory, no imports except math, per-block time limit, same port/parameter/latency/state contract
as stock devices and plugins. FAUST license (GPL compiler, permissive generated code with
exception) to be checked before shipping.

**2d. Stock device gaps found by producers**: gate (with sidechain, for gated reverb), chorus/
flanger/phaser, convolution reverb (IR asset), transient shaper, multiband compressor, de-esser,
tape (wow/flutter/saturation/hiss), bitcrusher, utility ducker with depth. Drum voice upgrade:
pitchHz up to 12 kHz, body vs noise decay, tone/BP filter on noise, clap (multi-burst) mode,
metallic (6-square) hat mode, velocity→pitch/decay, choke groups. Sampler: root key, start/end,
loop, reverse, gain, velocity curve; fix the ≈ −18 dB playback level (lo-fi, agent).

**Creativity acceptance**: an agent starts from an empty graph, builds three timbres (bass,
lead, percussion) without samples or presets, and the project manifest proves provenance (no
imported assets, patch objects authored in this session). Rerender is bit-identical. A second
agent reloads the saved presets into a new project and gets the same sound.

**2e. Producer feedback: "they all sound the same" and "no taste".** Listening to the six renders,
every genre used the same one-oscillator `stock.synth` and four-knob `stock.drum`, so timbres
converge regardless of brief; decisions were driven by meters, not musical judgement.
Improvements:

- **Timbre range by construction**: 2a/2d above. *Revised after review with the producer:* no
  per-genre palettes or template songs (agents copied them and the drums converged); agents
  design every sound from the brief using stock building blocks, the DSP patch library as
  technique references, and their own DSP code.
- **Sameness detector**: `timbre` analysis returns a per-track timbre fingerprint (MFCC-like
  spectral envelope, attack time, brightness, harmonicity, modulation depth). `palette` op compares
  every track in the project and against the agent's previous projects and flags pairs that are
  too similar (e.g. "keys and pad: distance 0.08 — near-identical"). Benchmark gate: the six briefs
  must produce measurably distinct instrument fingerprints across genres.
- **Taste as explicit, checkable craft** (skill references + `critique` op that produces a
  checklist from the score, not opinions): genre-idiomatic sound choices, chord voicing and voice
  leading (no root-position blocks only), velocity and timing variation (humanization), arrangement
  contrast between sections (energy, density, register, timbre change every 4–8 bars), ear candy
  and transitions (fills, risers, drops, reverse tails), frequency slotting per element, and a
  "signature sound" requirement — at least one sound designed from scratch per track.
- **A/B by taste, not proxies**: skill instructs agents to make two deliberately different
  sound-design options, describe them in musical language, keep both, and justify the choice with
  `palette`/`critique` evidence plus measured mix balance.
- Acceptance: re-run the six briefs; producer listening review must no longer report "same
  instrument"; `palette` distances between projects' lead/bass/drum fingerprints exceed a set
  threshold; every project contains ≥ 1 sound designed for it and passes the `critique` checklist.

## Phase 3 — Mixing and mastering

1. **Buses/groups** (`bus` entity: drums, music, FX) with full strip, sends from buses.
2. **Automatable faders, pans, sends and return gains**, plus curves `linear | exp | log |
   s-curve | hold` (ambient: `bad curve`, `device missing t`).
3. **Loudness assist**: `master` op that measures and sets limiter drive to a target LUFS with
   a TP ceiling in 2–3 passes, reporting GR and tonal shift (house needed +20.5 dB by trial;
   DnB mapped drive→LUFS by hand).
4. **Proper true-peak limiter** (oversampled detector) so `verify` can certify `≤ −1 dBTP`.
5. **Mix overview** op: per-track/return/bus LUFS, peak, clip flag and GR in one call instead of
   N tap bounces (every agent did this manually).
6. Mid/side and per-band EQ, master trim separate from limiter input gain.

## Phase 4 — VST3 / CLAP / LV2 plug-and-play for agents

Principle (PLAN §2): agents see plugin **IDs and parameter IDs**, never paths or native
loading. Plugins run out of process; a crash marks the device failed, never corrupts a revision.

**Architecture**

```mermaid
flowchart LR
  Agent -->|CLI/MCP| Host[Bun host]
  Host --> Scan[scan worker]
  Host --> Pool[plugin worker pool]
  Pool -->|shared-memory audio blocks| Bounce[bounce graph]
  Scan --> Inventory[(inventory.json: id, format, version, digest, ports, params, latency, headless)]
```

- **Engine choice (spike, 1 week)**: (a) UAPMD (already detected by `engine.ts`; hosts VST3/
  LV2/CLAP on Linux, has MCP and `uapmd-apply`), or (b) a minimal native worker built on the
  CLAP host API plus a VST3/LV2 wrapper (e.g. clap-wrapper / lilv), spoken to over a
  shared-memory ring + JSON control pipe. Decide on: offline render determinism, param
  enumeration, state save/restore, crash isolation, build/licence cost.
- **Operations** (same in CLI and MCP):
  - `plugins.scan` — background job; per-plugin timeout; blocklist crashing binaries; records
    digest of the binary so a changed plugin invalidates caches.
  - `plugins.list {query, format, kind: instrument|effect}` — paged inventory.
  - `plugins.describe {id, query:"cutoff"}` — param IDs, labels, unit, range, default,
    discrete choices, automatable flag; ports incl. sidechain; latency; tail.
  - Use in score: `{ id: "serum1", type: "plugin", plugin: "clap:com.vendor.synth@1.4.2",
    params: { "<paramId>": 0.42 }, state: "<object digest>" }`. Automation lanes bind to
    `paramId`; values normalized unless the plugin supplies unit conversion.
  - `plugins.state {session, device}` — capture state blob into the project (content-addressed).
  - `freeze {session, track}` — render plugin output to an asset for exact recall/handoff when
    a plugin is missing or nondeterministic; `thaw` restores live processing.
- **Install**: registry entries for permissively licensed plugins (digest-pinned) through
  existing `packages.ts`; project lock records `{plugin id, version, binary digest}`.
  `ensure` reports missing plugins by ID and offers frozen audio instead of silent substitution.
- **Safety**: worker per plugin instance (or per format) with rlimits, no network namespace when
  available, killed on block timeout; PsychoScript never receives paths.
- **Determinism check**: render each plugin device twice; if digests differ mark it
  `nondeterministic` and require freeze for bit-exact handoff.

**Acceptance (Linux first)**: with only `describe` and the skill, a fresh agent (1) scans,
(2) finds a CLAP synth and an LV2 reverb, (3) inserts both, (4) automates a cutoff by
parameter ID, (5) saves state, restarts, reopens and re-renders identical audio (or freezes),
(6) kills the plugin worker mid-render and gets a clean `PLUGIN_CRASHED` naming the device,
with the last revision intact, (7) packs the project and unpacks on a machine without the
plugin and gets frozen audio plus a missing-plugin report. Test plugins: Surge XT (CLAP/VST3/LV2),
Dexed, Dragonfly Reverb, LSP, x42 — on a CI image.

## Phase 5 — Regression loop with agents

Keep the six briefs as a benchmark. After each phase, rerun them with fresh agents (no source
access) and track: failed commands, guessed names, time to first valid render, delivery checks
that end `unknown`, and number of manual tap bounces. Phase 0–1 targets: zero `LOCKED` without
a live writer, zero silently ignored keys, `verify` certifies TP, key estimate correct on the
chord fixtures above.

## Order and size

| Phase | Size | Depends on |
|---|---|---|
| 0 Correctness | ~1–2 weeks | — |
| 1 Ergonomics | ~1–2 weeks | 0.7 for verify |
| 3.1–3.5 Mix/master | ~2 weeks | 0.4, 0.7 |
| 2a Patch graph + 2d gaps | ~3–4 weeks | 1.1 schema |
| 2b Generated assets | ~1 week | 2a (wavetable node) |
| 4 Plugins | spike 1 week + 4–6 weeks | 1.1, 3.1, freeze |
| 2c WASM DSP | ~3 weeks | 2a contract, licence check |
