# Integrating studio/dsp (Phase 2b + 2c)

> History: these notes describe the DSP wiring of the legacy TypeScript app, which
> was removed. Paths, commands and APIs below exist only at commit
> `381f247d5531446839d8bae8982cc57468af4630`. The current app is in
> `blood/`; see the [reference](../../REFERENCE.md).

Owner: `studio/dsp/**` only. Nothing outside this directory was edited. This file is the
contract for the later integrator who wires it into `devices.ts`, `mixer.ts`, `bounce.ts`,
`host.ts`, `cli.ts`, `mcp.ts`, etc.

> Status: this wiring has since landed. Scores use `{type:"dsl", source | patch, params,
> tables?}` devices (a `patch` reference is pinned to its source on commit), `device {}` and
> `dsl` describe them, and the `generate` tool stores generated WAV assets. Notes below that
> say "not added here" describe the original Phase 2b/2c hand-off.

## 1. Custom DSP device (Phase 2c)

```ts
import { createDslDevice, type DslDevice } from "./dsp/device.ts"
import { describeDsl, compileDsl, DslCompileError } from "./dsp/compiler.ts"
```

`createDslDevice({ source, params?, id?, blockBudgetMs?, tables? }, sampleRate)` returns a `DslDevice`
(`source` may also be a built-in patch reference such as `"patch:rhodes_tine"`),
which structurally implements the stock `Device` interface from `studio/devices.ts`:

- `id` (default `"dsl"`), `type: "dsl"`, `params` (numeric `Params` object, defaults applied,
  values clamped to declared `min..max`), `latency: 0`
- `setParam(name, value)` — validates finite/known and clamps to range (throws on unknown/NaN);
  automation-safe, no state reset
- `process(left, right, context?)` — synchronous, in-place, same contract as stock devices.
  Splits arbitrary block sizes into ≤1024-frame chunks internally.
  - `context.paramEvents` carries `{offset, parameter, value}` changes in
    sample order. The device checks each chunk's total work **before** splitting
    it for parameter changes. Excess work raises `DSP_WORK_LIMIT`. Extremely
    short windows (e.g. a one-frame chord onset) can lack enough budget to
    initialize delay lines. Render a larger window and trim it afterwards.
  - Instrument mode (`function voice`): consumes `context.events` (`offset`, `pitch`,
    `velocity`, `durationFrames` as `DeviceEvent`), allocates/steals voices (oldest), gates
    off after `durationFrames`, runs release tail; **adds** mono output to L and R.
  - Effect mode (`function process`): reads/writes L/R, honours `context.sidechain`
    (`ctx.sidechainL/R`), `context.bpm`; outputs replace L/R.
- `telemetry()` — `{ voices, cpuRatio, peakCpuRatio, budgetExceeded, peak, calls }`.
  `cpuRatio` is wall time of the last `process` call divided by its audio duration;
  `budgetExceeded` increments when a call takes >1× real time (or > `blockBudgetMs`).
  `blockBudgetMs` is observation-only telemetry: bounded execution is enforced by the static
  per-sample work model plus a runtime pre-dispatch gate, memory budget, and recursion
  rejection (see README Limits), since synchronous WASM cannot be interrupted by a wall-clock
  deadline. The compiler exposes `CompiledDsl.work = { perFrameOps, spawnOps }`, derived from
  expanded `voice()`/`process()` body work (helpers expanded, unrolled loops multiplied),
  instrument wrapper overhead × polyphony plus event scan, voice spawn/initialization work
  (slot scan, state init, delay clearing per spawn), and the effect-mode per-sample body.
  Before any WASM `process()` call, `device.ts` preflights every actual chunk of the call
  using its actual `frames` and dispatched `events` (0 in effect mode) and rejects when
  `perFrameOps * frames + spawnOps * events > 50_000 * frames`. This prevents short chunks
  (including 16-frame or smaller calls) from amortizing spawn/init over 1024 frames; normal
  short final blocks and built-in library patches pass when their actual work is in budget.
  Loop validation and codegen share one loop normalizer (`i++`, `++i`, `i += 1`, `i = i + 1`,
  `i = 1 + i`; everything else rejected), so every accepted loop is accounted for.
