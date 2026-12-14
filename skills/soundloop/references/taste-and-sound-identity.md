# Taste and sound identity

A correct arrangement can still sound like a preset demo: every track using
default device parameters, identical phrasing, no contrast, no point of view.
This reference turns the brief into deliberate sound choices. Technical green
checks are necessary, not sufficient.

## 1. Signature-sound requirement

Never ship default device parameters. Design **at least one sound from scratch**
per project — the hook, bass, lead, drum kit or texture that makes the track
recognizable — and name it in comments/IDs (e.g. `hook-reed`, `808-sub`).

- Change at least 3 parameters from `device {type}` defaults, or build a chain
  of 2+ devices; verify with `device {type}` that param names and ranges are
  real. Do not guess params.
- Check `device {}` first. The stock rack currently includes `stock.synth`,
  `stock.drum`, `stock.sampler` and effects `stock.gain`, `stock.eq`,
  `stock.compressor`, `stock.delay`, `stock.reverb`, `stock.saturation`,
  `stock.limiter`. If `device` lists them, newer stock devices include
  `stock.gate`, `stock.chorus`, `stock.tape`, `stock.bitcrusher`; `stock.synth`
  may gain `osc2`, `unison`, `filterEnv`, `LFO`, `pitchEnv`; `stock.drum` may
  gain `bodyDecayMs`, `tone`, `mode`. Only use names that `device` actually
  returns.
- Keep the signature sound audible across sections, but vary how it is exposed
  (filter open/closed, dry/wet, delay throw, doubled octave) instead of cloning
  it on every track.
- Prefer a few committed, contrasting timbres over many near-default ones.
  When adding a sound, ask what role it owns (sub, body, hook, air, noise,
  motion) and cut or simplify another element if the role is already filled.

## 2. Timbre palette by genre (stock starting points)

These are **starting points, not presets**. Values are for the stock params in
`device {type}`; if a param is absent, use the closest listed equivalent and
check ranges. Different genres must land on different palettes — do not let
trap, house, lo-fi, ambient, DnB and synthwave converge on the same midrange
saw with the same cutoff.

### Trap (130–160 BPM, half-time feel)

- Palette: deep 808 sub, tight clicky hats, crisp layered snare/clap, dark
  sparse keys or bell. Lots of low-end weight and empty space.
- `stock.drum` kick/808: `pitchHz` 44–52, `pitchDecayMs` 180–260, `noise`
  0.03–0.08, `noiseDecayMs` 30–60 (if listed: `bodyDecayMs` 200–280,
  `tone` dark, `mode` sine/808 if offered).
- `stock.synth` 808 bass: `waveform` "sine" or "triangle", `cutoffHz`
  180–350, `resonance` 0.10–0.25, `attackS` 0.002–0.005, `decayS` 0.4–0.8,
  `sustain` 0.5–0.7, `releaseS` 0.5–0.9, `glideMs` 40–90; add gentle
  `stock.saturation` soft `driveDb` 2–5.
- Hats: `stock.drum` `pitchHz` 6000–9000, `pitchDecayMs` 18–35, `noise`
  0.9–1.0, `noiseDecayMs` 30–60. Snare/clap: `pitchHz` 170–220,
  `pitchDecayMs` 70–110, `noise` 0.7–0.9, `noiseDecayMs` 120–180.
- Signature: gliding 808 bassline with rests, a dark 3–5 note minor/phrygian
  motif (use `music.scale(tonic, "phrygian")` or `"minor"`), or a tape-smeared
  texture (if `stock.tape` exists). Use hat rolls and a dropped bar before the
  drop; keep verses sparse, 8-bar drops fuller.
- Voicing: dark minor 9ths/add9s, low register only; leave the high-mid open
  for hats/vocal chops.

### House (120–126 BPM, four-on-the-floor)

- Palette: tight punchy kick, offbeat open hat, warm filtered bass, chords or
  stabs, shaker groove. Mid-forward and danceable, never trap-deep.
