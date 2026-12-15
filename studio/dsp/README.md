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
const delays = { line: 48001 }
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

## Independent note gestures and DSP arrays

Use per-note ramps instead of a shared pitch lane when notes overlap. For
example, this score note slides into A4 over 120 ticks, then eases down to
half amplitude starting 480 ticks into the note:

```json
{"id":"scoop","at":0,"pitch":69,"velocity":100,"duration":960,
 "bendCents":{"from":-400,"to":0,"ticks":120},
 "expression":{"from":1,"to":0.5,"at":480,"ticks":240}}
```

`at` on a ramp is relative to the note (default 0), `ticks` is positive.
The endpoints hold before and after the linear ramp, including through
release. Bend in cents (−4800…4800) affects `v.freq`; `v.pitch` stays at the
scheduled MIDI pitch. Expression (0…1) multiplies the voice output **once**
automatically. Use `v.expression` to drive tone as well, or `v.bendCents`
to control additional modulation. Integrate instantaneous frequency into
phase instead of multiplying a changing frequency by `v.age`.

Stock synth, sampler and pitched drum components also follow bends;
noise-only claps have no pitch to change. All stock voices follow expression.
Plugin instruments and MIDI 1 export reject independent ramps rather than
silently dropping them. Save the score with `pack` for editable playback.

Fixed numeric arrays in `state` support oscillator banks and per-mode
filter histories without allocating in the sample loop:

```js
const state = { phase: [0,0,0], ratios: [1,2,3.02] }
function voice(v,p,s,d) {
  let x = 0
  for (let i=0; i<3; i++) {
    s.phase[i] = fract(s.phase[i] + v.freq*s.ratios[i]/v.sr)
    x += Math.sin(2*Math.PI*s.phase[i])/(i+1)
  }
  return 0.25*x*v.vel*adsr(v,0.005,0.2,0.5,0.25)
}
```

Use 1…256 finite initial values per array. Indices must be integers from
0 to length−1. Invalid literal indices fail compilation; invalid dynamic
indices stop processing with `DSP_ARRAY_INDEX`. Reads, writes, compound
assignments and increments support indexing. Arrays reset on each voice
allocation; effects retain one bank per instance. `dsl` returns `stateArrays`
with lengths. Array memory and indexing count toward the existing limits.

## Modeling and space

`lab` lists signatures and units. The building blocks below run inside
the same bounded Wasm patch as your own helpers. They don't load samples
or choose a tuning, ensemble size, envelope or arrangement for you.

### Coupled modes and material contact

`coupledBody(d.pair,drive,sourceHz,sourceDecayS,bodyHz,bodyDecayS,couplingHz,material)`
advances two damped modes. It returns the body displacement; immediately
afterwards `readDelay(d.pair,3)` gives the source displacement. Allocate
five slots per pair. Call once per sample, driving with zero during free decay.

```js
const delays = { pair: 5 }
function process(l,r,p,s,d,ctx) {
  const body = coupledBody(d.pair,l,440,0.4,443,0.8,6,0.04)
  const source = readDelay(d.pair,3)
  return [source,body]
}
```

`probe` this effect with its default impulse. The left channel is the source
and the right is the body for inspection. With coupling zero the right
channel is silent. Each sample rotates and attenuates both modes, drives the
source, then exchanges energy through a lossless rotation of both quadratures.
For equal frequencies, equal decay and zero material shift, the first full
transfer takes about `1/(4*abs(couplingHz))` seconds. Decay times are T60.
`material` in −1..1 softens or hardens each mode by multiplying its frequency
by `1 + material*E/(1+E)` for normalized squared state magnitude `E`.
Drive level matters. This is a reduced modal model, not measured material data.

- `contactForce(compression,speed,stiffness,loss)` uses a unilateral Hertz
  power law with velocity-dependent damping. Positive speed closes the gap.
  Integrate the force with opposite signs on the two interacting masses.
- `frictionMemory(previous,slipSpeed,travel,sr)` evolves a signed friction
  state with finite reversal travel. Store the output in `s` and scale by
  load. Use consistent slip distance and speed units.
- `bridgeVelocity(inA,inB,impedanceA,impedanceB)` joins two velocity-wave
  paths. Use positive impedances; subtract each incoming wave from the shared
  junction velocity to obtain its outgoing wave. Delay both feedback paths.

### Excitation, propagation and space

- `bowForce(relativeSpeed, pressure, grip)` gives signed friction that rises
  then falls with slip speed. `reedFlow(delta, opening, stiffness)` and
  `lipFlow(delta, aperture)` use a signed square-root pressure relation.
  The reed closes as positive pressure increases; the lip opening is an
  external control. These are excitation curves, not full instruments.
  Model feedback by subtracting the previous returning wave before excitation.
