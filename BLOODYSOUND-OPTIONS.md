# Can Soundloop ship without Bun, TypeScript or Rust?

**Yes for the PsychoScript embedding tested here. Full workstation parity is still an engineering target.** This assessment covers Soundloop `381f247`, Blood 0.0.19 and PsychoScript `02a9545` on 23 December 2026. It informs the [migration plan](BLOODYSOUND.md) and [feature map](BLOODYSOUND-FEATURES.md).

## Pick the dependency boundary

| End state | What it allows | Consequence |
| --- | --- | --- |
| Blood core with legacy helpers | A compiled Bun helper or existing Rust hosts | Useful for comparisons. Packaging a helper still ships its runtime or implementation. This misses the target. |
| **Recommended: no Bun, Node, TS or Rust in the candidate build, tests or release** | Blood application and plugin workers, unmodified Blood dependencies, Clang/LLD, selected native libraries and OS services | Keep the same authored scripts. A C Wasm interpreter or miniaudio remains possible. Prove native plugin hosting and playback before switching. |
| All Soundloop implementation code in Blood | Only Blood source for the application, workers and tests; direct bindings to libraries supplied separately | Also replace the C monitor daemon and any project-specific C adapters. Test callback, threading and plugin ABI support on each OS. |
| No third-party native libraries | Blood DSP, media and script processing; only necessary OS interfaces | Requires more work for devices, codecs and secure package downloads. An offline subset can be useful early. It cannot count as feature-complete while any existing function is missing. |

“Unmodified upstream” means no local compiler, interpreter or library patches. It still allows a Soundloop-owned adapter using public APIs. The 26 **musical patches** are user-facing PsychoScript source data. Keep them, their names and the exact source pinned in revisions. A user's external plugin may itself use any implementation language; the build restriction covers the software Soundloop supplies.

## What was verified

