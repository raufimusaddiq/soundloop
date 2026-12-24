# Working in this repository

These rules apply to every agent and subagent. When you start a subagent, tell it to read this file first.

## What Soundloop is

- A headless DAW for AI agents. Its core is scoring music and understanding it: agents write a score, render it, and judge the result from files, measurements and images. There is no app window and no live playback.
- Design every tool for an agent that cannot hear. Say where in the song something happens, on which track, how large it is and what to try next.
- Report what was measured and what it cannot prove. Never present a measurement as a judgement of taste.
- Keep answers small, consistent and repeatable: the same input gives the same output, and errors say how to fix the call.

## Before writing Blood

1. Load the `blood` skill and read its language, traps and errors references.
2. Before changing speed, memory or ownership code, also run `blood guide perf` and `blood guide ownership`. For processes, layers and plugin hosts, run `blood guide effects` and `blood guide ffi`.
3. If the skill is not available, use `blood guide` and say so in your report.

## Use Blood first

- Before writing code, look for it in Blood: the language, `std`, then the upstream packages at our pinned version. Search with `blood map --sig` and the package sources. Use what is there; write new code only for what is missing, and say what you searched.
- Do not translate TypeScript line by line. The legacy app defines what the result must be, not how the code is built. Design for Blood: typed data, ownership and borrowing, reused buffers, whole-block processing, tasks and SIMD, with no JSON inside the engine.
- Use an upstream part only when results stay within the audio tolerance and it is no slower. Otherwise keep ours and record the measured reason.
- Take upstream code only from its default branch, unmodified. Improvements go in our packages.

## The product is native Blood

- Everything the app ships or starts is written in Blood, including the CLAP and VST3 hosts. It never calls Bun, Node, TypeScript, Rust or Wasm.
- PsychoScript is Blood too: scripts run on `blood/pkg/psychoscript`, and custom instruments and effects run on `blood/dspvm`.
- Do not modify `blood/pkg`; it holds pinned upstream packages.
- `studio/` is the legacy app. Use it to read behaviour and record expected results. Leave it unchanged until the cutover in `BLOODYSOUND.md`.

## Code

- No comments in new `.blood` files.
- Pass audio as typed `f32` buffers. Never turn samples into JSON numbers or base64.
- Render a song once per tool call and collect every needed track, bus and return in that pass. Never call the renderer in a loop over nodes.
- Do not decode audio when only its length or sample rate is needed, and keep one copy of identical audio.
- Unsupported or missing input returns a typed error. Never fill in a made-up zero, null or empty result.

## Tests

- Follow Blood's own testing instructions: run `blood guide testing` before writing tests. Use only `blood test` and Blood's `verify` package, never tear. Test names start with `native-`.
- Do not port legacy or tear tests. Decide what must always hold for our code, and test that the way Blood's guide describes.
- Use `verify.property` for rules that hold for any input, `verify.compare` for a fast path beside a simple one, and `verify.spec` for state such as undo, locks and caches.
- Record expected values from the legacy app. Never invent them or edit them to make a test pass.
- Audio must match legacy within 1e-6 per sample. Do not loosen the tolerance.
- Compare images as pixels and audio as samples. A different file id is never accepted without comparing the content.
- Test the hard case: audible audio, real note details, and the path a user takes through the tool, not only the inner function.
- Measure time and peak memory beside legacy when you change rendering or loading.
- Native must use no more CPU time and no more peak memory than legacy on the same work. Name every case that does; it is unfinished, not an accepted gap.
- Check `origin/main` for new legacy changes before calling a feature complete, and port what changed.
- Never commit audio: no audio files, and no samples or encoded audio (base64, hex, number arrays) inside fixtures or source. Generate test audio in the test from a score or formula, and record only hashes, lengths, measurements and short spot values.
- Keep test audio short and synthetic. Never play sound, and never load plugins installed on the machine.
- Finish with `blood test`, `blood check` and `blood lint`, with no lint warnings.

## Reporting

- Say that you loaded the `blood` skill, and list anything in your work that is not native Blood.
- List every gap, skipped case and mismatch with its measured size.
