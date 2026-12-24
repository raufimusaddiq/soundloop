# Native source provenance

The native builds use checked-in headers. They do not fetch an SDK or
download a plugin at build time.

| Source | Origin and pinned revision | License and local identity |
| --- | --- | --- |
| [miniaudio.h](studio/audio/vendor/miniaudio.h) | [miniaudio 0.11.26](https://github.com/mackron/miniaudio/blob/877ea4a7c2601c7b0f2a44e83dfac42e6470fea6/miniaudio.h) by David Reid | MIT-0 option, license at the end of the header. Git blob `b8f61372d97c88b54b97227a5d1d60902726b8e4` |

## Signalsmith Stretch (not vendored)

[Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)
is a header-only C++ time-stretcher (MIT). It is **not** vendored in this
tree: building it to deterministic WASM needs a C++→WASM toolchain
(emscripten, or clang/zig with a wasm target), none of which is available
in the offline build environment (only `rustc` is on PATH, and the engine
must stay bit-identical across runs). `studio/warp.ts` therefore implements
its own variable-rate phase-locked vocoder behind the `setWarpBackend`
hook; a future native Signalsmith build can replace the built-in kernels
through that hook without touching callers, and would be pinned here with
its upstream revision and MIT license text at that point.

The plugin host/test ABI declarations ([clap_abi.rs](studio/plugins/host/clap_abi.rs)
and [vst3_abi.rs](studio/plugins/host/vst3_abi.rs)) are Cargo-free Rust
declarations matching the published CLAP 1.2.6 binary headers and a clean-room
MIT subset of the VST3 COM ABI. They are project-local, not a vendored copy of
the Steinberg SDK; no vendor/ header directories remain. The plugin hosts,
protocol test and test plugins build with `rustc --edition 2024 -O` (pure std,
no Cargo). See [host limitations](studio/plugins/INTEGRATION.md#not-implemented--limitations).
Third-party plugin binaries and sample libraries are separate from these declarations.

## CLAP 1.2.6

The Rust ABI follows the [CLAP headers](https://github.com/free-audio/clap/tree/69a69252fdd6ac1d06e246d9a04c0a89d9607a17/include/clap).
Their license notice is retained here:

MIT License

Copyright (c) 2021 Alexandre BIQUE

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## PsychoScript (npm dependency)

[PsychoScript](https://github.com/anomalyco/psychoscript) is the confined
JavaScript interpreter behind the DSL synth voices and compose scripts
(`studio/dsp/generate.ts`, `studio/compose.ts`, `studio/render.ts`). It is a
pinned npm dependency (`psychoscript@0.20.0` in bun.lock), not vendored
source, and carries its parser dependency
[acorn](https://github.com/acornjs/acorn) `8.16.0`. Both are MIT-licensed;
the full notices ship in `node_modules/psychoscript/LICENSE` and
`node_modules/acorn/LICENSE`:

MIT License

Copyright (c) 2026 Anomaly (PsychoScript)
Copyright (C) 2012-2022 by various contributors, see AUTHORS (acorn)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Blood compiler runtime and standard library

The native `soundloop` binary embeds the Blood 0.0.22 compiler runtime and standard
library from [anomalyco/blood](https://github.com/anomalyco/blood/tree/v0.0.22)
(commit `0d07ddcf89721ce27cff19f8a346029fc0f28937`, MIT License, Copyright (c)
2026 Anomaly). Its notices are kept unmodified in `tools/notices/` and staged under
`notices/` in the archive: `blood-LICENSE.txt`,
`blood-THIRD-PARTY-NOTICES.md` and `blood-UNICODE-LICENSE.txt`. The vendored
PsychoScript package is covered by the PsychoScript MIT notice in
`tools/notices/psychoscript-LICENSE.txt`.

## Vendored Blood sources

`tools/blood-deps` stages the native rewrite's third-party Blood packages into
the ignored `blood/pkg/` directory with `git archive`; no npm or Rust build
is involved. Use `tools/blood-deps --fetch` once, then `tools/blood-deps --check` offline.
Local Git repositories can also be supplied as positional arguments in the
order PsychoScript, Blood. The script compares staged files to the two pinned
commits and refuses to overwrite changed or extra files.

| Staged path | Upstream repository and commit | Upstream path | Git object |
| --- | --- | --- | --- |
| `blood/pkg/psychoscript/src` | [anomalyco/psychoscript `02a954549d25e0fe9feaaa66fe1cdd1566300155`](https://github.com/anomalyco/psychoscript/tree/02a954549d25e0fe9feaaa66fe1cdd1566300155) | `blood/psychoscript/src` | tree `7db376474200e9414c8fe3cb35c36c0aefd713cd` |
| `blood/pkg/psychoscript/package.blood` | same | `blood/psychoscript/package.blood` | blob `a5d2cca25e09b9a5eef96c026e5274cb234bc488` |
| `blood/pkg/regex` | [anomalyco/blood `0d07ddcf89721ce27cff19f8a346029fc0f28937`](https://github.com/anomalyco/blood/tree/0d07ddcf89721ce27cff19f8a346029fc0f28937) | `pkg/regex` | tree `f5db4d97c64cea3018f5ee42e60629c58ab8310b` |
| `blood/pkg/verify` | same | `pkg/verify` | tree `1b819405d81b4793aa7631f0d85ccca28b58be47` |

Both upstream repositories license these files under MIT (Copyright (c) 2026
Anomaly) via the same `LICENSE` blob
`66aed1269d38e8aa2c090fbe20c52775e0fa9b32`. The script copies that unmodified
`LICENSE` into each staged directory. Only the pure sources are staged; FFI,
host, and CLI packages are excluded.

MIT License

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Verifying the native sources

To check the pinned content, compare the following Git object ID with the table
above. Use Git objects rather than working-tree bytes so Windows line-ending
conversion cannot change the result.

```sh
git rev-parse HEAD:studio/audio/vendor/miniaudio.h
```

On an upgrade, compare the header or tree against the upstream commit,
review its license, update these pins, and rebuild the native fixtures.
