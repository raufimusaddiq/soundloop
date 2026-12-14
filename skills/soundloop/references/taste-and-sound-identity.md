# Taste and sound identity

Technical correctness is not enough. A mix that uses default devices in every genre sounds
like the same demo six times. This reference gives concrete genre identities, palette-based
starting points, and a repeatable process for turning a palette into a track with a point of
view.

## 1. Start from a genre palette, then make it yours

Palettes live in `studio/palettes/<genre>.js` (documented in `studio/palettes/README.md`):
`trap`, `house`, `lofi`, `ambient`, `dnb`, `synthwave`, `afrobeats`, `drill`, `techno`,
`pop-ballad`. Each is a PsychoScript program (`return { ... }` like `studio/drop.js`) with
roles `drums`, `bass`, `keys`, `lead`, `texture`, `bus`. Every role has a `default` variant
plus 1–3 `signatures` variants (devices + chains). Palette device entries are either stock
(`{ id, type: "stock.*", params }`) or DSL (`{ id, type: "dsl", patch, params }`).

Workflow:

1. `bun studio/cli.ts describe` and `bun studio/cli.ts device '{type}'` for real param
   names/ranges; `bun studio/cli.ts schema '{}'` for score fields. Never guess params.
2. Read the palette's `identity` and `avoid` lists. Pick one variant per role — prefer a
   `signatures` variant over `default` when you want a less obvious sound.
3. Copy the chosen devices/chains into the score. For a `type:"dsl"` palette device, embed
   the patch source from `studio/dsp/patches/<patch>.js` into the device
   `{ id, type: "dsl", source: "<patch source>", params }` (see `studio/examples/<genre>.dsl.js`).
4. **Edit at least 3 parameters** of the chosen signature sound (hook/bass/kit) and at least
   one parameter in two other roles. Change musical character, not only trim: e.g. open a
   filter, change oscillator wave, shorten decay, change saturation drive, change voicing.
   Name the result (`hook-<descriptor>`) in comments/device IDs so you can hear what it owns.
5. Keep that sound audible across sections by changing *exposure* (filter, delay throw,
   octave double, dry/wet) instead of duplicating it on every track.
6. Design **at least one sound from scratch** per project: either a DSL patch from the
   library with modified params, or a stock chain of 2+ devices with ≥3 params changed from
   defaults. It must be the hook, bass, drum kit or texture that makes the track recognisable.

Use the palette as raw material, not a preset: the examples in `studio/examples/` show one
12-bar stock-only and one DSL variant per genre that apply these rules.

## 2. Genre identity sounds (what makes it that genre)

