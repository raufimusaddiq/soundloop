# Soundloop plugin integration

> History: these notes describe the plugin bridge of the legacy TypeScript app, which
> was removed. Paths, commands and APIs below exist only at commit
> `381f247d5531446839d8bae8982cc57468af4630`. The current app is in
> `blood/`; see the [reference](../../REFERENCE.md).

## Architecture

```text
main thread (Bun)                      worker thread                child process
Device.process (sync)  --SAB/Atomics--> PluginWorker  --stdin/stdout-->  clap-host (Rust)
  Atomics.wait/notify     bridge          Bun.spawn        newline JSON   or vst3-host (Rust)
                                          child process    + binary audio  native plugin
```

- One native host process **and** one worker thread per plugin device instance.
  A crash or hang kills only that child; the Bun process and other plugins survive.
- Control messages are newline-delimited JSON. Plugin state is bounded by
  `STATE_MAX_BYTES = 64 MiB` raw. States up to `STATE_INLINE_MAX = 256 KiB`
  travel base64 inline in the JSON line, so native `MAX_LINE`, bridge
  `REQ_MAX`/`RESP_MAX` and worker line limits stay small
  (`STATE_B64_MAX + 64 KiB`, ~415 KiB) and `read_line` never balloons. Larger
  states move as raw binary files in a per-worker private temp dir
  (`PluginWorker.stateDir`, `soundloop-state-<pid>-<rand>` under the OS temp dir,
  passed to the host as `SOUNDLOOP_STATE_DIR`): `save_state {file}` replies
  `{stateFile, bytes}`, `load_state {file}` reads it. The host only opens bare
  file names (`[A-Za-z0-9._-]`, no leading dot, no separators) inside that dir.
  Files are deleted right after each transfer and the dir is removed on
  dispose, timeout, crash and worker exit. Anything over 64 MiB is
  `STATE_TOO_LARGE` (save) or `STATE_TOO_LARGE` before reaching the host (load).
  Process audio is a length-prefixed binary frame on the same pipes:
  request `[u32 LE byteLen][main L][main R]([sidechain L][sidechain R] when
  `"sc":1`)`, response `[u32][L][R]` for each of the first `outBuses` output
  buses (default 1: byte-for-byte the legacy single-bus frame).
- Main <-> worker transport is a fixed SharedArrayBuffer (`protocol.ts`):
  24-word control block (status, request/response lengths, send time, child
  pid, worker phase timestamps, and the worker-liveness words below), one
  sequentially-reused request/response JSON region
  (~415 KiB, an inline state in base64), and 8 stereo pairs of 4096-frame audio
  (pair 0 = main in/out, pair 1 = sidechain in, pair b = output bus b). Bounded, reused, no per-block allocation on the
  transport path. Request and response share the region because the main thread
  blocks until it reads the response and the worker decodes the request before
  writing the response. Keeping the SAB (~0.7 MiB total) below Bun/JSC's large
  shared-array threshold avoids worker event-loop wake stalls under CPU load
  (the old ~11.3 MiB two-region SAB intermittently stalled timers/stdio for
  seconds; splitting into two 5.7 MiB SABs still stalled, total size matters).
  Control words carry per-block send timestamp, child pid, and worker phase
  timestamps for timeout/crash diagnostics.
- The worker owns the host child via Node child_process streams (not Bun
  ReadableStream pipes, which can stall a read while the main thread is in
  `Atomics.wait`). One child-exit subscription per child; every exit path
  (dispose, timeout, crash, protocol error) kills and reaps the child before
  replying. `PluginError.message` includes the observed bridge state and, for
  crashes, child exit code/signal plus stderr tail with absolute paths redacted
  (`<path>`).
- `Device.process(left, right, context)` is **synchronous**, matching
  `studio/devices.ts`. The main thread copies the block into the SAB, sets the
  status word, and blocks in `Atomics.wait`; the worker thread performs async
  pipe I/O (`Bun.spawn`) and wakes it with `Atomics.notify`. Measured overhead:
  **~70 µs per 256-frame block** (48 kHz, stereo; includes both SAB copies,
  worker roundtrip and plugin DSP for the test plugins). `bounce.ts` can call
  `device.process(L, R, ctx)` unchanged; no `await` hook is needed.
