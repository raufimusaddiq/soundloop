# Taste and sound identity

Name the sound a listener should remember. Test that sound against the brief
before arranging the rest of the track.

## 1. Derive the sound from the brief

1. Write the brief's character in musical words before touching devices: energy, space
   (dry/close vs wide/distant), texture (clean, dusty, metallic, warm, glassy), motion
   (static, pulsing, evolving) and the one sound a listener should remember.
2. For each role (drums, low end, harmony, hook, texture) write one sentence describing the
   sound you want and why it serves the brief. If two roles get the same description, one
   of them is redundant or underdesigned.
3. Genre knowledge is evidence, not a template. Use it to form hypotheses (tempo range,
   groove, typical registers), then decide what this track does differently.
4. Check capabilities before designing (`describe`, `device {type}`, `schema`,
   `patches`, `dsl {source}`); never guess parameter names.

## 2. Design sounds, don't select them

- **Recordings or PsychoScript:** `guide acoustic` covers the choice; use `dsl` for synths, textures, effects and special colours. If the brief already specifies synthesis and no external assets, proceed without asking again at every instrument.
- **Signature sound:** give at least one sound, usually the hook, low end or drums, a
  brief-specific design and probe it across register and velocity. Build a `dsl` voice
  from synthesis choices (oscillators, modulation, filter movement, envelopes,
  saturation, space), not by trimming a default; write your own DSP when needed, check
  it with `dsl {source}`, and test with `probe`. `generate` creates original one-shots,
  wavetables and impulse responses. `patches` are reading references for synthesis
  techniques; adapt their character in your own voice, not only their level. The
  starter in `guide instruments` uses `adsr`, `svf` and `tanh`.
- **Stock presets are placeholders:** see [sound design](sound-design.md) and
  `guide instruments` for generated SFZ, inline `gen/` samples and authored
  custom SFZ; probe before claiming quality.
- **Drums deserve design too.** Tune kick pitch and body decay to the track's key and
  tempo; give snares and claps their own noise colour (tone, decay, burst count),
  transient and hats at a brightness that suits the mix. The same settings in every
  project make every project sound alike.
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
  custom or meaningfully adapted `dsl` (a library patch needs 3+ params or a
  character param), original sampled material (`stock.sampler` with a project asset,
  `stock.multisampler` with custom SFZ referencing project/imported samples, pack
  or asset), or plugin params/state. Stock device tweaks only warn and stock devices
  at defaults fail; built-in presets and inline `gen/` SFZ count as stock (defaults
  fail, tweaks warn). It cannot judge taste; check `timbre`/`palette` and listen.

## 4. Harmony and melody

- **Register:** follow the intended line through the texture; compare octave occupancy,
  sustained overlaps and contrast in `layers`. A written pitch and an instrument's spectral
  footprint differ, so check audibility in the passage rather than fixed frequency slots.
- **Voicing:** use `music.chord` with close, open, drop2 or spread voicings. Major
  has an empty suffix: `music.chord("C")` and `music.chord("Cm")` work, while
  `"Cmajor"`, `"Cmaj"` and `"Cminor"` are invalid. Prefer inversions that keep
  common tones and move the top line by step. Don't double the bass root in several
  octaves.
- **Melody:** a short motif with a clear contour and rests; state it, answer it (alter one
  note or the rhythm), fragment it later. Keep one element simple. Plan sparse
  phrases at bar level before writing: plan whole-bar rests across all lead and answer parts, then
  check how far tails extend. Repetition is valid; do not force novelty or set a blanket density
  target.

## 5. Groove, articulation and phrasing

- Start from two bars with a clear pulse. Use one
  shared groove map (grid, swing, anchor tracks, locked pairs) when parallel writers
  split the arrangement. Keep low-end pairs (kick/sub, bass/beat) aligned, count
  competing fills, and account for samples whose internal attacks are already late or
  early. Perfect quantization, deliberate swing and triplets are all valid.
- Do not humanize notes or add blanket velocity variation to pass a check.
  Uniform velocity can be intentional or mechanical; report the observed
  distribution, check the brief and preserve a deliberately uniform part. If a
  part still sounds robotic, change
  articulation and phrasing: accents, ghost notes, note lengths, rests, velocity
  layers, vibrato, attack/release envelopes, legato overlap and filter or saturation
  movement. Let those choices shape the phrase. A rest and a tail differ: a tail
  can mask the next attack. When a passage is crowded, subtract before adding and
  test removing foreground and answers together; compare rendered candidates and
  listen to them. An audio critic must consume the audio; if unavailable, report
  the result as `unlistened`. See [subtractive review](subtractive-review.md).
- If the brief calls for natural looseness, use `music.humanize(notes, seed)` with an
  explicit per-part seed and `music.swing(notes, ratio)` for swing; rendering stays
  deterministic. Keep the low end tight, leave margin so notes never run past the
  pattern end or overlap the same pitch. Check rendered percussion by ear when
  possible. Timing measurements alone cannot establish feel.

## 6. Arrangement contrast

- Plan in 4- or 8-bar blocks. Every boundary changes at least one audible thing: a part
  enters or leaves, a pattern varies, a filter opens, density or register changes, the
  voicing moves.
- If two blocks have identical patterns, devices and automation, they are the same section.
- Keep a contrast ledger before rendering (bar ranges, energy 1–5, active parts, the change
  at each boundary), then check it with `fingerprint` (bar-grid sections, per-section LUFS).
  Preserve intentional repetition, contrast and whole-bar rests; a uniformity
  warning is not a verdict, and a chart never certifies a whole track.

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
- Preserve section dynamics through [mastering](master-and-deliver.md).
  Check the tonal-shift warning from `master`.

## 9. A/B by taste (keep both)

1. Write two deliberately different directions in words before editing, e.g. "A: dry,
   close, sparse; B: wide, smoky, laid-back". Change sound design, voicing, groove or
   density, not only volume or one EQ band.
2. `snapshot` A, build B from the same base, `snapshot` B. Keep both.
3. Render the same range for both, compare level-matched (`compare`), run `timbre`/
   `critique` on each, and listen to both rendered candidates (or state `unlistened`
   if audio cannot be consumed).
4. Present both with musical descriptions and measured trade-offs. Never delete the
   alternative or decide on one metric alone. State `unlistened` if nobody consumed the
   audio and label device listening unknown until tested.