| Genre | BPM / feel | Drums | Bass | Keys / harmony | Lead / hook | Texture / FX / bus |
|---|---|---|---|---|---|---|
| **trap** | 130–150, half-time, lots of space | Deep 50 Hz 808 kick, tight 190 Hz snare/clap, crisp 7.8 kHz metallic hats with 1/16 + triplet rolls | Monophonic 808/sub with pitch drop and soft saturation (`808`, `sub_harm` patches); root/fifth with rests | Sparse dark minor/phrygian bells (`plucked_bell`) or muted Rhodes (`rhodes_tine`); m9/drop2 low register | Short plucked/whistle or breathy formant chop (`formant_vox`), lots of rests | Dark room/plate, tape smear, reverse swell + noise riser before drops; loud 808, midrange empty |
| **house** | 120–126, 4/4, offbeat bounce | Punchy 54 Hz kick, offbeat 7.2 kHz open hat, closed ticks/shaker, clap on 2/4 | Short-decay square/saw or organ-ish sub (`decayS` 0.15–0.2, offbeat 8ths), soft saturation | Plucky 7th/9th stabs through chorus + dotted 1/8 delay; `organ` or `rhodes_tine` | Vocal-ish formant hook, piano/acid riff, delay-thrown | Plate return, sidechain kick→bass/pad pump; mid-forward not trap-deep |
| **lofi** | 74–88, swung boom-bap (0.28–0.40) | Dusty 62 Hz kick, soft 200 Hz snare, low-passed hats; tape hiss | Warm triangle/sine sub, dark cutoff (~400 Hz), soft sat | Detuned triangle/FM keys through tape wow + light bitcrush, drop2/m9/maj7; `rhodes_tine`/`fm_ep` | Sleepy flute or filtered pluck/bell, few notes, late/swung | Tape wow/flutter/hiss, room, vinyl tick; rolled-off top, little high-end clutter |
| **ambient** | 60–82 or beatless | Almost no transient: soft felt tom pulse or mallet punctuation only | Slow sine/triangle drone, 1–2 s attack, 4–6 s release | Slow supersaw/shimmer pad (`supersaw_pad`, `shimmer_pad`, `granular_texture`), open/spread voicings | Distant bell (`plucked_bell`) or breathy formant voice (`formant_vox`), long gaps | 6–12 s plate (pre-delay 60–150 ms, damping 8–14 dB), filtered 1/2 or 1/4 delay feedback 0.5–0.65, slow filter automation |
| **dnb** | 172–176, two-step break | Tight 57–60 Hz kick on 1, snappy 196–208 Hz snare on 2/4 + ghost snares, 16th/32nd metallic hats/claps | Moving-comb detuned reese + sub (`reese`, `sub_harm`, `wavefold_bass`), saturation, resonant motion | Short filtered rave stabs/supersaw pads (`organ`, `formant_vox`) sparsely behind bass | Rave vocal/formant shout, dark saw arp or pluck (`ks_pluck`), dotted delay | Tight room/plate, noise/reverse risers into drops; half-time breakdown contrast |
| **synthwave** | 96–112, retro pulse | 52–55 Hz analog kick, **gated-reverb snare** (`stock.reverb` plate → `stock.gate`, or `gated_reverb` patch), tight hats | Analog saw/pulse bass with filter env, sub, sidechain pump | PWM brass chords (`pwm_brass`) or stock pulse/saw brass through chorus + plate + dotted delay; `supersaw_pad` | Detuned unison lead with vibrato/glide (`pwm_brass` or stock saw unison), arpeggio through ping-pong 1/8. | Big plate + 1/8. ping-pong delay, tape sheen, soft-clip master; mid/high shimmer |
| **afrobeats** | 96–110, syncopated 3-2 bounce | Syncopated 64 Hz kick, 3-2 tom/log-drum bounce, rim/clap, 16th shaker swung 0.10–0.18 | Warm gliding sub (`sub_harm` or sine/triangle, glide 35–50 ms), bouncy offbeat phrases | Bright marimba/steel pan (`steel_marimba`), highlife pluck (`ks_pluck`) or organ skank; 7ths/9ths | Call-and-response flute/steel pan/guitar, 2-bar answers | Shaker air (HP 2.6 kHz), room + light delay; bright percussion top |
| **drill** | 138–146, half-time, sliding 808 | Sparse 55 Hz kick, 200 Hz snare + clap, choppy 8.2 kHz hat figures (rare rolls), rim | Gliding/sliding 808 with harder pitch drop/drive (`808`, `sub_harm`, `wavefold_bass`), legato slides via glide | Cold minor strings/organ (`supersaw_pad`, `organ`), dark plucked bell | Eerie bell/whistle/choir-ish formant, sparse motif | Dark plate + room, tape grit, risers/reverse swells; cold minor key |
| **techno** | 128–140, relentless 4/4 | Tight 56 Hz kick + offbeat open hat, metallic ticks/ride, clap/rim, short room | Acid/rolling saw-pulse bass, high resonance 0.6–0.85, fast filter env, glide, drive | Dub chord stabs through long 3/16 delay + plate (`organ`/saw stabs), dark supersaw pad; m7/m9 | Acid line, metallic pluck or siren (`metallic_hat`, `noise_riser`), long echo | Long plate/delay returns, noise risers, reverse swells, hypnotic filter automation |
| **pop-ballad** | 70–84, slow, emotional dynamics | Soft 58 Hz kick, brushed snare/rim, soft hat/shaker; chorus may add fuller snare/toms | Round triangle/sine bass, soft attack, gentle sub (`sub_harm`), no growl | Felt piano/Rhodes (`rhodes_tine`/stock triangle pluck), warm saw strings, shimmer pad; open/drop2 voicings | Vocal-like formant topline (`formant_vox`), glass bell, or sax-like lead | Large plate 3–4 s, 1/4 delay, gentle glue + limiter preserving verse/chorus contrast |

