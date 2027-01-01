# Third-Party Notices and Data Provenance

`blood-sound` itself is licensed under the MIT License (see `LICENSE`).

## Summary of Embedded Audio Data

**Zero raw PCM note samples are shipped in `pkg/sounds`.** All acoustic instrument tables under
`pkg/sounds/phys/data/`, `pkg/sounds/synth/data/`, and `pkg/sounds/synth/harmonic_tables.blood`
store strictly fitted parametric numbers
(frequencies, modal decays, partial levels, relative phases, bandwidth-enhancement coefficients,
noise-band envelopes, and pickup curves) extracted offline from the openly licensed recordings
listed below.

The only embedded acoustic filter or impulse-response data in `pkg/sounds` are:

1. One 2-layer, 512-tap (10.7 ms at 48 kHz) minimum-phase Harmon stem-out mute transfer FIR pair in
   `pkg/sounds/synth/data/horn_harmon.blood`.
2. Four short, direct-stripped measured stereo room and chamber impulse responses (0.60 to 1.60 s
   at 48 kHz, packed as 128-frame block-floating-point `i16` stereo) in `pkg/sounds/dsp/data/ir_*.blood`.
3. Three short, 2048-tap (42.7 ms at 48 kHz) minimum-phase unit-RMS mono speaker-cabinet impulse
   responses in `pkg/sounds/dsp/data/cab_irs.blood` (two 4x12 guitar cabinets and one physically
   modeled 8x10 bass cabinet; see Section 2).
4. Six short, 2048-tap (42.7 ms at 48 kHz) direct-arrival-aligned, phase-aligned, tapered LTI mono
   4x12 speaker-cabinet impulse-response blends in `pkg/sounds/dsp/data/cab_4x12_blend.blood`
   (`ARE_CAB_{CENTER,LEFT,RIGHT}`) and `pkg/sounds/dsp/data/cab_4x12_tight.blood`
   (`ARE_CAB_TIGHT_{CENTER,LEFT,RIGHT}`), preserving recorded reflection phase (CC0 1.0; nine
   embedded speaker-cabinet IRs in total alongside the three in `cab_irs.blood`; see Section 2).
5. Six short, 256-tap (5.3 ms at 48 kHz) minimum-phase LTI mute and stopped-bell transfer FIRs in
   `pkg/sounds/synth/data/hn_mute.blood` (`ARH_STEM_IR_{SOFT,LOUD}`, `ARH_STR_IR_{SOFT,LOUD}`,
   `ARH_FH_STOP_{SOFT,LOUD}`), deconvolved strictly from SNR-gated harmonics of `train`-split
   VSCO 2 Community Edition (CC0 1.0) matched open/muted pairs (zero raw PCM).

Zero WAV or other standalone audio files are bundled anywhere in this repository. The 13-slot
foley kit used by `examples/runner.blood` and the `examples/scores/` demos is synthesized
deterministically at runtime by `KitBank.procedural()` (`pkg/sounds/score/rack.blood`) from the
procedural foley engines in `pkg/sounds/phys/foley/`.

## 1. Recordings Used to Fit Parametric Instrument Tables

All tables were fitted from `train`-split recordings only; none of the source recordings are
redistributed in this repository.

