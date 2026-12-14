// Lo-fi palette: dusty low-passed drums, detuned Rhodes/FM keys through tape wow + bitcrusher, soft bass.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "lofi",
  bpm: [74, 88],
  feel: "Swung boom-bap at 80–86 BPM; dusty rounded drums, warm keys, tape noise and a rolled-off top.",
  identity: [
    "Dusty low-passed kick/snare with soft transients and tape hiss",
    "Detuned FM/Rhodes keys through tape wow/flutter and light bitcrush",
    "Warm triangle/sine bass, gentle saturation and sidechain float",
  ],
  avoid: [
    "Bright crisp modern hats or hard clipping",
    "Four-on-the-floor kick and EDM stabs",
    "Clean unmoving pads with no wobble or noise floor",
  ],
  roles: {
    drums: R("Dusty boom-bap kit, low-passed and slightly saturated", V("dusty-boombap",
      "Rounded 62 Hz kick, soft noise snare, low-passed hats and a compressor to glue dust.",
      [
        D("lofi-kick", "stock.drum", { mode: "kick", pitchHz: 62, pitchDecayMs: 135, bodyDecayMs: 190, noise: 0.28, noiseDecayMs: 75, toneHz: 820, velPitch: 3, velDecay: 0.3 }),
        D("lofi-snare", "stock.drum", { mode: "snare", pitchHz: 205, pitchDecayMs: 105, bodyDecayMs: 140, noise: 0.64, noiseDecayMs: 135, toneHz: 1350, velPitch: 2, velDecay: 0.35 }),
        D("lofi-hat", "stock.drum", { mode: "hat", pitchHz: 5600, pitchDecayMs: 35, bodyDecayMs: 40, noise: 0.78, noiseDecayMs: 48, toneHz: 6200, velPitch: 2, velDecay: 0.25 }),
        D("lofi-drum-lp", "stock.eq", { hpHz: 42, lpHz: 6800, bellHz: 320, bellGainDb: 1.5, bellQ: 1.1 }),
        D("lofi-drum-tape", "stock.tape", { driveDb: 4.5, wowDepthMs: 0.35, wowRateHz: 0.42, flutterDepthMs: 0.05, flutterRateHz: 7.5, hissLevel: 0.08, toneHz: 7200 }),
      ],
      [C("lofi-kick-chain", ["lofi-kick"]), C("lofi-snare-chain", ["lofi-snare"]), C("lofi-hat-chain", ["lofi-hat"]), C("lofi-drum-fx", ["lofi-drum-lp", "lofi-drum-tape"])]),
      [
        V("dusty-sampler-feel", "Darker snare, softer kick, bitcrushed hat for a sampled-vinyl texture.",
          [
            D("lofi-kick-soft", "stock.drum", { mode: "kick", pitchHz: 60, pitchDecayMs: 150, bodyDecayMs: 205, noise: 0.2, noiseDecayMs: 85, toneHz: 680, velDecay: 0.4 }),
            D("lofi-snare-dark", "stock.drum", { mode: "snare", pitchHz: 192, pitchDecayMs: 115, bodyDecayMs: 150, noise: 0.55, noiseDecayMs: 150, toneHz: 1150, velDecay: 0.4 }),
            D("lofi-hat-crush", "stock.drum", { mode: "hat", pitchHz: 6100, pitchDecayMs: 38, bodyDecayMs: 42, noise: 0.6, noiseDecayMs: 52, toneHz: 5600, velDecay: 0.3 }),
            D("lofi-hat-bits", "stock.bitcrusher", { bits: 9, downsample: 2.5, mix: 0.45 }),
          ],
          [C("lofi-kick-chain", ["lofi-kick-soft"]), C("lofi-snare-chain", ["lofi-snare-dark"]), C("lofi-hat-chain", ["lofi-hat-crush", "lofi-hat-bits"])]),
        V("brushed-room", "Soft snare and rim with a small dark room, fewer sub frequencies.",
          [
            D("lofi-kick-brush", "stock.drum", { mode: "kick", pitchHz: 66, pitchDecayMs: 105, bodyDecayMs: 160, noise: 0.35, noiseDecayMs: 65, toneHz: 900, velDecay: 0.35 }),
            D("lofi-rim", "stock.drum", { mode: "snare", pitchHz: 230, pitchDecayMs: 55, bodyDecayMs: 75, noise: 0.42, noiseDecayMs: 75, toneHz: 1750, velPitch: 4, velDecay: 0.3 }),
            D("lofi-room", "stock.reverb", { algorithm: "room", preDelayMs: 10, decayS: 0.6, dampingDb: 12, lowCutHz: 280, width: 0.85, mix: 0.16 }),
          ],
          [C("lofi-kick-chain", ["lofi-kick-brush"]), C("lofi-snare-chain", ["lofi-rim"]), C("lofi-room-chain", ["lofi-room"])]),
      ]),
    bass: R("Soft round sub/triangle bass, never harsh", V("warm-upright-sub",
      "Triangle bass blended with sine sub and gentle saturation, dark cutoff.",
      [
        D("lofi-bass-voice", "stock.synth", { waveform: "triangle", cutoffHz: 430, resonance: 0.12, attackS: 0.012, decayS: 0.35, sustain: 0.5, releaseS: 0.22, subLevel: 0.5, osc2Wave: "sine", osc2DetuneCents: -5, osc2Level: 0.25, velCutoff: 350 }),
        D("lofi-bass-sat", "stock.saturation", { mode: "soft", driveDb: 2.5, toneHz: 1800, outputDb: -0.5, mix: 0.55 }),
        D("lofi-bass-lp", "stock.eq", { hpHz: 36, lpHz: 2400, bellHz: 110, bellGainDb: 1.2, bellQ: 1.2 }),
      ],
      [C("lofi-bass-chain", ["lofi-bass-voice", "lofi-bass-sat", "lofi-bass-lp"])]),
      [
        V("mellow-fm-bass", "FM/Rhodes-style low keys layer; plucky with a soft top and light chorus.",
          [
            P("lofi-bass-rhodes", "rhodes_tine", { index: 1.3, decay: 0.8, bell: 0.15, bark: 0.12, tremRate: 3.2, tremDepth: 0.18, bright: 0.45 }),
            D("lofi-bass-chorus", "stock.chorus", { rateHz: 0.3, depthMs: 2.3, voices: 2, mix: 0.22, stereo: false }),
            D("lofi-bass-lp", "stock.eq", { hpHz: 36, lpHz: 1500, bellHz: 180, bellGainDb: 1, bellQ: 1.1 }),
          ],
          [C("lofi-bass-chain", ["lofi-bass-rhodes", "lofi-bass-chorus", "lofi-bass-lp"])]),
        V("sub-with-wobble", "DSL small-speaker sub with slow tape wow for lazy drift.",
          [
            P("lofi-bass-subharm", "sub_harm", { harmonics: 0.3, drive: 0.8, tone: 420, decay: 1.0, punch: 0.15 }),
            D("lofi-bass-tape", "stock.tape", { driveDb: 3, wowDepthMs: 1.1, wowRateHz: 0.46, flutterDepthMs: 0.12, flutterRateHz: 6.2, hissLevel: 0.02, toneHz: 2600 }),
          ],
          [C("lofi-bass-chain", ["lofi-bass-subharm", "lofi-bass-tape"])]),
      ]),
    keys: R("Detuned FM/Rhodes keys through tape wow and light bitcrusher", V("wobbling-rhodes",
      "DSL Rhodes tine keys through tape wobble, gentle bitcrush and a dark room.",
      [
        P("lofi-rhodes", "rhodes_tine", { index: 2.8, decay: 1.7, bell: 0.55, bark: 0.4, tremRate: 4.4, tremDepth: 0.32, bright: 0.85 }),
        D("lofi-keys-tape", "stock.tape", { driveDb: 5, wowDepthMs: 1.8, wowRateHz: 0.52, flutterDepthMs: 0.22, flutterRateHz: 7.8, hissLevel: 0.06, toneHz: 6800 }),
        D("lofi-keys-bits", "stock.bitcrusher", { bits: 11, downsample: 1.6, mix: 0.28 }),
        D("lofi-keys-room", "stock.reverb", { algorithm: "room", preDelayMs: 16, decayS: 1.1, dampingDb: 11, lowCutHz: 260, width: 0.95, mix: 0.22 }),
      ],
      [C("lofi-keys-chain", ["lofi-rhodes", "lofi-keys-tape", "lofi-keys-bits", "lofi-keys-room"])]),
      [
        V("detuned-muted-keys", "Stock detuned triangle keys with slow filter and tape wobble for dusty chords.",
          [
            D("lofi-keys-synth", "stock.synth", { waveform: "triangle", cutoffHz: 1250, resonance: 0.14, attackS: 0.03, decayS: 0.45, sustain: 0.44, releaseS: 0.55, osc2Wave: "sine", osc2DetuneCents: -11, osc2Level: 0.42, unisonVoices: 2, unisonDetuneCents: 7, unisonSpread: 0.35, filterEnvAmount: 750, filterDecayS: 0.4, filterSustain: 0.25, lfoRate: 0.42, lfoShape: "sine", lfoDest: "cutoff", lfoAmount: 160 }),
            D("lofi-keys-tape", "stock.tape", { driveDb: 4, wowDepthMs: 2.1, wowRateHz: 0.5, flutterDepthMs: 0.18, flutterRateHz: 8.2, hissLevel: 0.07, toneHz: 7200 }),
            D("lofi-keys-bits", "stock.bitcrusher", { bits: 10, downsample: 2, mix: 0.3 }),
          ],
          [C("lofi-keys-chain", ["lofi-keys-synth", "lofi-keys-tape", "lofi-keys-bits"])]),
        V("wurli-bark", "Brighter FM keys with more bark and tremolo through chorus for neo-soul colour.",
          [
            P("lofi-wurli", "fm_ep", { index: 4.4, decay: 1.3, tine: 0.5, bright: 1.1 }),
            D("lofi-wurli-chorus", "stock.chorus", { rateHz: 0.45, depthMs: 3.2, voices: 2, mix: 0.3, stereo: true }),
            D("lofi-wurli-lp", "stock.eq", { hpHz: 120, lpHz: 5200, bellHz: 420, bellGainDb: 1.2, bellQ: 1.1 }),
          ],
          [C("lofi-keys-chain", ["lofi-wurli", "lofi-wurli-chorus", "lofi-wurli-lp"])]),
      ]),
    lead: R("Soft plucked or smoky bell motif, heavily filtered", V("smoky-pluck",
      "DSL plucked string with dark tone, tape wow and a short room tail.",
      [
        P("lofi-lead-ks", "ks_pluck", { damping: 0.72, decay: 0.8, pick: 0.35 }),
        D("lofi-lead-tape", "stock.tape", { driveDb: 3, wowDepthMs: 1.1, wowRateHz: 0.4, flutterDepthMs: 0.12, flutterRateHz: 6.8, hissLevel: 0.04, toneHz: 4200 }),
        D("lofi-lead-room", "stock.reverb", { algorithm: "room", preDelayMs: 24, decayS: 1.5, dampingDb: 12, lowCutHz: 300, width: 1, mix: 0.24 }),
      ],
      [C("lofi-lead-chain", ["lofi-lead-ks", "lofi-lead-tape", "lofi-lead-room"])]),
      [
        V("sleepy-flute", "Sine/triangle flute lead with slow vibrato and tape smear.",
          [
            D("lofi-lead-flute", "stock.synth", { waveform: "sine", cutoffHz: 2600, resonance: 0.1, attackS: 0.06, decayS: 0.3, sustain: 0.72, releaseS: 0.35, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.25, glideMs: 35, lfoRate: 4.8, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 22, noiseLevel: 0.06 }),
            D("lofi-lead-tape", "stock.tape", { driveDb: 3.5, wowDepthMs: 1.5, wowRateHz: 0.45, flutterDepthMs: 0.1, flutterRateHz: 6, hissLevel: 0.05, toneHz: 4800 }),
          ],
          [C("lofi-lead-chain", ["lofi-lead-flute", "lofi-lead-tape"])]),
        V("vinyl-bell", "Soft plucked bell with bitcrush and dark delay for a sampled melody feel.",
          [
            P("lofi-lead-bell", "plucked_bell", { decay: 1.6, bright: 0.55, inharm: 0.22, strike: 0.3 }),
            D("lofi-lead-bits", "stock.bitcrusher", { bits: 10, downsample: 1.8, mix: 0.4 }),
            D("lofi-lead-delay", "stock.delay", { time: "1/4", feedback: 0.32, pingPong: true, hpHz: 280, lpHz: 2400, mix: 0.24 }),
          ],
          [C("lofi-lead-chain", ["lofi-lead-bell", "lofi-lead-bits", "lofi-lead-delay"])]),
      ]),
    texture: R("Tape hiss, vinyl noise, dark plate and dusty filtering", V("tape-dust",
      "High-hiss tape compression with slow wow under a dark room; bus or keys return.",
      [
        D("lofi-tape-bed", "stock.tape", { driveDb: 6, wowDepthMs: 2.4, wowRateHz: 0.47, flutterDepthMs: 0.28, flutterRateHz: 7.2, hissLevel: 0.14, toneHz: 5600 }),
        D("lofi-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 35, decayS: 1.8, dampingDb: 13, lowCutHz: 220, width: 1.1, mix: 1 }),
      ],
      [C("lofi-fx-chain", ["lofi-tape-bed", "lofi-plate"])]),
      [
        V("yearning-swell", "DSL reverse swell darkened by tape for section transitions.",
          [
            P("lofi-swell", "reverse_swell", { swell: 1.5, tone: 850, air: 0.55, octave: 0.25, cut: 0.08 }),
            D("lofi-swell-tape", "stock.tape", { driveDb: 5, wowDepthMs: 1.6, wowRateHz: 0.42, flutterDepthMs: 0.18, flutterRateHz: 6.4, hissLevel: 0.1, toneHz: 4200 }),
          ],
          [C("lofi-fx-chain", ["lofi-swell", "lofi-swell-tape"])]),
        V("vinyl-hiss", "Long noise swell version of the riser with tape low-pass for dusty transitions.",
          [
            P("lofi-riser", "noise_riser", { rise: 2.6, startHz: 180, endHz: 1800, q: 2.2, air: 0.5, tail: 0.12 }),
            D("lofi-riser-tape", "stock.tape", { driveDb: 4, wowDepthMs: 2.2, wowRateHz: 0.5, flutterDepthMs: 0.2, flutterRateHz: 7, hissLevel: 0.12, toneHz: 3200 }),
          ],
          [C("lofi-fx-chain", ["lofi-riser", "lofi-riser-tape"])]),
      ]),
    bus: R("Warm tape + soft glue with rolled-off top", V("tape-glue",
      "2:1 glue compressor, tape saturation with modest hiss and a -1 dBTP limiter.",
      [
        D("lofi-glue", "stock.compressor", { thresholdDbfs: -20, ratio: 2, kneeDb: 8, attackMs: 28, releaseMs: 190, makeupDb: 2, mix: 0.65 }),
        D("lofi-bus-tape", "stock.tape", { driveDb: 3.5, wowDepthMs: 0.3, wowRateHz: 0.5, flutterDepthMs: 0.04, flutterRateHz: 6, hissLevel: 0.04, toneHz: 6500 }),
        D("lofi-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 140 }),
      ],
      [C("lofi-master-chain", ["lofi-glue", "lofi-bus-tape", "lofi-limiter"])]),
      [
        V("soft-saturated-master", "Darker soft-saturation master with a low-pass for a cassette feel.",
          [
            D("lofi-master-eq", "stock.eq", { hpHz: 32, lpHz: 12000, bellHz: 220, bellGainDb: 1.5, bellQ: 1 }),
            D("lofi-master-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 4200, outputDb: -1, mix: 0.7 }),
            D("lofi-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 130 }),
          ],
          [C("lofi-master-chain", ["lofi-master-eq", "lofi-master-sat", "lofi-limiter"])]),
      ]),
  },
}