- Timeout budgets are separate: startup/activation (`spawn`, `init`,
  `activate`) use `startupTimeoutMs` (default 30000 ms, generous for
  fork/exec/dlopen/init under load), while per-block/control calls use
  `timeoutMs` (default 2000 ms). Both deadlines are measured from request send
  (`C_SENT_AT`); the worker subtracts elapsed send-to-dequeue time from its
  timer. A timed-out child is SIGKILLed and `PluginError { code:
  "PLUGIN_TIMEOUT" }` is thrown. A crash is only reported as `PLUGIN_CRASHED`
  when the child exit/signal was observed; pipe/protocol errors with a live
  child are `PLUGIN_PROTOCOL_ERROR`. Every `PLUGIN_CRASHED`/`PLUGIN_TIMEOUT`
  message includes observed evidence: child exit code/signal or `child still
  alive (pid N)` (plus `, killed` when killed), bridge status value, and
  elapsed ms per phase (`phase=...`, `elapsedMs=...`, `phase writeMs=...`,
  `phase awaitMs=...` / worker phase timestamps). Under this host's `apport`
  core-dump handler a SIGSEGV child is reaped after ~1.1 s; keep `timeoutMs`
  above that for crash tests (default 2000 ms works), or lower it deliberately
  to get a timeout.
- Worker-**thread** liveness. A blocked `Atomics.wait` also blocks the main
  event loop, so the `Worker` `exit` / `error` / `messageerror` events cannot be
  delivered while a call is in flight (they only record diagnostics and make the
  *next* call refuse before sending). An in-flight call is protected through
  shared memory instead (`C_WORKER_STATE`, `C_HEARTBEAT`, `C_EXIT_CODE`):
  1. **Exit announcement.** The worker's `process.on("exit")` hook (runs for
     `process.exit`, an uncaught exception under plain Bun, a failed serving
     loop, or a natural end) stores `WS_EXITED` and the exit code, fails the
     in-flight request with a real `PLUGIN_CRASHED` response (reason included,
     paths redacted, when it was recorded) and notifies the waiter, so the
     blocked call returns within milliseconds instead of at its deadline.
  2. **Bounded wait slices.** The wait is cut into 100 ms slices; each slice
     re-reads the worker state. `WS_BOOTING` for longer than `workerBootMs`
     (default 10 s, measured from construction) fails with `PLUGIN_CRASHED` "did
     not start" (a worker entry that is missing or fails to load can send no
     signal at all). `WS_READY` with no heartbeat for `workerStallMs` (default
     5 s) fails with `PLUGIN_TIMEOUT` "unresponsive". The worker bumps the
     heartbeat on every phase change and every 100 ms while its event loop turns.
  3. **Request deadline** (`timeout + 2 s`), unchanged, as the final backstop.

  Every such failure retires the worker: child SIGKILLed once (the pid word is
  cleared so a recycled pid is never signalled again), thread terminated, state
  dir removed. Later calls fail at once with `PLUGIN_CRASHED ... plugin worker
  unavailable`, and `dispose()` skips the 1.5 s quit handshake. Child crashes
  and hangs are still detected by the worker thread itself, as above.
  Limits: `worker.terminate()` and any death that bypasses `process` exit hooks
  announce nothing, so they are bounded only by the stall/boot windows (or the
  request deadline when that is shorter: with the defaults a per-block call has
  a 4 s deadline, below the 5 s stall limit, so a silently dead worker during
  `process()` is still reported as `PLUGIN_TIMEOUT` at 4 s; the windows matter
  for `init`/`activate`/state calls and for larger `timeoutMs`). Stall detection
  assumes a live worker's event loop turns at least every `workerStallMs`; a
  thread starved for longer is reported as `PLUGIN_TIMEOUT` and retired, so tune
  `workerStallMs` on very overloaded hosts. Under `bun test` an uncaught
  exception in a worker thread does not reach its `uncaughtException` handler:
  the exit hook still fails the call fast, but with the generic "worker thread
  ended (exit code 0)" reason instead of the recorded one.

### Hosted CLAP surface

`host/clap_host.rs` (Cargo-free Rust, pure `std`, compiled with `rustc --edition 2024 -O`) implements `clap_plugin_entry` loading, `clap_plugin_factory`,
the core `clap_plugin` lifecycle and queries these extensions:
`clap.params` (ids, names, modules, ranges, defaults, values, stepped choices,
automatable/hidden/readonly flags, flush), `clap.state` (save/load as bounded
base64 streams inline, binary temp files up to 64 MiB), `clap.latency`,
`clap.audio-ports` (reports all ports plus `audioInBuses`/`audioOutBuses`
summaries; processes main + sidechain inputs and up to 8 stereo/mono outputs), `clap.note-ports` (reports plus
CLAP note events), and `clap.tail` (existence reported; not rendered).

