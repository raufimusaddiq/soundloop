# Sound design

Inspect parameters, snapshot the patch, vary exactly one control, and compare
level-matched previews.

## Inputs

- Target device/track ID (from the score or `device {}` catalog).
- The musical intent to serve (e.g. "darker drop bass"), not a parameter
  number.

## Tool calls

1. `device {}` lists all stock device types with one-line summaries and param
   names. CLAP and VST3 require their native hosts. Check `lab` and the
   scanned status of the actual device; LV2 is discovery-only.
   `plugins.scan` roots come from host configuration (e.g.
   `SOUNDLOOP_PLUGIN_PATH` or the local `scan-plugins` CLI command), not path
   arguments; query plugins by ID with `plugins.list`/`plugins.describe`,
   capture state with `plugins.state`, and use `freeze`/`thaw` for exact
   recall. `engine` only reports installed UAPMD binaries and
   `packages`/`install`/`ensure` search/lock host registry artifacts.
2. `device {type}` for the chosen stock device: parameter names, units,
   min/max ranges, defaults, automation support (`auto: true | "step"`), kind,
   channels, latency/tail and meters. Never guess parameter names; bind
   automation to device and parameter IDs, never display names. Custom DSP
   uses `dsl` (compile-check) with `patches`/`patch` as technique references;
   `generate` creates original one-shots, wavetables and impulse responses.
   Save/reuse device designs with `preset.save`/`preset.list`/`preset.apply`.
   For stereo synthesis `voice()` can return `[left,right]`; declare
   `tables` and use `readTable`/`readTable2D` for wavetable DSP.
   `stock.multisampler` supports an SFZ, preset or locked instrument pack.
   Only use sample material and plugins permitted by the brief.
3. Snapshot the current patch (`snapshot` then `restore` by name); load a
   different patch via `script`/`edit` against one base revision, leaving
   project automation lanes intact unless intentionally changed (`schema` has
   the automation fields).
4. Vary one control. Render a one-shot or short range twice with `bounce`
   (same revision pair, `fromFrame`/`untilFrame` or `maxSeconds`), solo and in
   context; level-match with `compare`.
5. Accept physical units only where `device {type}` supplies them; step
   discrete controls (`auto: "step"` requires step curves). Unsupported
   LFO/envelope routing → editable `automation` lane or `UNSUPPORTED` with the
   missing capability (`device {}` shows which stock devices exist).
6. Keep ordered insert chains and bus sends intact (`chains`/`sends` fields
   in `schema`); test sidechain routing when the patch feeds a compressor key
   (`key: {track, tap}` on the device). `edit`/`script` support `kind:"bus"`.

## Building from primitives

- For pitch movement confined to one voice, set the note's `bendCents`
  to `{from:-200,to:0,ticks:120}` or another gesture. `v.freq` follows
  the ramp; accumulate phase per sample. `expression` takes the same
  shape with bounds 0…1 and already scales the output. Neither moves
  another note's release. `const state={phase:[0,0,0]}` gives each
  voice independent, fixed-size oscillator history (`s.phase[i]`).
- For percussion, start with `guide drums` and `help probe`. Audition the
  intended velocity, then check stacked hits on the bus. Use `guide vocals`
  and `vocalSpace` before claiming a backing arrangement leaves room.

- Use `guide synthesis` and `guide performance`. For a pitched source,
  test isolated notes at different velocities and pitches. Compare early
  and late energy near the first 12 written harmonics. A repeated peak
  across pitches can indicate a body mode, a shared harmonic or a lingering
  tail. Probe the resonator alone with an impulse before changing damping.
  Watch gain buildup when feeding sustained tones into narrow resonances.
- Use `whiteNoise()` for centered excitation. `noise()` is a negative-only
  legacy stream. Both are white (about 75% of energy above 6 kHz at 48 kHz):
  low-pass noise beds unless the brief wants bright air. Use `stiffPartial`
  for inharmonic mode spacing or `disperse` for phase delay when the physical
  design calls for them.
- To model interaction, compare `coupledBody` at zero and nonzero coupling.
  Probe the source and body separately, then vary drive at fixed tuning.
  Check that the intended energy transfer or pitch bend survives the mix.
  `bridgeVelocity` joins two delayed wave paths; `contactForce` and
  `frictionMemory` let the excitation respond to motion and load.
- Compare `hearing.timbre` on the same passage across revisions. A larger
  ERB spread indicates excitation across more auditory bands, while motion
  describes how the normalized spectral shape changes. Neither is a target.

- Consult `lab` for excitation, resonance, waveguide, reflection and
  expression functions. Use `probe {session,source,params,seconds,notes}`
  with notes across the intended register and dynamics. Probe an effect
  alone for an impulse response, or append `chain` device objects to hear
  the interaction. Check `integrity`, tail length and headroom before
  attaching devices to the score.
- For multiple performers, `music.players(part,seed,{count,atTicks,
  durationTicks,velocity,cents,width})` returns editable patterns plus
  per-player pan and tuning. Connect cents to `tune(v.freq,p.cents)`.
  Use `music.modulate(base,[{depth,points}])` to combine gestures into
  a linear automation lane. Keep the choices specific to the performance.
- Inspect `review.layers` in preflight for shared code, register overlap,
  synchronized attacks and parallel motion. Decide whether doubling serves
  the phrase. Compare `contribution` with `node` (track/bus/return) or
  `effect` (insert ID) on the same bars. Check the difference by listening
  where possible, not just from the level of the isolated stem.

## Stopping conditions

- One varied control produces the intended change, level-matched previews
  agree → done.
- Absent parameter, unsupported format, or crashed scan → identify the
  affected device; no silent replacement, no half-committed edit.
- Both variants fit the brief and differ in taste → preserve both for
  audition.

## Outputs

- Changed parameter ID with old → new value and unit.
- Solo and in-context previews, loudness-matched, same revision pair.
- Measurement deltas (level, tone bands, timing) between the two variants.
- Snapshot ID to restore the previous patch.