- `stock.drum` kick: `pitchHz` 50–58, `pitchDecayMs` 60–90, `noise` 0.12–0.25,
  `noiseDecayMs` 20–40. Open hat: `pitchHz` 6500–8000, `pitchDecayMs` 40–80,
  `noise` 0.9, `noiseDecayMs` 90–160. Closed hat: `noiseDecayMs` 25–45.
- `stock.synth` bass: `waveform` "saw", `cutoffHz` 350–700, `resonance`
  0.30–0.50, `attackS` 0.003–0.008, `decayS` 0.12–0.20, `sustain` 0.2–0.35,
  `releaseS` 0.08–0.15.
- `stock.synth` chord/stab: `waveform` "saw" or "square", `cutoffHz`
  1200–2400, `resonance` 0.15–0.30, `attackS` 0.01–0.03, `decayS` 0.20–0.35,
  `sustain` 0.35–0.5, `releaseS` 0.25–0.4; add `stock.delay` `time` "1/8."
  `feedback` 0.25–0.4 `mix` 0.2–0.3 and `stock.reverb` plate `decayS` 1.2–1.8
  `mix` 0.18–0.28.
- Signature: a filtered chord stab with a short delay throw, a rising pad
  under the build, or a vocal-chop treated with `stock.delay` ping-pong.
- Groove: `music.swing(notes, 0.12–0.2)` on shakers/hats, kick and bass on the
  grid; bass often offbeat (8th-note bounce). Chords: 7ths/9ths in close
  voicing, repeat 4-bar cycle with a 1-bar break every 8 bars.

### Lo-fi (72–88 BPM, boom-bap)

- Palette: dusty rounded kick/snare, swung hats, warm detuned keys, soft bass,
  tape noise and gentle saturation. Low-mid warmth, rolled-off top.
- `stock.drum` kick: `pitchHz` 55–68, `pitchDecayMs` 110–180, `noise`
  0.2–0.4, `noiseDecayMs` 60–110. Snare: `pitchHz` 180–230, `pitchDecayMs`
  80–130, `noise` 0.55–0.75, `noiseDecayMs` 100–160.
- `stock.synth` keys/pad: `waveform` "triangle" or "sine", `cutoffHz`
  900–1600, `resonance` 0.08–0.2, `attackS` 0.02–0.06, `decayS` 0.3–0.6,
  `sustain` 0.45–0.65, `releaseS` 0.4–0.8; if `stock.tape` exists, add wow/
  flutter and low-pass ~4–8 kHz; otherwise `stock.eq` `lpHz` 6000–9000 and
  `stock.saturation` soft `driveDb` 3–6.
- Signature: deliberately imperfect keys (drop2/m9/maj7 voicings with
  `music.chord(symbol, {voicing: "drop2"})`), a vinyl/noise texture or a
  detuned bell motif.
- Groove: `music.swing(notes, 0.28–0.4)`; humanize each instrument with a
  different seed (`atTicks` 12–24, `velocity` 10–20), keep the kick slightly
  late or straight. Sample-based feel: clear space, little high-end clutter.

### Ambient (60–90 BPM or beatless)

- Palette: slow attacks, long tails, soft sine/triangle harmonics, wide
  reverbs and delays; almost no transient. Do not use a punchy kick/house
  bass palette here.
- `stock.synth` pad/drone: `waveform` "sine" or "triangle", `cutoffHz`
  700–1800, `resonance` 0.05–0.2, `attackS` 0.8–2.5, `decayS` 1.5–4,
  `sustain` 0.7–0.9, `releaseS` 3–6, `glideMs` 120–300 (if listed, slow LFO
  and filter envelope).
- `stock.reverb`: `algorithm` "plate" or "room", `preDelayMs` 60–150,
  `decayS` 6–12, `dampingDb` 8–14, `lowCutHz` 150–300, `width` 1.2–1.6,
  `mix` 0.4–0.6. `stock.delay`: `time` "1/2" or "1/4", `feedback` 0.45–0.65,
  `hpHz` 300–500, `lpHz` 3000–4000, `mix` 0.3–0.5.