`process` accepts the score-style events from `DeviceContext.events`
(`{offset, pitch, velocity, durationFrames}`). Same-block note-offs are emitted
in the current event list (only future offs are queued), with matching note
IDs, so output is block-size invariant. Pending parameter changes are applied
with a PARAM_VALUE flush before the block.

Supported audio layouts: a main input plus an optional sidechain input (at most
2 input ports) and 1..8 output ports (`MAX_OUT_BUSES = 8`), every port mono or
stereo. Other layouts (>2 inputs, >8 outputs, >2 channels per port, no output)
are rejected: scan records the plugin with `status: "unsupported"` and
`reason`, and activation returns `UNSUPPORTED`. Scan, `plugins.list` and
`plugins.describe` report `ports.audioInBuses {count, names, hasSidechain}` and
`ports.audioOutBuses {count, names}`.

Multi-bus use from a score:
- **Sidechain**: a plugin device with `key: {track|bus|return, tap}` gets that
  node's signal on input bus 1 (silence while the key is inactive); validation
  rejects a `key` on a plugin without a second input bus. Without a `key` the
  host feeds bus 1 zeros.
- **Multi-out**: `DeviceContext.aux` (`Map<busIndex 1..7, [L, R]>`) receives the
  auxiliary output buses; `bounce.ts` exposes them as taps
  `auxTapId(deviceId, bus)` = `aux:<deviceId>#<bus>` (bounceDetailed /
  analyzeTaps). Bus 0 stays the device's normal output, so single-bus plugins
  and renders without aux taps send no extra fields and no extra bytes.
  Aux taps are not routed into other tracks (shortcut: tap only; upgrade to
  graph edges if aux buses must feed the mixer).
`unsupportedPortLayout(ports)` in `scan.ts` mirrors the `check_layout` rule in
`host/clap_host.rs` and records that reason.

The plugin hosts, protocol test, and test plugins are **Cargo-free Rust**: pure
`std`, no `Cargo.toml`/`Cargo.lock`, compiled directly with
`rustc --edition 2024 -O` (or `--crate-type cdylib` for `.clap`/`.vst3`).
Detection checks Rust 1.85+ and compiles and links a small program. The cache
key includes `rustc --version --verbose` so toolchain upgrades at the same
path invalidate old binaries. Restart the host after changing compilers.
The CLAP 1.2.6 and clean-room VST3 ABI declarations live in
`host/clap_abi.rs` and `host/vst3_abi.rs`. `studio/audio/` (`monitor-daemon.c`
+ `miniaudio.h` + `studio/audio/build.ts`) deliberately stays on C/miniaudio
with the existing C compiler detection.

## Files

