# Soundloop DSP

Agents write custom DSP in **PsychoScript**, using its numeric DSP subset.
There is no separate "DSP language". The native app parses a patch, checks it
against the rules below and runs it on its own block-based virtual machine. A
patch has no access to files, the network or processes. Never compile untrusted
DSP source into a loadable native library; it runs in the interpreter.

Top-level declarations have no `export` keyword. The built-in patches
(`patches`, `patch <name>`) are complete programs.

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

function voice(v, p, s, d) {             // v gets freq, gate, vel, age, duration, releaseAge, voiceId, sr, bpm
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  const x = saw(s.phase, dt) + 0.5 * Math.sin(2 * Math.PI * s.phase * 0.5)
  s.lp = s.lp + (1 - Math.exp(-2 * Math.PI * p.cutoff / v.sr)) * (x - s.lp)
  return Math.tanh(s.lp * (1 + p.drive * 8)) * adsr(v, 0.005, 0.2, 0.6, 0.3) * v.vel
}
```
Stereo instruments: `voice()` may return `[outL, outR]` instead of a scalar. If any
return in the body is an array, the instrument is stereo; scalar returns in it stay
dual-mono, and patches that only ever return scalars compile exactly as before.
`v.voiceId` (deterministic slot index 0..polyphony-1) supports true stereo panning,
tremolo phase per voice and subtle analog drift:
```js
const params = {
  pan: { default: 0, min: -1, max: 1 },
}
const polyphony = 4
const state = { phase: 0 }
function voice(v, p, s, d) {
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  const x = saw(s.phase, dt) * adsr(v, 0.005, 0.2, 0.6, 0.25) * v.vel
  const pan = clamp(p.pan + (v.voiceId / 4 - 0.5) * 0.25, -1, 1)
  const g = panL(pan), h = panR(pan)
  return [x * g, x * h]                  // stereo output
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
`const delays`, `const tables`, `const polyphony`, `function voice` **or** `function process`, plus small pure
helper functions.

## Wavetables (DSL v3: `tables`, `readTable`, `readTable2D`)

Wavetables are read-only and count toward the same 16 MB memory budget. Declare them at top level
and add `t` as the **last** parameter of `voice`/`process`. The runnable
example below uses a built-in table; the commented bindings show the other
forms:
```js
const params = {
  morph: { default: 0.5, min: 0, max: 1 },
}
const state = { ph: 0 }
const tables = {
  wt: "builtin:analog_morph",                       // built-in fixed-harmonic additive bank (16 frames x 2048)
  // bell: { builtin: "glass_bell" },               // same, object form (8 frames)
  // scan: { asset: "asset:<sha256>", frames: 16 }, // imported WAV/FLAC asset, 16 equal frames
  // slot: { frames: 8 },                           // bound by the device: tables: { slot: "<sha256>" }
  // tiny: [0, 1, 0, -1],                           // literal samples (<= 8192)
}
function voice(v, p, s, d, t) {
  s.ph = fract(s.ph + v.freq / v.sr)
  return readTable2D(t.wt, p.morph + 0.3 * v.mod, s.ph) * adsr(v, 0.005, 0.2, 0.6, 0.25) * v.vel
}
```
- `readTable(t.name, phase)` reads frame 0 as one cycle; `readTable2D(t.name, morph, phase)` clamps
  `morph` to [0, 1], blends adjacent frames linearly and reads each with **4-point cubic Hermite**
  (Catmull-Rom) interpolation. `phase` wraps to [0, 1) for any finite value, negative or huge;
  NaN/±Infinity phase and NaN morph read as 0. Tables are single cycles: reads wrap cyclically.
- Bindings: a device's `tables: { name: "builtin:<name>" | "<sha256>" | "asset:<sha256>" | [samples] |
  { ref | data, frames } }` overrides the source declaration (probe takes the same `tables` for
  `source`; chain devices carry their own). Asset tables are channel 0 of a digest-verified WAV or
  FLAC at its native rate (no resampling; one cycle per frame).
- Built-in banks: `analog_morph` (16 frames: sine → triangle → saw → square), `vocal_formant`
  (8 frames: a e i o u), `glass_bell` (8 frames: soft strike → bright ring). Generated by additive
  Fourier synthesis at load time (zero DC, RMS 0.5 unless peak-limited, at most 64 harmonics per
  2048-sample frame, or 48 for glass_bell; with 64 harmonics at 48 kHz, fundamentals over ~375 Hz
  can alias, so low-pass high notes).
- Limits: ≤ 2 097 152 samples per table (and the 16 MB total), 1..1024 frames, ≥ 2 samples per
  frame, `frames` must divide the length. The base charge is 124 for `readTable` and 244 for
  `readTable2D`, plus the call and one-word arguments (127 and 248 in the cost table).
  Tables cannot be read as values, assigned, or used inside helpers (compute the
  phase in a helper and call `readTable` in `voice`/`process`).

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
0 to length−1. Invalid literal indices fail compilation; an invalid dynamic
index stops processing with `DSP state array index out of bounds`. Reads, writes,
compound assignments and increments support indexing. Arrays reset on each voice
allocation; effects retain one bank per instance. `dsl` returns `stateArrays`
with lengths. Array memory and indexing count toward the existing limits.

## Modeling and space

`lab` lists signatures and units. The building blocks below run inside
the same bounded patch as your own helpers. They don't load samples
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
  is signed, limited to ±0.99999; damping 0..1. It is in tune without any
  correction; see [tuning and ring time](#waveguide-tuning-and-ring-time) for
  choosing both values. Negative reflection inverts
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

## Measured behaviour and tested examples

The numbers were measured at 48 kHz with the finished app: from bounces, or from
`dsl` for operation costs. Notes about the orchestra test come from the agents
who built its instruments. One listener compared two versions of the same
orchestral score and preferred the recordings. The measurements below describe
signal behavior only. For shorter examples, see `guide resonance`,
`guide envelopes`, `guide budget`, `guide acoustic` and `guide sections`.

### `waveguide`: tuning and ring time

No pitch correction is needed: one round trip is exactly `sr/hz` samples and
the damping filter adds no delay. Error of the fundamental and T60 (time to fall
60 dB), with feedback 0.998 up to C3 and 0.9995 from C4:

| note | error, damping 0 / 0.3 / 1 | T60 in s, damping 0 / 0.3 / 1 |
|---|---|---|
| C1 | 0.00 / 0.00 / 0.00 cents | 106.6 / 106.5 / 106.3 |
| C2 | 0.00 / 0.00 / 0.00 | 52.6 / 52.5 / 52.1 |
| C3 | 0.00 / 0.00 / 0.00 | 26.3 / 26.0 / 25.4 |
| C4 | 0.00 / 0.00 / 0.00 | 40.9 / 36.0 / 28.1 |
| C5 | 0.00 / 0.00 / 0.00 | 13.8 / 10.1 / 6.2 |
| C6 | -0.01 / -0.01 / -0.01 | 4.2 / 2.2 / 1.05 |
| C7 | -0.05 / -0.06 / -0.09 | 1.17 / 0.39 / 0.15 |

The level is multiplied on every trip by `feedback * loss`, where

```text
c    = 1 - cos(2*pi*hz/sr)
a    = fract(sr/hz)
loss = (1 - 0.5*damping*c) * sqrt(1 - 2*a*(1-a)*c)
T60  = -6.908 / (hz * ln(feedback * loss))
```

The square root is the treble lost by reading between two samples; the formula
matched measurement within about 1%. For ring time,
`feedback = 0.001^(1/(hz*T60)) / loss`; for the same treble loss at every pitch,
let damping fall as `1/hz`.

- Feedback stops at 0.99999, so the highest notes cannot ring long. With damping
  0 the longest T60 was 1.5 to 6 s from C6 to E6 and 0.5 to 1.9 s from F6 to C7,
  and it jumps from note to note. `resonate` gave exactly the T60 asked for at C7.
- Negative feedback sounds an octave lower with odd harmonics only. Pass `2*hz`
  to get the written pitch back (measured error 0.00 cents at C4).
- A filter inside **your own** `readDelay` loop does lower the pitch. A one-pole
  `s.lp += c*(x - s.lp)` delays low tones by `(1-c)/c` samples. With a 4 kHz
  cutoff the error was -3.4 cents at C2, -13.6 at C4 and -52.7 at C6. Reading
  `(1-c)/c` samples earlier left 0.0, 0.0 and +1.5 cents.

This string is in tune from C1 to C7 (at most 0.05 cents off). Its measured T60
was 5.0 s at C1, 2.7 s at C4 and 1.8 s at C6, as asked, and 1.2 s instead of 1.4 s
at C7 because of the feedback limit.

<!-- guide example: plucked_string -->
```js
const polyphony = 8
const state = { last: 0 }
const delays = { str: 1500 }
function ringGain(hz, ringS, damping, sr) {
  const c = 1 - Math.cos(2 * Math.PI * hz / sr)
  const a = fract(sr / hz)
  const loss = (1 - 0.5 * damping * c) * Math.sqrt(1 - 2 * a * (1 - a) * c)
  return clamp(Math.pow(0.001, 1 / (hz * ringS)) / loss, 0, 0.99999)
}
function voice(v, p, s, d) {
  const ringS = 5 * Math.pow(v.freq / 32.7, -0.3)
  const damping = clamp(40 / v.freq, 0, 1)
  const burst = v.age * v.freq < 1 ? whiteNoise() : 0
  const hit = burst - s.last
  s.last = burst
  const y = waveguide(d.str, hit, v.freq, ringGain(v.freq, ringS, damping, v.sr), damping)
  return 0.15 * y * v.vel * adsr(v, 0.001, 0.001, 1, 0.3)
}
```

### `svf`: gain and bandwidth

At `hz`, low-pass, high-pass and band-pass all have gain `1/(2*(1-res))`.
Band-pass is not normalised: multiply by `2*(1-res)` for a 0 dB peak. Its -3 dB
width is `2*(1-res)*hz`; the notch is as wide.

| `res` | gain at `hz` | low-pass and high-pass peak | width / `hz` | width in octaves | low-pass at `2*hz` | at `4*hz` |
|---|---|---|---|---|---|---|
| 0 | -6.0 dB | 0.0 dB | 1.98 | 2.53 | -14.0 dB | -25.0 dB |
| 0.1 | -5.1 | 0.0 | 1.79 | 2.32 | -13.5 | -24.8 |
| 0.2 | -4.1 | 0.0 | 1.59 | 2.11 | -12.9 | -24.6 |
| 0.3 | -2.9 | 0.0 | 1.39 | 1.88 | -12.3 | -24.5 |
| 0.5 | 0.0 | 1.2 | 1.00 | 1.38 | -11.2 | -24.2 |
| 0.6 | 1.9 | 2.7 | 0.80 | 1.12 | -10.7 | -24.1 |
| 0.7 | 4.4 | 4.8 | 0.60 | 0.85 | -10.3 | -24.0 |
| 0.8 | 8.0 | 8.1 | 0.40 | 0.57 | -9.9 | -24.0 |
| 0.9 | 14.0 | 14.0 | 0.20 | 0.29 | -9.7 | -23.9 |
| 0.95 | 20.0 | 20.0 | 0.10 | 0.14 | -9.7 | -23.9 |
| 0.98 | 28.0 | 28.0 | 0.04 | 0.06 | -9.6 | -23.9 |

Low-pass and high-pass are 0 dB in their pass band. The notch removes `hz`
completely. At `res` 1 the filter rings at a constant level for ever. Measured
at 1 kHz; at 8 kHz the band for `res` 0.6 was 0.64 instead of 0.80.

### `adsr` and `expAdsr`: exact curves

With `x` running from 0 to 1 through each stage:

| | attack | decay and release fall | 10-90% attack | release -6 / -20 / -40 dB |
|---|---|---|---|---|
| `adsr` | `x` | `1 - x` | `0.80*a` | `0.50*r` / `0.90*r` / `0.99*r` |
| `expAdsr` | `(1-exp(-4x))/(1-exp(-4))` | `(exp(-4x)-exp(-4))/(1-exp(-4))` | `0.51*a` | `0.17*r` / `0.54*r` / `0.89*r` |

- Release starts from the level reached: a 50 ms note with a 100 ms attack peaked
  at 0.50 with `adsr` and 0.88 with `expAdsr`.
- Anything you multiply in changes the attack. The square of `adsr` has a 10-90%
  attack of `0.63*a`. A 10 ms level-meter window read 10, 40 and 96 ms for `adsr`
  attacks of 10, 50 and 120 ms. A filter that opens with the note adds to it.
- The last `adsr` or `expAdsr` call sets how long the voice lives: `r` seconds
  after note-off, then it is cut. Put the longest release last. Without either
  call the voice lives 2 s.

### `v.legato`: joined notes

`v.legato` is 1 on a `legato: true` note. It is still a **new voice**: phase,
filters and state start fresh, and it cannot see the previous note, which plays
its own release. Make the join a crossfade: leave out attack noise, pitch scoop
and accent; make the attack as long as the release; take the square root of
`adsr` when notes only touch; when notes overlap by half the release, use plain
`adsr`.

Level around the join against held notes, over 14 intervals from C3, C4 and C5
with a 30 ms window; semitones and low notes beat during the crossfade:

| envelope of the example | notes | typical dip / rise | worst dip / rise |
|---|---|---|---|
| square root of `adsr` | touch | -0.5 / +0.5 dB | -2.5 / +2.5 dB |
| square root of `adsr` | overlap 45 ms | -0.2 / +2.0 | -1.4 / +4.2 |
| plain `adsr` | touch | -3.0 / +0.4 | -5.1 / +0.8 |
| plain `adsr` | overlap 45 ms | -0.1 / +1.3 | -1.7 / +3.1 |
| square root, attack 5 ms | touch | -0.2 / +2.7 | -1.1 / +4.8 |

For a slide between the pitches put `bendCents` on the second note.

<!-- guide example: legato_line -->
```js
const params = {
  releaseS: { default: 0.09, min: 0.03, max: 0.5, unit: "s" },
}
const polyphony = 4
const state = { phase: 0 }
const delays = { lp: 4 }
function voice(v, p, s, d) {
  const attackS = v.legato ? p.releaseS : 0.04
  const env = Math.sqrt(adsr(v, attackS, 0.05, 0.95, p.releaseS))
  const chiff = v.legato ? 0 : 0.1 * whiteNoise() * Math.exp(-v.age / 0.02)
  const dt = v.freq / v.sr
  s.phase = fract(s.phase + dt)
  const tone = svf(d.lp, saw(s.phase, dt) + chiff, 1500 + 1500 * v.vel, 0.2, 0)
  return 0.25 * tone * env * v.vel * v.expr
}
```

### Endings: the release of the last note

`bounce` stops at the last note-off when the instrument is `dsl`, unless an effect
on the way adds a tail. The final release is then missing: a 0.15 s note gave a
0.15 s file that ended at full level. Set `untilFrame` to
`(end of the last note + release) * 48000`; the same note then faded to silence.
`plan` shows `scoreEndFrame` and `tailFrames` before you render.
`stock.multisampler` always gets 1.5 s, and `stock.synth` 0.3 s in this test.

### The 50 000 operations limit and polyphony

```text
total = polyphony * (operations of voice + 50) + 8      must be <= 50000
```

`dsl` returns `work.perFrameOps` and `work.usage` without rendering. One voice may
cost about 6200 at polyphony 8, 3000 at 16 and 1500 at 32. A loop costs its body
times its count, a helper its body at every call, and both sides of an `if`
count. Costs use one-word arguments and decide acceptance, not CPU time.

| operations | what |
|---|---|
| 1 | a number, a name, `v.x`, `p.x`, `s.x`, each operator, `whiteNoise()` |
| 2 to 4 | `Math.sin`, `Math.exp`, `fract` 2; `saw`, `square`, `tri`, `Math.pow`, `readDelay`, `writeDelay` 3; `clamp` 4 |
| 6 to 20 | `adsr` 6; `tune` 12; `panL`, `panR` 16; `s.bank[i]` 17; writing `s.bank[i]` 20 |
| 27 to 50 | `bowForce` 27; `dcBlock` 36; `slew` 38; `reflect` 40; `expAdsr` 46; `pinkNoise` 49 |
| 70 and more | `svf` 70; `ladder` 86; `resonate` 101; `waveguide` 106; `readTable` 127; `readTable2D` 248; `coupledBody` 369 |

Whole blocks for one voice: 10 saw players with their own phase 665; 16
harmonics 1397 with a `Math.sin` each, or 637 with `next = 2*cos*now - before`;
24 harmonics 949 and 40 harmonics 1573 with it. The examples here cost 225
(string), 137 (legato), 1230 (wind) and 2448 (section). A long delay also costs
one operation per sample of its size at each note start.

**Polyphony.** When all voices are busy, a new note takes the oldest one.
Cutting off a release can cause a click. Count both held and ringing notes.
Check `stolenVoices` after bouncing.

- Four-note chords with a 0.3 s release: polyphony 3 cut held notes, and
  4 through 7 cut releases. At 8, two complete chords could overlap.
- Eight notes per second with a 1 s release: 6 and 8 voices were too few;
  9 avoided voice stealing. For a line, start with notes per second times
  release in seconds, plus one.

### Section sounds

Give every player its own tuning, vibrato rate, phase and seat. A steady level
is **not** a goal: real players drift. Measured on held notes at C3, A3, A4 and
A5, as the 5-95% range of a 30 ms level:

| example with 8 players | range |
|---|---|
| one saw with vibrato (A4) | 0.1 dB |
| locked: same tuning, same vibrato | 0.1 to 0.3 dB |
| within 3 cents, own vibrato | 3.1 to 10.2 dB |
| within 8 cents, own vibrato (the example) | 6.6 to 9.6 dB |
| within 15 cents, own vibrato | 7.9 to 8.9 dB |

Independent players add as power: one note of the example peaked near -9 dBFS
and an 8-note chord at +3.4 dBFS before the fader, so leave headroom.
`whiteNoise()` restarts with one seed per voice slot, so a random tuning would
change with the slot. The example takes tuning and vibrato rate from the player
number, and only starting phases from noise.

<!-- guide example: string_section -->
```js
const params = {
  spreadCents: { default: 8, min: 0, max: 30, unit: "cents" },
  vibratoCents: { default: 12, min: 0, max: 50, unit: "cents" },
  apart: { default: 1, min: 0, max: 1 },
  releaseS: { default: 0.25, min: 0.05, max: 1, unit: "s" },
}
const polyphony = 8
const state = {
  first: 1,
  ph: [0, 0, 0, 0, 0, 0, 0, 0],
  vp: [0, 0, 0, 0, 0, 0, 0, 0],
  cents: [0, 0, 0, 0, 0, 0, 0, 0],
}
const delays = { left: 4, right: 4 }
function voice(v, p, s, d) {
  if (s.first) {
    s.first = 0
    for (let k = 0; k < 8; k++) {
      s.ph[k] = 0.5 + 0.5 * whiteNoise()
      s.vp[k] = p.apart * (0.5 + 0.5 * whiteNoise())
      s.cents[k] = p.spreadCents * (2 * fract(0.31 + k * 0.618) - 1)
    }
  }
  const depth = p.vibratoCents * clamp((v.age - 0.15) / 0.5, 0, 1)
  let l = 0
  let r = 0
  for (let k = 0; k < 8; k++) {
    const rate = 5.4 * (1 + p.apart * 0.24 * (fract(k * 0.382) - 0.5))
    s.vp[k] = fract(s.vp[k] + rate / v.sr)
    const dt = tune(v.freq, s.cents[k] + depth * Math.sin(6.2831853 * s.vp[k])) / v.sr
    s.ph[k] = fract(s.ph[k] + dt)
    const x = saw(s.ph[k], dt)
    const seat = k / 7 - 0.5
    l += x * (1 - seat)
    r += x * (1 + seat)
  }
  const g = 0.09 * adsr(v, 0.12, 0.1, 0.95, p.releaseS) * v.vel * v.expr
  return [svf(d.left, l, 2500, 0.2, 0) * g, svf(d.right, r, 2500, 0.2, 0) * g]
}
```

### Breath, bow and cymbal noise

Noise is easily heard as hiss in solo passages. Give the patch separate gains for
tone and noise and probe the same note twice, with `breath: 0` and with `tone: 0`;
the difference of `levels.rmsDbfs` is how far the noise lies below the tone. In
the wind example at A4 and velocity 100 that is -23.6 against -72.6 dBFS: 49 dB.
Soft and high notes leave less distance (41 dB at F5, velocity 30), so test those.

| flute of the orchestra test | noise below tone | what we know |
|---|---|---|
| breath 0.13 | 30.0 dB | a listener heard hiss |
| 0.07 | 35.4 dB | not judged |
| 0.035 | 41.4 dB | no problem in the measurements |
| 0.015 | 48.8 dB | not judged |

Start 40 to 50 dB below the tone and let only the first 30 ms be louder; the
number in the patch means nothing by itself because it depends on the filter and
tone gain. Bow noise 46 to 50 dB below the tone raised no complaint on section
strings. Cymbals are noise by nature: check them in the quietest passage they
ring into. `diagnose.noiseFloor` does not find this kind of noise; it read
-107 dBFS on the flute with audible breath.

`probe`, `mix` and `review` report a `hiss` finding (rule `mix.hiss`) only for steady
noise from 1.5 to 16 kHz that is above -66 dBFS and less than 36 dB under the
music. No finding does not mean the noise cannot be heard: with the breath of `formant_wind` raised to about 33 dB under the tone there was still none, so keep comparing the two probes. At its default the example's breath is 41 dB or more under the tone.

### Wind and brass voices: harmonics with fixed formants

Use 24 harmonics for high instruments and 40 for low ones, multiply each by
formants at fixed Hz for every pitch, and let the treble corner rise with
dynamics so louder is brighter, not only stronger; update one harmonic gain per
sample.

In the example the strongest harmonic stays near 1100 Hz: number 6 at F3, number 3
at F4, numbers 1 and 2 at F5. From velocity 30 to 115 the eighth harmonic at F4
came up from -24 to -18 dB. These starting points come from the orchestra test.
They met their measured targets, but no listener judged them one by one:

| instrument | formants in Hz | treble corner, soft to loud | other |
|---|---|---|---|
| oboe | 1100, 2700 | 600 to 1400 Hz | fundamental -6 dB |
| clarinet | none | 330 to 560 Hz at A3, moves with pitch | even harmonics -24 dB in the low register, -10 dB above B4 |
| bassoon | 470 strong, 1150 | 850 to 2500 Hz | fundamental -4 dB |
| horn | 420 broad, 1400 | 800 to 2200 Hz | no vibrato |
| trumpet | 1200, 2500 | 520 to 9000 Hz | extra roll-off above harmonic 8 |
| trombone | 520, 1500 | 350 to 3200 Hz | no vibrato |
| tuba | 260 broad, 620 | 500 to 900 Hz | fundamental +3 dB |

<!-- guide example: formant_wind -->
```js
const params = {
  tone: { default: 1, min: 0, max: 1 },
  breath: { default: 0.03, min: 0, max: 0.3 },
  formantHz: { default: 1100, min: 200, max: 4000, unit: "Hz" },
  formantDb: { default: 9, min: 0, max: 20, unit: "dB" },
  softHz: { default: 500, min: 100, max: 4000, unit: "Hz" },
  loudHz: { default: 2200, min: 100, max: 9000, unit: "Hz" },
  slopeDb: { default: 14, min: 3, max: 40, unit: "dB" },
}
const polyphony = 6
const state = {
  phase: 0, i: 0, level: 0,
  a: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
}
const delays = { air: 4 }
function partialDb(hz, corner, slopeDb, formantHz, formantDb) {
  const q = hz / corner
  const u = Math.log(hz / formantHz) / 0.35
  return formantDb * Math.exp(-u * u) - slopeDb * 0.7213 * Math.log(1 + q * q)
}
function voice(v, p, s, d) {
  const env = adsr(v, 0.06, 0.08, 0.94, 0.12)
  const dyn = clamp(v.expr * (0.2 + 0.8 * v.vel), 0, 1)
  s.level += (dyn * env - s.level) * 25 / v.sr
  const corner = p.softHz * Math.pow(p.loudHz / p.softHz, s.level)
  const hz = v.freq * (s.i + 1)
  const db = partialDb(hz, corner, p.slopeDb, p.formantHz, p.formantDb)
  const gain = hz < 0.45 * v.sr ? Math.exp(0.11513 * db) : 0
  s.a[s.i] += (gain - s.a[s.i]) * 0.1
  s.i = s.i < 23 ? s.i + 1 : 0
  s.phase = fract(s.phase + v.freq / v.sr)
  const c = 2 * Math.cos(6.2831853 * s.phase)
  let before = 0
  let now = Math.sin(6.2831853 * s.phase)
  let sum = 0
  for (let k = 0; k < 24; k++) {
    sum += s.a[k] * now
    const next = c * now - before
    before = now
    now = next
  }
  const air = svf(d.air, whiteNoise(), 2500, 0.3, 2)
  const loud = Math.exp(0.11513 * 26 * (dyn - 1))
  return 0.12 * (p.tone * sum + p.breath * air) * env * loud
}
```

## Allowed subset

Values are f64 numbers; booleans are 1/0. No dynamic objects, dynamic arrays, strings or functions at runtime.

- **Literals**: numeric literals; `true`/`false` become 1/0. Strings are only allowed in
  `params.*.unit` and top-level `tables` declarations.
- **Declarations**: top-level `const params/state/delays/tables/polyphony`; inside functions `const`/`let`
  with initializers (no destructuring).
- **Statements**: assignment `=` `+=` `-=` `*=` `/=` `%=` `**=` to locals or state `s.name`;
  `++`/`--`; `if` / `else if` / `else`; blocks; `return`; fixed loops
  `for (let i = start; i < N; i++)` (end can also be `<= N`) where start and N are compile-time
  integer constants and the loop runs at most 64 times. The update may be any equivalent
  unit-step spelling: `i++`, `++i`, `i += 1`, `i = i + 1`, or `i = 1 + i`; any other form
  (`i--`, `i += 2`, non-constant bounds, etc.) is rejected. Loops are unrolled; no
  `break`/`continue`; the counter is read-only inside the body.
- **Expressions**: `+ - * / % **`, `< <= > >= == === != !==`, `&& || !`, ternary `c ? a : b`,
  `Math.sin cos tan tanh exp log pow sqrt abs sign min max floor ceil round`, `Math.PI`, `Math.E`.
  `Math.sign` returns −1 or 1 for nonzero numbers and preserves ±0 and NaN.
  Logical/relational operators yield 1/0. `%` is truncating remainder like JS.
- **DSP built-ins**:
  - `fract(x)`, `clamp(x, lo, hi)`
  - `saw(phase, dt)`, `square(phase, dt)`: PolyBLEP band-limited, phase in cycles, `dt = freq/sr`
  - `tri(phase, dt)`: triangle with uniform signature (`dt` accepted, shape is derivative-
    discontinuous so not PolyBLEP-corrected)
  - `whiteNoise()`: centered deterministic LCG noise in [-1, 1); per-voice
    seed in instrument mode, shared seed in effect mode. Legacy `noise()`
    stays in [-1, 0) for reproducible saved scores. Use `whiteNoise()` for
    new designs; remove any manual centering when migrating an existing patch.
  - `pinkNoise()`: Kellet-refined pink noise (six one-pole bands + delayed term) from the
    shared noise LCG; per-voice state in instrument mode, shared in effect mode
  - `adsr(v, a, d, s, r)`: voice mode only; seconds; uses the voice gate/age; also tells the
    runtime the release tail is `r` seconds (without an `adsr` call the default tail is 2 s
    after gate-off). See [exact curves](#adsr-and-expadsr-exact-curves)
  - `expAdsr(v, a, d, sus, r)`: voice mode only; analog exponential ADSR: normalized
    exponential rise/decay/release curves with exact endpoints and a clean denormal/tail
    cutoff; like `adsr` it also sets the release tail to `r` seconds
  - `svf(d.line, input, hz, res, mode)`: trapezoidal zero-delay-feedback state-variable
    filter, stable under fast modulation; `mode` 0=lp 1=hp 2=bp 3=notch, `res` 0..1 (1
    self-oscillates); dedicated delay of size >= 4. See the
    [gain and bandwidth table](#svf-gain-and-bandwidth)
  - `ladder(d.line, input, hz, res, drive)`: 4-pole 24 dB/oct one-pole ladder with tanh
    drive and resonant feedback; `hz` is the per-stage pole, `drive` ~1 lifts gently and
    >1 saturates; dedicated delay of size >= 5
  - `readDelay(d.name, samples)`, `writeDelay(d.name, x)`: fractional linear interpolation;
    `readDelay` reads at `writePointer - samples` and `writeDelay` stores at the pointer then
    advances it; `writeDelay` returns `x`
- **Objects**: `p.<param>` (read-only), `s.<state>` (read/write), `d.<delay>` only as the
  first argument to delay or physical modeling functions, `v.freq/pitch/bendCents/expression/gate/vel/age/duration/releaseAge/voiceId/sr/bpm` in voice mode,
  `ctx.sr/bpm/sidechainL/sidechainR` in effect mode. No other property access.
- **Helpers**: top-level `function name(a, b, ...) { ... return expr }` with at most
  8 numeric parameters and a return value. Helpers cannot touch `p/s/v/d/ctx/t` or call
  voice/process-only built-ins (`whiteNoise`, `noise`, `pinkNoise`, `adsr`, `expAdsr`, delay I/O,
  `readTable`, `readTable2D`, `svf`, `ladder`, `resonate`, `waveguide`, `reflect`, `coupledBody`);
  pass values in as arguments. Helpers may call other helpers, but recursion (direct or mutual
  cycles) is rejected at compile time with line:col and usually a hint.
- **Voice semantics**: `freq` Hz from MIDI note, `pitch` the scheduled MIDI note number after clip
  transpose (C4 = 60; not Hz, constant for the note, useful for key tracking), `gate` 1 while `age < duration`, `vel` 0..1
  (event velocity / 127), `age` in seconds since note start, `duration` scheduled gate length
  in seconds, `releaseAge` seconds since gate-off (zero while held), `voiceId` the voice's
  deterministic slot index (0..polyphony-1), `sr` sample rate, `bpm` context
  tempo. Voice slots allocate the first free slot or steal the oldest active voice,
  which clicks if that voice still sounds. `mix`, `review`, `probe` and `bounce` report it as
  `stolenVoices` with the polyphony that would be enough.
- **Expression fields** (voice mode, from note fields and track MIDI lanes): `v.bend`
  semitones (note `detuneCents/100` + `expression.bend` + the track `pitchBend` lane),
  `v.expr` CC11 0..1 (default 1), `v.mod` CC1 0..1 (default 0), `v.pressure` 0..1
  (note `expression.pressure`, default 0), `v.bright` 0..1 (note `expression.brightness`
  or CC74, default 0.5), `v.sustain` 1 while CC64 >= 64, `v.legato` 1 for a `legato`
  note, `v.pan` -1..1 (note `pan`; apply it yourself, e.g. `panL(v.pan)`). While
  CC64 is down a voice at note-off keeps `v.gate` at 1 and `releaseAge` at 0 until the
  pedal lifts; a pedal pressed after note-off does not revive it.
- **Rejected with line:col and usually a hint**: closures/arrows, nested functions,
  while/do/switch/try, dynamic arrays/objects, runtime strings, optional/spread calls,
  unknown identifiers/functions/params/state/delays/tables, wrong arity, mode mismatches,
  non-constant loop bounds, recursive or cyclic helper calls, expanded per-sample work over
  budget, source > 32 KB, memory > 16 MB, polyphony > 32.

## Limits

- source ≤ 32 768 bytes
- memory ≤ 16 MB (events, parameters, state, delays, tables, voice slots and
  block buffers)
- polyphony 1..32
- fixed loop iterations ≤ 64 (unrolled)
- total compiled statement/expression operations ≤ 250 000
- helper functions take at most 8 arguments
- expanded work ≤ 50 000 operations per output sample ([costs and
  polyphony](#the-50-000-operations-limit-and-polyphony)), checked when the source
  is compiled and again for every processed chunk, including note spawns and
  short final blocks. Loops are bounded and recursion is rejected, so every
  accepted chunk has bounded work. Note spawns are charged to the chunk that
  contains them, so a very short window, such as a one-frame chord onset, can
  exceed this budget; render a longer window and trim it.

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

## Starter library

`patches` lists the library with descriptions, genres and params; `patch <name>` returns the source.
