# Source provenance

Builds use pinned Blood packages and a pinned toolchain. Nothing is downloaded
by the app at run time unless a configured package registry is used.

## Plugin ABI declarations

The CLAP and VST3 hosts are written in Blood (`blood/claphost`,
`blood/vsthost`). Their ABI declarations, and the C11 declarations used only
by the test plugins (`clap_abi.h`
and `vst3_abi.h` in `blood/pluginhost/testdata/abi`), match the
published CLAP 1.2.6 binary headers and a clean-room MIT subset of the VST3 COM
ABI. They are project-local, not a vendored copy of the Steinberg SDK. Third-party
plugin binaries and sample libraries are separate from these declarations.

Time stretching is Soundloop's own code (`blood/warping`);
[Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)
is not used.

## CLAP 1.2.6

The declarations follow the [CLAP headers](https://github.com/free-audio/clap/tree/69a69252fdd6ac1d06e246d9a04c0a89d9607a17/include/clap).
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

## Blood compiler runtime and standard library

The native `soundloop` binary embeds the Blood 0.0.30 compiler runtime and standard
library from [anomalyco/blood](https://github.com/anomalyco/blood/tree/v0.0.30)
(commit `c28f09053cb2fdabfd3bd6ee6aa8222ad3614309`, MIT License, Copyright (c)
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
order PsychoScript, Blood, Blood Sound. The script compares staged files to the pinned
commits and refuses to overwrite changed or extra files.
On upgrade from Soundloop 0.2.9 or 0.2.10, `--fetch` also recognizes the
unmodified previous package sets before replacing them. Audio comes from
the same release as the compiler. The two previous Blood commits in the
upgrade check are used only to verify the old files.

| Staged path | Upstream repository and commit | Upstream path | Git object |
| --- | --- | --- | --- |
| `blood/pkg/psychoscript/src` | [anomalyco/psychoscript `aebf7d674d4c1467d543d125d1b00e3827797ac8`](https://github.com/anomalyco/psychoscript/tree/aebf7d674d4c1467d543d125d1b00e3827797ac8) | `blood/psychoscript/src` | tree `a549fefc89f3396514dd1fc735b355b427b5e8f5` |
| `blood/pkg/psychoscript/package.blood` | same | `blood/psychoscript/package.blood` | blob `a5d2cca25e09b9a5eef96c026e5274cb234bc488` |
| `blood/pkg/regex` | [anomalyco/blood `c28f09053cb2fdabfd3bd6ee6aa8222ad3614309`](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309) | `pkg/regex` | tree `d243d663725fcb42894ab23b0a7767c1ff0af51e` |
| `blood/pkg/verify` | same | `pkg/verify` | tree `888f16e463dab6e97eba01cd9bc8b7d87884149c` |
| `blood/pkg/audio` | same | `pkg/audio` | tree `cb97eba896f8bd5b3125ebe30111ee965336b358` |
| `blood/pkg/flac` | same | `pkg/flac` | tree `061ae7181c355f040ae8c01c816fe6c6a17c5430` |

The upstream repositories license their code under MIT (Copyright (c) 2026
Anomaly) via the same `LICENSE` blob
`66aed1269d38e8aa2c090fbe20c52775e0fa9b32`. The script copies that unmodified
`LICENSE` into each staged directory. Only the pure sources are staged; FFI,
host, and CLI packages are excluded. The old Blood Sound pin in the upgrade
check only identifies a pristine checkout from early 0.3.0 development.

### Blood Sound

`blood/pkg/sounds` uses [anomalyco/blood-sound main, 1 January 2027](https://github.com/anomalyco/blood-sound/tree/3b5b9b32494c6929ca154880a3291ee4499c14fa)
at `3b5b9b32494c6929ca154880a3291ee4499c14fa`. From `pkg/sounds` (tree
`8d8cf9f3bf470edd361dff429d56c4205251ca6b`) we stage the package manifest,
`core`, `dsp`, `phys`, `synth`, `voice`, `score`, `tests` and `verify`
(tree `eb93e64e275a22654f4879fc9d517e9cd53fce85`). Its MIT license is
identical to the included `blood-LICENSE.txt`. Credits and license links
for the fitted acoustic models and impulse responses are preserved in
[`blood-sound-THIRD-PARTY-NOTICES.md`](tools/notices/blood-sound-THIRD-PARTY-NOTICES.md),
shipped under `notices/`. The Studio front end, live hosts, charts and fonts
are excluded.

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

## Verifying the staged sources

`tools/blood-deps --check` compares `blood/pkg` with the pinned commits above.
On an upgrade, review the upstream diff and license, update these pins and run
the tests again.