| File | Purpose |
|---|---|
| `host/clap_host.rs` | Cargo-free Rust CLAP host worker; bounded JSON parser, 64 MiB state (inline <= 256 KiB, else temp file), multi-bus layout check, Win32 `LoadLibraryW`/`SetErrorMode`/binary stdio, POSIX `dlopen` |
| `host/clap_abi.rs` | exact `#[repr(C)]` CLAP 1.2.6 ABI structs/constants for the host and test plugins |
| `host/host_common.rs` | pure-`std` JSON parser/serializer, base64, bounded line + binary frame I/O, state-file transfer, RAII `Library` |
| `host/vst3_abi.rs` | clean-room MIT subset of the VST3 COM binary ABI (`FUnknown`, `IPluginFactory` through `IPluginFactory3` including Unicode class info, `IComponent`, `IAudioProcessor`, `IEditController`, `IParameterChanges`, `IEventList`, `IBStream`, `ProcessData`, `ProcessContext`, ...); x64/POSIX vtable layout |
| `host/vst3_host.rs` | Cargo-free Rust out-of-process VST3 host (`vst3-host.exe`); same newline-JSON + float32 frame protocol as `clap-host` (`ping list init activate deactivate reset params get_param set_param process save_state load_state quit`; `list_presets` reports unsupported and `load_preset` returns `UNSUPPORTED`); loads `.vst3` via `LoadLibraryW` + `InitDll`/`GetPluginFactory`/`ExitDll` (Windows) or `dlopen` + `ModuleEntry`/`ModuleExit` (Linux) or `dlopen` + a retained `CFBundleRef` + mandatory `bundleEntry`/`bundleExit` (macOS, see limitations); accepts a bundle directory or its module file; param values on the wire are plain values, converted to normalized `IParameterChanges`; CC/pitch bend go through `IMidiMapping` |
| `host/protocol_test.rs` | cross-platform Rust protocol tests built by `make test` / `buildProtocolTest()` via `std::process::Command` pipes |
| `test-plugins/testsynth.rs` | `soundloop.testsynth` poly saw+SVF, params cutoff(1), resonance(2), attack(3), release(4) |
| `test-plugins/testgain.rs` | `soundloop.testgain` gain dB(1), 64-sample delay, latency ext = 64 |
| `test-plugins/manyparams.rs` | `soundloop.manyparams` passthrough effect with 70 params (Unpaged metadata test); param 3 = check-mode switch (see below) |
| `test-plugins/crash.rs` | `soundloop.crash` passthrough; param crash(1)=1 aborts, hang(2)=1 spins forever |
| `test-plugins/scancrash.rs` | `soundloop.scancrash` aborts during `init` for blocklist tests |
| `test-plugins/badlayout.rs` | `soundloop.badlayout.*` unsupported port layouts (3 inputs, 6 channels) |
| `test-plugins/testmulti.rs` | `soundloop.testmulti` 2 stereo inputs (main + sidechain ducking) / 3 stereo outputs (110/440/1760 Hz tones), params Duck(1), StateKiB(2) for large deterministic state |
| `test-plugins/badinit.rs` | `entry_init` fails and `entry_deinit` aborts if wrongly called |
| `test-plugins/badversion.rs` | incompatible CLAP version and aborting deinit/init |
| `test-plugins/vst3/testgain.rs` + `vst3_testplug.rs` | `testgain.vst3` bundle: stereo gain (param 1, -60..24 dB, CC7 mapped), IBStream state, zero latency |
| `test-plugins/vst3/testcrash.rs` + `vst3_testplug.rs` | `testcrash.vst3` bundle: passthrough; param 1 = native crash, param 2 = hang |
| `Makefile` | manual Cargo-free rustc build (`make`, `make vst3`, `make test`) |
| `build.ts` | `buildPlugins({cacheDir})` compiles `clap-host` (`clap-host.exe` on Windows), `vst3-host`, and all `.clap`/`.vst3` test plugins directly with `rustc --edition 2024 -O` into `.soundloop/plugins-build` by default; digest of Rust sources+platform+rustc skips rebuilds and shares a content-addressed cache; exports `hasPluginCompiler`, `hasRustCompiler`, `detectRustCompiler`, plus C detection (`hasCCompiler`, `detectCompiler`) kept for `studio/audio/build.ts`; `HOST_BINARY_NAME`, `VST3_HOST_BINARY_NAME`, `hostPathFor(format, hostPath)`, `vst3BundleBinary`, `buildProtocolTest` |
| `scan.ts` | `scanPlugins(opts)` scans CLAP dirs with a worker + timeout per binary; canonicalizes (realpath) every directory/binary and rejects escapes/`..` (blocklist with sanitized reason); marks unsupported port layouts `status:"unsupported"`; probes `.vst3` bundles through the sibling `vst3-host` with the same init/activate/deactivate sequence (`vst3:<class id hex>`, `path` = the module binary inside the bundle, digest of that file; falls back to `unsupported` "discovery only" when `vst3-host` is not built); `.lv2` stays discovery-only; exports `assertTrustedBinary(path, roots)`; `readInventory`, `listPlugins`, `writeInventoryAtomic` |
| `client.ts` | `PluginWorker`, `PluginError`, `createPluginDevice`; synchronous `Device`-shaped plugin device; verifies trusted roots + actual binary digest before every open; `verifyBinary()` on device |
| `protocol.ts` | SAB layout, bridge limits and shared metadata types |
| `worker.ts` | worker-thread bridge owning one `clap-host` or `vst3-host` child |
| `describe.ts` | `describePlugin(id, {query, offset, limit, inventory?, hostPath?, pinnedDigest?, trustedRoots?, deviceId?})` paged parameter description; `describePluginAll(...)` internal unpaged metadata API (all params, each with `readonly` and `writable`) |
| `state.ts` | `captureState`, `restoreState`, `stateHash`, `storeStateObject`, `readStateObject` (sha256 content-addressed) |
| `score.ts` | score-side plugin device contract validator + automation helpers |

