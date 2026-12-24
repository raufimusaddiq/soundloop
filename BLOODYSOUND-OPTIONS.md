# Can Soundloop ship without Bun, TypeScript or Rust?

> History: written before the native rewrite replaced the legacy app. Links to
> legacy files point at commit `381f247d5531446839d8bae8982cc57468af4630`.

**Yes for the PsychoScript embedding tested here. Full workstation parity is still an engineering target.** This assessment covers Soundloop `381f247`, Blood 0.0.19 and PsychoScript `02a9545` on 23 December 2026. It informs the migration plan (the retired migration plan) and [feature map](BLOODYSOUND-FEATURES.md).

## Pick the dependency boundary

| End state | What it allows | Consequence |
| --- | --- | --- |
| Blood core with legacy helpers | A compiled Bun helper or existing Rust hosts | Useful for comparisons. Packaging a helper still ships its runtime or implementation. This misses the target. |
| **Recommended: native Blood, no Wasm runtime, Bun, Node, TS or Rust in the candidate build, tests or release** | Blood application and plugin workers, unmodified Blood dependencies, Clang/LLD, selected native libraries and OS services | Keep the same authored scripts. A device library such as miniaudio remains possible. Prove native plugin hosting and playback before switching. |
| All Soundloop implementation code in Blood | Only Blood source for the application, workers and tests; direct bindings to libraries supplied separately | Also replace the C monitor daemon and any project-specific C adapters. Test callback, threading and plugin ABI support on each OS. |
| No third-party native libraries | Blood DSP, media and script processing; only necessary OS interfaces | Requires more work for devices, codecs and secure package downloads. An offline subset can be useful early. It cannot count as feature-complete while any existing function is missing. |

“Unmodified upstream” means no local compiler, interpreter or library patches. It still allows a Soundloop-owned adapter using public APIs. The 26 **musical patches** are user-facing PsychoScript source data. Keep them, their names and the exact source pinned in revisions. A user's external plugin may itself use any implementation language; the build restriction covers the software Soundloop supplies.

## What was verified