### Avoid (generic-sounding traps)

- Never give every genre "default sine bass + default saw lead". Check that bass waveform,
  filter/decay, drum tuning and lead timbre actually match the table above.
- Trap/drill: avoid solid 4-on-the-floor, bright house stabs, constant 1/8 saw chords.
- House: avoid trap slides, lo-fi wobble on the whole mix, 8-bar static pad with no stabs.
- Lo-fi: avoid bright modern hats, hard clipping, EDM stabs, clean unwobbled pads.
- Ambient: avoid punchy kick/house bass, dry close drums, narrow mono mix, sudden section jumps.
- DnB: avoid lo-fi low-passed drums, slow 4/4 house kick, static 808 with long pitch drop.
- Synthwave: avoid dry unprocessed snare, narrow mono synths, trap sub-only bass.
- Afrobeats: avoid straight 16-bar house kick, dark trap half-time, dull top.
- Drill: avoid bright major pop chords, dense triplet trap hats; low end needs slide + grit.
- Techno: avoid house piano/gospel organ stabs, trap slides, bright clean pop mix.
- Pop-ballad: avoid EDM drop/four-on-the-floor, distorted aggressive bass, flat verse/chorus dynamics.

## 3. New DSP patch library (use where stock can't do it)

Existing: `808`, `fm_ep`, `reese`, `supersaw_pad`, `ks_pluck`, `metallic_hat`, `clap`,
`wavefold_bass`, `granular_texture`, `plucked_bell`, `tape_wobble`, `bitcrush`,
`gated_reverb`. New patches (all instruments, single-note peak ≈ −6 dBFS at velocity 100,
header comments list character + genres):

| Patch | What it does | Best roles / genres |
|---|---|---|
| `organ` | Additive drawbars (sub/quint/octave/tierce/upper) + key click + percussion decay + drive | House/gospel stabs, afrobeat skank, DnB rave stabs, techno industrial stabs, pop |
| `pwm_brass` | Two detuned PolyBLEP pulses with PWM LFO + filter envelope + vibrato | Synthwave brass chords/lead, 80s pop, city pop |
| `rhodes_tine` | Sine FM body + inharmonic bell tine + bark + tremolo | Lo-fi/neo-soul keys, house chords, pop ballads, synthwave verses, trap night keys |
| `shimmer_pad` | Octave sparkle partials through noise-modulated delay cloud + slow envelope | Ambient/cinematic pads, pop/synthwave lifts, dream pop |
| `sub_harm` | Sine fundamental + saturated 2nd–4th harmonics + punch for phone/laptop translation | Trap/drill/afro/pop/house/techno subs |
| `formant_vox` | Saw/square glottal source through 3 morphing bandpass formants + breath + vibrato | House/trap vocal chops, DnB rave stabs, ambient choirs, pop toplines |
| `steel_marimba` | Modal mallet blending wooden marimba into ringing steel-pan partials + knock | Afrobeats/tropical hooks, ambient punctuation, pop hooks, jazz-funk |
| `noise_riser` | Resonant noise bandpass sweeping exponentially up into a pitched air swell | Transitions before every drop/build (trap, house, techno, DnB, synthwave, drill, afro) |
| `reverse_swell` | Harmonic swell growing exponentially with opening filter + fast release | Pre-downbeat transitions, ambient blooms, synthwave/pop builds |