## Integration API

### Build & scan

```ts
import { buildPlugins, defaultHostPath, hasPluginCompiler } from "./plugins/build.ts"
import { scanPlugins, readInventory, listPlugins } from "./plugins/scan.ts"

if (hasPluginCompiler()) buildPlugins()           // Cargo-free rustc; default .soundloop/plugins-build
const inv = await scanPlugins({                     // writes .soundloop/plugins/inventory.json atomically
  hostPath: defaultHostPath(),                     // optional (clap-host / clap-host.exe)
  extraDirs: [],                                   // extra CLAP dirs (OS defaults + CLAP_PATH split by path.delimiter)
  // trustedRoots: [trustedDir],                   // optional extra constraint; default = search dirs
  timeoutMs: 2000,
})
const page = listPlugins(inv, { query: "synth", format: "clap", kind: "instrument", offset: 0, limit: 50 })
```

Inventory entry shape (`PluginInventoryEntry`): CLAP entries are
`{ id: "clap:<plugin id>", format: "clap", status: "ok", name, vendor, version,
path, kind: "instrument"|"effect", headless: true, binaryDigest: sha256hex,
ports, params: {count}, latency }`. VST3 entries have the same shape with
`id: "vst3:<32-hex class id>"` and `format: "vst3"` (class ids are byte-order
specific to the platform ABI, so a score pinning one is per-OS). LV2 entries are
`{ id: "lv2:<uri>", format: "lv2", status: "unsupported", ..., reason }`
(`lilv` + LV2 headers needed). `inventory.trustedRoots` also lists the VST3
roots that contributed bundles.

VST3 dispatch reuses the CLAP path unchanged: `resolveVerified` (trusted roots +
digest pin) -> `PluginWorker` (SAB + worker thread + crash/hang isolation +
freeze) with `hostPathFor("vst3", hostPath)` selecting `vst3-host` next to
`clap-host`. Only the child binary differs.
Crashed/hung binaries are not listed as plugins and appear in `blocklist`
(`{ path, format, binaryDigest, reason }`).