The latest [npm release, 0.20.0](https://github.com/anomalyco/psychoscript/releases/tag/v0.20.0), matches `bun.lock`. The Blood implementation landed [after that tag](https://github.com/anomalyco/psychoscript/pull/386). [PR 447](https://github.com/anomalyco/psychoscript/pull/447) exported embedding helpers and updated the implementation for Blood 0.0.19. Pin the exact [development commit](https://github.com/anomalyco/psychoscript/tree/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood) until a compatible release is verified.

An isolated Linux x86-64 workspace used the upstream [`psychoscript` core](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/package.blood) with its manifest and source unchanged. Its runtime has `caps: []` and no FFI. The upstream Rust embedder, C trampoline, OS host and CLI were excluded. The test host supplied `ps.Host`, `ps.InternalSecrets` and a clock. Bun generated two expected JSON files separately. The final `blood test app/ --engine native` run used `BLOOD_NO_VERDICT_CACHE=1` and a restricted PATH without Bun, Node, tsc, rustc or Cargo.

| Native probe | Observed result |
| --- | --- |
| [house.js](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/house.js) | Returned JSON matched the existing application byte for byte. |
| [drop.js](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/drop.js) | Same result with a test adapter implementing 4/4 bar conversion and the four chord shapes in this score. This also exercised `await` on host results. |
| [26 DSP sources](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/patches) | All compiled via `ps.compile_script`. This tests general PsychoScript syntax and bytecode compilation only. The audio functions were never invoked. |
| `score` and `review` | A script could read both host-supplied objects. |
| Unknown helper | An unregistered `music` call failed as expected. |
| Namespace inspection | **Compatibility gap:** the Blood namespace returned `[]` for `Object.keys(music)` and `"function"` for `typeof music.missing`. The current host returned 18 names and `"undefined"`. Both returned 30,720 for `music.bar(9)`. |
| Explicit music object | A test prelude installing a plain object for `bar` and `chord` restored key enumeration and missing-property semantics for those two helpers. Calls worked. |

All seven probes completed. The enumeration probe measured a difference; it did not assert equivalence. These probes did not render audio. Neither the other helpers nor the full language, DSP, plugin and OS compatibility suites have been validated.

### Reproduce the embedding

1. Pin PsychoScript `02a954549d25e0fe9feaaa66fe1cdd1566300155`. Stage its `blood/psychoscript/{package.blood,src}` byte-for-byte. Stage `pkg/regex` and its test dependency `pkg/verify` at Blood `2d107f137191b2c89b36998034017627a48fbf34` as specified by [deps.sh](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/deps.sh). Preserve licenses and check provenance. The core expects a workspace sibling named `regex`; a bare Git dependency on the subfolder alone is unverified.
2. Use consumer workspace members `psychoscript`, `pkg/*` and `app`. The app depends on `psychoscript` with `caps: []`; the test harness needs only filesystem access for fixtures and a clock. Neither service is exposed to submitted code through `ps.Std`.
3. Execute each score with [`ps.run_pure`](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/api.blood#L933) in a fresh VM. Bind the returned value as `score` in a second VM, run `return JSON.stringify(score)` and compare to the recorded `readScore` result. Compile each patch separately and require exactly 26 successes.
4. Extend the test adapter to all 18 functions in [compose.ts](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/compose.ts). Check ordinary object behavior, helper aliases, error locations, CRLF, argument coercion and synchronous/awaited calls. A prelude must preserve user line numbers, strict-mode directives and the permitted global surface. Test a public upstream object-binding API if one becomes available.
5. Set budgets explicitly. The [Blood defaults](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/diagnostic.blood#L242) include 256 KiB source and depth 256. Compare with the npm host’s depth 32, the 2 MiB compose input/output limits and 1 s timeout. Check the separate [generator](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/generate.ts) limits. Verify logs, result sizes and oversized-value handling independently. Run in an isolated Blood worker if a trap must leave the editor alive.

## What still has to be built

### 1. Native DSP without Wasm

**Choose native Blood for the desktop build.** Blood's [native and Wasm targets](https://github.com/anomalyco/blood/blob/v0.0.19/docs/guide/ffi.md#webassembly) decide how to distribute the engine. A desktop binary can embed the native PsychoScript VM and run a patch written tomorrow. Building the engine for Wasm would only make sense for a separate web target. Neither compiler target supplies Soundloop's custom DSP semantics.

#### Where the current implementation needs Wasm

| Path | Check at `381f247` | Native replacement |
| --- | --- | --- |
| Stock instruments and effects | The [accelerator](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/kernels.ts#L1104) exports `fft`, `mac`, `fdn`, `mb3`, `mb4`, `lim`, `comp`, `synth`. With `SOUNDLOOP_KERNELS=ts` and `globalThis.WebAssembly` unavailable in a fresh process, all 22 device constructors succeeded. The multisampler used an empty, matching-rate instrument. This checked initialization only. | Compile the [device algorithms](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/devices.ts) and eight hot loops directly to native Blood. Use f64 for internal state where required and f32 at existing buffer boundaries. Remove Wasm memory slabs, the runtime selector and dual implementations after parity. |
| General scripts | The same process still evaluated `house.js`. The native checks above ran through the Blood PsychoScript VM. | Keep the VM for scoring, scripts, rubrics and bounded generation. No Wasm backend is needed here. |
| Custom instruments and effects | [DSP compilation](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/compiler.ts#L367) accepted 26/26 bundled sources with Wasm enabled and 0/26 with it unavailable. Even [patch discovery](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/patches.ts#L162) failed because it compiles descriptions. `SOUNDLOOP_KERNELS=ts` controls only the stock path. | Split parsing, static checks and metadata from execution. Use the same validated representation for discovery, `dsl`, validation, `probe`, `generate`, offline and live playback. |

**Additional native check:** a standalone Linux x86-64 executable built with Blood 0.0.19 loaded the existing [bitcrush patch](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/patches/bitcrush.js) as text after compilation. A test driver invoked `process` three times with synthetic numbers. At `bits=3`, `downsample=2`, `mix=1`, `outputGain=1`, the pairs were `[[0,0],[0.5,-0.25],[0.5,-0.25]]`. `blood test --engine native` and the executable with an empty environment and unusable PATH both passed. The binary listed only `libc` and `libm` as dynamic dependencies. A different script failed the same check. This establishes basic stateful execution without a Wasm engine. It does not measure throughput, reproduce the full DSP environment or establish audio parity.

#### How to keep existing patches editable

The [compiler](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/compiler.ts) and [modeling helpers](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/modeling.ts) consume `parseProgram` syntax trees. The upstream Blood [parser](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/parser/stmt.blood#L1634) and [compiled representation](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/compiler/compiled.blood#L14) are private. General PsychoScript compilation therefore cannot replace the DSP checker.

1. Parse the restricted numeric grammar in Blood, or adopt a public upstream syntax API if one ships. Check the full source before evaluating any declaration. Preserve diagnostics, fixed loops, recursion rejection, table dimensions, parameter metadata and state layout.
2. Lower once per source and resolved table shape into a typed list of numeric operations with explicit inputs, state slots and bounds. Preallocate device state. Dispatch only allowlisted Blood operations, including native oscillators, filters, delay lines, envelopes, table reads and math. Process a block at a time, respecting feedback order and in-block event offsets. The executable contains the machine code; user patches select operations and supply data. Never compile untrusted source into a loadable native library.
3. Enforce the [compile limits](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/compiler.ts#L119) and [runtime work calculation](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/device.ts#L53) for every chunk, including note spawns and the final partial block. Preserve traps, resets, seeded noise, automation, frame ramps and non-finite handling. Keep the general VM as a numerical reference for supported cases. Per-sample JS interpretation has no demonstrated real-time budget.
4. Store the original [pinned source](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/device.ts#L118), never a machine-specific executable. Include engine version, source, bindings, sample rate and settings in derived cache identity. A source-preserving port needs no session conversion. Audit returned metadata such as `kernels` and `generate`'s `engine`; use truthful native identifiers and explicitly version any observable change.

**Decision test:** compare `bitcrush`, `fm_ep`, `morph_wavetable` and a stateful stereo effect against recorded samples, then all 26 patches plus authored examples. Include split blocks, table bounds, reset, a one-frame note burst, rejection cases and multiple voices. For 256 frames at 48 kHz the consumption interval is 5.33 ms for the entire graph. Measure warmed p50/p95/p99 processing time, worst stalls, allocations, underruns and offline speed against the reference on the same machine. If the interpreter misses budget, first combine common operations and specialize hot loops in the native engine. Keep the existing release available until it passes.

**Other routes considered:** retaining the [Wasm emitter](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/dsp/wasm.ts) with a C runtime such as [WAMR](https://github.com/bytecodealliance/wasm-micro-runtime/tree/e2666d712d07d3a156f040659eb1751d7f3f0ba6), or writing a Wasm interpreter in Blood, both preserve a layer the desktop target can remove. Precompiling only the bundled patches loses user-authored edits. Revisit a Wasm target only for an explicit browser distribution or a requirement to consume Wasm modules directly.

### 2. Removing Rust requires replacing the plugin hosts

Keep one child per device. Use Blood's [C ABI support](https://github.com/anomalyco/blood/blob/v0.0.19/docs/guide/ffi.md), [function-pointer representation](https://github.com/anomalyco/blood/blob/v0.0.19/std/ffi/cfn.blood) and typed indirect calls behind local adapters. Prove each platform separately.

- **CLAP:** read the loaded library's `clap_entry`, instantiate a gain device, negotiate buses, submit MIDI and automation, round-trip state, and reap a faulty child. Building a CLAP *test plugin* requires exporting an initialized data symbol. Blood's [header constant support](https://github.com/anomalyco/blood/blob/v0.0.19/compiler/emit/cdylib_header.blood#L172) alone does not establish that capability. Use vetted non-Rust CI fixtures until native export is proven.
- **VST3:** exercise the [factory and interface tables](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/plugins/host/vst3_abi.rs), calling conventions, reference counting, state streams, mapped MIDI, multiple buses and actual platform bundle loading. If direct bindings fail, try a narrow C ABI adapter or defer promotion. A packaged Rust executable would still violate the target.
- **CI and release:** replace Rust test plugins and protocol harnesses as well as the shipping hosts. A frozen audio track can keep a session usable during testing, but cannot establish live plugin parity.

### 3. Live playback and media

- **Playback:** retain the current C/miniaudio process for comparison, then choose Blood control with an unmodified miniaudio library or direct per-platform device bindings. Verify allocation-free callbacks, buffering, cancellation, device changes and underruns. An external player is a reduced fallback; it cannot validate transport swaps.
- **Media:** port WAV, metadata, resampling, wide FLAC decoding and analysis. Blood's [FLAC package](https://github.com/anomalyco/blood/blob/v0.0.19/pkg/flac/README.md) documents 16/24-bit mono/stereo. [Soundloop accepts more layouts](https://github.com/raufimusaddiq/soundloop/blob/381f247d5531446839d8bae8982cc57468af4630/studio/sfz.ts#L337). Keep local FFmpeg optional for SF3, AAC and MP3, or qualify replacements before removing those paths.
- **System services:** preserve real OS locks, trusted download roots, verified hashes, HTTPS and durable publication. Use audited providers while Blood's [security warnings](https://github.com/anomalyco/blood/blob/v0.0.19/.github/SECURITY.md) apply. Verify extracted archives on each target; Blood 0.0.19 lacks a published Windows compiler archive.

## Decision order

Bring the seven script checks and numeric patch probe into M0 as native Blood tests. In parallel, test one custom instrument and one CLAP gain plugin. Prioritize these over further host translation because they determine whether the architecture preserves sound and native integrations. A successful script run alone cannot authorize a platform switch. Require all release checks (the retired migration plan) and a clean build with the legacy toolchains absent.