- Signature: an evolving drone with slow filter motion, a long-tailed bell
  motif, or a noise/air bed. Use open/spread voicings and long held notes
  (4–8 bars). Move one element per 4–8 bars (add a fifth, open the filter,
  change octave).
- Tail control: `bounce` defaults can extend far past the last bar; pass
  `maxSeconds` or `untilFrame` and check the returned warning/`tailFrames`.

### DnB / drum & bass (172–176 BPM)

- Palette: fast crisp breaks, deep sub + growling mid bass, tight snares,
  metallic hats. Wide, energetic, aggressive mid-bass; no lo-fi softness.
- `stock.drum` kick: `pitchHz` 55–65, `pitchDecayMs` 45–70, `noise` 0.08–0.15,
  `noiseDecayMs` 20–40. Snare: `pitchHz` 170–220, `pitchDecayMs` 80–120,
  `noise` 0.75–0.9, `noiseDecayMs` 120–180. Hats: `pitchHz` 6500–8500,
  `pitchDecayMs` 18–30, `noise` 0.95, `noiseDecayMs` 25–45.
- `stock.synth` reese bass: `waveform` "saw", `cutoffHz` 250–550, `resonance`
  0.35–0.55, `attackS` 0.005, `decayS` 0.25–0.4, `sustain` 0.75–0.85,
  `releaseS` 0.15–0.2, `glideMs` 20–60; chain `stock.saturation` soft
  `driveDb` 6–10 and, if listed, `stock.chorus` for width; layer a sine sub
  octave below.
- Signature: a moving reese (automate cutoff/resonance), a chopped break
  with ghost snares, or a pitched vocal/rave stab. Two-step kick/snare grid;
  contrast 8/16-bar sections with a half-time breakdown or double-time hats.
- Groove: minimal swing; `humanize` hats with `atTicks` 3–6, keep kicks and
  snares tight.

### Synthwave (96–112 BPM)

- Palette: gated-reverb snare, analog saw bass, detuned lead, wide pad and
  arpeggio, neon delay tails. Retro-futurist warmth, mid/high shimmer, not
  modern trap sub.
- `stock.drum` kick: `pitchHz` 48–55, `pitchDecayMs` 80–120, `noise` 0.08–0.15,
  `noiseDecayMs` 20–40. Snare: `pitchHz` 160–200, `pitchDecayMs` 90–130,
  `noise` 0.75–0.85, `noiseDecayMs` 140–220; send to plate `stock.reverb`
  `decayS` 2–3 `mix` 0.3–0.45.
- `stock.synth` bass: `waveform` "saw", `cutoffHz` 500–900, `resonance`
  0.25–0.40, `attackS` 0.005, `decayS` 0.15–0.25, `sustain` 0.5,
  `releaseS` 0.2; `stock.delay` 1/8. `feedback` 0.35 `mix` 0.2.
- Lead: `waveform` "saw", `cutoffHz` 2200–3800, `resonance` 0.20–0.35,
  `attackS` 0.005–0.02, `sustain` 0.65–0.75, `releaseS` 0.25–0.4,
  `glideMs` 30–80; if `unison`/`osc2` params are listed, detune ±8–15 cents
  and spread. Pad: open voicings, slow attack, long reverb.
- Signature: detuned unison lead, arpeggio through ping-pong delay, or gated
  snare. Sidechain pad/bass with `stock.compressor` keyed to the kick
  (`key: {track: "kick", tap: "postInsert"}`, `thresholdDbfs` −24..−18,
  `ratio` 4–8, `attackMs` 5–15, `releaseMs` 120–220). Form: 8-bar intro,
  verse, chorus lift with added octave/hats.

### Other genres (brief)

- **Pop (100–120 BPM):** bright pluck/synth `cutoffHz` 2500–4500, punchy kick
  (`pitchDecayMs` 60–90), clap/snare on 2 and 4, warm bass `cutoffHz` 350–700;
  I–V–vi–IV or vi–IV–I–V, lift pre-chorus with rising filter + extra hat layer;
  vocal-like lead hook, keep midrange clear.