- `waveguide(d.line, input, hz, feedback, damping)` writes and returns the
  input plus a delayed reflection. The round trip is `sr/hz` samples
  (clamped to `[2,size-2]`), with linear interpolation and a symmetric
  three-tap loss filter. Use `ceil(sr/minHz)+2` samples or more. Feedback
  is signed, limited to ±0.99999; damping 0..1. Negative reflection inverts
  the wave on every trip, doubling the period of a repeating impulse.
- `resonate(d.mode, input, hz, decayS)` rotates a damped pair of coordinates.
  An impulse of 1 yields `sin(2π hz t) × 0.001^(t/decayS)` for constant
  parameters. Decay caps at 120 s. Each mode needs a dedicated three-slot
  delay. Sum scaled modes to model a resonating body. Keep headroom when
  driving modes continuously. Call each mode and guide once per sample,
  including during release; pass zero to let an impulse ring.
- `stiffPartial(hz,partial,stiffness)` computes the frequency of an
  inharmonic string mode while anchoring the first partial. Use positive
  indices and omit modes at or above Nyquist. `disperse(input,previousInput,
  previousOutput,coefficient)` is an allpass with coefficient clamped to
  ±0.999. Store both histories in `s`. It changes phase delay, so check
  tuning when feeding it back into a guide.
- `reflect(d.line, meters, coefficient)` reads a path at 343 m/s, attenuated
  by `coefficient/max(1,meters)`. Delay clamps to `[1,size-1]` samples.
  Sum paths with equal-power `panL(position)` and `panR(position)` at
  positions −1..1. Call `writeDelay` **once after all reads**, not per path.
- `tune(hz,cents)` applies a pitch ratio. `slew(previous,target,riseS,fallS,sr)`
  smooths a gesture with separate rising and falling time constants. Store the
  result in `s`. `dcBlock(input,previousInput,previousOutput,hz,sr)` rejects
  DC from asymmetric excitation. Store both input and output after each call.
  Each channel needs its own history.

For example, test a reflection path independently of the instrument:

```js
const delays = { path: 4800 }
function process(l,r,p,s,d,ctx) {
  const x = reflect(d.path, 6.86, 0.7)
  writeDelay(d.path, (l+r)*0.5)
  return [x*panL(-0.4), x*panR(-0.4)]
}
```

At 48 kHz the reflection arrives after 960 frames. Test with `probe` before
placing it on a return. Existing user helpers take precedence over modeling
functions with the same name.

## Allowed subset

Values are f64 numbers. No dynamic objects, dynamic arrays, strings, booleans-as-values beyond 1/0,
or functions.

- **Literals**: numeric literals; `true`/`false` become 1/0. Strings are only allowed in
  `params.*.unit`.
- **Declarations**: top-level `const params/state/delays/polyphony`; inside functions `const`/`let`
  with initializers (no destructuring).
- **Statements**: assignment `=` `+=` `-=` `*=` `/=` `%=` `**=` to locals or state `s.name`;
  `++`/`--`; `if` / `else if` / `else`; blocks; `return`; fixed loops
  `for (let i = start; i < N; i++)` (end can also be `<= N`) where start and N are compile-time
  integer constants and the loop runs at most 64 times. The update may be any equivalent
  unit-step spelling: `i++`, `++i`, `i += 1`, `i = i + 1`, or `i = 1 + i`. One normalization
  function validates every loop, computes its iteration count, and produces the loop object
  consumed by both work accounting and codegen; any other form (`i--`, `i += 2`, non-constant
  bounds, etc.) is rejected. Loops are unrolled; no `break`/`continue`; the counter is read-only
  inside the body.
- **Expressions**: `+ - * / % **`, `< <= > >= == === != !==`, `&& || !`, ternary `c ? a : b`,
  `Math.sin cos tan tanh exp log pow sqrt abs sign min max floor ceil round`, `Math.PI`, `Math.E`.
  `Math.sign` returns −1 or 1 for nonzero numbers and preserves ±0 and NaN.
  Logical/relational operators yield 1/0. `%` is truncating remainder like JS.
- **DSP built-ins**:
  - `fract(x)`, `clamp(x, lo, hi)`
  - `saw(phase, dt)`, `square(phase, dt)` — PolyBLEP band-limited, phase in cycles, `dt = freq/sr`
  - `tri(phase, dt)` — triangle with uniform signature (`dt` accepted, shape is derivative-
    discontinuous so not PolyBLEP-corrected)
  - `whiteNoise()` — centered deterministic LCG noise in [-1, 1); per-voice
    seed in instrument mode, shared seed in effect mode. Legacy `noise()`
    stays in [-1, 0) for reproducible saved scores. Use `whiteNoise()` for
    new designs; remove any manual centering when migrating an existing patch.
  - `adsr(v, a, d, s, r)` — voice mode only; seconds; uses the voice gate/age; also tells the
    runtime the release tail is `r` seconds (without an `adsr` call the default tail is 2 s
    after gate-off)
  - `readDelay(d.name, samples)`, `writeDelay(d.name, x)` — fractional linear interpolation;
    `readDelay` reads at `writePointer - samples` and `writeDelay` stores at the pointer then
    advances it; `writeDelay` returns `x`