CLI/MCP wiring: `plugins.scan` -> `scanPlugins`; `plugins.list` -> `listPlugins`;
`plugins.describe` -> `describePlugin`; `plugins.state` -> `captureState` /
`storeStateObject`; `plugins.presets` / `plugins.presetLoad` -> host
`list_presets` / `load_preset` (CLAP only). The `freeze` / `thaw` tools are
implemented in `host.ts`: freeze renders the track's post-insert tap through the
normal renderer into a `stock.sampler` asset (see [Freeze / determinism](#freeze--determinism)).

### Describe

```ts
import { describePlugin } from "./plugins/describe.ts"
const d = describePlugin("clap:soundloop.testsynth", {
  inventory: inv, query: "cut", offset: 0, limit: 50, hostPath,
})
// d.params: [{ id:"1", name:"Cutoff", module:"Filter", min:20, max:20000,
//              default:4000, current:4000, stepped:false, choices:null,
//              automatable:true, hidden:false, readonly:false }]
// d.total, d.offset, d.limit, d.latency, d.ports, d.extensions, d.kind
```

Query is a case-insensitive substring over `id`, `name`, `module`. Unsupported
entries throw `PluginError` with `code: "UNSUPPORTED"`; unknown ids throw
`"NOT_FOUND"`. Parameter IDs are always the stable CLAP id as a string.
Every param includes `readonly: boolean` and `writable: boolean` (`!readonly`).

Internal unpaged metadata API (use this for validation/automation, not the
50-item paged `describePlugin`):

```ts
import { describePluginAll } from "./plugins/describe.ts"
const meta = describePluginAll("clap:soundloop.manyparams", { inventory: inv, hostPath, trustedRoots })
// meta.params: ALL params (no 50-item cap), each {id, name, module, min, max,
//   default, current, stepped, automatable, hidden, readonly, writable, choices}
```

`describePluginAll(idOrEntry, opts: DescribeOptions = {})` returns the same
`DescribeResult` shape with `total = params.length`, `offset = 0`,
`limit = params.length`; `query`/`offset`/`limit` are ignored.

### Trusted roots & binary pinning

```ts
import { assertTrustedBinary } from "./plugins/scan.ts"
import { resolveVerified, openPinned, hashBinaryFile, requirePluginEntry } from "./plugins/resolve.ts"

const canonicalPath: string = assertTrustedBinary(binaryPath, trustedRoots)
// throws PluginError { code: "PLUGIN_UNTRUSTED" } for '..', symlink escapes,
// missing binary, or empty roots; reason text never contains filesystem paths.

// Single verified native-open entry point (openPinned is an alias):
const verified = resolveVerified(entryOrPluginId, {
  inventory,                    // optional
  pinnedDigest: device.binaryDigest, // optional score pin (64-hex sha256)
  deviceId: device.id,          // mismatch diagnostics
  trustedRoots,                 // optional; default = [dirname(entry.path)]
})
// verified = { entry, id: "clap:<id>", pluginId, path (canonical), binaryDigest (actual sha256), deviceId }
// throws PLUGIN_MISMATCH with .device/.plugin/.expected/.actual and message
// containing all four when actual bytes differ from the inventory digest or pin.
```

`resolveVerified` canonicalizes/contains the path via `assertTrustedBinary`,
hashes the actual file bytes with `hashBinaryFile` (sha256 cached by canonical
path + size + mtimeNs + inode; any change re-hashes), then compares against the
pinned digest AND the inventory digest before any native open. `requirePluginEntry`
keeps its metadata/pin signature but does not touch the file. `createPluginDevice`
and `describePlugin`/`describePluginAll` call `resolveVerified` internally;
`PluginWorker.open` applies `assertTrustedBinary` immediately before sending
`init` and the worker repeats the check before forwarding `init` to the child.
All accept `trustedRoots?: string[]` (when omitted, the binary's containing
directory is the root, which still rejects `..` and symlink escapes).

- `createPluginDevice(entry, params, sampleRate, { deviceId?, hostPath?, timeoutMs?,
  startupTimeoutMs?, maxBlockFrames?, state?, inventory?, pinnedDigest?,
  trustedRoots? })` — callers with score pins must pass `pinnedDigest` (or use
  `resolveVerified`/`openPinned` first). Exposes `binaryPath`, `binaryDigest`,
  and `verifyBinary()`; `captureState`/`restoreState` call `verifyBinary()`
  before native state calls and also accept an optional `StateVerifyOptions`
  (`{ entry?, inventory?, pinnedDigest?, deviceId?, trustedRoots? }`).

### Device

```ts
import { createPluginDevice, PluginError } from "./plugins/client.ts"
const dev = createPluginDevice(entry, params, sampleRate, {
  deviceId: "bass-synth",      // Device.id
  hostPath,                    // default .soundloop/plugins-build/clap-host
  timeoutMs: 2000,             // per block/control roundtrip
  state: blobBase64?,          // optional initial state
})
dev.process(L, R, { events: [...], bpm: 120 })   // in place, sync, Device interface
dev.setParam("1", 800)                          // native value, clamped, validated
dev.latency                                      // frames (e.g. 64 for testgain)
dev.telemetry()                                  // { latency, frames, blocks, params }
dev.saveState() / dev.loadState(base64)          // native CLAP state
dev.dispose()                                    // MUST be called (kills child; also kills on timeout/crash cleanup)
```

`context.paramEvents` on `process` accepts `{offset, parameter, value}` entries.
The offset is in frames from the start of this block, the parameter is the
CLAP ID as a string, and the value is in native units. Events follow the
plugin's input timeline. The host compensates audio latency, so a plugin that
applies a parameter after its internal delay can produce a change earlier in
the exported audio by that delay. The worker dispatches timed
`CLAP_EVENT_PARAM_VALUE` events. Requests carry at most 1,024 input events
including notes and parameters. Dense ramps split at frame boundaries without
dropping values. More than 1,024 events at one frame or 4,096 outstanding
note-offs raises `PLUGIN_EVENT_LIMIT`.

Check-mode fixture (`soundloop.manyparams`): param 3 (writable, non-automatable, range 0..1,
default 0) switches the plugin from passthrough to rendering its automation,
so tests observe event offsets, values and notes in the audio. At `>= 0.5`
the plugin applies param 1 as gain (`value / 100`) sampled at each
`CLAP_EVENT_PARAM_VALUE` offset on the block's input timeline (before the
first event, the flushed value), and adds `0.01` per active note between its
`NOTE_ON` and matching `NOTE_OFF` (per-key levels persist across blocks).
Default callers never set param 3 and keep exact passthrough.

`params` accepts CLAP native values keyed by param ID string; unknown IDs throw
`PluginError { code: "NOT_FOUND" }`. Precedence on creation: saved `state` is
restored first, then explicit `params` are applied as overrides (explicit
params win). `saveState`/`loadState` share the 64 MiB `STATE_MAX_BYTES` bound
(inline up to 256 KiB, larger states through a temp file). `PluginDevice` satisfies `studio/devices.ts`
`Device` structurally (`id, type:"plugin", params, latency, setParam, process,
telemetry`) plus `pluginId, kind, info, extensions, describeParams, saveState,
loadState, dispose`.

`PluginError` fields: `code` (`PLUGIN_CRASHED | PLUGIN_TIMEOUT | UNSUPPORTED |
NOT_FOUND | ...`), `device` (device id), `plugin` (`clap:<id>`), `message`.

### State

```ts
import { captureState, restoreState, storeStateObject, readStateObject } from "./plugins/state.ts"
const cap = captureState(dev)                 // { hash: sha256hex, blob: base64, bytes }
await storeStateObject(objectsDir, cap)       // writes objects/<hash> atomically
const blob = await readStateObject(objectsDir, cap.hash)
restoreState(dev2, cap)                       // verifies hash then loadState
```

Score stores `state: "<sha256>"`; resolve the blob through the project object
store, then `restoreState(dev, blobBase64)` or `restoreState(dev, cap)`.

Presets (`savePreset`) copy plugin state bytes into `device.stateBlob` (base64)
alongside the `state` digest and preserve/validate `binaryDigest`; `listPresets`
skips records with invalid `binaryDigest` and `loadPreset` rejects them.
`applyPreset(project, dir, input, opts?: { inventory?, inventoryPath?,
trustedRoots? })` verifies `sha256(decoded bytes) === state`, checks the preset
`binaryDigest` against the target device pin and (when inventory is available)
against the actual binary via `resolveVerified` (mismatch -> `PLUGIN_MISMATCH`),
writes the object into the target project's `objects/` before committing the
edit, and rejects missing/corrupt bytes. Temp files are removed in `finally` on
every failure path (no empty temp files).

### Freeze / determinism

Freezing goes through the host tools only: `freeze {session, track}` renders the
track's pre-fader post-insert tap with the same `bounce.ts` renderer used for
mixes (block schedule, latency compensation, sends and automation) into a
content-addressed `stock.sampler` asset and keeps the original chain in
`track.frozen`; `thaw` restores it. There is no separate plugin render helper
(the former standalone `plugins/freeze.ts` had no callers and was removed).

Determinism for multi-pass renders (`master` with `maxIterations > 1`, `lab`,
per-tap timbre analysis, `bounce` with `verifyCache: true`) is not measured by
rendering twice: `assertMultiPassDeterministic` in `bounce.ts` trusts only an inventory entry explicitly marked
`deterministic: true`, `bitExact: true` or a `deterministic`/`bit-exact` feature,
and rejects anything else with `NONDETERMINISTIC_MULTIPASS`. To compare two
renders yourself, bounce the same revision twice as `float32` and compare the
WAV bytes or digests.

### Score-side contract

Device object:

```json
{ "id": "bass-synth", "type": "plugin", "plugin": "clap:soundloop.testsynth",
  "version": "1.0.0", "params": { "1": 800, "2": 0.5 }, "state": "<sha256>" }
```

- `plugin` is `"clap:<plugin id>"` or `"vst3:<class id>"` (format prefix
  required; lv2 is accepted syntactically and rejected by `createPluginDevice`
  with `UNSUPPORTED`).
- `params` keys are stable param ID strings, values are finite native numbers
  within the described range (native, not normalized). `state` is a 64-hex
  sha256 object digest.
- Automation lane: `{ device: "<device id>", parameter: "<paramId>",
  unit: "normalized" | "native", curve, points }`. `"normalized"` maps 0..1
  onto `[min,max]`; stepped params round to integers. Use
  `automationToNative(value, spec, unit)` and
  `validatePluginAutomation(lane, params)` from `score.ts`.

```ts
import { validatePluginDevice, validatePluginAutomation, automationToNative } from "./plugins/score.ts"
if (validatePluginDevice(dev).length) throw new Error(...)
```

`validatePluginDevice(dev)` returns `string[]` (empty = valid); it rejects
unknown fields, bad plugin id format, non-finite/non-number params, malformed
state hashes, missing id/type/plugin.

## New APIs host/mixer owners must call (G-H3/G-H4/G-H7/G-M2)

- `assertTrustedBinary(path: string, roots: string[]): string` — from `scan.ts`.
- `resolveVerified(ref: PluginEntryInput | string, opts?: ResolveVerifiedOptions): VerifiedPlugin` and alias `openPinned(...)` — from `resolve.ts`; `ResolveVerifiedOptions = { inventory?: Inventory; pinnedDigest?: string; deviceId?: string; trustedRoots?: string[] }`.
- `hashBinaryFile(path: string): string` — from `resolve.ts`.
- `describePluginAll(idOrEntry, opts?: DescribeOptions): DescribeResult` — from `describe.ts`; returns all params incl. `readonly`/`writable`.
- `captureState(device, opts?: StateVerifyOptions)` / `restoreState(device, state, opts?: StateVerifyOptions)` — from `state.ts`; `StateVerifyOptions` adds `entry?` to `ResolveVerifiedOptions`.
- `applyPreset(project, dir, input, opts?: ApplyPresetOptions)` — from `presets.ts`; `ApplyPresetOptions = { inventory?: Inventory; inventoryPath?: string; trustedRoots?: string[] }`.
- `PluginDeviceOptions` adds `inventory?`, `pinnedDigest?`, `trustedRoots?`, `startupTimeoutMs?`; `PluginWorkerOptions` adds `trustedRoots?`, `startupTimeoutMs?`, `workerBootMs?`, `workerStallMs?` (and the `@internal` test seam `workerFile?`, used by `plugins/test-workers/fault-worker.ts`); `PluginRuntimeOptions` adds `trustedRoots?`.
- Host/Mixer must pass score `binaryDigest` as `pinnedDigest` (or call `resolveVerified`/`openPinned` with `inventory` + `trustedRoots`) and use `describePluginAll` for full param validation/readonly enforcement instead of paged `describePlugin`.

## Not implemented / limitations

- LV2 is a detection + `UNSUPPORTED` adapter only (no lilv).
- VST3: no GUI, no `IConnectionPoint`/`IMessage` link between a separate
  controller and processor, no `IHostApplication::createInstance` objects, no
  units/programs/preset load, no sample-size 64, one main stereo/mono bus per
  direction (aux/side-chain buses stay inactive), events only on event bus 0,
  CC/pitch bend only for controllers that implement `IMidiMapping`.
- macOS VST3 module entry follows the SDK (`macmain.cpp`, `module_mac.mm`):
  the host creates its own `CFBundleRef` for the `.vst3` bundle (from the bundle
  directory, or from `<bundle>/Contents/MacOS/<executable>` when given the module
  binary), `dlopen`s the digest-verified binary, requires the
  `GetPluginFactory`, `extern "C" bool bundleEntry(CFBundleRef)` and
  `bool bundleExit(void)` exports, and calls `bundleEntry` once. Teardown
  releases the factory, calls `bundleExit` (never after a failed `bundleEntry`),
  then releases the host's bundle ref, then `dlclose`s. The bundle's
  `CFBundleExecutable` must be the same file as the pinned binary, otherwise
  loading fails (`LOAD_FAILED`). `ModuleEntry`/`ModuleExit` are not used on
  macOS. Scan still assumes the executable is named after the bundle stem. On
  darwin the test bundles get a minimal `Contents/Info.plist`.
- Verification: the Rust hosts and bundled test plugins have been exercised on
  Linux x64 with rustc 1.93.1. The macOS path rules and the
  entry/exit/release ordering are unit-tested on Linux with fakes, and the
  macOS code type-checks with `rustc --cfg soundloop_macos_check
  --emit=metadata`. The CoreFoundation calls themselves have not been built,
  linked or run on macOS. Windows x64 runtime behavior remains unverified.
- For CLAP layouts see [Hosted CLAP surface](#hosted-clap-surface).
  Note outputs are reported but not connected. CLAP preset discovery and
  load use `plugins.presets` and `plugins.presetLoad`.
- State transfer is capped at 64 MiB; large states use temporary files.
- No rlimits / network sandbox on the child yet (process isolation + per-block
  timeout + SIGKILL only).
- Plugin nondeterminism is not detected automatically. Multi-pass host tools trust only an
  inventory entry explicitly marked deterministic (`deterministic`/`bitExact`
  or a matching feature); otherwise freeze the track with the `freeze` tool.