The latest [npm release, 0.20.0](https://github.com/anomalyco/psychoscript/releases/tag/v0.20.0), matches `bun.lock`. The Blood implementation landed [after that tag](https://github.com/anomalyco/psychoscript/pull/386). [PR 447](https://github.com/anomalyco/psychoscript/pull/447) exported embedding helpers and updated the implementation for Blood 0.0.19. Pin the exact [development commit](https://github.com/anomalyco/psychoscript/tree/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood) until a compatible release is verified.

An isolated Linux x86-64 workspace used the upstream [`psychoscript` core](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/package.blood) with its manifest and source unchanged. Its runtime has `caps: []` and no FFI. The upstream Rust embedder, C trampoline, OS host and CLI were excluded. The test host supplied `ps.Host`, `ps.InternalSecrets` and a clock. Bun generated two expected JSON files separately. The final `blood test app/ --engine native` run used `BLOOD_NO_VERDICT_CACHE=1` and a restricted PATH without Bun, Node, tsc, rustc or Cargo.

| Native probe | Observed result |
| --- | --- |
| [house.js](studio/house.js) | Returned JSON matched the existing application byte for byte. |
| [drop.js](studio/drop.js) | Same result with a test adapter implementing 4/4 bar conversion and the four chord shapes in this score. This also exercised `await` on host results. |
| [26 DSP sources](studio/dsp/patches) | All compiled via `ps.compile_script`. This tests general PsychoScript syntax and bytecode compilation only. The audio functions were never invoked. |
| `score` and `review` | A script could read both host-supplied objects. |
| Unknown helper | An unregistered `music` call failed as expected. |
| Namespace inspection | **Compatibility gap:** the Blood namespace returned `[]` for `Object.keys(music)` and `"function"` for `typeof music.missing`. The current host returned 18 names and `"undefined"`. Both returned 30,720 for `music.bar(9)`. |
| Explicit music object | A test prelude installing a plain object for `bar` and `chord` restored key enumeration and missing-property semantics for those two helpers. Calls worked. |

All seven probes completed. The enumeration probe measured a difference; it did not assert equivalence. No audio was rendered. Neither the other helpers nor the full language, DSP, plugin and OS compatibility suites have been validated.

### Reproduce the embedding

1. Pin PsychoScript `02a954549d25e0fe9feaaa66fe1cdd1566300155`. Stage its `blood/psychoscript/{package.blood,src}` byte-for-byte. Stage `pkg/regex` and its test dependency `pkg/verify` at Blood `2d107f137191b2c89b36998034017627a48fbf34` as specified by [deps.sh](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/deps.sh). Preserve licenses and check provenance. The core expects a workspace sibling named `regex`; a bare Git dependency on the subfolder alone is unverified.
2. Use consumer workspace members `psychoscript`, `pkg/*` and `app`. The app depends on `psychoscript` with `caps: []`; the test harness needs only filesystem access for fixtures and a clock. Neither service is exposed to submitted code through `ps.Std`.
3. Execute each score with [`ps.run_pure`](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/api.blood#L933) in a fresh VM. Bind the returned value as `score` in a second VM, run `return JSON.stringify(score)` and compare to the recorded `readScore` result. Compile each patch separately and require exactly 26 successes.
4. Extend the test adapter to all 18 functions in [compose.ts](studio/compose.ts). Check ordinary object behavior, helper aliases, error locations, CRLF, argument coercion and synchronous/awaited calls. A prelude must preserve user line numbers, strict-mode directives and the permitted global surface. Test a public upstream object-binding API if one becomes available.
5. Set budgets explicitly. The [Blood defaults](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/diagnostic.blood#L242) include 256 KiB source and depth 256. Compare with the npm host’s depth 32, the 2 MiB compose input/output limits and 1 s timeout. Check the separate [generator](studio/dsp/generate.ts) limits. Verify logs, result sizes and oversized-value handling independently. Run in an isolated Blood worker if a trap must leave the editor alive.

## What still has to be built

### 1. Custom DSP has two independent decisions

Soundloop's [compiler](studio/dsp/compiler.ts) and [modeling helpers](studio/dsp/modeling.ts) consume `parseProgram` syntax trees. The upstream Blood [parser](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/parser/stmt.blood#L1634) and [compiled representation](https://github.com/anomalyco/psychoscript/blob/02a954549d25e0fe9feaaa66fe1cdd1566300155/blood/psychoscript/src/compiler/compiled.blood#L14) are private. Its public VM cannot supply those trees today.

- **Parsing:** implement the restricted DSP grammar in Blood, or adopt a public upstream syntax API if one ships. Preserve source locations, normalized loops, recursion rejection, parameter metadata, memory layout and per-chunk work bounds. Avoid depending on private fields.
- **Execution A:** lower the validated tree to bounded numeric instructions and process blocks in Blood. This avoids a separate Wasm runtime. Benchmark voice count, table reads, transient notes and latency before choosing it.
- **Execution B:** port the [Wasm emitter](studio/dsp/wasm.ts) and use a C engine such as [WAMR](https://github.com/bytecodealliance/wasm-micro-runtime/tree/e2666d712d07d3a156f040659eb1751d7f3f0ba6) through Blood FFI. Only accept modules generated by the checked compiler. Keep fixed memory, the seven math imports, `process(frames)`, array traps and zero OS imports. Review the selected build's dependencies and license. This preserves the current module boundary and adds a native dependency.
- **Execution C:** implement only the emitted Wasm subset in Blood. This retains module compatibility but adds a second interpreter and validation workload. Choose it only if a consumer actually needs the Wasm bytes and native dependencies are forbidden.

First compare `fm_ep`, `morph_wavetable` and `tape_wobble` against recorded reference samples, including split blocks, reset, a one-frame note burst and excessive work. Then require all patches plus user-authored positive and negative cases. Port the independent [stock kernels](studio/dsp/kernels.ts) from their numeric reference paths. Do not run the general JS VM per sample.

### 2. Removing Rust requires replacing the plugin hosts

Keep one child per device. Use Blood's [C ABI support](https://github.com/anomalyco/blood/blob/v0.0.19/docs/guide/ffi.md), [function-pointer representation](https://github.com/anomalyco/blood/blob/v0.0.19/std/ffi/cfn.blood) and typed indirect calls behind local adapters. Prove each platform separately.

- **CLAP:** read the loaded library's `clap_entry`, instantiate a gain device, negotiate buses, submit MIDI and automation, round-trip state, and reap a faulty child. Building a CLAP *test plugin* requires exporting an initialized data symbol. Blood's [header constant support](https://github.com/anomalyco/blood/blob/v0.0.19/compiler/emit/cdylib_header.blood#L172) alone does not establish that capability. Use vetted non-Rust CI fixtures until native export is proven.
- **VST3:** exercise the [factory and interface tables](studio/plugins/host/vst3_abi.rs), calling conventions, reference counting, state streams, mapped MIDI, multiple buses and actual platform bundle loading. If direct bindings fail, try a narrow C ABI adapter or defer promotion. A packaged Rust executable would still violate the target.
- **CI and release:** replace Rust test plugins and protocol harnesses as well as the shipping hosts. A frozen audio track can keep a session usable during testing, but cannot establish live plugin parity.

### 3. Live playback and media

- **Playback:** retain the current C/miniaudio process for comparison, then choose Blood control with an unmodified miniaudio library or direct per-platform device bindings. Verify allocation-free callbacks, buffering, cancellation, device changes and underruns. An external player is a reduced fallback; it cannot validate transport swaps.
- **Media:** port WAV, metadata, resampling, wide FLAC decoding and analysis. Blood's [FLAC package](https://github.com/anomalyco/blood/blob/v0.0.19/pkg/flac/README.md) documents 16/24-bit mono/stereo. [Soundloop accepts more layouts](studio/sfz.ts#L337). Keep local FFmpeg optional for SF3, AAC and MP3, or qualify replacements before removing those paths.
- **System services:** preserve real OS locks, trusted download roots, verified hashes, HTTPS and durable publication. Use audited providers while Blood's [security warnings](https://github.com/anomalyco/blood/blob/v0.0.19/.github/SECURITY.md) apply. Verify extracted archives on each target; Blood 0.0.19 lacks a published Windows compiler archive.

## Decision order

Bring the seven checks into M0 as native Blood tests. In parallel, test one custom instrument and one CLAP gain plugin. Prioritize these over further host translation because they determine whether the architecture preserves sound and native integrations. A successful script run alone cannot authorize a platform switch. Require all [release checks](BLOODYSOUND.md#m6--release-and-rollback) and a clean build with the legacy toolchains absent.