To use a patch in a score (once DSL device wiring is enabled in your branch): copy the
contents of `studio/dsp/patches/<name>.js` into the device `source` string and set numeric
`params` using names from that patch's `params` block:
`{ id: "hook-pwm-lead", type: "dsl", source: "<patch source>", params: { width: 0.4 } }`.
Validate locally with `bun -e 'import { compileDsl } from "./studio/dsp/compiler.ts"; ...'`
or run the palette test (`studio/palettes/palettes.test.ts`). For a stock-only branch use
the palette's stock signature and keep `<genre>.dsl.js` alongside as the DSL variant.

## 4. Voicing cheat sheet

- **Register slots:** sub < 90 Hz (mono); bass 90–250 Hz; chords/low-mid 250–600 Hz; lead/mid
  600–2000 Hz; presence 2–6 kHz; air > 6 kHz. Two parts share a slot only if they alternate
  in time or are layered on purpose (kick + sub).
- **`music.chord(symbol, options)`:** `octave` (4 = C4 = 60), `voicing`:
  - `"close"` — tight stabs, organ, piano comping.
  - `"open"` — raise alternate voices an octave; pads, ballads, synthwave, ambient.
  - `"drop2"` — lower second-highest an octave; jazz/RnB/lo-fi keys, trap/drill dark keys.
  - `"spread"` — root down an octave, top up; ambient/ballad wide pads.
  - `inversion` 0..tones-1 — use inversions instead of jumping all voices; keep common tones
    and lead the top line by step.
- **Progressions that voice-lead smoothly (examples):**
  - Trap/drill (minor): `F#m9 → Dmaj7 → C#m7 → Bm7` (drop2, inv 1–2), or C minor
    `Cm9 → Abmaj7 → Fm7 → G7`.
  - House/pop/synthwave: `Cm9 → Fm9 → Abmaj7 → G7`; `Am9 → Fmaj7 → Cadd9 → G6/9`; pop ballad
    `Cadd9 → G → Am7 → Fmaj7` (open/drop2, inversions 1–2).
  - Lo-fi/neo-soul: `Fmaj9 → Dm9 → Bbmaj7 → C9` drop2; `Dm9 → G13 → Em9 → A7sus4` if
    extensions available.
  - Ambient: `Amaj9 → F#m9 → Dmaj9 → Eadd9` with `open`/`spread` and inversions; move one
    note/octave every 4–8 bars instead of restating every bar.
  - Afrobeats/afro-fusion: `Gmaj7 → Em7 → Cmaj7 → D9`; use 2-bar answers over the cycle.
- **Bass vs chords:** bass plays roots/fifths/approach notes in its own low register; chords
  sit above it (invert or use drop2/open so the bass root is not doubled in three octaves).
  Keep bass mono; check width/correlation with `inspect`/`stock.gain` (`mono` or `width`).
- **Melodic shape:** 3–5 note motif with a clear contour and rests. State it, answer it
  (transpose/alter one note), fragment it in breakdowns; keep one element simple.

## 5. Humanization amounts per genre

Use `music.humanize(notes, seed, { atTicks, velocity })` / `music.swing(notes, ratio)` with
an explicit per-part seed recorded in a comment. Rendering is deterministic. Avoid flat
velocity 100; accent by role (downbeats 105–118, offbeats 80–100, ghosts 50–80).

