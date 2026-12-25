# Taste and sound identity

Technical correctness is not enough. Tracks built from the same default devices sound like
the same demo with different tempos. This reference gives principles, not recipes: there
are no per-genre presets or template songs. Every project designs its sounds from its own
brief and gives its signature sound a brief-specific design, probed before arranging.

## 1. Derive the sound from the brief

1. Write the brief's character in musical words before touching devices: energy, space
   (dry/close vs wide/distant), texture (clean, dusty, metallic, warm, glassy), motion
   (static, pulsing, evolving) and the one sound a listener should remember.
2. For each role (drums, low end, harmony, hook, texture) write one sentence describing the
   sound you want and why it serves the brief. If two roles get the same description, one
   of them is redundant or underdesigned.
3. Genre knowledge is evidence, not a template. Use it to form hypotheses (tempo range,
   groove, typical registers), then decide what this track does differently.
4. Check real capabilities before designing: `describe`, `device {}` / `device {type}`,
   `schema`, `patches`, `dsl {source}`. Never guess parameter names.

## 2. Design sounds, don't select them

- **Recordings or PsychoScript:** for realistic acoustic instruments, prefer recordings
  when the user allows external material (check the licence, ask before large downloads).
  Use `dsl` for synths, textures, effects and special colours, or when no recordings are
  allowed. Offer the user the choice; `guide acoustic` has the details.
- **Signature sound:** every project gives at least one sound, usually the hook, the low
  end or the drums, a brief-specific design and probes it across register and velocity.
  With recordings, choose the instrument, articulation, dynamics and space for the brief.
  With `dsl`, build it from synthesis choices (oscillators, modulation,
  filter movement, envelopes, saturation, space), not by trimming a default.
- **Building blocks:** stock devices are designable synths, percussion and sample
  blocks if used (`stock.synth` with osc2/unison/sub/noise/filter env/LFO/pitch env;
  `stock.drum` modes and body/noise/tone controls; `stock.sampler` with an original
  sample asset), while stock FX are the mixing and mastering tools (`stock.eq`,
  `stock.compressor`, `stock.saturation`, `stock.reverb`, `stock.delay`,
  gate/chorus/tape/bitcrusher). Custom voices use the
  PsychoScript DSP subset (`type: "dsl"`); the starter in `README.md` and
  `references/sound-design.md` uses `adsr`, `svf` and `tanh`. The `patches` library
  contains reading references for synthesis techniques (FM, additive, modal,
  Karplus-Strong, formant, wavefolding, granular-style delay clouds). Read them to learn
  techniques; when you use one, adapt its character and shape in your own voice, not only
  its level.
- **Stock presets are placeholders:** generated SFZ presets on `stock.multisampler`
  (`stock.keys`, `stock.kit`, `stock.strings`, `stock.winds`, `stock.brass`) and
  inline SFZ using only `gen/` sample names use procedurally generated samples, not
  recordings. Custom SFZ must reference project/imported samples (asset hashes) to
  count as authored. Use generated SFZ as references or placeholders only when the brief
  asks for them or a sound is not needed; probe before claiming quality.
- **Write your own DSP** when the building blocks can't express the idea: an unusual
  envelope, a custom waveshaper, inharmonic partials, a resonator, a modulated delay.
  Check it with `dsl {source}` and test it with `probe` before committing.
- **Drums deserve design too.** Tune kick pitch and body decay to the track's key and
  tempo; give snares and claps their own noise colour (tone, decay, burst count) and
  transient; build hats from noise and metallic partials at a brightness that suits the
  mix. Drums made from the same settings in every project make every project sound alike.
- **Generated material:** `generate` creates one-shots, wavetables and impulse responses
  from code, so samples can be original too.
- **Make sounds move.** Static timbres sound cheap. Give important sounds at least one
  slow movement (filter, detune drift, LFO depth, saturation, send level) via modulation
  or automation lanes.

## 3. Avoid convergence

- Run `timbre` and `palette` on your tracks. A "too similar" flag is a hypothesis.
  Use `intentionalPairs:[{a,b}]` for deliberate doublings. Inspect `layers.density`
  and the actual phrase: shared attacks may reinforce a line or hide a second one.
  Test one part with `contribution` before changing synthesis, register or envelope.
- Compare against your previous projects with `palette {compareSessions}`. If your bass,
  lead or drums are close to a previous project's, redesign them.
- Default parameter values are a starting point for measurement, never a delivered sound.
  `critique` checks that a signature device sits in an audible chain and is authored:
  custom or meaningfully adapted `dsl` (adapting a library patch needs 3+ params or a
  character param), original sampled material (`stock.sampler` with a project asset,
  or `stock.multisampler` with a custom SFZ referencing project/imported samples,
  pack or asset), or plugin params/state. Stock device param tweaks only warn, and
  stock devices at defaults fail; built-in `stock.multisampler` presets and inline
  `gen/` SFZ count as stock (defaults fail, tweaks warn). It still
  cannot judge taste or whether the sound is distinctive. Check the result on
  `timbre`/`palette` and by listening.

