# Soundloop feature coverage for the Blood rewrite

Companion to [the migration plan](BLOODYSOUND.md). This inventory uses the executable and source at `381f247` on `origin/main` (23 December 2026). Milestones identify when to test each feature in Blood. All ports are pending.

## CLI and MCP dispatch

Each link goes to the corresponding branch of `Soundloop.callInner` in [host.ts](studio/host.ts). The 82 names below were checked against `describe.tools`, MCP `tools/list` and the dispatch code. Several tools intentionally share a handler. [Input validation](studio/host.ts#L785) and [public result and error projection](studio/host.ts#L2046) apply across the table.

| Stage | Shared tools | Behavior the Blood suite must cover |
| --- | --- | --- |
| M1 | [`read`](studio/host.ts#L2894), [`diff`](studio/host.ts#L2447), [`graph`](studio/host.ts#L2896), [`plan`](studio/host.ts#L2920) | Read the head, a snapshot or revision; reject mixed selectors. Return affected nodes, live routes, compensated latency, warnings and half-open render windows. `plan` records progress. |
| M2 | [`guide`](studio/host.ts#L2082), [`capabilities`](studio/host.ts#L2083), [`lab`](studio/host.ts#L2090), [`workflow`](studio/host.ts#L2101), [`schema`](studio/host.ts#L2179), [`rules`](studio/host.ts#L2116), [`device`](studio/host.ts#L2183), [`engine`](studio/host.ts#L2222) | Keep 17 guide topics, ranked project-aware discovery, readiness, device metadata, score/edit schema, 54 rules and intent aliases. `engine` checks for three UAPMD executables. |
| M2 | [`create`](studio/host.ts#L2103), [`list`](studio/host.ts#L2128), [`close`](studio/host.ts#L2129), [`edit`](studio/host.ts#L2435), [`script`](studio/host.ts#L2436), [`snapshot`](studio/host.ts#L2433), [`restore`](studio/host.ts#L2434), [`pack`](studio/host.ts#L2451) | Empty creation uses 128 BPM and one `main` track. Check idempotent atomic changes, restore ancestry and the reachable bundle. Closing releases live state and leaves the session on disk. |
| M2 | [`packages`](studio/host.ts#L2230), [`install`](studio/host.ts#L2231), [`ensure`](studio/host.ts#L2893) | Separate registry search, pinned download, and reconciliation of locked dependencies and live plugin availability. Test concurrent activation, digest changes and offline cache hits. |
| M2 | [`samples`](studio/host.ts#L2468), [`sfz.import`](studio/host.ts#L2455) | Filter project media. Resolve project-backed SFZ, reject external paths and return mapping ID, region count, warnings and a device example. |
| M3 | [`patches`](studio/host.ts#L2252), [`patch`](studio/host.ts#L2253), [`dsl`](studio/host.ts#L2232), [`generate`](studio/host.ts#L2356), [`probe`](studio/host.ts#L2304) | Keep patch search/source, compile diagnostics, memory and work reports, one-shots, wavetables and impulse responses. Probe isolated notes, chains and effect impulses with preview metadata. |
| M3 | [`bounce`](studio/host.ts#L2933), [`consolidate`](studio/host.ts#L2392), [`asset.adopt`](studio/host.ts#L2348) | Check tap, window, float32 default, PCM24, tails, containment and cache verification. Consolidate only audio clips to a frame-anchored asset. Adopt an exported WAV once. |
| M4 | [`arrangement`](studio/host.ts#L2647), [`layers`](studio/host.ts#L2324), [`critique`](studio/host.ts#L2847), [`preflight`](studio/host.ts#L2847) | Preserve section comparisons, role and intent overrides, register and onset evidence, signature-sound checks and optional script rubrics. Reject incomplete comparison ranges. |
| M4 | [`mix`](studio/host.ts#L2748), [`timbre`](studio/host.ts#L2809), [`palette`](studio/host.ts#L2817), [`phase`](studio/host.ts#L2652), [`masking`](studio/host.ts#L2667) | Check `monoTones`, `verifyTails`, post-fader fingerprints, intentional pairs across sessions and silent tracks. Phase needs two distinct tracks; masking uses 2–16 tracks over at most 16 seconds. |
| M4 | [`contribution`](studio/host.ts#L2304), [`audibility`](studio/host.ts#L2304), [`impact`](studio/host.ts#L2687), [`transients`](studio/host.ts#L2687) | Compare a muted node or bypassed effect against the original. Keep audio previews separate from metadata. Check active build baselines, quiet sections, entry exclusions, gap skipping and summary mode. |
| M4 | [`audition`](studio/host.ts#L2687), [`translation`](studio/host.ts#L2687), [`vocalSpace`](studio/host.ts#L2687), [`vocal`](studio/host.ts#L2552) | Keep `audioStartBar` alignment, listening profiles, 12-second audition cap, detailed translation, isolated vocal comparison, optional bed and user sibilance threshold. |
| M4 | [`inspect`](studio/host.ts#L2469), [`fingerprint`](studio/host.ts#L2469), [`compare`](studio/host.ts#L2469), [`reference`](studio/host.ts#L2524) | Validate WAV metadata, meter-aware sections, summary mode, loudness alignment, `a`/`b` aliases and reference mode. Version cached results by the relevant algorithm and inputs. |
| M4 | [`diagnose`](studio/host.ts#L2525), [`denoise`](studio/host.ts#L2525), [`encode`](studio/host.ts#L2525) | Keep optional spectra and gain floor, a separate cleaned float WAV and 128 MiB cleaned-output limit. Decode and verify actual AAC/MP3 deliverables before publication. |
| M4 | [`master`](studio/host.ts#L2889) | Test optional mid/side EQ and multiband stages, 1–12 iterations, ±0.3 LU and the peak ceiling. A cached prediction seeds the search. The full render decides whether to commit or return `MASTER_NOT_COMPLIANT`. |
| M4 | [`sheet`](studio/host.ts#L2569), [`review`](studio/host.ts#L2569), [`verify`](studio/host.ts#L2561), [`status`](studio/host.ts#L2329), [`deliver`](studio/host.ts#L2330) | Keep PNG and text-only output, reference/vocal evidence and per-WAV progress. Recheck limits, integrity and head at delivery. Include `.dawproject` only if requested. |
| M4 | [`midi`](studio/host.ts#L2907), [`dawproject`](studio/host.ts#L2909), [`film`](studio/host.ts#L2908) | Check tempo/meter and expression events, optional DAW stems and metadata, plus synchronized film stems and `cues.json`. Test 1 GiB DAW stem and 256 MiB film audio guards. |
| M5 | [`plugins.scan`](studio/host.ts#L2254), [`plugins.list`](studio/host.ts#L2258), [`plugins.describe`](studio/host.ts#L2271), [`plugins.presets`](studio/host.ts#L2280), [`plugins.presetLoad`](studio/host.ts#L2289), [`plugins.state`](studio/host.ts#L2368) | Preserve configured scan roots, page-specific readiness, parameter paging, native CLAP preset search/load and digest-pinned state capture. |
| M5 | [`preset.save`](studio/host.ts#L2394), [`preset.list`](studio/host.ts#L2295), [`preset.apply`](studio/host.ts#L2412), [`freeze`](studio/host.ts#L2391), [`thaw`](studio/host.ts#L2393) | Distinguish user presets from native plugin presets. Preserve offline warnings, source/state pins, baked automation and sends, ordering and single-counted tails after thaw. |
| M5 | [`transport.status`](studio/host.ts#L2130), [`transport.play`](studio/host.ts#L2134), [`transport.seek`](studio/host.ts#L2139), [`transport.loop`](studio/host.ts#L2146), [`transport.swap`](studio/host.ts#L2153) | Closed status, play/pause, exactly one seek coordinate, loop/clear, bar-quantized or immediate revision swap, and device reopening on new timing grids. |

## Local CLI surface

The [21 advertised forms](studio/cli.ts#L25) include six commands also available through MCP. **Paths, player selection and raw stdout stay local.** Test [argument parsing and routing](studio/cli.ts#L185) separately from host dispatch.

| Stage | Local entry names | Acceptance cases |
| --- | --- | --- |
| M2 | `guide`, `new`, `unpack`, `artifact-path`, `mcp`, `version` | Topic lookup; source via inline text, file or stdin; fresh ID after import; extension allowlist and `--raw`; JSON-RPC stdio; `--json` version output. |
| M3 | `soundfont-list`, `soundfont-import`, `import` | List banks; select by bank/program; convert SF2/SF3; import WAV, FLAC and local SFZ with sample references. Direct bank import must direct users to the dedicated commands. |
| M4 | `inspect-file`, `verify-file`, `compare-files`, `reference-file`, `vocal-file` | Operate on external WAVs without opening a session. Check sample-rate mismatch, summary output, limits JSON and optional vocal bed. |
| M4 | `sheet`, `review`, `probe`, `contribution`, `audition` | Binary PNG or WAV on `--stdout`; `--play` only for the three audio commands. No JSON mixed with raw bytes. |
| M5 | `monitor`, `scan-plugins` | Monitor a revision range, update on new heads, handle interrupt and player fallback. Only local scanning accepts directory arguments. |

Also cover default `describe`, `help`, `--help`/`-h`, `--version`/`-V`, bare-word shortcuts, `@file`, `--file`, `-` and `--stdin`. Check errors on stderr with exit 1. Preserve the [MCP](studio/mcp.ts) distinction between JSON-RPC errors and tool failures, both protocol versions (`2025-06-18`, `2026-07-28`), ignored notifications and `textOnly` attachments policy.

[Package scripts](package.json) have a separate audience. Keep the [score-to-MIDI command](studio/compose.ts), [source counts](studio/instrument-sources.ts) and [benchmarks](studio/dsp/bench.ts) usable during the transition. The [fixed-stem render demo](studio/render.ts) is a separate example. Use `bounce` for production parity tests.

## Contracts below the command layer

### M1–M2 · Score, scripts and persistence

- [Time and notes](studio/score.ts): 960 PPQ, step and linear tempo, changing meters, one-based bars, custom section roles, `energyTarget` and `expectLift`. Cover the 100,000 expanded-note limit, repeats, overlap policy, sustain, transposition, keyswitch articulation, legato, detuning, pan, bend, expression ramps, pressure and brightness.
- [Automation](studio/types.ts#L156): device lanes, track/bus/return/send targets, CC1, CC11, CC64 and pitch bend. Test linear, step, exponential, logarithmic, S-curve and hold interpolation, including tied offsets and block boundaries. Keep `postInsert` and `postFader` sends and sidechain keys distinct.
- [PsychoScript bindings](studio/compose.ts): check all 18 against [the published signatures](studio/music.ts): `players`, `groove`, `strum`, `voiceLead`, `phrase`, `modulate`, `chord`, `note`, `scale`, `bar`, `barTick`, `tickToFrame`, `frameToTick`, `seconds`, `bpmAt`, `barAt`, `swing`, `humanize`.
- [Edit validation](studio/host.ts#L2435): a script must return an edit that passes the public `edit` checks and plugin validation. `order` and `unset` are internal restoration fields. Compare `project.json`, revision and object bytes independently from [production evidence](studio/workflow.ts#L64) in `production/v1/<revision>/<audio-or-score>/`.
- [Package activation](studio/packages.ts#L368): exercise POSIX symlinks, Windows junctions, competing installs and recovery. Distinguish a configured registry, local cache, project locks and verified plugin inventory. Keep missing dependencies visible when offline.

### M3 · Devices and rendered audio

All 22 [stock descriptors](studio/mixer.ts) have [device factories](studio/devices.ts#L4082). Compare both surfaces; carry parameter metadata, automation and state across each port.

| Group | Device IDs | Cases to keep |
| --- | --- | --- |
| Instruments | `stock.synth`, `stock.drum`, `stock.sampler`, `stock.multisampler` | Seeded voices, stealing, unison, oversampled drive, layered triggers, interpolation, loop start, release and choke groups. |
| Gain and tone | `stock.gain`, `stock.eq`, `stock.filter`, `stock.saturation`, `stock.tape`, `stock.bitcrusher` | Smoothing, linear-phase latency, oversampling, tape delay, noise floor, and reset across block splits. |
| Time and space | `stock.convolver`, `stock.delay`, `stock.reverb`, `stock.chorus`, `stock.flanger`, `stock.phaser` | Custom IR, tempo-synced ping-pong, early reflections, modulation, filter state, tail length and channel isolation. |
| Dynamics | `stock.compressor`, `stock.limiter`, `stock.gate`, `stock.multiband`, `stock.deesser`, `stock.transient` | Detector inputs, lookahead, crossover alignment, true-peak boundary padding, gain-reduction telemetry and bypass. |

- [DSL](studio/dsp/compiler.ts) and [device runtime](studio/dsp/device.ts): preserve the 26 [patch sources](studio/dsp/patches), exact source pinning, mono/stereo voices, effects and bounded state. Check [tables](studio/dsp/tables.ts) from inline data, asset digests and `analog_morph`, `vocal_formant`, `glass_bell`. Include phase wrap, frame interpolation and morph clamping.
- [Media](studio/library.ts#L104): clips and SFZ decode WAV/FLAC and resample. The [FLAC decoder](studio/sfz.ts#L337) handles 8–24-bit sources with up to eight channels. Include non-stereo and 22.05 kHz cases. Plain `stock.sampler` and custom convolver files use matching-rate WAV. Exercise [all 50 declared SFZ opcodes](studio/sfz.ts#L41), round-robin, velocity crossfades, `off_by`, loop rescaling, `gen/` sources and the generated `stock.keys`, `stock.kit`, `stock.strings`, `stock.winds`, `stock.brass` presets.
- [Generator](studio/dsp/generate.ts#L56): the public tool takes `source`, `kind` and optional `seconds` alongside edit identifiers. Keep 48 kHz output. Preserve automatic selection between PsychoScript arrays and the restricted voice/effect path. Replace today's Wasm execution with native Blood DSP and report the actual backend. Test generator-only limits separately from composition. Avoid exposing internal controls as new tool inputs.
- [Clips](studio/audioclip.ts) and [warp](studio/warp.ts): native-rate trims, reverse, gain, mute, equal-power/linear/exponential fades, take-lane priority, overlap crossfades, `none`, `repitch`, `beats`, `vocal`, `poly`, formant preservation and source-second → beat markers. [Consolidation](studio/host.ts#L1542) keeps MIDI, inserts and fader intact. Freeze instead bakes the processing chain and saves restoration state.
- [Non-finite audio](studio/bounce.ts#L1517): default abort versus `contain` zeroing the offending block, attempting reset and recording the first bad frame. [Cached verification](studio/host.ts#L2972) bypasses job, stem and block reuse and withholds mismatched WAVs.

### M4–M5 · Delivery and runtime boundaries

- [Craft checks](studio/critique.ts#L622): preserve voicing, velocity, humanization, contrast, register, repetition, transitions and whether an audible signature sound was authored. Test custom patches, generated placeholders, plugin state and unknown defaults. Explicit section intent takes precedence over `expectLift`, relative `energyTarget`, then role defaults.
- [Listening](studio/listening.ts#L78): compare `original`, `mono`, `phone`, `laptop` and `bassLight` with bar-relative origins. [Preflight](studio/host.ts#L2872) treats `false`, `{ok:false}` or `{pass:false}` from a rubric as blocking. Review findings remain advisory; technical delivery requires full-master evidence and an unchanged head.
- [Mastering](studio/bounce.ts#L2543): retain lookahead samples beyond the measured window, local ceiling correction, deterministic multipass checks and separate predicted versus measured history. Preserve the unmodified signal outside the trim ramps.
- [Restoration](studio/restoration.ts): check quiet-frame noise estimation, stereo-linked suppression, hum, DC, clipping and exact bypass for zero strength, empty, short, silent or insufficient-profile inputs. [Codec validation](studio/codec.ts#L105) measures decoded alignment, peak and requested loudness (±0.5 LU); check padding limits of 2,048 AAC or 2,304 MP3 frames.
- [Film archive](studio/host.ts#L1286): render the master or selected taps in a single pass. Check equal-length 48 kHz float32 WAVs, digest filenames, attribution, role mapping and sample-accurate cue placement in the ZIP.
- [Plugins](studio/plugins/protocol.ts): compare pipe and negotiated shared-memory audio, main/sidechain/aux layout, 4,096-frame bound and up to eight output buses. Check phase-specific deadlines and the worker heartbeat separately from native host crashes. Both the [CLAP host](studio/plugins/host/clap_host.rs) and [VST3 host](studio/plugins/host/vst3_host.rs#L2075) implement bus handling. Verify the requested layout against the actual plugin. VST3 can activate one sidechain and up to seven auxiliary outputs where available; its [preset loader](studio/plugins/host/vst3_host.rs#L3171) returns `UNSUPPORTED`.
- [Transport swap](studio/host.ts#L2153) prepares a window and swaps rendered audio. [Block streaming](studio/transport.ts#L314) is an internal live-engine option. Test next-block parameter edits there without introducing a new public tool. Similarly, [strict parallel execution](studio/bounce.ts#L2953) belongs in engine tests; it is absent from the public `bounce` schema.

### M6 · Environment and distribution

Test the following with both configured and absent values. Keep host paths out of MCP messages.

- [Local setup](studio/cli.ts#L225): `SOUNDLOOP_HOME`, `SOUNDLOOP_REGISTRY`; [plugin lookup](studio/plugins/scan.ts): `SOUNDLOOP_PLUGIN_PATH`, `CLAP_PATH`, `VST3_PATH`, `LV2_PATH`. Check `SOUNDLOOP_PLUGIN_SHM`, `SOUNDLOOP_MONITOR_DEVICE`, `SOUNDLOOP_NATIVE_MONITOR`, `SOUNDLOOP_FFMPEG` and `SOUNDLOOP_FFMPEG_TIMEOUT_MS`.
- [Source builds](studio/host.ts#L1371) may build missing plugin helpers; the [monitor](studio/audio/build.ts) caches a local binary. Test the standalone bundle separately with no build tools installed. Keep compiler selection in the legacy build scripts only. Verify that the candidate never tries to invoke `rustc` or Bun on first use.
- For reference comparisons, record the effective [kernel mode](studio/dsp/kernels.ts#L1125) and `SOUNDLOOP_KERNELS`. Run opt-in benchmark cases on idle hardware and inventory conditional skips. The candidate should run without a Wasm runtime or this selector. Document the replacement backend identifier and invalidate old derived caches.