| Genre | Swing ratio | Hat/shaker atTicks · vel | Keys/pad atTicks · vel | Lead atTicks · vel | Kick/snare/sub atTicks · vel |
|---|---|---|---|---|---|
| trap | 0–0.05 | 4–6 · 9–10 | 8–12 · 8–10 | 8–10 · 10 | 1–2 · 3–5 |
| house | 0.12–0.18 (perc only) | 6–10 · 9–12 | 8–10 · 8 | 8–10 · 10 | 1–3 · 3–5 |
| lofi | 0.28–0.40 | 8–12 · 10–12 | 12–16 · 10 | 12 · 12 | kick 3–4, snare 6–8 · 6–8 |
| ambient | none | — | 16–25 · 8–10 | 16–20 · 10 | 10–20 · 6–8 (soft pulse) |
| dnb | 0–0.05 | 4–6 · 9–10 | 8–10 · 8 | 5–8 · 9 | 2–3 · 4–5 (tight) |
| synthwave | 0.04–0.08 | 6–8 · 9–10 | 8–12 · 8 | 8–10 · 10 | 2–3 · 3–5 |
| afrobeats | 0.10–0.18 (perc) | 8–12 · 10–12 | 8–10 · 10 | 12–14 · 12 | 3–5 · 5–6 |
| drill | 0–0.05 | 4–5 · 10 | 12–16 (strings) · 8 | 8 · 10 | 2–3 · 4–6 |
| techno | 0–0.04 | 6–8 · 10 | 8–10 · 8 | 4–8 · 8 | 1–3 · 3–6 |
| pop-ballad | none | 8–10 · 10 | 10–18 · 8–10 | 12 · 10 | 2–4 · 5–6 |

Rules: keep kick/sub/808 grid-locked (small or zero atTicks) so low end stays solid; give
chords/keys/pads ≥8 ticks and ≥8 velocity spread; apply swing only to the genres/parts
listed and keep low end straight; leave `atTicks` margin so humanized notes never end past
pattern length; avoid same-pitch overlaps across repeated clips (use rests/duration margins).

## 6. Arrangement contrast recipes

Plan in 4-bar blocks; every 4-bar boundary must change at least one concrete thing
(instrument added/removed, pattern variation, filter opening, drum density, key/voicing
change, drop-out). A 12-bar layout that always works: A (sparse/verse) → B (full/hook) →
C (breakdown or build) with a 1-bar fill/transition at bars 8 and 12; 16-bar adds a second
drop with counter-line/octave doubles.

Recipes by genre (example in `studio/examples/`):

- **trap (12 bars):** 1–4 sparse keys/bell + kick/hats, no bass → 5–8 drop: full 808 bass,
  snare/clap, hat rolls, bell/whistle hook, fill bar 8 → 9–12 breakdown: strip kick/snare,
  keys + sparse bass, build filter/roll and fill bar 12.
- **house (12 bars):** 1–4 kick/hat/shaker groove, bass enters bar 3 → 5–8 full: clap, chord
  stabs, lead riff, fill bar 8 → 9–12 breakdown with filter sweep on stabs and shaker,
  then full return bar 11–12 + clap roll fill.
- **lofi (12 bars):** 1–4 keys + dusty hat/vinyl ticks → 5–8 boom-bap kick/snare, bass,
  swung hats, flute melody, ghost-snare fill bar 8 → 9–12 drop hats for 2 bars, keys/bass
  continue, full return bars 11–12 with flute + fill.
- **ambient (12 bars):** 1–4 slow open pad only → 5–8 add sub drone + glass bell + distant
  flute → 9–12 add felt pulse, open pad filter (`scurve`), bell run fill bar 12. Change
  chord colour/voicing every bar or hold a chord 2 bars and move one inner voice.
- **dnb (12 bars):** 1–4 break + hats only (no bass) → 5–8 drop: reese + clap + rave stabs,
  fill bar 8 → 9–10 half-time breakdown (kick on 1, snare on 3, dark pad) → 11–12 full
  double-time return + arp lead + snare roll fill.
- **synthwave (12 bars):** 1–4 pad + arp intro (half kick from bar 3) → 5–8 chorus: gated
  snare, bass, PWM brass chords, unison lead, fill bar 8 → 9–10 breakdown with pad/arp/lead
  only → 11–12 full return with lead variation + fill.