- Extras on `DslDevice`: `description` (kind/polyphony/params/state/delays), `memoryBytes`.

Compile errors throw `DslCompileError` with `.line`, `.col`, `.message`, `.hint` and `.info()`.

### Discovery / catalog

`describeDsl(source)` returns:
```ts
{
  kind: "instrument" | "effect",
  polyphony: number,
  params: { name, min, max, default, unit }[],
  state: string[],
  stateArrays: Record<string, number>, // name -> fixed number of slots
  delays: Record<string, number>
}
```
Throws `DslCompileError` on invalid source. Map each param to the stock `ParamSpec` shape
in `mixer.ts`: `{ name, unit, min, max, def: p.default, auto: true }`.
Suggested device type: `"dsl"` with its source stored in the project's device/config object
(the score `DeviceDef` will need a `source`/`code` field when wiring — not added here).
`describe()` in `mixer.ts` currently only knows stock types; integrator must route patch
sources to `describeDsl` and `createDslDevice` (or wrap as `stock.dsl`/`patch`).

### Safe use in `bounce.ts`

`process()` is synchronous and deterministic; it needs no worker for correctness (WASM
memory is fixed and only `Math` functions are imported). For untrusted source, validate at
ingest with `compileDsl(source)` (returns `{ok:true, compiled}` or `{ok:false, error:
{line,col,message,hint}}`) and reject before storing in a revision. `WebAssembly.Module.imports`
is exactly `env.{sin,cos,tan,tanh,exp,log,pow}` — no filesystem/network/process access.

### Structured compile errors

`compileDsl(source)` never throws for bad input:
```ts
{ ok: false, error: { line: number, col: number, message: string, hint?: string } }
```
Lines are 1-based, columns 1-based (AST loc + 1; parse diagnostics use PsychoScript's
location). Examples: `"unknown param \"cutof\""` + hint `did you mean "cutoff"?`,
`"closures are not allowed in DSP code"` + hint.

## 2. Generated assets (Phase 2b)

```ts
import { generateAsset } from "./dsp/generate.ts"
const { wav, meta } = await generateAsset(source, opts)
```

`opts` (`GenerateOptions`):
- `engine?: "psychoscript" | "dsp-wasm"` — default auto-detects `function voice/process` as
  `"dsp-wasm"`, otherwise `"psychoscript"`.
- `kind?: "oneshot" | "wavetable" | "ir"` (default `"oneshot"`)
- `sampleRate?` (default 48000), `lengthS?`/`durationS?` (≤ 10 s), `frames?` (wavetable
  frames of 2048), `pitch?`, `velocity?`, `gateS?`, `params?`, `channels?`, `format?`
  (`"float32"` default or `"pcm24"`), `timeoutMs?`.

`wav` is a `Uint8Array` from `studio/wav.ts` `encodeWav`; default 48 kHz float32.
`meta` is provenance:
```ts
{ source: "generated", engine, sourceDigest /* sha256 hex of source */,
  kind, sampleRate, channels, frames, wavetable?: { frameSize: 2048, frames } }
```
- `psychoscript`: runs in `Runtime.make` with host globals `sampleRate: () => sr`, `length:
  () => expectedSamples`; script returns array of numbers (mono), `[left, right]` (stereo),
  or for `kind:"wavetable"` flat or nested frames of 2048 numbers. Output ≤ 10 s at `sr`.
- `dsp-wasm`: compiles/validates source; instrument patches render one note (`one-shot`);
  effect patches are fed an impulse (impulse response, stereo). `kind:"wavetable"` is
  rejected for this engine — use a PsychoScript generation script for wavetables.

Suggested host wiring: `generate` op stores `wav` as a normal asset and persists `meta` with
the asset record (provenance shown in manifest/export). No asset store edits were made here.

## 3. Perf / tests

Wall-clock performance is an explicitly invoked benchmark, not part of the correctness
suite: `bun run bench` runs `studio/dsp/bench.ts` (`8-voice FM EP, 1 s at 48 kHz`, best of 3,
fails if ≥100 ms / <10× real time; ~35 ms on the dev machine).
