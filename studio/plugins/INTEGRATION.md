# Soundloop plugin layer (Phase 4) — integration guide

Everything lives under `studio/plugins/**`; no existing file was modified.
The layer exposes an integration API that the session/mixer/bounce/CLI/MCP
owners wire in.

## Architecture

```text
main thread (Bun)                      worker thread                child process
Device.process (sync)  --SAB/Atomics--> PluginWorker  --stdin/stdout-->  clap-host (C)
  Atomics.wait/notify     bridge          Bun.spawn        newline JSON   dlopen(clap)
                                          child process    + binary audio  CLAP plugin
```

- One `clap-host` process **and** one worker thread per plugin device instance.
  A crash or hang kills only that child; the Bun process and other plugins survive.
- Control messages are newline-delimited JSON. One bounded state limit
  (`STATE_MAX_BYTES = 4 MiB` raw, base64 in the JSON line) applies end to end:
  native `MAX_LINE`, bridge `REQ_MAX`/`RESP_MAX` and worker line limits are all
  `STATE_B64_MAX + 64 KiB` (~5.66 MiB), so save and load accept the same states.
  Process audio is a length-prefixed binary frame on the same pipes:
  `[u32 LE byteLen][n float32 L][n float32 R]` (byteLen = n*8).
- Main <-> worker transport is a fixed SharedArrayBuffer (`protocol.ts`):
  16-word control block, matched request/response JSON regions, 4 KiB error
  area, and 4096-frame stereo audio (L/R fixed strides). Bounded, reused, no
  per-block allocation on the transport path.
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
- Each call has a block timeout (`timeoutMs`, default 2000 ms; configurable on
  `createPluginDevice`/`PluginWorker`). A timed-out child is SIGKILLed and
  `PluginError { code: "PLUGIN_TIMEOUT" }` is thrown. A dead child raises
  `PLUGIN_CRASHED`. Under this host's `apport` core-dump handler a SIGSEGV
  child is reaped after ~1.1 s; keep `timeoutMs` above that for crash tests
  (default 2000 ms works), or lower it deliberately to get a timeout.

### Hosted CLAP surface

`clap-host.c` implements `clap_plugin_entry` loading, `clap_plugin_factory`,
the core `clap_plugin` lifecycle and queries these extensions:
`clap.params` (ids, names, modules, ranges, defaults, values, stepped choices,
automatable/hidden/readonly flags, flush), `clap.state` (save/load as bounded
base64 streams, max 4 MiB), `clap.latency`, `clap.audio-ports` (reports all
ports; processes main port, stereo or mono), `clap.note-ports` (reports plus
CLAP note events), and `clap.tail` (existence reported; not rendered).

`process` accepts the score-style events from `DeviceContext.events`
(`{offset, pitch, velocity, durationFrames}`). Same-block note-offs are emitted
in the current event list (only future offs are queued), with matching note
IDs, so output is block-size invariant. Pending parameter changes are applied
with a PARAM_VALUE flush before the block.

Supported audio layouts: at most one main input and one main output port, each
mono or stereo, and at least one audio output. Other layouts (>1 main in/out,
>2 channels, no output) are rejected: scan records the plugin with
`status: "unsupported"` and `reason`, and activation returns `UNSUPPORTED`.
`host/clap-host.c` emits that reason via `unsupportedPortLayout(ports)` in
`scan.ts`.

Vendored headers: `vendor/clap/` from `free-audio/clap` tag `1.2.6`, MIT
license included at `vendor/clap/LICENSE`.

## Files