- **afrobeats (12 bars):** 1–4 syncopated kick/3-2 toms/shaker + mallet keys → 5–8 add
  gliding bass + rim + 2-bar call/answer flute, perc fill bar 8 → 9–10 drop kick for
  shaker/keys/answer bridge → 11–12 full return + lead + fill.
- **drill (12 bars):** 1–4 cold minor strings + choppy hats + sparse kick → 5–8 drop:
  sliding sub, half-time snare/clap, bell/whistle, fill bar 8 → 9–10 strings/bell
  breakdown → 11–12 build with bass/hats/lead + clap roll fill.
- **techno (12 bars):** 1–4 kick + offbeat hat + rolling acid + metallic ticks → 5–8 add
  clap/ride/dub stabs + acid variation, fill bar 8 → 9–10 breakdown: kick + dark pad +
  filter rise (drop bass/clap/ride) → 11–12 full return + acid lead + roll fill.
- **pop-ballad (12 bars):** 1–4 felt piano arps + soft strings (+ light hat) → 5–8 chorus:
  soft kick/snare, bass, fuller strings, sax-like/vocal lead, fill bar 8 → 9–10 bridge:
  piano + strings only → 11–12 final chorus with lead + fill, gentle limiter.

Contrast ledger before rendering: bar ranges, energy 1–5, active parts, one changed thing
per boundary. After rendering check section energy/fingerprint (`inspect`/`fingerprint`).

## 7. Transitions, fills and ear candy

- **Pre-drop transitions (one per boundary):**
  - snare/clap roll: 16th/32nd notes with rising velocity (70→118) in the last beat/bar;
  - `noise_riser` patch: automate pitch/rise params or trigger a long note ending at the
    downbeat, then hard stop; layer with `stock.saturation`;
  - `reverse_swell` patch: trigger before the downbeat so the swell peaks on the new section;
    add plate tail via a return;
  - hat roll: 1/16→1/32/1/64 accelerating hats (trap/drill/DnB) or open-hat lift (house);
  - filter sweep: automate synth `cutoffHz` with `scurve`/`exp` across 2–4 bars; automate
    reverb/delay `mix` for a throw on the last beat.
- **Ear candy (sparse, 1 per 4–8 bars):** ghost snare note, delayed octave double on last
  note of phrase, pitched tom/log-drum bounce, vinyl tick/tape hiss, short reverse cymbal
  via `reverse_swell`, formant vowel morph, a single bell answer in a rest, subtle
  chorus/bitcrush only on one bar, sidechain pump on pads/keys.
- **Gated snare (synthwave/80s):** snare track chain
  `[stock.drum snare, stock.reverb plate decay 2.4–2.8 mix 0.4–0.5, stock.gate threshold
  -36..-32, holdMs 160–200, releaseMs 70–100, rangeDb -48..-42]` (or the `gated_reverb`
  patch). Gate listens to its own input unless keyed; avoid self-keying cycles on the same
  track.
- **Sidechain pump:** `stock.compressor` with `key: { track: "kick", tap: "postInsert" }`,
  threshold −24..−18, ratio 3–6, attack 3–12 ms, release 80–180 ms on bass/pad/keys chains
  (house/synthwave/pop; subtle on techno/afro).
- **Automation:** commit `automation` lanes with `device`, `parameter`, exact `unit` or
  `"normalized"`, `curve` (`linear`, `step`, `exp`, `log`, `scurve`, `hold`), ascending
  `points {tick, value}` within param min..max. Use for filter movement, delay/reverb
  throws, drive rise on fills, gain rides. Step params require `step` curve; never automate
  `lookaheadMs`.

## 8. Frequency slotting, gain staging and mix taste

- Cut with `stock.eq`: high-pass pads/hats/shakers (80–250 Hz, shaker 2–4 kHz), low-pass
  dusty lofi drums/hats (6–8 kHz), small bell cuts at 250–400 Hz (mud) and 2–4 kHz
  (harshness), gentle boosts only on identity sounds.