- **Rock (110–140 BPM):** guitar-like `stock.synth` "square"/"saw" through
  `stock.saturation` (`mode` "hard" or "soft", `driveDb` 8–14) with low-pass
  tone ~4–6 kHz; power-chord fifths in open voicing, live-feel backbeat
  (`humanize` `atTicks` 8–16, `velocity` 8–14), short room reverb; band
  energy, not a lone synth.
- **Afrobeats (95–112 BPM):** syncopated kick/percussion (3-2 clave feel),
  16th shaker, marimba-like `stock.synth` "triangle"/"sine" `cutoffHz`
  1500–2500, `decayS` 0.15–0.25, `sustain` 0.25–0.4; warm sub bass with
  `glideMs` 30–50; call-and-response melody with a 2-bar answer; light swing
  0.1–0.18 on percussion, humanized hats.
- **Jazz (90–140 BPM, swing):** `swing` ratio 0.33–0.42, humanize `atTicks`
  6–12 `velocity` 8–16; walking bass "triangle" `cutoffHz` 500–900, short
  decay; comping with drop2/rootless 7th/9th/13th voicings; brushed drums via
  noise-heavy short `stock.drum`; small room reverb `decayS` 0.8–1.4,
  `mix` 0.15–0.25.

## 3. Voicing and voice-leading rules

- **Register slotting:** sub < 90 Hz (mono), bass 90–250 Hz, low-mid/chords
  250–600 Hz, mid/lead 600–2000 Hz, presence 2–6 kHz, air > 6 kHz. Two parts
  can share a slot only if they alternate in time or are deliberately layered
  (kick + sub).
- **Voicing per role:** close voicing for tight stabs/keys; open or spread for
  pads/ambient; drop2 for jazz/RnB/lo-fi keys and lush 7th/9th chords. Use
  `music.chord(symbol, {voicing})` and `{inversion}` instead of hand-picking
  random notes.
- **Voice-leading:** move each voice by the smallest interval — keep common
  tones, resolve sevenths down, lead the top line by step. Choose inversions
  for smooth bass motion rather than jumping all voices. Avoid doubling the
  same pitch in three octaves unless it is the signature (e.g. octave lead).
- **Melodic shape:** a 3–5 note motif with a clear contour and rests beats a
  continuous scale run. State it, answer it (transpose/alter one note),
  fragment it in the breakdown. Keep at least one element simple so the hook
  reads.
- **Bass vs chords:** bass plays root/fifth/approach notes in a low register;
  chords avoid the bass's root register (invert or omit root in upper
  register). Keep bass mono; check with `stock.gain` `mono`/width or spectrum
  from `inspect`.

## 4. Velocity and timing humanization

- Use `music.humanize(notes, seed, {atTicks, velocity})` with an explicit
  seed per part and record the seed in script comments. Deterministic
  materialization only — rendering never randomizes.
- Leave kick/sub/808 mostly grid-locked (`atTicks` 0–4, or 0 for the initial
  kick) so the low end stays solid. Hats/shakers: `atTicks` 6–14, velocity
  ±8–15. Keys/pads/guitar: `atTicks` 8–20, velocity ±8–18. Lead melody:
  small timing, larger velocity shaping (accents on phrase peaks).
- Accent by role: downbeats/strong beats velocity 105–118, offbeats 80–100,
  ghost notes/soft chord tones 55–80. Avoid flat velocity 100 everywhere.
- Swing only where the genre expects it (`music.swing(notes, ratio)`):
  0–0.05 DnB/trap (tight), 0.10–0.20 house/afrobeats, 0.28–0.40 lo-fi,
  0.33–0.42 jazz. Swing applied to `notes` at pattern-relative ticks; pass a
  copy and keep the original if you layer a straight part.

## 5. Arrangement contrast every 4–8 bars

- Plan sections in 4- or 8-bar blocks. At each boundary change at least one
  concrete thing: add/remove an instrument, open/close a filter, switch
  pattern variation, change drum density, transpose a section, drop the bass
  or drums for 1–2 bars.