| File | Purpose |
|---|---|
| `host/clap-host.c` | C CLAP host worker (gcc, `-ldl -lpthread -lm`); bounded JSON parser, 4 MiB state, layout check |
| `host/protocol-test.c` | sanitizer-backed protocol tests for `make sanitize` |
| `test-plugins/testsynth.c` | `soundloop.testsynth` poly saw+SVF, params cutoff(1), resonance(2), attack(3), release(4) |
| `test-plugins/testgain.c` | `soundloop.testgain` gain dB(1), 64-sample delay, latency ext = 64 |
| `test-plugins/crash.c` | `soundloop.crash` passthrough; param crash(1)=1 segfaults, hang(2)=1 spins forever |
| `test-plugins/scancrash.c` | `soundloop.scancrash` segfaults during `init` for blocklist tests |
| `test-plugins/badlayout.c` | `soundloop.badlayout.*` unsupported port layouts (2 inputs, 6 channels) |
| `test-plugins/badinit.c` | `entry_init` fails and `entry_deinit` aborts if wrongly called |
| `test-plugins/badversion.c` | incompatible CLAP version and aborting deinit/init |
| `Makefile` | manual gcc build; `make sanitize` builds/runs protocol tests with `-fsanitize=address,undefined` |
| `build.ts` | `buildPlugins({cacheDir})` compiles with gcc argv arrays into `.soundloop/plugins-build` by default; digest of sources+headers skips rebuilds; returns `{dir, host, plugins, skipped, digest}` |
| `scan.ts` | `scanPlugins(opts)` scans CLAP dirs with a worker + timeout per binary; blocklists crashes/hangs/timeouts; marks unsupported port layouts `status:"unsupported"` with reason (`unsupportedPortLayout(ports)`); adds VST3/LV2 `status:"unsupported"` entries naming missing toolchain/library; `readInventory`, `listPlugins`, `writeInventoryAtomic` |
| `client.ts` | `PluginWorker`, `PluginError`, `createPluginDevice`; synchronous `Device`-shaped plugin device |
| `protocol.ts` | SAB layout, bridge limits and shared metadata types |
| `worker.ts` | worker-thread bridge owning one `clap-host` child |
| `describe.ts` | `describePlugin(id, {query, offset, limit, inventory?, hostPath?})` paged parameter description |
| `state.ts` | `captureState`, `restoreState`, `stateHash`, `storeStateObject`, `readStateObject` (sha256 content-addressed) |
| `freeze.ts` | `renderPlugin`, `renderPluginChain`, `stereoDigest`, `checkDeterminism` |
| `score.ts` | score-side plugin device contract validator + automation helpers |
| `plugins.test.ts` | tests (skip cleanly when gcc is absent) |

## Integration API

### Build & scan

```ts
import { buildPlugins, hasGcc } from "./plugins/build.ts"
import { scanPlugins, readInventory, listPlugins } from "./plugins/scan.ts"

if (hasGcc()) buildPlugins()                       // default .soundloop/plugins-build
const inv = await scanPlugins({                     // writes .soundloop/plugins/inventory.json atomically
  hostPath: defaultHostPath(),                     // optional
  extraDirs: [],                                   // extra CLAP dirs (also ~/.clap, /usr/lib/clap,
                                                   // /usr/local/lib/clap, $CLAP_PATH)
  timeoutMs: 2000,
})
const page = listPlugins(inv, { query: "synth", format: "clap", kind: "instrument", offset: 0, limit: 50 })
```

Inventory entry shape (`PluginInventoryEntry`): CLAP entries are
`{ id: "clap:<plugin id>", format: "clap", status: "ok", name, vendor, version,
path, kind: "instrument"|"effect", headless: true, binaryDigest: sha256hex,
ports, params: {count}, latency }`. VST3/LV2 entries are
`{ id: "vst3:<bundle>"|"lv2:<uri>", format, status: "unsupported", ..., reason }`
with the missing toolchain named (`g++/cmake` + VST3 SDK; `lilv` + LV2 headers).
Crashed/hung binaries are not listed as plugins and appear in `blocklist`
(`{ path, format, binaryDigest, reason }`).

CLI/MCP wiring: `plugins.scan` -> `scanPlugins`; `plugins.list` -> `listPlugins`;
`plugins.describe` -> `describePlugin`; `plugins.state` -> `captureState` /
`storeStateObject`; `plugins.freeze` -> `freeze.ts`.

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

`params` accepts CLAP native values keyed by param ID string; unknown IDs throw
`PluginError { code: "NOT_FOUND" }`. Precedence on creation: saved `state` is
restored first, then explicit `params` are applied as overrides (explicit
params win). `saveState`/`loadState` share the 4 MiB bound with the bridge. `PluginDevice` satisfies `studio/devices.ts`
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
alongside the `state` digest; `applyPreset` verifies `sha256(decoded bytes) ===
state`, atomically writes the object into the target project's `objects/`
before committing the edit, and rejects missing/corrupt bytes. Temp files are
removed in `finally` on every failure path (no empty temp files).