- Lows mono-compatible: keep sub/bass mono (`stock.gain` mono or width ≤0.2), check
  stereo correlation with `inspect`; wide reverb/delay on returns, not on the sub.
- Track peaks roughly −12..−6 dBFS before master; bus glue 2–4:1, attack 10–30 ms, release
  80–200 ms, mix 0.5–0.8; master `stock.limiter` ceiling −1 dBTP (`-1.5` ambient/ballad).
  Keep verse/chorus loudness contrast; do not normalize every section to the same loudness.
- Ducking only where genre expects (house/synthwave/pop, maybe techno), not drone/ambient sub.

## 9. Pre-delivery taste checklist

Run ops when available in your build: `palette`, `timbre`, `critique`, `mix` (if an op is
not listed in `describe`, skip it and do the manual check). Always available tools:
`inspect`, `fingerprint`, `compare`, `verify`, `graph`, `plan`, `bounce`, `read`.

- [ ] **Palette/identity:** matches one genre's identity table above; `palette` (when
      available) shows all required roles covered (drums/bass/keys/lead/texture/bus) and
      no generic default oscillators; `timbre` (when available) shows per-part brightness/
      stereo/level order consistent with role slots.
- [ ] **Ownership:** at least one palette signature chosen and ≥3 params changed; one
      from-scratch/dsl sound exists and is named; signature audible in the main section.
- [ ] **No convergence:** bass waveform/filter/decay and lead timbre are not the defaults
      shared by all genres; register slots don't collide (sub mono, mid open).
- [ ] **Harmony/voicing:** chords use non-root-position voicing/inversion where appropriate;
      bass doesn't double chord roots in the same octave; voice-leading moves smoothly;
      melody has a motif + answer + rests.
- [ ] **Groove/humanization:** per-part seeds recorded; velocity spread ≥ 4 distinct values
      across piece; swing only where genre expects; kick/sub grid-locked.
- [ ] **Contrast:** every 4 bars changes at least one concrete thing; at least one
      transition/fill and one sparse ear-candy moment; standing section ledger matches
      actual patterns/instrumentation.
- [ ] **EQ/space:** highs rolled off where lo-fi/dusty; no mud build-up; reverb/delay tails
      controlled (`maxSeconds`/tail check); bass mono; no harsh unmanaged 2–4 kHz peak.
- [ ] **Mix/master:** `mix` (when available) reports no routing/timing/sidechain/masking
      issues; `verify` passes loudness/true-peak limits on the export; all tracks/chains
      valid (`graph` has expected signal paths, no orphan devices).
- [ ] **Critique:** `critique` (when available) has no unresolved "sounds generic/flat/
      harsh/masked" flags; every warning either fixed or documented with a musical reason.

## 10. A/B by taste (keep both)

When two options meet the brief and technical checks, do not pick by a single meter:

1. Write **two deliberately different musical directions in words** before editing, e.g.
   "A: dry, close, deadpan, sparse — 808 and hats carry it; B: wide, smoky, late-night —
   saturated keys, longer plate, laid-back swing." Change timbre/signature, voicing/groove
   or arrangement density — not just volume or one EQ band.
2. Start from the same base revision; `snapshot` A before editing, build B from A, `snapshot`
   B after. Keep both snapshots/revisions.
3. Render the same range/tap for A and B (`bounce` with same `fromFrame`/`untilFrame` or
   section range); analyze with `inspect`/`fingerprint`, compare level-matched with
   `compare` (same align options).
4. Present both with musical descriptions + measured trade-offs (tighter/wider, brighter/
   darker, more/less movement, section energy). Keep both available via `restore`; never
   delete the alternative or choose solely on a metric.
5. If a `palette`/`timbre`/`critique`/`mix` op is available, include its structured output
   beside the measured trade-offs. Record chosen revision + snapshot pair and why; restore
   either version on request.