| Instrument / Table | File(s) | Source & Attribution | License |
| --- | --- | --- | --- |
| Concert grand (`ModalGrand`, `WaveguideGrand`) | `pkg/sounds/phys/data/concert_{low,high}.blood`, `loops.blood` | [Salamander Grand Piano V3](https://github.com/sfzinstruments/SalamanderGrandPiano) by Alexander Holm; reduced to modal and string-loop loss tables | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) |
| Jazz grand (`JazzGrand`) | `pkg/sounds/phys/data/jazz_grand_{0..4}.blood`, `pkg/sounds/phys/piano/jazz_{table,action}.blood` | [University of Iowa Electronic Music Studios](https://theremin.music.uiowa.edu/MISpiano.html) (Lawrence Fritts), MIS Steinway B; parametric touch-law and action calibration also draws on [Salamander Grand Piano V3](https://github.com/sfzinstruments/SalamanderGrandPiano) by Alexander Holm | Unrestricted (UIowa MIS); [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) (Salamander) |
| Studio grand (`PianoBook.steinway`) | `pkg/sounds/phys/data/studio_grand_{low,high}.blood` | [University of Iowa Electronic Music Studios](https://theremin.music.uiowa.edu/MISpiano.html) (Lawrence Fritts), MIS Steinway B | Unrestricted |
| Close grand (`CloseGrand`) | `pkg/sounds/phys/data/close_grand_{low,high}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL/tree/master/Chordophones/Zithers/Grand%20Piano%2C%20Steinway%20B/Sus) Steinway B, sustained notes from the close microphones (34 of 42 keys, `vl2` to `vl4`), Versilian Studios and VCSL contributors. Resampled to 48 kHz and cut to 10.5 s. The library is normalized, so gains of -7, 0 and +5.5 dB were set before the fit, at touches 0.38, 0.56 and 0.70 | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Felt upright (`FeltUpright`) | `pkg/sounds/phys/data/upright_{low,high}.blood` | [Upright Piano KW](https://freepats.zenvoid.org/Piano/acoustic-grand-piano.html#UprightKW), FreePats | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| `RhodesMk1` | `pkg/sounds/phys/data/electric_rhodes.blood` | [jRhodes3d](https://github.com/sfzinstruments/jlearman.jRhodes3d) by Jeff Learman; reduced to tine and pickup parameters | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `Wurlitzer200` | `pkg/sounds/phys/data/electric_wurli.blood` | [Wurlitzer EP200](https://github.com/sfzinstruments/GregSullivan.E-Pianos) by Greg Sullivan (SFZ/FLAC packaging by kinwie); reduced to reed and pickup parameters | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) |
| Trumpet | `pkg/sounds/synth/data/horn_trumpet.blood` | [University of Iowa MIS Bb Trumpet](https://theremin.music.uiowa.edu/MISBbtrumpet.html) (pre-2012 mono, non-vibrato, pp/mf/ff), Electronic Music Studios, Lawrence Fritts. Brass breath (`HT2_TPT_BREATH`) and valve click (`HT2_TPT_CLICK`): [Karoryfer War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba), Karoryfer Lecolds / Drogomir Smolken, performed by Jakub Lewicki | Unrestricted (UIowa MIS); [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (War Tuba) |
| Muted trumpet + 2-layer Harmon mute FIR | `pkg/sounds/synth/data/horn_harmon.blood` | [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) trumpet sustain and Harmon stem-out mute (Versilian Studios, Sam Hebert; dedicated 10-row train-only Harmon-muted v4 table `HT4_HRM_ROWS` plus both 512-tap minimum-phase FIR layers retained via `h4_model_mute_ir_pair`, fitted from VSCO 2 CE). Brass breath (`HT4_HRM_BREATH`) and valve click: [Karoryfer War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba), as above | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Tenor sax | `pkg/sounds/synth/data/horn_tenor.blood` | [VCSL](https://github.com/sgossner/VCSL) BrettTenor Non-Vibrato and Vibrato, Versilian Studios; [MTG Solo Saxophones](https://github.com/sfzinstruments/MTG.SoloSax) (tenor, plus key clicks and breaths), Music Technology Group, Universitat Pompeu Fabra; SFZ/FLAC packaging by kinwie | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (VCSL); [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (MTG) |
| Alto sax | `pkg/sounds/synth/data/horn_alto.blood` | [Karoryfer Weresax](https://github.com/sfzinstruments/karoryfer.weresax) (condenser mic), Karoryfer Samples; [University of Iowa MIS Eb Alto Sax](https://theremin.music.uiowa.edu/MIS.html) (pre-2012 `mf`, Lawrence Fritts); [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`, `ASax` `mf`, Cella et al. 2020). Key clicks and breaths: MTG Solo Saxophones, as above | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (Weresax); Unrestricted (UIowa MIS); [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (TinySOL, MTG) |
| French horn | `pkg/sounds/synth/data/horn_french_horn.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy, Joshua Fineberg, and Yan Maresz (2020), derived from IRCAM Studio On Line (`Hn` `ord` pp/mf/ff, `train` split). Brass breath (`LBD_FH_BREATH`) and valve click (`LBD_FH_CLICK`): [Karoryfer War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba) (`mono_cnd`, `train` split), Karoryfer Lecolds / Drogomir Smolken, performed by Jakub Lewicki | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (TinySOL); [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (War Tuba) |
| Tenor trombone | `pkg/sounds/synth/data/horn_trombone.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Cella et al. (2020), as above (`Tbn` `ord` pp/mf/ff, `train` split). Brass breath (`LBD_TB_BREATH`) and unused stored click envelope (`LBD_TB_CLICK`): [Karoryfer War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba) (`mono_cnd`, `train` split), as above (resonant valve-click modes zeroed and click noise muted at runtime for slide trombone) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (TinySOL); [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (War Tuba) |
| Bass tuba | `pkg/sounds/synth/data/horn_tuba.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Cella et al. (2020), as above (`BTb` `ord` pp/mf/ff, `train` split); [Karoryfer War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba) (`mono_cnd` sustain `v=0.75` layer, plus breath `LBD_TU_BREATH` and valve click `LBD_TU_CLICK`, `train` split), Karoryfer Lecolds / Drogomir Smolken, performed by Jakub Lewicki | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (TinySOL); [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (War Tuba) |
| Baritone sax | `pkg/sounds/synth/data/horn_bari_sax.blood` | [MTG Solo Saxophones](https://github.com/sfzinstruments/MTG.SoloSax) (baritone sax `sustain_{p,m,f}`, plus `train`-split breath `LBD_BS_BREATH` and key click `LBD_BS_CLICK`), Music Technology Group, Universitat Pompeu Fabra; SFZ/FLAC packaging by kinwie | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Harmonic brass envelopes (trumpet, trombone, horn, tuba, Harmon) | `pkg/sounds/synth/data/harmonic_brass.blood` | [University of Iowa MIS](https://theremin.music.uiowa.edu/MIS.html) (trumpet, trombone, French horn, tuba) and [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) (Harmon-muted trumpet) | Unrestricted (UIowa MIS); [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (VSCO 2 CE) |
| Harmonic tenor sax envelope (`HT_TENOR`) | `pkg/sounds/synth/harmonic_tables.blood` | [MTG Solo Saxophones](https://github.com/sfzinstruments/MTG.SoloSax) ([Freesound](https://freesound.org/people/MTG/)), Music Technology Group, Universitat Pompeu Fabra; SFZ/FLAC packaging by kinwie | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Harmonic sax envelopes (`scream_sax`, baritone sax) | `pkg/sounds/synth/data/harmonic_sax.blood` | [Weresax](https://github.com/sfzinstruments/karoryfer.weresax) and [Bear Sax](https://github.com/sfzinstruments/karoryfer.bear-sax), Karoryfer Samples | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Harmonic bowed cello (`HarmonicModel.Cello`) | `pkg/sounds/synth/data/harmonic_strings.blood` | [Karoryfer x bigcat Cello](https://github.com/sfzinstruments/karoryfer-bigcat.cello), Karoryfer Samples and bigcat instruments | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Solo violin (`solo_violin`, `chamber_strings`) | `pkg/sounds/synth/data/bw_violin.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy, Joshua Fineberg, and Yan Maresz (2020), derived from IRCAM Studio On Line; `Vn` `train` split | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Viola (`viola`, `chamber_strings`) | `pkg/sounds/synth/data/bw_viola.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Cella et al. (2020), as above; `Va` `train` split | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Bowed cello (`bowed_cello`, `chamber_strings`) | `pkg/sounds/synth/data/bw_cello.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Cella et al. (2020), as above; `Vc` `train` split | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Concert harp, folk harp, harpsichord, psaltery | `pkg/sounds/synth/data/struck_{concert_harp,folk_harp,harpsichord,psaltery}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (Concert Harp `KSHarp`, Folk Harp `EWHarp`, Flemish Harpsichord, Plucked Psaltery; `train` splits), Versilian Studios and VCSL contributors | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Pizzicato strings | `pkg/sounds/synth/data/struck_pizzicato.blood` | [Karoryfer x bigcat Cello](https://github.com/sfzinstruments/karoryfer-bigcat.cello) (Karoryfer Lecolds and bigcat instruments; performed by Kamila Borowiak; pizzicato C2–C4 plus C5 / MIDI 72) and [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) Solo Violin (Versilian Studios; pizzicato E4–A6); `train` splits | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Upright bass (4-string + 40-mode body) | `pkg/sounds/synth/data/upright_bass.blood`, `upright_bass_body.blood`, `struck_upright.blood` | [D. Smolken 1958 Rubner Double Bass](https://github.com/sfzinstruments/dsmolken.double-bass) (pizzicato notes and body-slap/thump/finger/mute/slap noises); [UIowa MIS Double Bass](https://theremin.music.uiowa.edu/MIS.html) (2012 stereo pizzicato, Lawrence Fritts); [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) Solo Contrabass Pizzicato (Versilian Studios) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (Smolken, VSCO 2 CE); Unrestricted (UIowa MIS) |
| Electric bass | `pkg/sounds/synth/data/struck_bass.blood` | [Karoryfer Pastabass](https://github.com/sfzinstruments/karoryfer.pastabass) (D. Smolken), flat-wound direct signal | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Archtop guitar | `pkg/sounds/synth/data/struck_archtop.blood` | [Karoryfer Shinyguitar](https://github.com/sfzinstruments/karoryfer.shinyguitar) (D. Smolken), magnetic pickup signal | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Steel-string acoustic guitar | `pkg/sounds/synth/data/struck_acoustic.blood` | [Meta Open Sound - Meta Steel Guitar v1.0.1](https://github.com/facebookincubator/Meta-open-sound/releases/tag/meta-steel-guitar-v1.0.1), Meta Creative Audio | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Nylon-string classical guitar | `pkg/sounds/synth/data/struck_nylon.blood` | [Meta Open Sound - Meta Nylon Guitar v1.0.1](https://github.com/facebookincubator/Meta-open-sound/releases/tag/meta-nylon-guitar-v1.0.1), Meta Creative Audio | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Acoustic mandolin | `pkg/sounds/synth/data/struck_mandolin.blood` | [ferrosintesis mandolin-src](https://github.com/0x4D44/ferrosintesis/blob/3a928e5af71259a9aaa672280f3867e039bb15c3/crates/ferrosintesis-samples-mandolin/PROVENANCE.md) (owner-recorded; path-local `LICENSE-CC0` at commit `3a928e5`) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Vibraphone | `pkg/sounds/synth/data/struck_vibraphone.blood` | [University of Iowa MIS](https://theremin.music.uiowa.edu/MIS.html) | Unrestricted |
| Marimba (17 anchors) | `pkg/sounds/synth/data/struck_marimba.blood` | [University of Iowa MIS - Marimba (2012)](https://theremin.music.uiowa.edu/MIS-Pitches-2012/MISMarimba2012.html) (Lawrence Fritts, anechoic stereo yarn, rubber, and cord mallets) | Unrestricted |
| Celesta | `pkg/sounds/synth/data/struck_celesta.blood` | [Neil Bickford, *A Sampled Celesta* (2020)](https://gitlab.com/Nbickford/a-sampled-celesta) (via [copyist-celesta](https://github.com/Digital-Defiance/copyist-celesta) whole-tone subset) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Glockenspiel, xylophone, hand chimes | `pkg/sounds/synth/data/struck_{glockenspiel,xylophone,hand_chimes}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (Versilian Studios and VCSL contributors) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Tubular bells, timpani | `pkg/sounds/synth/data/struck_{tubular_bells,timpani}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL); [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) (Versilian Studios) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Kalimba, composed felt grand; decay of the rubbed and brushed bodies | `pkg/sounds/synth/data/struck_{kalimba,grand}.blood`, `pkg/sounds/synth/friction.blood`, `pkg/sounds/synth/exciter/{rub,wire}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (Tanzanian kalimba; close-mic Steinway B; decay of the rubbed and brushed bodies) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Jazz drums & cymbals | `pkg/sounds/synth/data/drum_hits_jazz{,_shells,_cym}.blood` | [Virtuosity Drums](https://github.com/sfzinstruments/virtuosity_drums) (Virtuosity Musical Instruments, Boston, MA; drummer Austin McMahon; Versilian Studios / SFZ community); brushed ride from [Karoryfer Swirly Drums](https://github.com/sfzinstruments/karoryfer.swirly-drums) (Karoryfer Samples) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Jazz wire brushes (snare, crash, hi-hat, toms) | `pkg/sounds/synth/data/drum_hits_jazz_brush{,_cym}.blood` | [Karoryfer Swirly Drums](https://github.com/sfzinstruments/karoryfer.swirly-drums), Karoryfer Samples (dry samples only) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Orchestral & folk percussion | `pkg/sounds/synth/data/drum_hits_{orch,folk}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (concert bass drum, rope-tension snare, triangles, gong, anvil, finger cymbals, bell tree, mark trees, sleigh bells, ratchet, frame drum, darbuka, conga, bongos, tambourine, woodblock, claves, small shaker); [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) (concert bass drum v1/v6 layers, Versilian Studios) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Concert flute, oboe, clarinet, bassoon | `pkg/sounds/synth/data/ww_{flute,oboe,clarinet,bassoon}.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy, Joshua Fineberg, and Yan Maresz (2020), *TinySOL: an audio dataset of isolated musical notes* (derived from IRCAM Studio On Line); `Fl`, `Ob`, `ClBb`, `Bn` `train` splits | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Piccolo | `pkg/sounds/synth/data/ww_piccolo.blood` | [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) Piccolo sustain, Versilian Studios | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Ocarina, recorder, harmonica | `pkg/sounds/synth/data/ww_{ocarina,recorder,harmonica}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (Ocarina Typical & Small, Baroque Bass/Tenor/Alto/Soprano Recorder, Harmonica Hohner Special 20 C), Versilian Studios and VCSL contributors | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Accordion | `pkg/sounds/synth/data/rd_accordion.blood` | [TinySOL v6.0](https://zenodo.org/records/3685367) (DOI: `10.5281/zenodo.3685367`), Cella et al. (2020), as above; `Acc` canonical (`-N-`) `train` split | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Barrel organ & pipe organ | `pkg/sounds/synth/data/rd_{renaissance_organ,pipe_organ}.blood` | [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) (Renaissance Organ 8'/4'/Full; Pipe Organ quiet/loud manual and quiet 8'/loud 16' pedal), Versilian Studios and VCSL contributors | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Studio, stage & hand percussion | `pkg/sounds/synth/data/drum_hits_{studio,stage,hand}.blood` | [Unruly Drums](https://github.com/sfzinstruments/karoryfer.unruly-drums), [Big Rusty Drums](https://github.com/sfzinstruments/karoryfer.big-rusty-drums), [Swirly Drums](https://github.com/sfzinstruments/karoryfer.swirly-drums), and [The Frankensnare](https://github.com/sfzinstruments/karoryfer.frankensnare) (Karoryfer Samples); [Virtuosity Drums](https://github.com/sfzinstruments/virtuosity_drums) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Rock / metal drums & cymbals (`DrumKitStyle.Metal`, `HitTableV2`) | `pkg/sounds/synth/data/drum_hits_metal_{shells,hats,cym}.blood` | [Naked Drums](https://github.com/sfzinstruments/WilkinsonAudio.NakedDrums) by Wilkinson Audio (SFZ port by kinwie, commit `407732a`); reduced from `train`-split multi-mic mixes (round-robins 1 to 4 only) to parametric `HitTableV2` mode, pitch-drop, transient-atom, and sixth-octave noise-envelope tables (zero raw PCM retained) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Electric guitar DI, open bridge pickup (`high_gain_guitar`, `lead_guitar`) | `pkg/sounds/synth/data/struck_eguitar.blood` | [FreePats Electric Guitar FSBS (direct)](https://github.com/freepats/electric-guitar-FSBS-direct); 19 anchors fitted from `train`-split `_01` takes only into parametric `StruckTable` partial, phase, and residual tables (zero raw PCM retained) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| Electric guitar DI, palm-muted (`high_gain_guitar`, `lead_guitar`) | `pkg/sounds/synth/data/struck_eguitar_pm.blood` | [Guitar-TECHS v1](https://zenodo.org/records/14963133), Pedroza et al. (ICASSP 2025), using sliced mono DI takes via [Peel Studio](https://github.com/Vheissu/peel-studio) (`assets/strings/palm-muted`); 14 anchors from `train`-split pitches only. Modifications: converted/resampled to 48 kHz mono 24-bit and fitted into parametric `StruckTable` partial, phase, and residual tables (zero raw PCM retained) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Picked electric bass DI (`picked_bass`) | `pkg/sounds/synth/data/struck_picked_bass.blood` | [Meta Open Sound: Meta Electric Bass v1.0.0](https://github.com/facebookincubator/Meta-open-sound); 10 anchors (soft finger and hard pick layers) fitted from `train`-split pitches only into parametric `StruckTable` partial, phase, and residual tables (zero raw PCM retained) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |

Note: `MechKeyboard`, `WhooshSynth`, and `TactileSynth` (`pkg/sounds/phys/foley/`) store only compact scalar synthesis parameter presets (36 to 48 floats each, zero PCM or embedded data tables).

### Studio-Engine Parametric Tables (Drums, Percussion, and Mallets)

The promoted studio-engine parametric tables for drums, percussion, and mallets add 34 files under
`pkg/sounds/synth/data/` (zero raw PCM, zero granular fragments, zero per-sample residuals; fitted
strictly from `train` splits; none of the source recordings are redistributed). Every source is
CC0 1.0, CC BY 4.0, or unrestricted (UIowa MIS); no NC, SA, GPL, or CC Sampling Plus material is
used.

| Source / Corpus | File(s) | Attribution & Modification Note | License |
| --- | --- | --- | --- |
| [Naked Drums](https://github.com/sfzinstruments/WilkinsonAudio.NakedDrums) | `pkg/sounds/synth/data/drum_studio_{hat_closed,crash1,hat_open,china,snare2,ride}.blood`, `pkg/sounds/synth/data/drum_studio_{cal,debias,dynamics,space,spill}.blood` | Wilkinson Audio (SFZ port by kinwie). `train` split only (round-robins 1 to 4; round-robins 9 and 10 excluded). Modifications: transformed into parametric `HitTableV2` modal, transient-atom, noise-envelope, and calibration/dynamics/spill tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [CrocellKit 1.1](https://drumgizmo.org/wiki/doku.php?id=kits:crocellkit) | `pkg/sounds/synth/data/drum_warm_{shells,cym}.blood` | DrumGizmo team / Crocell. `train` split only (8-piece transfer kit). Modifications: transformed into parametric `HitTableV2` modal, transient-atom, and noise-envelope tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Virtuosity Drums](https://github.com/sfzinstruments/virtuosity_drums) | `pkg/sounds/synth/data/drum_jazz_{cym,shells,aux}.blood` | Virtuosity Musical Instruments, Boston, MA; drummer Austin McMahon; Versilian Studios / SFZ community. `train` split only (15 overhead, 28 shell, 18 auxiliary takes), reduced to parametric `HitTableV2` tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Karoryfer Swirly Drums](https://github.com/sfzinstruments/karoryfer.swirly-drums) | `pkg/sounds/synth/data/drum_jazz_brush.blood`, `pkg/sounds/synth/data/drum_jazz_brush_top.blood` | Karoryfer Samples (dry `train`-split takes only), reduced to parametric brush-strike and noise-envelope tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) | `pkg/sounds/synth/data/ml_perc_{drums_a,drums_b,gest,t2}.blood` | Versilian Studios (Sam Hebert). `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) | `pkg/sounds/synth/data/ml_{glockenspiel,hand_chimes,kalimba,timpani,tubular_bells,xylophone,perc_drums_a,perc_drums_b,perc_gest,perc_t1,perc_t2,perc_tri}.blood` | Versilian Studios and VCSL contributors. `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [University of Iowa MIS](https://theremin.music.uiowa.edu/MIS.html) | `pkg/sounds/synth/data/ml_{marimba_lo,marimba_hi,vibraphone}.blood` | University of Iowa Electronic Music Studios (Lawrence Fritts). `train` splits only; reduced to parametric tables (zero raw PCM retained). | Unrestricted |
| [Neil Bickford, *A Sampled Celesta* (2020)](https://gitlab.com/Nbickford/a-sampled-celesta) | `pkg/sounds/synth/data/ml_celesta.blood` | Neil Bickford (via [copyist-celesta](https://github.com/Digital-Defiance/copyist-celesta)). 17 `train`-split anchors, reduced to parametric modal/noise tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |


### 1.1 Studio-Engine Parametric Tables

The promoted studio-engine parametric tables in `pkg/sounds/` (alongside the baseline catalog tables
above) add 24 files under `pkg/sounds/{dsp,phys,synth}/data/`: 22 parametric instrument tables listed
below (zero raw PCM, zero granular fragments, zero per-sample residuals; fitted strictly from `train`
splits; none of the source recordings are redistributed), plus the two speaker-cabinet IR files
(`cab_4x12_blend.blood`, `cab_4x12_tight.blood`) listed in Section 2. Every source is CC0 1.0,
CC BY 3.0, CC BY 4.0, or unrestricted (UIowa MIS); no NC, SA, GPL, or CC Sampling Plus material is
used.

| Source / Corpus | File(s) | Attribution & Modification Note | License |
| --- | --- | --- | --- |
| [EG-IPT Dataset v1](https://doi.org/10.5281/zenodo.15205644) | `pkg/sounds/synth/data/egtr_{ring,ring_hi,damp,node}.blood` | DOI `10.5281/zenodo.15205644`, (c) 2025 Marco Fiorini, Nicolas Brochec, Joakim Borg, and Riccardo Pasini. `HB-bridge` `train`-split DI strikes only (36 ordinario, 18 upper-fret 15/18/21, 36 palm-muted, 12 natural harmonic). Modifications: resampled to 48 kHz and reduced to parametric modal magnitude/loss, stiffness, 8-knot contact-energy, release-instant, and 2-pole reflection tables (zero raw PCM, phases, or residuals retained). No endorsement implied. | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [FreePats Electric Guitar FSBS (direct)](https://github.com/freepats/electric-guitar-FSBS-direct) | `pkg/sounds/synth/data/egtr_pick.blood` | FreePats project. 6 open-string `train`-split `_01` DI takes, reduced to parametric string/pick tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Meta Open Sound: Meta Electric Bass v1.0.0](https://github.com/facebookincubator/Meta-open-sound/releases/tag/meta-electric-bass-v1.0.0) | `pkg/sounds/synth/data/egtr_bass.blood` | Meta Creative Audio. 24 `train`-split DI takes (12 Pick, 12 Finger), reduced to parametric modal and contact tables (zero raw PCM or phases retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Meta Open Sound: Meta Steel Guitar v1.0.1](https://github.com/facebookincubator/Meta-open-sound/releases/tag/meta-steel-guitar-v1.0.1) & [Meta Nylon Guitar v1.0.1](https://github.com/facebookincubator/Meta-open-sound/releases/tag/meta-nylon-guitar-v1.0.1) | `pkg/sounds/synth/data/agtr_steel_{0,1,2,3,4,5}.blood`, `pkg/sounds/synth/data/agtr_nylon_{0,1,2,3,4,5}.blood` | Meta Creative Audio. `train` split only; 506 packed parametric stereo modal anchors plus `A0`/`T1` coupled-mode decay parameters (no body IRs; zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Meta Open Sound: Meta Piano v1.0.1](https://github.com/facebookincubator/Meta-open-sound) | `pkg/sounds/phys/data/piano_stn.blood` (upright rows) | Meta Creative Audio. `train` split only; reduced to 16-band short-tail hammer/felt/soundboard-knock STN envelopes (zero raw PCM or per-sample residuals retained). Grand rows are from VCSL below. | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [jRhodes3d](https://github.com/sfzinstruments/jlearman.jRhodes3d) | `pkg/sounds/phys/data/ep_pickup.blood` (tine rows, `ARK_TINE_*`) | Jeff Learman. `train`-split keys only (10 keys). Modifications: reduced to parametric tine-EP pickup and key-physics tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Wurlitzer EP200](https://github.com/sfzinstruments/GregSullivan.E-Pianos) | `pkg/sounds/phys/data/ep_pickup.blood` (reed rows, `ARK_REED_*`) | Greg Sullivan (SFZ/FLAC packaging by kinwie). `train`-split keys only. Modifications: reduced to parametric reed-EP pickup and key-physics tables (zero raw PCM retained). | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) |
| [TinySOL v6.0](https://zenodo.org/records/3685367) | `pkg/sounds/synth/data/accordion_concert.blood` | DOI `10.5281/zenodo.3685367`; Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy, Joshua Fineberg, and Yan Maresz (2020), derived from IRCAM Studio On Line. `train` splits only. Modifications: reduced to parametric accordion reed tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) | `pkg/sounds/synth/data/double_bass.blood` | Versilian Studios (Sam Hebert). `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) | `pkg/sounds/phys/data/piano_stn.blood` (grand rows) | Versilian Studios and VCSL contributors. `train` splits only; reduced to 16-band short-tail piano STN envelopes (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [D. Smolken Double Bass](https://github.com/sfzinstruments/dsmolken.double-bass) | `pkg/sounds/synth/data/double_bass.blood` | Drogomir Smolken (Karoryfer Samples). `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [University of Iowa MIS](https://theremin.music.uiowa.edu/MIS.html) | `pkg/sounds/synth/data/double_bass.blood` | University of Iowa Electronic Music Studios (Lawrence Fritts). `train` splits only; reduced to parametric tables (zero raw PCM retained). | Unrestricted |

### 1.2 Studio-Engine Parametric Tables (Strings, Horns, Winds, and Plucks)

The promoted studio-engine parametric tables for bowed and pizzicato strings, horns and brass,
woodwinds and reeds, and plucked strings add 35 files under `pkg/sounds/synth/data/` (zero raw PCM,
zero granular fragments, zero per-sample residuals; fitted strictly from `train` splits; none of the
source recordings are redistributed). Every source is CC0 1.0, CC BY 4.0, or unrestricted (UIowa
MIS); no NC, SA, GPL, or CC Sampling Plus material is used.

| Source / Corpus | File(s) | Attribution & Modification Note | License |
| --- | --- | --- | --- |
| [TinySOL v6.0](https://zenodo.org/records/3685367) | `pkg/sounds/synth/data/hn_{trumpet,trumpet_solo,alto,fhorn,trombone,tuba}.blood`, `pkg/sounds/synth/data/st_{violin,viola,cello}.blood` | DOI `10.5281/zenodo.3685367`; Carmine-Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy, Joshua Fineberg, and Yan Maresz (2020), derived from IRCAM Studio On Line. `train` splits only. Modifications: reduced to parametric harmonic-plus-noise-plus-transient (H+N+T) and bowed-string tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [MTG Solo Saxophones](https://github.com/sfzinstruments/MTG.SoloSax) | `pkg/sounds/synth/data/hn_{alto,tenor,bari}.blood` | Music Technology Group, Universitat Pompeu Fabra (SFZ/FLAC packaging by kinwie). `train` splits only. Modifications: reduced to parametric H+N+T, breath, and key-click tables (zero raw PCM retained). | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) | `pkg/sounds/synth/data/hn_{trumpet,fhorn,trombone,tuba,stac,mute}.blood`, `pkg/sounds/synth/data/st_{violin,pizz_violin,stac}.blood`, `pkg/sounds/synth/data/ww_stac_{bassoon,clarinet,flute,oboe,piccolo}.blood`, `pkg/sounds/synth/data/ww_sus_piccolo.blood`, `pkg/sounds/synth/data/plk_concert_harp.blood` | Versilian Studios (Sam Hebert). `train` splits only; reduced to parametric tables (zero raw PCM retained). `hn_mute.blood` also holds the six 256-tap minimum-phase mute and stopped-bell transfer FIRs listed in the opening summary. | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) | `pkg/sounds/synth/data/hn_{tenor,stac}.blood`, `pkg/sounds/synth/data/ww_stac_{harmonica,ocarina,recorder}.blood`, `pkg/sounds/synth/data/ww_sus_{harmonica,ocarina,recorder}.blood`, `pkg/sounds/synth/data/plk_{concert_harp,folk_harp,psaltery,psaltery_spic}.blood` | Versilian Studios and VCSL contributors. `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [FreePats Ocarina (`ocarina1`)](http://freepats.zenvoid.org/) | `pkg/sounds/synth/data/ww_sus_ocarina.blood` | FreePats project, Version 2024-10-02, recorded January 2019 by Xavimart (Javier), Gonzalo, and Roberto. 9 `train`-split mono 48 kHz takes combined with VCSL CC0 `train` takes (23 takes total) and reduced to 16 parametric H+N+T rows (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [Karoryfer Weresax](https://github.com/sfzinstruments/karoryfer.weresax), [Bear Sax](https://github.com/sfzinstruments/karoryfer.bear-sax), [War Tuba](https://github.com/sfzinstruments/karoryfer.war-tuba), [Shinyguitar v1.002](https://github.com/sfzinstruments/karoryfer.shinyguitar), [Karoryfer x bigcat Cello](https://github.com/sfzinstruments/karoryfer-bigcat.cello) | `pkg/sounds/synth/data/hn_{trumpet,trumpet_solo,fhorn,trombone,alto,bari,tuba,stac}.blood` (War Tuba breath/click in `hn_{trumpet,trumpet_solo,fhorn,trombone,tuba}.blood`), `pkg/sounds/synth/data/plk_jazz_guitar.blood`, `pkg/sounds/synth/data/st_{cello,pizz_cello,stac}.blood` | Karoryfer Samples / Karoryfer Lecolds, Drogomir Smolken, bigcat instruments (War Tuba performed by Jakub Lewicki; Cello performed by Kamila Borowiak). `train` splits only; reduced to parametric tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| [University of Iowa MIS](https://theremin.music.uiowa.edu/MIS.html) | `pkg/sounds/synth/data/hn_{trumpet,alto}.blood`, `pkg/sounds/synth/data/st_{violin,viola,cello,pizz_violin,pizz_viola,pizz_cello}.blood` | University of Iowa Electronic Music Studios (Lawrence Fritts). `train` splits only; reduced to parametric tables (zero raw PCM retained). | Unrestricted |
| [ferrosintesis mandolin-src](https://github.com/0x4D44/ferrosintesis/blob/3a928e5af71259a9aaa672280f3867e039bb15c3/crates/ferrosintesis-samples-mandolin/PROVENANCE.md) | `pkg/sounds/synth/data/plk_mandolin.blood` | Owner-recorded; path-local `LICENSE-CC0` at commit `3a928e5`. 28 `train`-split takes, reduced to parametric plucked-string tables (zero raw PCM retained). | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |


## 2. Embedded Measured Room and Chamber Impulse Responses

All four IRs are DC-removed, high-pass filtered at 30 Hz, stripped of their direct arrival with a
short `sin^2` fade-in, trimmed with a `cos^2` tail fade to exact `0.0`, and stored as 128-frame
block-floating-point `i16` stereo at 48 kHz.

| `MeasuredIr` ID | File | Space & Processing | Source & Attribution | License |
| --- | --- | --- | --- | --- |
| `maida_vale_5` | `pkg/sounds/dsp/data/ir_maida_vale_5.blood` | BBC Maida Vale Studio MV5 Live Room (0.60 s, AS1 `PA-01 -> PA-7B N`, 4.19 m, 16-ch TOA ACN/SN3D decoded to XY-90 cardioid) | [BBC Maida Vale Impulse Response Dataset](https://zenodo.org/records/10020866) (Zenodo 10020866); Kearney, G., Daffern, H., Cairns, P., Hunt, A., Lee, B., Cooper, J., Tsagkarakis, P., Rudzki, T. and Johnston, D. (2022), *Measuring the Acoustical Properties of the BBC Maida Vale Recording Studios for Virtual Reality*, Acoustics 4(3), 783–799, MDPI; University of York & BBC R&D | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) |
| `st_margarets` | `pkg/sounds/dsp/data/ir_st_margarets.blood` | St. Margaret's Church (NCEM), York (1.56 s, pos 3, native stereo Rode NT1 room pair, resampled from 44.1 kHz to 48 kHz) | [OpenAIR](https://webfiles.york.ac.uk/OPENAIR/IRs/) (www.openairlib.net), AudioLab, University of York; measurement by Jack Hallybone (`page_id=702`) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `guildhall` | `pkg/sounds/dsp/data/ir_guildhall.blood` | York Guildhall Council Chamber (1.08 s, `s1r1`, FuMa B-format decoded to XY-90 cardioid, resampled from 96 kHz to 48 kHz) | [OpenAIR](https://webfiles.york.ac.uk/OPENAIR/IRs/) (www.openairlib.net), AudioLab, University of York (`page_id=790`) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `heslington` | `pkg/sounds/dsp/data/ir_heslington.blood` | Heslington Church, York (1.60 s, VAA Group 2 impulse `003`, FuMa B-format decoded to XY-90 cardioid, resampled from 96 kHz to 48 kHz) | [OpenAIR](https://webfiles.york.ac.uk/OPENAIR/IRs/) (www.openairlib.net), AudioLab, University of York; measurement by Marc Ciufo Green, Michael Lovedee-Turner, and Yuchen Gong (`page_id=508`) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

### Speaker Cabinet Impulse Responses (`pkg/sounds/dsp/data/cab_irs.blood`, `cab_4x12_blend.blood`, `cab_4x12_tight.blood`)

Nine mono 2048-tap (42.7 ms at 48 kHz) speaker-cabinet IRs are embedded in total. The three baseline
speaker-cabinet IRs in `pkg/sounds/dsp/data/cab_irs.blood` are truncated and windowed to 2048 taps,
converted to minimum phase, and normalized to unit RMS. The six promoted studio-engine
speaker-cabinet IRs in `pkg/sounds/dsp/data/cab_4x12_blend.blood` and
`pkg/sounds/dsp/data/cab_4x12_tight.blood` are direct-arrival-aligned, phase-aligned, tapered LTI
blends of measured 4x12 closed-back cabinet IRs and preserve their original recorded reflection
phase (they are not converted to minimum phase).

| `CabVoicing` ID | File | Cabinet & Processing | Source & Attribution | License |
| --- | --- | --- | --- | --- |
| `Closed4x12Bright` | `pkg/sounds/dsp/data/cab_irs.blood` | 4x12 closed-back guitar cabinet (`#12`, `4x12_modern.wav`, 2048-tap minimum-phase unit-RMS FIR at 48 kHz). Source SHA-256: `6b05c813831d967c983be2632021ddeca38209625b4083c4709c3636c627008e`. Modifications: truncated/windowed to 2048 taps at 48 kHz, converted to minimum phase, normalized to unit RMS | Jester's Brutal Pack 1.0 by Bastian Karschewski / Jester Dyne Productions, via live mirror [raduliviu/riffamp](https://github.com/raduliviu/riffamp) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| `Closed4x12Dark` | `pkg/sounds/dsp/data/cab_irs.blood` | 4x12 closed-back guitar cabinet (`#11`, `4x12_full.wav`, 2048-tap minimum-phase unit-RMS FIR at 48 kHz). Source SHA-256: `a4cf39c9e7ab6d3ce10d01726419f7d410410970301034983a7c8cd0a2717860`. Modifications: truncated/windowed to 2048 taps at 48 kHz, converted to minimum phase, normalized to unit RMS | Jester's Brutal Pack 1.0 by Bastian Karschewski / Jester Dyne Productions, via live mirror [raduliviu/riffamp](https://github.com/raduliviu/riffamp) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| `Sealed8x10Bass` | `pkg/sounds/dsp/data/cab_irs.blood` | 8x10 sealed bass cabinet (`48k/rock-03-8x10-stack.wav`, 2048-tap minimum-phase unit-RMS FIR at 48 kHz). **Physically modeled with Bass Cab Builder v0.6.4, not a microphone measurement.** Source SHA-256: `2e6898135c9a143900b96eec02451a4f8ed74509c68611d9a446dc14bafe4a30`. Modifications: truncated/windowed to 2048 taps at 48 kHz, converted to minimum phase, normalized to unit RMS | [Darwin's Cat Bass Cab IRs v1.1](https://darwinscat.com/felitronics/ir/bass-cab-free-irs) by Darwin's Cat | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `CabinetMic.{Center,Left,Right}` and `CabinetMic.{TightCenter,TightLeft,TightRight}` | `pkg/sounds/dsp/data/cab_4x12_blend.blood`, `pkg/sounds/dsp/data/cab_4x12_tight.blood` | Six 2048-tap (42.7 ms at 48 kHz) direct-arrival-aligned, phase-aligned, tapered LTI mono blends of measured 4x12 closed-back guitar cabinet IRs (original indices `[1,11,9,3]`, `[14,11,7,3]`, `[2,5,11,4]`; tight indices `[3,11,4,15]`, `[3,11,8,10]`, `[4,2,11,5]`; original recorded reflection phase preserved) | [Jester's Brutal Pack 1.0](https://www.jester-dyne-productions.com/content/files/2023/04/JestersBrutalPack_1.0.zip) by Bastian Karschewski / Jester Dyne Productions | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |

## 3. Bundled Web Fonts (`studio/web/fonts/`)

### OpenMono (`openmono-cond-500.woff2`, `openmono-kinky-400.woff2`, `openmono-kinky-400i.woff2`)

Subsets of OpenMono (built on Iosevka by Renzhi Li / Belleve Invis):

- Copyright (c) 2015-2026, Renzhi Li (aka. Belleve Invis, belleve@typeof.net)
- Copyright (c) 2025, Ahmed Hatem (https://github.com/ahatem)
- Copyright (c) 2026, Anomaly
- License: [SIL Open Font License, Version 1.1](https://openfontlicense.org)

## 4. SIL Open Font License 1.1 (Applies to `studio/web/fonts/*.woff2`)

```text
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this License and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