- **Objects**: `p.<param>` (read-only), `s.<state>` (read/write), `d.<delay>` only as the
  first argument to delay or physical modeling functions, `v.freq/pitch/bendCents/expression/gate/vel/age/duration/releaseAge/sr/bpm` in voice mode,
  `ctx.sr/bpm/sidechainL/sidechainR` in effect mode. No other property access.
- **Helpers**: top-level `function name(a, b, ...) { ... return expr }` with numeric parameters
  and return value, compiled as Wasm functions. Helpers cannot touch `p/s/v/d/ctx` or the
  stateful built-ins (`whiteNoise`, `noise`, `adsr`, delay I/O); pass values in as arguments. Helpers may
  call other helpers, but recursion (direct or mutual cycles) is rejected at compile time
  with line:col + hint.
- **Voice semantics**: `freq` Hz from MIDI note, `pitch` the scheduled MIDI note number after clip
  transpose (C4 = 60; not Hz, constant for the note, useful for key tracking), `gate` 1 while `age < duration`, `vel` 0..1
  (event velocity / 127), `age` in seconds since note start, `duration` scheduled gate length
  in seconds, `releaseAge` seconds since gate-off (zero while held), `sr` sample rate, `bpm` context
  tempo. Voice slots allocate the first free slot or steal the oldest active voice.
- **Rejected with line:col + hint**: closures/arrows, nested functions, while/do/switch/try,
  dynamic arrays/objects at runtime, strings, optional/spread calls, unknown identifiers/functions/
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
- expanded work ≤ 50 000 operations per output sample, enforced both at compile time and
  against actual runtime chunks before WASM dispatch. Synchronous WASM cannot be pre-empted
  mid-call, so `blockBudgetMs` and `cpuRatio` in `device.ts` remain observation-only telemetry;
  the work gate is what bounds execution. Exactly what is counted (same abstract operation
  units as the AST estimator):
  - **Mode function**: the expanded AST work of `voice()` or `process()`. Helper calls are
    expanded at every call site; unrolled loop bodies are multiplied by their iteration count
    (from the single shared loop normalizer, so validators and codegen cannot disagree).
  - **Instrument mode**: voice body work × polyphony; per-sample wrapper overhead (the
    per-voice active/age/update loop × polyphony plus the event-due scan); and voice
    spawn/initialization work per spawn — free/oldest voice slot scan, header fields, `state`
    initialization stores, and clearing every delay buffer (one store per cleared sample plus
    fixed loop setup).
  - **Effect mode**: `process()` body work counted once per output sample, plus fixed
    per-sample wrapper overhead.
  - Compiler exports the resulting coefficients as `CompiledDsl.work = { perFrameOps,
    spawnOps }`. Compile-time validation rejects patches whose worst full `MAX_BLOCK` chunk
    with `MAX_EVENTS` spawns exceeds `MAX_SAMPLE_OPS` per sample.
  - **Runtime pre-dispatch gate (`device.ts`)**: for every actual chunk (`frames` = that
    chunk's length, including short final blocks; `events` = events actually dispatched in
    that chunk, or 0 for effect mode), compute
    `perFrameOps * frames + spawnOps * events` and reject the call *before* any WASM
    `process()` invocation if it exceeds `MAX_SAMPLE_OPS * frames`. Spawn/initialization work
    is therefore never amortized over more frames than the caller actually delivers: e.g. 16
    events in a 16-frame chunk cannot hide a 90 000-sample delay clear behind a 1024-frame
    assumption. All chunks of a call are preflighted before processing starts, so a rejected
    call does not partially render. Short final blocks with no or few events pass normally,
    including the built-in library patches; a call with actual work over budget throws.
  With no recursion and no runtime-variable loops, every accepted chunk (and therefore every
  process call) is bounded by `MAX_SAMPLE_OPS * actual_frames` operations. `blockBudgetMs` in
  `device.ts` remains observation-only telemetry for wall-clock spikes. No interruptible fuel
  counter is generated because user code has no unbounded runtime loops, and a synchronous
  host cannot safely interrupt WASM mid-call without an import/shared-memory channel; the
  compile-time coefficients plus per-chunk preflight gate bound every dispatch.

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

In the interpreter, provide these globals:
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
