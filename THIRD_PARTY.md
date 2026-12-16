# Native source provenance

The native builds use checked-in headers. They do not fetch an SDK or
download a plugin at build time.

| Source | Origin and pinned revision | License and local identity |
| --- | --- | --- |
| [miniaudio.h](studio/audio/vendor/miniaudio.h) | [miniaudio 0.11.26](https://github.com/mackron/miniaudio/blob/877ea4a7c2601c7b0f2a44e83dfac42e6470fea6/miniaudio.h) by David Reid | MIT-0 option, license at the end of the header. Git blob `b8f61372d97c88b54b97227a5d1d60902726b8e4` |
| [CLAP headers](studio/plugins/vendor/clap/clap) | [free-audio/clap 1.2.6](https://github.com/free-audio/clap/tree/69a69252fdd6ac1d06e246d9a04c0a89d9607a17/include/clap) | [MIT](studio/plugins/vendor/clap/LICENSE). Git tree `93caac368c0b1e9febcf517396ab263311773ade`, license blob `428a3e5b22018cb0bf2342609936c4c36b12085e` |

The [VST3 ABI declarations](studio/plugins/vendor/vst3/vst3_abi.h) are
project-local, not a vendored copy of the Steinberg SDK. The header
identifies itself as a clean-room subset licensed under [MIT](LICENSE).
See [host limitations](studio/plugins/INTEGRATION.md#not-implemented--limitations).
Third-party plugin binaries and sample libraries are separate from these headers.

To check the pinned content, compare the following Git object IDs in order
with the table above. Use Git objects rather than working-tree bytes so
Windows line-ending conversion cannot change the result.

```sh
git rev-parse HEAD:studio/audio/vendor/miniaudio.h HEAD:studio/plugins/vendor/clap/clap HEAD:studio/plugins/vendor/clap/LICENSE
```

On an upgrade, compare the header or tree against the upstream commit,
review its license, update these pins, and rebuild the native fixtures.
