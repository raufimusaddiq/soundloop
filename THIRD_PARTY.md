# Native source provenance

The native builds use checked-in headers. They do not fetch an SDK or
download a plugin at build time.

| Source | Origin and pinned revision | License and local identity |
| --- | --- | --- |
| [miniaudio.h](studio/audio/vendor/miniaudio.h) | [miniaudio 0.11.26](https://github.com/mackron/miniaudio/blob/877ea4a7c2601c7b0f2a44e83dfac42e6470fea6/miniaudio.h) by David Reid | MIT-0 option, license at the end of the header. Git blob `b8f61372d97c88b54b97227a5d1d60902726b8e4` |

The plugin host/test ABI declarations ([clap_abi.rs](studio/plugins/host/clap_abi.rs)
and [vst3_abi.rs](studio/plugins/host/vst3_abi.rs)) are Cargo-free Rust
declarations matching the published CLAP 1.2.6 binary headers and a clean-room
MIT subset of the VST3 COM ABI. They are project-local, not a vendored copy of
the Steinberg SDK; no vendor/ header directories remain. The plugin hosts,
protocol test and test plugins build with `rustc --edition 2024 -O` (pure std,
no Cargo). See [host limitations](studio/plugins/INTEGRATION.md#not-implemented--limitations).
Third-party plugin binaries and sample libraries are separate from these declarations.

To check the pinned content, compare the following Git object ID with the table
above. Use Git objects rather than working-tree bytes so Windows line-ending
conversion cannot change the result.

```sh
git rev-parse HEAD:studio/audio/vendor/miniaudio.h
```

On an upgrade, compare the header or tree against the upstream commit,
review its license, update these pins, and rebuild the native fixtures.
