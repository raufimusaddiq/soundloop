# Working in this repository

These rules apply to every agent and subagent. When you start a subagent, tell it to read this file first.

## What Soundloop is

- A headless DAW for AI agents. Its core is scoring music and understanding it: agents write a score, render it, and judge the result from files, measurements and images. There is no app window and no live playback.
- Design every tool for an agent that cannot hear. Say where in the song something happens, on which track, how large it is and what to try next.
- Report what was measured and what it cannot prove. Never present a measurement as a judgement of taste.
- Keep answers small, consistent and repeatable: the same input gives the same output, and errors say how to fix the call.

## Where things are

- `blood/application` holds the commands and MCP server, `blood/catalog` the tool descriptions and schemas, `blood/renderer` the renderer. Every other folder in `blood/` is one package.
- `blood/claphost` and `blood/vsthost` are the plugin hosts. They are separate programs that the app looks for beside itself.
- `fixtures/blood` holds recorded expected values, `skills/soundloop` the playbooks for agents who make music, and `docs/dsp.md` the PsychoScript sound guide.

## Commands

- `tools/blood-deps --fetch` stages the pinned packages in `blood/pkg`. Run it once.
- `tools/build-blood` builds the app and both plugin hosts into `artifacts/`. On Windows run `pwsh -File tools/build-blood.ps1` instead. Rebuild them together: an old host beside a new app gives misleading results.
- `tools/check-blood` runs every test, check and lint. `--release` repeats the tests in the optimized build; only publishing runs it. While working, run `blood test PACKAGE/` from `blood/`.
- `tools/check-candidate` tests the finished program. Set `SOUNDLOOP_PEER` to a v0.1.0 binary to add the rollback tests.
- Pull requests are checked on Linux only. The macOS and Windows checks run on request: `gh workflow run macos --ref BRANCH`, `gh workflow run windows --ref BRANCH`. Say when a change touches macOS or Windows code and it has not run.
- When changing Blood versions, update `blood/workspace.blood`, `--build-info` in `blood/application/main.blood`, the Linux, macOS and Windows archive hashes in `tools/release-versions` and `THIRD_PARTY.md`. Run `tools/release-versions --check` to compare the workspace and app toolchain versions.

## Before writing Blood

1. Load the `blood` skill and read its language, traps and errors references.
2. Before changing speed, memory or ownership code, also run `blood guide perf` and `blood guide ownership`. For processes, layers and plugin hosts, run `blood guide effects` and `blood guide ffi`.
3. If the skill is not available, use `blood guide` and say so in your report.

## Use Blood first

- Before writing code, look for it in Blood: the language, `std`, then the upstream packages at our pinned version. Search with `blood map --sig` and the package sources. Use what is there; write new code only for what is missing, and say what you searched.
- Design for Blood: typed data, ownership and borrowing, reused buffers, whole-block processing, tasks and SIMD, with no JSON inside the engine.
- Use an upstream part only when results stay within the audio tolerance and it is no slower. Otherwise keep ours and record the measured reason.
- Take upstream code only from a release tag or the default branch, pinned to one commit in `tools/blood-deps` and unmodified. Improvements go in our packages.

## The product is native Blood

- Everything the app ships or starts is written in Blood, including the CLAP and VST3 hosts. It never calls Bun, Node, TypeScript, Rust or Wasm. C11 built with `clang` is used only for the synthetic test plugins in `blood/pluginhost/testdata`.
- PsychoScript is Blood too: scripts run on `blood/pkg/psychoscript`, and custom instruments and effects run on `blood/dspvm`. Never compile untrusted DSP source into a loadable native library; run it in the interpreter.
- Do not modify `blood/pkg`; it holds pinned upstream packages.

## Code

- No comments in new `.blood` files.
- Pass audio as typed `f32` buffers. Never turn samples into JSON numbers or base64.
- Render a song once per tool call and collect every needed track, bus and return in that pass. Never call the renderer in a loop over nodes.
- Do not decode audio when only its length or sample rate is needed, and keep one copy of identical audio.
- Unsupported or missing input returns a typed error. Never fill in a made-up zero, null or empty result.

## Tests

- Follow Blood's own testing instructions: run `blood guide testing` before writing tests. Use only `blood test` and Blood's `verify` package. Test names start with `native-`; seeded `Tape` tests, which cannot run in release builds, start with `generated-` or `timing-generated`.
- Decide what must always hold for our code, and test that the way Blood's guide describes.
- Use `verify.property` for rules that hold for any input, `verify.compare` for a fast path beside a simple one, and `verify.spec` for state such as undo, locks and caches.
- Existing expected values were recorded from the old TypeScript app, at commit `381f247d5531446839d8bae8982cc57468af4630` in git history. Never invent them or edit them to make a test pass.
- Audio must match the recorded values within 1e-6 per sample. Do not loosen the tolerance.
- Compare images as pixels and audio as samples. A different file id is never accepted without comparing the content.
- Test the hard case: audible audio, real note details, and the path a user takes through the tool, not only the inner function.
- Measure time and peak memory beside the previous release when you change rendering or loading, and name every case that got worse.
- Never commit audio: no audio files, and no samples or encoded audio (base64, hex, number arrays) inside fixtures or source. Generate test audio in the test from a score or formula, and record only hashes, lengths, measurements and short spot values.
- Tests write only to a temporary folder they create, never to a fixed path outside the repository.
- Keep test audio short and synthetic. Never play sound, and never load plugins installed on the machine.
- Finish with `blood test`, `blood check` and `blood lint`, with no lint warnings.

## Reporting

- Say that you loaded the `blood` skill, and list anything in your work that is not native Blood.
- List every gap, skipped case and mismatch with its measured size.
