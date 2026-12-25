# Sound design

Choose the source of each sound first, then inspect parameters, snapshot the
patch, vary exactly one control, and compare level-matched previews.

## Recordings or PsychoScript

For realistic acoustic instruments, prefer recordings when the user allows
external material: check the licence and ask before large downloads. Use `dsl`
(PsychoScript) for synths, textures, effects and special colours, or when no
recordings are allowed. Offer the user the choice; `guide acoustic` has the
details. Never ship an untouched default preset either way.

The guide topics `resonance`, `envelopes`, `budget`, `acoustic` and `sections`
give measured behaviour with tested examples; [DSP
primitives](../../../docs/dsp.md#measured-behaviour-and-tested-examples) has the
full tables.

## Starter voice

Copy, adapt to the brief and compile with `dsl`; probe across register and
velocity before arranging. `lab` lists modeling primitives ([DSP
primitives](../../../docs/dsp.md)); return `[left,right]` from
`voice` for stereo.

```js
const params = {
  cutoff: { default: 1200, min: 80, max: 12000, unit: "Hz" },
  drive:  { default: 0.6,  min: 0,  max: 4,     unit: "x" },
}
const state = { phase: 0 }
const delays = { flt: 8 }
function voice(v, p, s, d) {
  s.phase = fract(s.phase + v.freq / v.sr)
  const x = saw(s.phase, v.freq / v.sr)
  const y = svf(d.flt, x, p.cutoff, 0.35, 0)
  return Math.tanh(y * (1 + p.drive * 3)) * adsr(v, 0.005, 0.15, 0.6, 0.25) * v.vel
}
```

## Inputs

- Target device/track ID (from the score or `device {}` catalog).
- The musical intent to serve (e.g. "darker drop bass"), not a parameter
  number, and what external material (if any) the brief authorizes.
- Cold-start capability discovery: `describe` (tool input schemas, optional
  `query?` and required `session` fields), `guide`, `guide design` and
  `guide instruments`, `workflow`, `lab`, `patches` and `device {}`.

Quality bar for every sound: intentional, layered design (crafted synthesis or
well-chosen recordings with expressive articulation, never a raw default); purposeful, gain-staged,
musically timed FX (saturation, modulation, EQ, dynamics) with no mud, clicks,
ringing or aliasing. Test nonlinear stages at oversampled settings when needed
and keep the mix headroom intact.

## Tool calls

1. Cold start with `capabilities`, `guide design`, `guide instruments`,
   `lab`, `patches`/`patch`, `device {}` and `device {type}`. Design from
   the brief: choose recordings or `dsl` as described above, give the signature
   sound (hook, low end or drums) a brief-specific design, starting a `dsl`
   voice from the starter above, and probe it before arranging. Built-in
   `patches` are reading references for synthesis techniques to adapt, not
   defaults to drop in; use stock FX (`stock.eq`, `stock.compressor`,
   `stock.saturation`, `stock.reverb`, `stock.delay`, ...) for mix and
   master. Generated SFZ presets `stock.keys`, `stock.kit`, `stock.strings`,
   `stock.winds` and `stock.brass` on `stock.multisampler`, and inline SFZ
   using `gen/` samples, use procedurally generated samples, not recordings;
   use them as references or placeholders only when the brief asks for them
   or a sound is not needed. Presence in `guide instruments` or a preset
   list is availability, not tested quality: probe register and velocity
   before claiming how a sound behaves.
   External samples, SFZ packs/assets, plugins, downloads or scans are only for
   a brief or user that authorizes them. When authorized, CLAP and VST3 need
   their native hosts; `lab.plugins.installed` is host presence,
   `inventoryState` distinguishes unscanned, invalid and scanned inventories, `inventoryEntries` is historical and
   `supportedEntries` counts digest-verified candidates; confirm playback using `probe`. VST3 without its host and all
   LV2 entries are discovery-only. Query plugins by ID with `plugins.list`/
   `plugins.describe`, capture state with `plugins.state`, and use
   `freeze`/`thaw` for exact recall. `packages` searches only the
   host-configured registry (`SOUNDLOOP_REGISTRY`), not installed assets;
   `install`/`ensure` lock registry artifacts. Never scan, install, download or
   request outside setup unrequested; report the gap instead.
2. `device {type}` for the chosen stock device: parameter names, units,
   min/max ranges, defaults, automation support (`auto: true | "step"`), kind,
   channels, latency/tail and meters. Never guess parameter names; bind
   automation to device and parameter IDs, never display names. Custom DSP
   uses `dsl` (compile-check) with `patches`/`patch` as reading references
   to adapt; `generate` creates original one-shots, wavetables and impulse
   responses.
   Save/reuse device designs with `preset.save`/`preset.list`/`preset.apply`.
   For stereo synthesis `voice()` can return `[left,right]`; declare
   `tables` and use `readTable`/`readTable2D` for wavetable DSP.
   `stock.multisampler` takes exactly one of `preset`, inline `sfz`, locked
   `pack` or SFZ `asset`. Valid native examples:

   ```json
   {"id":"kit","type":"stock.multisampler","preset":"stock.kit","params":{}}
   ```

   ```json
   {"id":"keys-inline","type":"stock.multisampler","params":{},"sfz":"<region> sample=gen/key_60_mid.wav lokey=0 hikey=127 pitch_keycenter=60 ampeg_release=0.25"}
   ```

   Inline SFZ accepts generated names or imported sample IDs and hashes.
   Local `import` resolves relative WAV/FLAC files inside the SFZ folder.
   MCP `sfz.import` takes mapping text, never file paths. `#include` is
   unsupported. Check parser warnings before arranging.
3. Snapshot the current patch (`snapshot` then `restore` by name); load a
   different patch via `script`/`edit` against one base revision, leaving
   project automation lanes intact unless intentionally changed (`schema` has
   the automation fields).
4. Vary one control. Render a one-shot or short range twice with `bounce`
   (same revision pair, `fromFrame`/`untilFrame` or `maxSeconds`), solo and in
   context; level-match with `compare`. A single-tap bounce renders only the
   nodes that tap depends on (including `tap:"master"`, which still omits
   muted, solo-excluded and empty tracks); use telemetry or a cache-enabled
   path when you need the whole graph to run.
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
- Absent parameter, unsupported format or absent asset → identify the
  affected device; report the gap, no silent replacement, no half-committed
  edit, no unrequested install or scan.
- Both variants fit the brief and differ in taste → preserve both for
  audition.

## Outputs

- Chosen instrument or device, which `dsl` voice was authored or adapted or
  which recordings were used (with licence), and
  whether any preset was a brief-requested placeholder or authorized external;
  availability vs probed/tested behavior stated plainly.
- Changed parameter ID with old → new value and unit.
- Solo and in-context previews, loudness-matched, same revision pair.
- Measurement deltas (level, tone bands, timing) between the two variants.
- Snapshot ID to restore the previous patch.

## Judge an instrument over its range

`probe` with `test` renders every pitch and level in one pass and measures each note: tuning, level, attack, partials, noise, movement, decay, release and clicks, then evenness, a chord, a fast phrase, slurs and cost.

```json
{"session":"ID","source":"patch:rhodes_tine","test":{"from":"C2","to":"C6","step":6,"velocities":[40,80,120]}}
```

- Instrument: `source` (DSL or `patch:name`), `chain` (stock device, or `stock.multisampler` with `asset`) or `track`.
- Short notes: `"seconds":0.1`. Struck sounds: `"tail":3`.
- Findings are measurements with a threshold and what to check, not grades. Do not tune all players of a section alike to clear them.

## From recordings to an instrument

```sh
soundloop import-instrument SESSION path/to/sustains path/to/short --pattern "{*}_{note}_{layer}"
```

The pattern is optional; common names are recognised. A recording is only placed on a note the importer is certain of. Others are left out and listed in `needsNote`; give their notes from the library's documentation or SFZ and import again:

```sh
soundloop import-instrument SESSION path/to/drums --note 'Drum1_*=F#2' --note 'Drum2_*=A#2'
```

Read `tuning`, `tuningLeftAlone`, `gaps`, `problems`, `leftOut` and `needsNote`, then test the returned device as above.

Level matching gives every velocity layer of a key the same measured loudness and carries the soft-to-loud range smoothly across velocities with `amp_veltrack`; a layer whose noise cap keeps it quieter stays quieter and is listed in `leftQuiet`. Tuning of pitched recordings is applied only when the periodicity measurement agrees within 12 cents with a Hann-spectrum harmonic check; a drum uses its `1 : 1.5 : 2` modes. Unsupported estimates stay at 0 and appear in `tuningLeftAlone` (a periodicity/harmonic disagreement lists both values, unless the periodicity is more than 100 cents from a named note, which is reported with a `--note` hint instead). Recordings of one drum and note share one correction, or all stay at 0 when they disagree by more than 30 cents. An estimate more than 100 cents from a named note is left alone and reported with a `--note` hint.
