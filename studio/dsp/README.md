# Soundloop DSP — one language, two execution modes

Agents write custom DSP in **PsychoScript**, the same confined JavaScript subset used for
scoring scripts. There is no separate "DSP language". A patch is parsed with PsychoScript's
own parser (`parseProgram` from `psychoscript`) and then either:

1. **Compiled to sandboxed WebAssembly** by `studio/dsp/compiler.ts` (fast path for bounces),
   or
2. **Run unmodified in the PsychoScript interpreter** with the built-ins supplied as JS host
   globals (slow reference path — used by tests to prove the compiler matches the language).

Because `psychoscript`'s parser rejects `export`, top-level declarations have no `export`
keyword. The files in `patches/` are complete PsychoScript programs.

## Patch source shape

Instrument (polyphonic voice):
```js
const params = {                         // optional, become automatable device params
  cutoff: { default: 1200, min: 20, max: 18000, unit: "Hz" },
  drive:  { default: 0.3,  min: 0,  max: 1 },
}
const state = { phase: 0, lp: 0 }        // optional; per-voice in instrument mode, shared in effect mode
const delays = { echo: 48000 }           // optional; max samples per delay line (per-voice in instrument mode)
const polyphony = 8                      // optional, integer 1..32, default 8

function voice(v, p, s, d) {             // v gets freq, gate, vel, age, sr, bpm
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  const x = saw(s.phase, dt) + 0.5 * Math.sin(2 * Math.PI * s.phase * 0.5)
  s.lp = s.lp + (1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)) * (x - s.lp)
  return Math.tanh(s.lp * (1 + p.drive * 8)) * adsr(v, 0.005, 0.2, 0.6, 0.3) * v.vel
}
```

Effect (stereo processor):
```js
function process(inL, inR, p, s, d, ctx) {
  const oldL = readDelay(d.line, 4800)   // called before write: read 4800 frames back
  writeDelay(d.line, inL)
  return [oldL, inR]                     // always return [outL, outR]
}
```

Parameter objects are metadata: `{ default, min, max, unit? }`; min/max/default must be
finite numeric constants and `min <= default <= max`. State initial values and delay
sizes are compile-time numeric constants. Top-level allows only `const params`, `const state`,
`const delays`, `const polyphony`, `function voice` **or** `function process`, plus small pure
helper functions.

## Allowed subset

Values are f64 numbers. No runtime objects, arrays, strings, booleans-as-values beyond 1/0,
or functions.

- **Literals**: numeric literals; `true`/`false` become 1/0. Strings are only allowed in
  `params.*.unit`.
- **Declarations**: top-level `const params/state/delays/polyphony`; inside functions `const`/`let`
  with initializers (no destructuring).
- **Statements**: assignment `=` `+=` `-=` `*=` `/=` `%=` `**=` to locals or state `s.name`;
  `++`/`--`; `if` / `else if` / `else`; blocks; `return`; fixed loops
  `for (let i = 0; i < N; i++)` where `N` is a compile-time integer constant and the loop runs
  at most 64 times (loops are unrolled; no `break`/`continue`; the counter is read-only inside
  the body).
- **Expressions**: `+ - * / % **`, `< <= > >= == === != !==`, `&& || !`, ternary `c ? a : b`,
  `Math.sin cos tan tanh exp log pow sqrt abs min max floor ceil round`, `Math.PI`, `Math.E`.
  Logical/relational operators yield 1/0. `%` is truncating remainder like JS.
- **DSP built-ins**:
  - `fract(x)`, `clamp(x, lo, hi)`
  - `saw(phase, dt)`, `square(phase, dt)` — PolyBLEP band-limited, phase in cycles, `dt = freq/sr`
  - `tri(phase, dt)` — triangle with uniform signature (`dt` accepted, shape is derivative-
    discontinuous so not PolyBLEP-corrected)
  - `noise()` — deterministic LCG white noise in [-1, 1); per-voice seed in instrument mode,
    shared seed in effect mode
  - `adsr(v, a, d, s, r)` — voice mode only; seconds; uses the voice gate/age; also tells the
    runtime the release tail is `r` seconds (without an `adsr` call the default tail is 2 s
    after gate-off)
  - `readDelay(d.name, samples)`, `writeDelay(d.name, x)` — fractional linear interpolation;
    `readDelay` reads at `writePointer - samples` and `writeDelay` stores at the pointer then
    advances it; `writeDelay` returns `x`
- **Objects**: `p.<param>` (read-only), `s.<state>` (read/write), `d.<delay>` only as the
  first argument to `readDelay`/`writeDelay`, `v.freq/gate/vel/age/sr/bpm` in voice mode,
  `ctx.sr/bpm/sidechainL/sidechainR` in effect mode. No other property access.
- **Helpers**: top-level `function name(a, b, ...) { ... return expr }` with numeric parameters
  and return value, compiled as Wasm functions. Helpers cannot touch `p/s/v/d/ctx` or the
  stateful built-ins (`noise`, `adsr`, delay I/O); pass values in as arguments. Helpers may
  call other helpers, but recursion (direct or mutual cycles) is rejected at compile time
  with line:col + hint.
- **Voice semantics**: `freq` Hz from MIDI note, `gate` 1 while `age < duration`, `vel` 0..1
  (event velocity / 127), `age` in seconds since note start, `sr` sample rate, `bpm` context
  tempo. Voice slots allocate the first free slot or steal the oldest active voice.