- Intro: signature sound + pulse; build: add hats/bass/pad, raise energy;
  drop/chorus: full palette, hook loudest and clearest; breakdown: strip to
  1–2 elements, open space; second drop: add a counter-line or variation;
  outro: remove elements in reverse.
- Avoid the "all parts all the time" flat line: if two sections use identical
  patterns, chains and automation, they are the same section.
- Keep a contrast ledger (bar ranges, energy 1–5, active parts) before
  rendering; after rendering check `fingerprint`/`inspect` per section.

## 6. Transitions and ear candy

- Place transitions on section boundaries (last bar before the drop/change):
  1-bar snare/hat roll (increasing velocity/16ths), noise riser via
  automation (synth `cutoffHz` sweep or drum `noise`/decay), reverse-swell
  style pad, or delay throw on the last note of a phrase.
- Ear candy is sparse and intentional: one subtle element per 4–8 bars (a
  ghost note, a delayed chord stab, an octave harmony note, a filtered noise
  sweep, a pitch-glide answer). Do not stack every trick in every bar.
- Automation: commit lanes in `automation` with `device`, `parameter`, `unit`
  (`"normalized"` 0..1 or the param's unit), `curve` ("linear", or "step" for
  bool/choice params), ascending `points {tick, value}`. Use it for filter
  movement, reverb/delay throws, gain rides and synth cutoff growth.
- Transitions should make the next section feel earned: energy is contrast,
  not only loudness.

## 7. Frequency slotting and gain staging

- Mix for roles: sub/kick low end, bass body, chords mid body, signature/lead
  presence, hats/air top. Cut what is not needed with `stock.eq`: high-pass
  pads/hats (`hpHz` 80–250), low-pass harsh hats/dust (`lpHz` 6k–12k), small
  bell cuts around 250–400 Hz for mud and 2–4 kHz for harshness (Q 1–3).
- Keep lows mono-compatible: check stereo correlation in `inspect`; narrow
  or mono sub/bass (`stock.gain` `mono`/width). Wide reverb on returns, not
  on the sub.
- Gain stage: each track peaks around −12 to −6 dBFS before master; bus glue
  with gentle compressor (`ratio` 2–4, `attackMs` 10–30, `releaseMs` 80–200,
  `mix` 0.5–1); leave master headroom and let `stock.limiter` catch peaks
  with `ceilingDbtp` around −1, checking with `verify`. Do not normalize
  everything to the same loudness per section — loudness contrast is part of
  the arrangement.
- Ducking: use sidechain keys (`key` on `stock.compressor`) for kick/bass and
  pad pump where genre-appropriate (house/synthwave/pop), not everywhere.

## 8. A/B by taste (keep both)

After the brief and technical checks are met, run a taste A/B instead of
optimizing one meter:

1. Describe **two deliberately different musical directions in words** before
   editing, e.g. "A: dry, close, deadpan, sparse — the 808 and hats carry it;
   B: wide, smoky, late-night — saturated keys, longer reverb, laid-back
   swing." Change timbre (signature sound/palette), voicing/voice-leading,
   groove (swing/humanize) or arrangement density — not just volume or one EQ
   band.
2. Build both from the same base revision with separate snapshots (Snapshot A
   before editing, Snapshot B after), render the same tap and range with
   `bounce`, analyze with `inspect`/`fingerprint`/`compare`, and level-match
   in `compare`.
3. Present both to the producer with musical descriptions and measured
   trade-offs (e.g. "A is tighter and more upfront; B is wider and softer
   with more tail"). Keep both snapshots/revisions so either restores; never
   delete the alternative or pick solely by a metric.
4. If the brief asks for a specific direction, still keep the contrast honest:
   one option closer to the brief, one pushing the signature sound further.

When available, the planned `timbre`, `palette` and `critique` operations
will describe the actual timbre palette and give structured taste feedback;
until then, do this procedure explicitly in your notes and record the chosen
revision and snapshot pair.
