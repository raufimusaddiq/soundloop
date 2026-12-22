# Rewriting Soundloop in Blood

**Proposal for `feat/bloodysound` · 23 December 2026**

Reference: Soundloop 0.1.0 at [`381f247`](https://github.com/raufimusaddiq/soundloop/commit/381f247d5531446839d8bae8982cc57468af4630) · Candidate compiler: [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19).

Move the workstation to Blood in stages. The proposed release target is **native Blood, with no Wasm engine, Bun, TypeScript or Rust in the build or distribution and no upstream patches**. The [feasibility map](BLOODYSOUND-OPTIONS.md) separates verified results from open work. Start with **score timing**, then prove that a Blood executable can open an existing session, plan a window, render it and explain the result. Keep the current Bun application available until a producer can reopen the same project in either version, make an edit, and deliver a checked master with the same timing and sound.

The [feature map](BLOODYSOUND-FEATURES.md) traces every shared tool to its handler in `studio/host.ts`. It also covers local commands, music helpers, stock devices and features available only inside the engine. Keep PsychoScript as the language agents write, the existing project format and public commands, offline CPU operation, permissive licensing and headless export. The implementation work below is pending. No session conversion is required.

## What has to keep working

The baseline comes from the `studio/` implementation, tests and runtime discovery at the commit above. When an older design disagrees, follow the code. For example, `engine` detects UAPMD tools; [the offline renderer](studio/bounce.ts) already runs Soundloop's own graph. Introducing another sequencer would change the comparison.

| Baseline at `381f247` | How to reproduce it | What to compare |
| --- | --- | --- |
| 82 tools shared by CLI and MCP | `bun run soundloop describe` and MCP `tools/list` | Names, descriptions, input schemas, successful results, errors and recovery fields. Names and schemas already agree across both interfaces. |
| 21 local usage entries and 18 music helpers | `local` and `music` in `describe` | Local entries include alternate forms of shared commands. Preserve file/stdin handling, binary stdout, helper names, defaults and deterministic seeds. |
| 24 device entries: 22 stock, `dsl`, `plugin` | [`STOCK_TYPES`](studio/mixer.ts), `device {}` | Descriptors, ranges, units, automation, latency, state, tails and output for every type. Test custom DSP and plugins separately. |
| 122 TypeScript suite files | `bun run test:tear:list` | 94 property/example files and 28 model files. Keep all five [replay pins](tear.pins.json) and stable test names. This inventory only measures the existing TypeScript suites. |
| Three release platforms | [CI](.github/workflows/ci.yml) and [release workflow](.github/workflows/release.yml) | Linux, macOS and Windows, including standalone archives, helper binaries, skill references and notices. |

Generate the coverage list from the current tree in CI. Give each operation a successful and a rejected request where applicable, the fixtures it depends on, and a status per platform: **unported → comparison only → opt-in → default**. Add new tools from `main` before each release. Count a path as covered only when the test identifies which implementation ran.

## Source policy (effective now)

Run `tools/lint-blood` from the repository root. The native [no-comments checker](tools/no-comments) runs on pull requests and before release builds. It covers tracked and new non-ignored `.blood` files, including manifests and tests. Reserve `blood/vendor/` for byte-identical upstream packages only; check provenance before accepting anything there. Keep behavior discoverable through names, types, validation, examples and executable tests. Use `blood lint` alongside this repository rule.

## M0 · First three pull requests

1. **Record the TypeScript reference.** Add a small, explicit Bun exporter using [score.ts](studio/score.ts) and [music.ts](studio/music.ts). Save input/output pairs under `fixtures/blood/` with the source commit, Bun version and generation seed. Include the timing cases below and snapshots of the live CLI/MCP schemas and device catalog. Review changes to these fixtures like changes to a public API. Never regenerate expected results from the implementation under test.
2. **Build the Blood timing library.** Start `blood/workspace.blood` with a pure `core/` package (`caps: []`) and a `conformance/` package with test-only fixture access. Pin the compiler and matching standard library, verify the release archive, commit `package.lock` when adding dependencies and ignore `.blood/`. Port the meter grid, tempo segments, tick/frame conversions and half-open bar windows. Include inverse lookups and large bar numbers.
3. **Compare in Blood on Linux.** Use `blood test` to call the library directly against the saved fixtures. Verify that changing one frame, error code or schema field fails the suite. Add a seeded timing property covering 10,000 generated cases, checking monotonicity, inverse lookups where unambiguous and a simple independent bar walk. Require zero discrete output or recovery-field differences on recorded cases. Stop on a crash, missing case, unexpected skip or mismatch. This milestone needs no renderer or audio device.

### Blood owns its tests

Use [Blood's test runner](https://github.com/anomalyco/blood/blob/v0.0.19/docs/guide/testing.md) for every new Blood suite. The existing TypeScript suites continue to use Tear while Bun is maintained. Share only data between suites: inputs, expected bytes, numeric bounds and action sequences. A clean checkout with a provisioned Blood toolchain and fixtures must be able to run the Blood suite without Bun or Tear.

| Scope | Blood test design |
| --- | --- |
| Examples and compatibility | Place `test "…"` blocks in sibling `*_tests.blood` files. Assert the fixed timing cases in `core`. Read versioned JSON, binary PCM and command transcripts from `conformance`. On failure report the fixture ID and first differing field, byte or sample. |
| Generated inputs | Use seeded tests with `mut t: std.Tape` on the VM, record the minimized case and replay the reported `bt1_` token with the exact seeded test name and `--replay TOKEN`. Save the input as a permanent regression and run it again in native development and release builds. |
| Stateful behavior | Use Blood's `verify` package as a test dependency for bounded models of revision commits, cancellation, cache invalidation and transport. Assert the verdict explicitly, distinguish sampled checks from exhaustive checks and fail inconclusive runs. Translate the five historical pin scenarios into Blood action sequences. Keep the original tokens with their TypeScript tests. |
| Effects and processes | Supply `std.sys.MemFs`, a controlled clock and captured stdio with `provide`. Use real temporary directories and spawned release binaries for locks, crashes, pipes, plugin faults and archive checks. Give test helpers finite deadlines and assert child cleanup. |

Planned commands from `blood/` after M0. Reserve `timing-generated` for the seeded property. Prefix every native-compatible case with `native-` and check the test list for omissions. Blood 0.0.19 refuses Tape tests in release mode, so the release pass selects only native cases.

```sh
blood test --list
blood test
blood test -k timing-generated --engine vm --seeds 0:10000
blood test --release -k native-
blood check
blood lint
```

Run the full comparison job with `BLOOD_NO_VERDICT_CACHE=1` so a changed external fixture cannot reuse a previous pass. Fail empty selections. Add `blood build` for each executable as it lands. Keep fixture generation separate from test execution.

### Timing cases to keep

These results were measured in the TypeScript implementation. Use the function named in each row as the reference. All cases use 960 ticks per quarter note and 48 kHz unless stated otherwise.

| Input | Expected result |
| --- | --- |
| `scoreTickToFrame`, 240 BPM, tick 1 | Frame 13: a positive half-frame rounds up. |
| 120 BPM, step to 60 at tick 960 | Ticks 959, 960, 961 land at frames 23,975, 24,000, 24,050. |
| Linear ramp from 120 at tick 0 to 60 at tick 960 | The same ticks land at 33,221, 33,271, 33,321. Integrate in tick space before rounding. |
| `scoreBarFrames`, 120 BPM, 3/4 starts at tick 3,840 after default 4/4 | Bars `[2,3)` span ticks `[3840,6720)` and frames `[96000,168000)`. |
| Move that meter change to tick 3,841 | `METER_NOT_ON_BAR_LINE`; suggest tick 3,840, bar 2. |
| 33 BPM, 44.1 kHz, tick 22 | `score.ts:tickToFrame` gives **1,838**; `scoreTickToFrame` and `music.tickToFrame` give **1,837**. |

The last case comes from a difference in the order of floating-point operations. Preserve each caller's behavior during the port. A decision to reconcile the two belongs in a separate compatibility change. Test tempo-map edits, reverse seeks and the tick just before and after each boundary using [the timeline](studio/timeline.property.test.ts) and [meter-grid](studio/meter-grid.property.test.ts) suites.

## Target architecture

The end state is a native `soundloop` executable that owns the host, score model, storage, render graph, stock DSP, analysis and delivery. Embed the upstream Blood PsychoScript core. Replace the two Rust plugin hosts with isolated Blood executables, and keep a distinct playback process. Use the current hosts solely for reference and transition. The baseline allows an unmodified native audio library and platform bindings. Eliminating every C component is a separate, stricter option. Bun can produce reference fixtures outside the candidate build.

```text
CLI (local files)        MCP (IDs and structured data)
          \               /
           Blood command dispatcher
           ├─ project store: one writer, immutable revisions and assets
           ├─ script service: source + snapshot → proposed value or error
           ├─ score + mixer: validated score → timed events + render plan
           └─ render session: owned device state, reusable planar buffers
              ├─ stock DSP / bounded custom DSP / isolated plugin hosts
              ├─ streaming taps → analysis → findings and delivery checks
              └─ WAV / stems / live monitor / optional codec process
```

Keep `studio/` executable as the reference throughout. Grow the Blood workspace by responsibility as each milestone needs it:

- `core` owns score, time, validation and graph decisions. Parse once into distinct tick, frame, bar, revision and asset types. A clip anchor is either a tick or a frame. One device catalog supplies defaults, validation and discovery.
- `engine` owns DSP state, buffers and scheduling. A render pins the revision, assets, device implementations and render settings at the start. Block views expire when the consumer returns. Allocate buffers during preparation and test hot loops with `@budget(max_heap_allocs: 0)`.
- `media` owns byte codecs, meters and reports. `store` owns the format-1 codec and publication order. Isolate the pure calculations from file access so tests can supply byte arrays and `std.sys.MemFs`.
- `app` owns dispatch, CLI/MCP projection and service wiring. Declare filesystem, clock and subprocess access with `needs`; supply fakes with `provide` and exercise real locks and child processes in integration tests. Keep native bindings in small, reviewed adapters. `conformance` contains Blood tests and fixture readers; it ships no runtime components.

Record the Bun reference against a temporary `SOUNDLOOP_HOME`. Blood integration tests start the candidate executable in a separate copy and compare one command or render job at a time. Send bounded control messages over pipes, and use binary frames or private staged files for bulk data. Keep sample processing inside the renderer. Select a complete backend before starting work; a fallback midway through a write or stateful render would make its outcome ambiguous.

## Implementation milestones

Run the feasibility checks below alongside M0. After M1, develop M2 (edits) and M3 (rendering) in parallel. M4 joins them into a complete project workflow. M5 adds the native integrations and performance work needed for release. Keep each stage independently testable; if a stage fails, leave its operations on the previous backend.

### M1 · Read a session and plan a render

- Port [score validation and expansion](studio/score.ts), [music helpers](studio/music.ts), [clip placement](studio/audioclip.ts) and [graph compilation](studio/mixer.ts). Preserve unknown-key errors, overlap policy, expression, repeated clips, stable note order on ties, and section intent. Tempo changes move tick anchors; absolute frame anchors stay fixed.
- Read [projects](studio/project.ts) and [bundles](studio/session.ts) without writing. Check every referenced digest, parent, snapshot, plugin state blob and available asset. Keep missing media relinkable. Reproduce `canonical()` byte for byte, including JS number formatting, integer-like keys, Unicode, omitted fields and `-0`. Compute `scoreID = SHA256(canonical(score))` and `revisionID = SHA256(canonical({parent, score: scoreID}))`.
- Port `compileGraph`, `bouncePlan` and `planRenderMemory`. Include cycles, sends and returns, buses, mute/solo, per-insert sidechain alignment, device latency, tails, history and tap selection. Preserve the 128-track limit, separate 16-track MIDI limit, 512 MiB render allocation budget and `RENDER_MEMORY` errors.

**Exit:** A copied v1 session yields the same `read`, `diff`, `graph` and `plan` results, exact object and revision IDs, and identical refusal details for malformed inputs. The reader changes no files. In full host tests, compare `plan` progress separately: it writes [workflow evidence](studio/workflow.ts#L64) while the manifest, revisions and score objects must stay unchanged. Keep the existing file store; introducing a database would add a second migration.

### M2 · Commands, scripts and reversible edits

- Port [CLI](studio/cli.ts) and [MCP](studio/mcp.ts) around one dispatcher modeled on [`Soundloop.call`](studio/host.ts). Preserve `initialize`, `server/discover`, both protocol versions, 8 MiB line limit, notification silence, media attachments, `textOnly` and structured errors. Limit filesystem paths to local commands. Check redaction in nested results, error strings and recovery details.
- Port discovery and installation: `guide`, `capabilities`, `lab`, patch search, presets, [sample indexing](studio/samples.ts), and package inventory. Preserve WAV/FLAC decoding and rate conversion for audio clips and SFZ; the plain sampler and file-based convolver require matching-rate WAV. Test empty, installed, missing and incompatible resources. Require explicit requests for scans and downloads.
- Pin [PsychoScript's Blood core](https://github.com/anomalyco/psychoscript/tree/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript) at `02a9545`. Use `ps.run_pure`, `ps.Host` and explicit `score`, `music` and `review` bindings. Keep filesystem, process and network services out of scripts. Validate proposed edits before commit. Set the [compose limits](studio/compose.ts) of 2 MiB source/output and 1 second of VM time explicitly. Test generators against their separate limits. Keep npm 0.20.0 as a reference only.
- Enable writes on disposable copies first. Match single-writer locking and stale-lock recovery across both hosts, including POSIX `flock` and the Windows named mutex. Check a known `requestId` before rejecting a stale base. Preserve retries, `CONFLICT`, `STALE_REVISION`, no-op edits and the 1,000-entry request window. Publish objects, then revisions, then the manifest using durable temporary writes and atomic replacement. Stage imports beside their destination.
- Test create → edit → snapshot → script → restore → pack → unpack in both directions, including pinned patch source, binary state, missing assets and CC-BY notices. [Bundle export](studio/session.ts) can include `attributions`; today `parseBundle` omits that field and the host recomputes notices from installed packages. Check handoff on a clean machine and flag any missing notice before enabling writes.

**Exit:** Each implementation reopens and edits the other's outputs. Inject crashes at every publication step and race the two writers on a test copy. Reopening must show a complete old or new head, no dangling references and at most one accepted edit per retained request ID. Script failure leaves the head unchanged.

### M3 · A serial offline renderer, then the complete rack

1. Start with one imported 48 kHz WAV clip → `stock.gain` → master → streamed WAV. Compare silence, an impulse at a block boundary, the final partial block and a window starting after frame zero. Use [256-frame planar float32 blocks](studio/bounce.ts); process from frame zero and trim to `[fromFrame, untilFrame)` after latency compensation.
2. Port [device lifecycle and events](studio/devices.ts): parameter smoothing, per-sample events, voice allocation, reset, telemetry and disposal. Add synth/drum and sampler sources, EQ, delay and dynamics, then multi-input effects, convolution, reverb and mastering. Cover all 22 types. Retain float64 state where the reference uses it, seeded noise, denormal flushing and non-finite containment.
3. Add [SFZ](studio/sfz.ts), [SoundFont](studio/soundfont.ts), [warp](studio/warp.ts), comping, expression and generated assets. Respect legacy patch references and pinned sources. Check sample selection, loops, choke groups, fades and preroll. Preserve the distinct automation behavior before the first point: `bounce.ts:evalLane` leaves the patch value in force; `midi.ts:laneAt` holds the first value.
4. Port the restricted DSP parser, checker and renderer separately from the general script VM. Use the [native DSP path](BLOODYSOUND-OPTIONS.md#1-native-dsp-without-wasm) on unchanged patch text. Compile stock kernels into the binary; interpret checked numeric instructions for user-authored patches. Keep unported renders on the reference release during migration. The candidate must explicitly refuse unsupported work; no hidden Bun fallback. Keep FFmpeg optional for SF3 Ogg and lossy export.

**Exit:** Compare the master, aligned stems, bus and pre-master taps, event times, telemetry, tails, trimmed windows and memory refusals with the reference. Long exports stream to disk. No plugin scan, audio device, model or network is needed for a stock mix.

### M4 · Measurement, critique and handoff

- Share one set of K-weighting and true-peak routines across [perception](studio/perception.ts), limiter, mastering, inspection, verification and codec checks. Port loudness, dynamics, stereo/mono translation, timbre, masking, reference and vocal comparisons, restoration, and SVG/PNG evidence. Reuse [EBU fixtures](studio/ebu-conformance.property.test.ts), [true-peak sweeps](studio/truepeak.property.test.ts) and [rule checks](studio/analysis-rules.property.test.ts). Preserve unavailable measurements, exact restoration bypass, rule IDs, thresholds and section-specific findings.
- Reproduce [progress tracking](studio/workflow.ts): preflight → full master bounce → review → verify → deliver on the same revision and WAV. Reject partial bounces, stale meter versions, missing review images and failed peak limits. Technical readiness cannot imply anyone listened.
- Match PCM24 and float32 WAV output, MIDI tempo events, `.dawproject` contents, and [film](studio/film.ts) cue placement using rational frame rates and drop-frame timecode. Preserve [codec](studio/codec.ts) decode-and-measure checks, the six-attempt cap and refusal to publish failed AAC/MP3 bytes. Preserve optional-tool absence errors.

**Exit:** Replay a complete reference session through CLI and MCP, reopen its bundle and change one musical decision. Check the new revision, invalidation of old evidence, artifacts and verdicts. Include silent, clipped, very short and missing-media cases. Require a separate listening review before changing the default sound engine.

### M5 · Plugins, performance and live use

- Replace the Bun worker bridge with a Blood supervisor. Port the Rust hosts separately, starting with CLAP, retaining the current [CLAP](studio/plugins/host/clap_host.rs) and [VST3](studio/plugins/host/vst3_host.rs) protocols. Keep one child per device, trusted roots, binary pins, state, presets, CLAP transport/MIDI, sidechains and multi-out. Exercise VST3 sidechain and auxiliary bus negotiation, mapped MIDI and state. Preserve its refusal of native preset loading and LV2 discovery-only status. Start with pipes, then negotiate shared memory where supported. Exercise the 256 KiB inline and 64 MiB total state bounds, startup and request deadlines, crash, hang, malformed replies, cleanup and orphan prevention.
- Add [job coalescing and cancellation](studio/jobs.ts), [stem reuse](studio/cache.ts), [block checkpoints](studio/block-cache.ts) and [parallel rendering](studio/render-pool.ts) one at a time. Namespace caches by engine/version. Include timing, routes, upstream inputs, automation, sample and package identities, resolved patches, plugin binaries, requested buses and window. Invalidate over both old and new graphs. Preserve existing eligibility exclusions and reduction order.
- Finish freeze/thaw after state, routing, rendering and writes work together. Test late sends, keyed compression, retained tails and nondeterministic plugins. Port [transport](studio/transport.ts) and [live monitoring](studio/live-monitor.ts) onto the same render state. Preserve the public pre-rendered swap path and test the internal block-streaming path separately. Use the C/miniaudio daemon as a reference. Move playback control into Blood, retaining the bounded stream ring, seek, loop, quantized swaps, next-block edits and fallback on plugins or underruns.

**Exit:** Force actual worker execution with `strictParallel` and counters; compare serial, parallel, cold and warm PCM. Pass `verifyCache`, failure injection and native Blood versions of all five historical regression scenarios. Require the same cases to pass using only the new Blood hosts and independently supplied plugin fixtures. Run null/offline monitor tests on each OS. Verify real device latency, dropouts and swaps separately on supported hardware.

## Feasibility checks to run during M0

| Question | Experiment and decision |
| --- | --- |
| Can the compiler build a repeatable release? | Pin 0.0.19 plus its matching standard library and verify SHA-256. Exercise `blood test`, `blood run` and `blood build` independently in a clean CI image. On this Linux host the default GNU linker rejected thread-local symbols in the precompiled library during test/run; Clang 21 with LLD passed. Record flags and compare outputs on every toolchain upgrade. Keep the compiler and build cache out of the user bundle. |
| Can Blood execute a custom patch without Wasm? | A native executable ran three numeric calls to `bitcrush.js`. Test the bounded Blood evaluator on stereo voices, stateful effects, tables, traps and over-budget patches. Verify all samples, memory limits, end-to-end latency and disposal before removing the existing renderer. |
| Can PsychoScript run directly? | Seven native probes ran in an isolated Linux workspace. One exposed a namespace difference; see the [results](BLOODYSOUND-OPTIONS.md). Expand to all 18 music helpers, errors, CRLF locations, generated assets, cancellation and confinement. The [DSP subset compiler](studio/dsp/compiler.ts) needs its own syntax tree. Recheck recursion rejection, 32 KiB source, 16 MiB memory, 32 voices, 1,024 frames, 512 events and the 50,000 ops/sample budget including short-block spawn work. Never run submitted scripts as unrestricted JS or native Blood. |
| Which Blood audio primitives are reusable? | Evaluate [audio](https://github.com/anomalyco/blood/tree/v0.0.19/pkg/audio) behind Soundloop fixtures. Its [true-peak interpolation](https://github.com/anomalyco/blood/blob/v0.0.19/pkg/audio/dsp/dynamics.blood#L266-L274) uses 12 taps per fractional phase; Soundloop uses 32. Keep Soundloop's coefficients and boundary padding. Test WAV parsing with extensible headers, float64 input and odd-byte padding before choosing a codec. |
| Which services need native adapters? | Exercise process cancellation, binary pipes, temporary files, durable replacement, OS locks and secure digest providers on each platform. Blood's [security policy](https://github.com/anomalyco/blood/blob/v0.0.19/.github/SECURITY.md) flags ownership gaps and unaudited crypto/TLS. Keep audited providers for hashes and HTTPS. Treat FFI as trusted code. Preserve [package](studio/packages.ts) digest checks, redirect refusal, license rules, attribution and offline cache. Use only local fixtures in tests. |

## M6 · Release and rollback

**Promotion requires all applicable checks below on the exact release commit.** Run Linux x86-64 first, then macOS arm64. Blood 0.0.19 also publishes Linux arm64; add that target only with a runner and verified helper binaries. Windows is experimental and this release has no Windows archive. Keep shipping the Bun build on Windows and any other unqualified target. Record OS, CPU features, architecture and runtime library requirements from actual clean-machine runs.

| Check | Pass condition |
| --- | --- |
| Contracts and storage | Require identical schemas, errors, frame positions, event order, canonical bytes and revision IDs. Map generated session IDs consistently and omit elapsed-time fields. Verify each artifact digest against its own bytes. Require matching audio IDs for byte-exact fixtures; compare decoded PCM for tolerance-based fixtures and trace the resulting ID through review and delivery. |
| Audio | Compare per channel and tap; record the first differing frame, max absolute error and RMS residual. Compare against both the TypeScript and optimized Wasm paths, recording any fallback. Use the current [limiter, compressor and synth](studio/wasm-kernels.property.test.ts) bound `≤ 1e-6` and [convolver, reverb and multiband](studio/dawproject-and-kernel-parity.property.test.ts) bound `< 1e-5` on their respective fixtures. Keep stricter exact checks for reset, bypass, cache reuse and serial/parallel PCM. Add a reviewed bound before promoting any uncovered device. Any ceiling violation or changed delivery verdict blocks promotion. |
| Test execution | Make `blood test`, the release suite, `blood check`, `blood lint`, release builds and native archive tests required on each candidate platform. In a separate legacy job, keep `bun run typecheck`, `bun run test:tear` and `bun run test:tear:faults` for the existing TypeScript code. Each job owns its own failure records. |
| Performance | Alternate old/new release binaries on the same idle host. Measure cold CLI startup, render throughput, peak resident memory, cache reuse and live underruns on small, 64-track and 128-track workloads. Keep the existing [1.6× synth drive limit](studio/synth-oversampling.property.test.ts). The current CI benchmark is advisory and its [baseline](studio/dsp/bench-baseline.json) is Windows-specific. Proposed release rule: block any repeatable regression over 10% in median throughput or peak memory across seven paired runs. Record speedups only after measuring them. |
| Distribution | Extend [archive smoke checks](.github/scripts/release.ts) to run a session round trip, patch render, CI-provided test plugins and null monitor from a clean extracted archive with networking disabled. Include helper executables, patches, executable discovery, licenses, notices and checksums. Port the [release staging and smoke checks](.github/scripts/release.ts) and [native CI checks](.github/scripts/native-ci.ts) to Blood. Require green CI and archive checks before publication. |

Ship a separately named `soundloop-blood` preview beside the stable binary. Make backend choice explicit at launch, log it outside MCP stdout and keep comparison caches separate. After the checks pass, promote one platform at a time. Keep a verified prior binary and a pre-switch copy of the session directory through at least one release cycle.

**Rollback drill:** Stop new jobs, drain or cancel active work and release the writer lock. Reopen the latest verified v1 head with the prior binary, discard only rebuildable Blood caches, then repeat `read`, `plan` and a reference export. If head verification fails, preserve the failed directory and recover into a separate copy. Never silently replace work with an older snapshot.

Retire the Bun host only after every supported target passes the drill and the full workflow without it. Archive the reference binary with its checksum and verify [third-party notices](THIRD_PARTY.md). Keep the portable reference fixtures and native regression cases. Rebuild and test the candidate on a clean runner without Bun, Node, TypeScript, Rust, Cargo, a Wasm compiler target or a Wasm runtime. Check the archive and dependencies for embedded Wasm runtimes and generated modules. Audit binaries and subprocesses, including helper builds on first use. A target still depending on a legacy host stays on the prior release.

### Final step · Remove hand-maintained documentation

The rewrite is complete only after this step. Keep the temporary planning documents while the migration and rollback checks are in progress. Retire `studio/cli.ts` in the cleanup commit. Once it is absent, [CI and release builds](.github/workflows/blood.yml) reject tracked Markdown outside `THIRD_PARTY.md` and `blood/vendor/`.

1. Derive `describe`, `help`, MCP `tools/list`, schemas, defaults, parameter ranges, capabilities and rule thresholds from the same definitions that dispatch and validate requests. Keep `guide` and `workflow` usable offline. Check examples against the executable and reject unknown operations. Cover every feature in the migration inventory with Blood tests before deleting the inventory.
2. Replace release file checks in `.github/scripts/release.ts` and the documentation assertions in `studio/cli-version.property.test.ts` with executable discovery, version and clean-archive tests. Remove links from guidance to deleted playbooks. If the agent client still needs a skill manifest, generate a minimal entry point from the shipped CLI at packaging time. Keep procedures and feature lists out of that manifest.
3. Remove the hand-maintained README, reference, product plan, changelog, studio integration guides and skill playbooks, then delete `BLOODYSOUND-FEATURES.md`, `BLOODYSOUND-OPTIONS.md` and this plan in the same cleanup commit. Retain the license, required third-party notices, attribution records and untouched upstream material. Keep history in Git.
4. Keep the Markdown check active. Reject broken file references and run the extracted binary's help, discovery and workflow checks without a source checkout. A stale feature list, missing example test or dependency on deleted prose blocks the final release.