- **Rejected with line:col + hint**: closures/arrows, nested functions, while/do/switch/try,
  arrays/objects at runtime, strings, optional/spread calls, unknown identifiers/functions/
  params/state/delays, wrong arity, mode mismatches, non-constant loop bounds, recursive or
  cyclic helper calls, expanded per-sample work over budget, source > 32 KB, memory > 16 MB,
  polyphony > 32.

## Limits

- source ≤ 32 768 bytes
- Wasm memory ≤ 16 MB (fixed min=max pages; sized for events + params + state/delays +
  voice slots + input/output/sidechain scratch buffers). All layout arithmetic is safe
  integer arithmetic; each delay size and the aggregate total are checked against the
  16 MB budget before alignment or allocation. Delays are zero-initialized by WASM; the
  effect data segment contains only non-zero initial state (state vars + noise seed), never
  delay buffers.
- polyphony 1..32
- fixed loop iterations ≤ 64 unreleased (unrolled)
- total compiled statement/expression operations ≤ 250 000
- static expanded work ≤ 50 000 operations per output sample. Helpers are expanded at every
  call site, unrolled loop bodies are multiplied by their iteration count, and instrument
  mode is multiplied by polyphony. With no recursion and no runtime-variable loops, this is
  the enforcement of bounded execution: any accepted patch terminates in a statically known
  worst-case number of operations per sample (and per ≤1024-frame block). `blockBudgetMs` in
  `device.ts` remains observation-only telemetry for wall-clock spikes; it cannot interrupt
  synchronous WASM. No interruptible fuel counter is generated because user code has no
  unbounded runtime loops, and a synchronous host cannot safely interrupt WASM mid-call
  without an import/shared-memory channel; the static bound is stronger and cheaper. A
  worst-case patch is bounded by `MAX_SAMPLE_OPS * 1024` operations per process call.

## Compiler pipeline

`lex/parse` is `parseProgram` from `psychoscript`. `compiler.ts` validates the AST subset,
checks the helper call graph for cycles and computes the static expanded per-sample work
bound, builds a memory layout, and emits a WebAssembly binary directly with `wasm.ts`:
types, 7 math imports (`env.sin cos tan tanh exp log pow`), one fixed memory, exported
`memory` and `process(frames: i32)`. Immutable per-sample loads (inputs, params, voice/ctx
fields) are hoisted to function entry so cached locals are always initialized regardless
of branches. The wasm module is validated with
`WebAssembly.validate` before returning. Runtime (`device.ts`) instantiates it with only
those Math imports — no other host access is possible; the sandbox is the Wasm module's
import list. Noise uses an in-memory LCG (no Math.random) for determinism.

## Delay read/write convention

Internally a delay has a write pointer `ptr` (next slot to overwrite). `writeDelay(name, x)`
writes buffer[ptr] then advances `ptr = (ptr + 1) % max`. `readDelay(name, samples)` clamps
`samples` to `[0, max-1]`, reads at `pos = ptr - samples` wrapped into `[0, max)`, and
linearly interpolates floor/next taps. Therefore:
- read **before** write with `samples = N` returns the sample written exactly `N` frames earlier;
- read **after** write with `samples = N` returns the sample `N-1` frames earlier (the pointer
  already advanced).

Voice delays are cleared to zero on every note spawn (deterministic per note); effect delays
start at zero on instantiation.

## Built-in JS reference

In the interpreter, provide these globals (see `dsp.test.ts` `renderReference`):
`fract`, `clamp`, `saw`, `square`, `tri`, `noise`, `adsr`, `readDelay`, `writeDelay`,
`delayHandle` (harness helper for delay ids). State is the `state` object; params are resolved
numeric values; `Math` comes from PsychoScript. `adsr` in the reference harness receives the
same `v` object with an extra `durS` field (gate-off time) because the harness tracks note
duration. Tests compare compiled Wasm against this interpreter on several patches and assert
max sample difference < 1e-6.

## Starter library (`patches/`)

| file | kind | character / genres |
|---|---|---|
| `fm_ep.js` | instrument | 2-op FM electric piano, velocity-dependent index; lo-fi, neo-soul, ambient keys |
| `808.js` | instrument | pitch-drop sine sub + soft clip; trap, hip-hop, R&B |
| `reese.js` | instrument | detuned saws + square sub + moving comb; DnB, dubstep, dark techno |
| `supersaw_pad.js` | instrument | 5 detuned saws, chorus-like drift, long envelope; trance, synthwave, cinematic |
| `ks_pluck.js` | instrument | Karplus-Strong delay string; folk, indie, house plucks |
| `metallic_hat.js` | instrument | 6 inharmonic squares + resonant bandpass; techno, trap, DnB |
| `clap.js` | instrument | multi-burst noise + bandpass + tail; house, techno, breakbeat |
| `wavefold_bass.js` | instrument | saw+sub into triangle wavefolder + LP; dubstep, bass house, acid |
| `granular_texture.js` | instrument | noise-modulated long delay ambient smear; ambient, downtempo, IDM |
| `plucked_bell.js` | instrument | 5 inharmonic sine partials + strike noise; trance, cinematic, trap bells |
| `tape_wobble.js` | effect | wow/flutter modulated stereo delay + saturation/hiss; lo-fi, chillwave |
| `bitcrush.js` | effect | bit-depth quantize + sample-rate hold; hyperpop, glitch, electro |
| `gated_reverb.js` | effect | cross-fed feedback delays with envelope gate; synthwave, 80s pop |