### Freeze / determinism

```ts
import { renderPlugin, renderPluginChain, checkDeterminism, stereoDigest } from "./plugins/freeze.ts"
const [L, R] = renderPlugin(dev, { frames: 48000, events: [{ frame: 0, pitch: 60, velocity: 100, durationFrames: 4800 }] })
const [CL, CR] = renderPluginChain([synth, gain], { frames, events })
const { deterministic, digestA, digestB } = checkDeterminism(() => createPluginDevice(...), { frames, events })
```

`renderPlugin` drives the device in 256-frame (configurable) silent-input
blocks, delivering events on the block where they start (same convention as
`bounce.ts`). It does not trim device latency; align with `dev.latency` or the
mixer's latency compensation.

### Score-side contract

Device object:

```json
{ "id": "bass-synth", "type": "plugin", "plugin": "clap:soundloop.testsynth",
  "version": "1.0.0", "params": { "1": 800, "2": 0.5 }, "state": "<sha256>" }
```

- `plugin` is `"clap:<plugin id>"` (format prefix required; vst3/lv2 accepted
  syntactically and will be rejected by `createPluginDevice` with `UNSUPPORTED`
  if not hosted).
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

## What the integrator must change (not touched here)

Because of workstream file ownership, these hooks were intentionally left out:

1. **`studio/types.ts` / score schema**: allow `type: "plugin"` devices
   (`plugin`, `version`, `params`, `state`) and store plugin params as string
   keys; call `validatePluginDevice` during score validation.
2. **`studio/bounce.ts` / `studio/devices.ts`**: device creation currently goes
   through `createDevice(gd.type, gd.params, sr)` and `describe(gd.type)`. For
   `gd.type === "plugin"`, resolve the inventory entry for `gd.plugin` and
   call `createPluginDevice(entry, gd.params as Record<string, number>, sr,
   { deviceId: gd.id, state: resolvedStateBase64 })`. Use the returned device's
   `describeParams()` for automation specs (instead of `describe(gd.type)`),
   map `unit:"normalized"` via `automationToNative`, and dispose devices when
   the bounce finishes. Instrument detection in `chainInstrument` /
   `buildStates` must treat plugin entries with `kind:"instrument"` as
   instruments (and skip the default stock instrument).
3. **`studio/mixer.ts`**: `compileGraph`/`validateMix` currently reject unknown
   device types; accept `"plugin"` devices when their inventory entry exists
   and report missing plugins by ID (never substitute silently). Use
   `entry.latency` / `dev.latency` for path latency compensation.
4. **`studio/mcp.ts` / `studio/cli.ts`**: add ops `plugins.list`,
   `plugins.describe`, `plugins.scan`, `plugins.state`, `plugins.freeze`,
   backed by the exported functions above. Keep paths host-side only; agents
   see IDs/param IDs. Project lock entries can be derived from
   `entry.binaryDigest` + `entry.version`.

## Not implemented / limitations

- VST3 and LV2 are detection + `UNSUPPORTED` adapters only (no g++/cmake,
  no lilv on this machine).
- Host accepts at most one main audio input and one main output port, mono or
  stereo; extra audio ports (e.g. sidechain), >2 channels, or missing outputs
  are rejected as unsupported at scan and activation. Note outputs are reported
  but not connected.
- Plugin state is capped at 4 MiB raw (base64 on the wire) in both save and
  load directions.
- Only `params`, `state`, `latency`, `audio-ports`, `note-ports` and existence
  of `tail` are hosted; no GUI, no host-side params/log extensions, no
  preset discovery, no variable block sizes beyond 1..4096.
- No rlimits / network sandbox on the child yet (process isolation + per-block
  timeout + SIGKILL only).
- `determinismCheck` renders fresh devices; arbitrary plugin nondeterminism is
  reported, not automatically frozen — callers should freeze via `freeze.ts`.
