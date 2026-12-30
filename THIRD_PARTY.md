# Source provenance

Builds use pinned Blood packages and a pinned toolchain. Nothing is downloaded
by the app at run time unless a configured package registry is used.

## Plugin ABI declarations

The CLAP and VST3 hosts are written in Blood (`blood/claphost`,
`blood/vsthost`). Their ABI declarations, and the Rust declarations used only
by the test plugins (`clap_abi.rs`
and `vst3_abi.rs` in `blood/pluginhost/testdata/abi`), match the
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

The native `soundloop` binary embeds the Blood 0.0.28 compiler runtime and standard
library from [anomalyco/blood](https://github.com/anomalyco/blood/tree/v0.0.28)
(commit `c3b7430d145ebedb7248e0b92a86780d14c8c211`, MIT License, Copyright (c)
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
order PsychoScript, Blood. The script compares staged files to the pinned
commits and refuses to overwrite changed or extra files.

| Staged path | Upstream repository and commit | Upstream path | Git object |
| --- | --- | --- | --- |
| `blood/pkg/psychoscript/src` | [anomalyco/psychoscript `aebf7d674d4c1467d543d125d1b00e3827797ac8`](https://github.com/anomalyco/psychoscript/tree/aebf7d674d4c1467d543d125d1b00e3827797ac8) | `blood/psychoscript/src` | tree `a549fefc89f3396514dd1fc735b355b427b5e8f5` |
| `blood/pkg/psychoscript/package.blood` | same | `blood/psychoscript/package.blood` | blob `a5d2cca25e09b9a5eef96c026e5274cb234bc488` |
| `blood/pkg/regex` | [anomalyco/blood `c3b7430d145ebedb7248e0b92a86780d14c8c211`](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211) | `pkg/regex` | tree `cff302f673aea583d79c4c4aa047f7ce82659b01` |
| `blood/pkg/verify` | same | `pkg/verify` | tree `5a1baca339605d6cd1ab6b54a72b128d983a4c45` |
| `blood/pkg/audio` | [anomalyco/blood `1d74852ad7c01e6fd5e5c6adcb3b91ec65122101`](https://github.com/anomalyco/blood/tree/1d74852ad7c01e6fd5e5c6adcb3b91ec65122101/pkg/audio) | `pkg/audio` | tree `9e7732ebcef6405ff20f6c031962f0ed1c5d8c14` |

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

## Verifying the staged sources

`tools/blood-deps --check` compares `blood/pkg` with the pinned commits above.
On an upgrade, review the upstream diff and license, update these pins and run
the tests again.