## 4. Harmony and melody

- **Register:** follow the intended line through the texture. Compare octave
  occupancy, sustained overlaps and contrasting motion in `layers`. A written
  pitch and the spectral footprint of the instrument are different things.
  Check audibility in the actual passage rather than assigning fixed frequency slots.
- **Voicing:** `music.chord(symbol, { octave, inversion, voicing })` with `close`, `open`,
  `drop2` or `spread`. Prefer inversions that keep common tones and move the top line by
  step over root-position blocks that jump. Don't double the bass root in several octaves.
- **Melody:** a short motif with a clear contour and rests; state it, answer it (alter one
  note or the rhythm), fragment it later. Keep one element simple.

## 5. Groove and humanization

- Use `music.humanize(notes, seed, { atTicks, velocity })` and `music.swing(notes, ratio)`
  with an explicit per-part seed. Rendering stays deterministic.
- Accent by role and phrase, not uniformly: strong beats louder, ghosts quiet, fills rising.
- Keep the low end tight (kick, sub, bass small or no timing offsets); let hats, keys and
  pads breathe more. Choose swing from the feel you described, and apply it only to the
  parts that should swing.
- Leave margin so humanized notes never run past the pattern end or overlap the same pitch.

## 6. Arrangement contrast

- Plan in 4- or 8-bar blocks. Every boundary changes at least one audible thing: a part
  enters or leaves, a pattern varies, a filter opens, density or register changes, the
  voicing moves.
- If two blocks have identical patterns, devices and automation, they are the same section.
- Keep a contrast ledger before rendering (bar ranges, energy 1–5, active parts, the change
  at each boundary), then check it with `fingerprint` (bar-grid sections, per-section LUFS).

## 7. Transitions and ear candy

- One transition per section boundary, designed for this track: a roll with rising
  velocity, a riser or reverse swell you synthesize, a filter sweep (`exp`/`scurve`
  automation), a delay or reverb throw, or a drop-out.
- Ear candy is sparse (about one moment per 4–8 bars): an answer phrase in a rest, an
  octave double on a phrase end, a short texture change, a brief modulation.

## 8. Mix taste

- Cut before boosting; boost only identity sounds. High-pass parts that don't need lows.
- Keep sub and bass mono; put width on returns and high parts. Check correlation.
- Use `mix` for every node's loudness, peak, clipping and dynamics activity in one call.
- Ducking, saturation and space are creative choices: use them when the brief calls for
  them, not by habit.
- Preserve section dynamics through mastering. `master {targetLufs}` sets limiter drive;
  check the tonal-shift warning it returns.
- **Studio-quality bar:** finished work must satisfy all five pillars — designed,
  layered timbres; purposeful, gain-staged, timed FX chains free of mud, clicks and
  aliasing; clean frequency separation and headroom with disciplined low end;
  loudness (LUFS)/LRA targets under a true-peak ceiling verified on the export; and
  intentional stereo image, front-to-back depth and verified mono compatibility.

## 9. Pre-delivery checklist

- [ ] The brief's character is written down, and each role's sound has a reason.
- [ ] At least one brief-specific signature sound (authored or adapted `dsl`, or chosen
      and shaped recordings) probed for this project; the user was offered the choice for
      realistic acoustic instruments; no device left at defaults without a reason.
- [ ] No "too similar" pairs between roles, or against previous projects (`palette`).
- [ ] Voicings and voice leading are deliberate; the melody has a motif, an answer and rests.
- [ ] Velocity and timing vary where they should; the low end is tight.
- [ ] `preflight` checked the intended changes before rendering. Compare
      returns with `arrangement`; repetition may be intentional.
- [ ] Check intended accents with `impact` and `transients`, investigate
      competing parts with `masking`, then compare `translation` profiles.
      `audition` provides actual audio. Report if nobody listened.
- [ ] Mix: no clipping, controlled tails, mono low end (`mix`, `inspect`).
- [ ] Effects are purposeful, gain-staged and temporally clean (no clicks, mud,
      ringing or aliasing); stereo width, depth and mono fold-down were checked.
- [ ] Mastering hits the loudness (LUFS) and LRA targets under the true-peak
      ceiling on the exported file; tonal balance translates across profiles.
- [ ] Delivery limits pass on the exported file (`verify`).

## 10. A/B by taste (keep both)

1. Write two deliberately different directions in words before editing, e.g. "A: dry,
   close, sparse; B: wide, smoky, laid-back". Change sound design, voicing, groove or
   density, not only volume or one EQ band.
2. `snapshot` A, build B from the same base, `snapshot` B. Keep both.
3. Render the same range for both, compare level-matched (`compare`), and run `timbre`/
   `critique` on each.
4. Present both with musical descriptions and measured trade-offs. Never delete the
   alternative or decide on one metric alone.
