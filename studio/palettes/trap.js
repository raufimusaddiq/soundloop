// Trap palette: 808 weight, crisp metallic hats with rolls, sparse dark bells and wide empty space.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "trap",
  bpm: [130, 150],
  feel: "Half-time 808 bounce; kick+808 carry the low end, hats do the motion, midrange stays empty.",
  identity: [
    "808 / sub bass with fast pitch drop, long decay and soft saturation",
    "Crisp closed hats with 1/16 and triplet rolls, wide stereo separation",
    "Sparse dark minor/phrygian bells or detuned keys, lots of rests",
  ],
  avoid: [
    "Busy 4-on-floor kick or bright house stabs",
    "Constant 1/8 saw chords filling every bar",
    "Default sine bass with no pitch drop or saturation",
  ],
  roles: {
    drums: R("808 kick, crisp snare/clap, metallic hats with roll-ready short decay", V("half-time-808-kit",
      "Deep 50 Hz kick, layered snare/clap, tight 7.8 kHz hat through an air EQ.",
      [
        D("trap-kick", "stock.drum", { mode: "kick", pitchHz: 50, pitchDecayMs: 55, bodyDecayMs: 245, noise: 0.06, noiseDecayMs: 22, toneHz: 1100, velPitch: 6, velDecay: 0.35 }),
        D("trap-snare", "stock.drum", { mode: "snare", pitchHz: 188, pitchDecayMs: 85, bodyDecayMs: 120, noise: 0.82, noiseDecayMs: 150, toneHz: 1900, velPitch: 3, velDecay: 0.3 }),
        D("trap-hat", "stock.drum", { mode: "hat", pitchHz: 7800, pitchDecayMs: 22, bodyDecayMs: 30, noise: 0.96, noiseDecayMs: 30, toneHz: 9000, velPitch: 2.5, velDecay: 0.25 }),
        D("trap-hat-eq", "stock.eq", { hpHz: 5200, bellHz: 9200, bellGainDb: 3, bellQ: 1.4 }),
      ],
      [C("trap-kick-chain", ["trap-kick"]), C("trap-snare-chain", ["trap-snare"]), C("trap-hat-chain", ["trap-hat", "trap-hat-eq"])]),
      [
        V("metallic-roll-hats", "DSL metallic hat with fast decay for 1/16 and 1/32 rolls; tighter 200 ms kick body.",
          [
            D("trap-kick-tight", "stock.drum", { mode: "kick", pitchHz: 52, pitchDecayMs: 48, bodyDecayMs: 205, noise: 0.08, noiseDecayMs: 18, toneHz: 1250, velPitch: 5, velDecay: 0.3 }),
            D("trap-hat-metal", "stock.drum", { mode: "hat", pitchHz: 6400, pitchDecayMs: 30, bodyDecayMs: 26, noise: 0.55, noiseDecayMs: 26, toneHz: 8200, velPitch: 3, velDecay: 0.2 }),
            P("trap-hat-dsl", "metallic_hat", { decay: 0.028, cutoff: 9600, metal: 0.72, q: 2.4 }),
            D("trap-hat-hp", "stock.eq", { hpHz: 6500, bellHz: 10200, bellGainDb: 2.5, bellQ: 1.8 }),
          ],
          [C("trap-kick-chain", ["trap-kick-tight"]), C("trap-hat-metal-chain", ["trap-hat-metal"]), C("trap-hat-chain", ["trap-hat-dsl", "trap-hat-hp"])]),
        V("clap-and-rim", "Clap layer on 2 and 4, dry rim tom fill, slightly louder snare noise for open sections.",
          [
            D("trap-snare-clap", "stock.drum", { mode: "clap", pitchHz: 210, pitchDecayMs: 70, bodyDecayMs: 90, noise: 0.88, noiseDecayMs: 130, toneHz: 2400, velPitch: 2, velDecay: 0.35 }),
            D("trap-tom-fill", "stock.drum", { mode: "tom", pitchHz: 112, pitchDecayMs: 110, bodyDecayMs: 180, noise: 0.2, noiseDecayMs: 60, toneHz: 900, velPitch: 8, velDecay: 0.5 }),
            D("trap-snare-room", "stock.reverb", { algorithm: "room", preDelayMs: 12, decayS: 0.55, dampingDb: 10, lowCutHz: 320, width: 0.9, mix: 0.14 }),
          ],
          [C("trap-snare-chain", ["trap-snare-clap", "trap-snare-room"]), C("trap-tom-chain", ["trap-tom-fill"])]),
      ]),
    bass: R("Monophonic 808 with pitch drop, saturation and space for rests", V("gliding-808",
      "DSL 808 pitch envelope into soft saturation; the default trap weight.",
      [
        P("trap-808", "808", { pitchDecay: 0.05, pitchDrop: 1.7, decay: 0.62, drive: 1.8 }),
        D("trap-808-sat", "stock.saturation", { mode: "soft", driveDb: 3.5, toneHz: 3800, outputDb: -1, mix: 0.8 }),
      ],
      [C("trap-bass-chain", ["trap-808", "trap-808-sat"])]),
      [
        V("small-speaker-sub", "Harmonic-enhanced sub that translates on phones without a subwoofer.",
          [
            P("trap-subharm", "sub_harm", { harmonics: 0.62, drive: 1.4, tone: 1100, decay: 0.85, punch: 0.5 }),
            D("trap-sub-eq", "stock.eq", { hpHz: 28, lpHz: 4200, bellHz: 180, bellGainDb: 2, bellQ: 1.2 }),
          ],
          [C("trap-bass-chain", ["trap-subharm", "trap-sub-eq"])]),
        V("wavefold-growl", "Rubbery wavefolded mid-bass for darker drill-adjacent drops.",
          [
            P("trap-fold", "wavefold_bass", { drive: 1.0, cutoff: 420, fold: 0.9, decay: 0.9 }),
            D("trap-fold-sat", "stock.saturation", { mode: "soft", driveDb: 2.5, toneHz: 2600, outputDb: -1.5, mix: 0.65 }),
          ],
          [C("trap-bass-chain", ["trap-fold", "trap-fold-sat"])]),
        V("stock-glide-sub", "Stock-only 808-ish sine sub with glide and soft saturation (no DSL required).",
          [
            D("trap-bass-synth", "stock.synth", { waveform: "sine", cutoffHz: 260, resonance: 0.14, attackS: 0.004, decayS: 0.55, sustain: 0.55, releaseS: 0.55, glideMs: 55, subLevel: 0.55, osc2Wave: "triangle", osc2DetuneCents: 5, osc2Level: 0.2, filterEnvAmount: 500, filterDecayS: 0.2, filterSustain: 0.2 }),
            D("trap-bass-synth-sat", "stock.saturation", { mode: "soft", driveDb: 3, toneHz: 3000, outputDb: -1, mix: 0.7 }),
          ],
          [C("trap-bass-chain", ["trap-bass-synth", "trap-bass-synth-sat"])]),
      ]),
    keys: R("Dark minor/bell keys, sparse and low-passed", V("night-bell-keys",
      "Plucked bell motif in a dark register with a short room tail.",
      [
        P("trap-bell", "plucked_bell", { decay: 1.1, bright: 0.8, inharm: 0.18, strike: 0.35 }),
        D("trap-bell-room", "stock.reverb", { algorithm: "room", preDelayMs: 25, decayS: 1.4, dampingDb: 9, lowCutHz: 300, width: 1.1, mix: 0.24 }),
      ],
      [C("trap-keys-chain", ["trap-bell", "trap-bell-room"])]),
      [
        V("rhodes-afterhours", "Muted tine keys with slow tremolo and a dotted-eighth echo.",
          [
            P("trap-rhodes", "rhodes_tine", { index: 2.0, decay: 2.2, bell: 0.35, bark: 0.3, tremRate: 3.5, tremDepth: 0.25, bright: 0.85 }),
            D("trap-rhodes-delay", "stock.delay", { time: "1/8.", feedback: 0.26, pingPong: true, hpHz: 280, lpHz: 3200, mix: 0.2 }),
            D("trap-rhodes-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 40, decayS: 1.8, dampingDb: 10, lowCutHz: 350, width: 1.2, mix: 0.22 }),
          ],
          [C("trap-keys-chain", ["trap-rhodes", "trap-rhodes-delay", "trap-rhodes-plate"])]),
        V("detuned-dark-synth", "Hollow detuned triangle/saw keys with slow chorus drift.",
          [
            D("trap-keys-synth", "stock.synth", { waveform: "triangle", cutoffHz: 1150, resonance: 0.22, attackS: 0.02, decayS: 0.55, sustain: 0.34, releaseS: 0.7, osc2Wave: "saw", osc2DetuneCents: -9, osc2Level: 0.34, unisonVoices: 2, unisonDetuneCents: 8, unisonSpread: 0.5, filterEnvAmount: 900, filterDecayS: 0.4, filterSustain: 0.2 }),
            D("trap-keys-chorus", "stock.chorus", { rateHz: 0.35, depthMs: 3.4, voices: 2, mix: 0.3, stereo: true }),
          ],
          [C("trap-keys-chain", ["trap-keys-synth", "trap-keys-chorus"])]),
      ]),
    lead: R("Short plucked or breathy motif hook that leaves room for hats", V("pluck-hook",
      "Glassy plucked bell hook with a triplet delay throw.",
      [
        P("trap-lead-bell", "plucked_bell", { decay: 0.5, bright: 1.25, inharm: 0.08, strike: 0.6 }),
        D("trap-lead-delay", "stock.delay", { time: "1/8t", feedback: 0.3, pingPong: true, hpHz: 500, lpHz: 4200, mix: 0.24 }),
      ],
      [C("trap-lead-chain", ["trap-lead-bell", "trap-lead-delay"])]),
      [
        V("whistle-flute", "Soft sine/triangle whistle with delayed vibrato and glide.",
          [
            D("trap-lead-whistle", "stock.synth", { waveform: "sine", cutoffHz: 5200, resonance: 0.1, attackS: 0.04, decayS: 0.2, sustain: 0.8, releaseS: 0.25, glideMs: 55, osc2Wave: "triangle", osc2DetuneCents: 6, osc2Level: 0.2, lfoRate: 5.5, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 35, filterEnvAmount: 800, filterDecayS: 0.15, filterSustain: 0.5 }),
            D("trap-lead-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 30, decayS: 1.5, dampingDb: 9, lowCutHz: 400, width: 1.15, mix: 0.22 }),
          ],
          [C("trap-lead-chain", ["trap-lead-whistle", "trap-lead-plate"])]),
        V("vocal-chop", "Breathy formant voice with chorus and a short echo for chopped hooks.",
          [
            P("trap-lead-vox", "formant_vox", { morph: 0.2, morphRate: 1.1, morphDepth: 0.15, breath: 0.35, formantQ: 6.5, vibrato: 0.006, attack: 0.02, release: 0.18 }),
            D("trap-lead-chorus", "stock.chorus", { rateHz: 0.8, depthMs: 4.5, voices: 2, mix: 0.3, stereo: true }),
            D("trap-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.25, pingPong: true, hpHz: 450, lpHz: 3600, mix: 0.22 }),
          ],
          [C("trap-lead-chain", ["trap-lead-vox", "trap-lead-chorus", "trap-lead-delay"])]),
      ]),
    texture: R("Tape colour, dark rooms, reverse swells and noise risers", V("tape-room",
      "Warm tape saturation and slight wow under a dark room; glue on the bus or a keys return.",
      [
        D("trap-tape", "stock.tape", { driveDb: 4, wowDepthMs: 0.5, wowRateHz: 0.5, flutterDepthMs: 0.08, flutterRateHz: 6, hissLevel: 0.03, toneHz: 9500 }),
        D("trap-room", "stock.reverb", { algorithm: "room", preDelayMs: 18, decayS: 0.9, dampingDb: 8, lowCutHz: 260, width: 1.05, mix: 1 }),
      ],
      [C("trap-fx-chain", ["trap-tape", "trap-room"])]),
      [
        V("reverse-swell", "DSL reverse swell into the drop; automate mix or bounce before the downbeat.",
          [
            P("trap-swell", "reverse_swell", { swell: 0.8, tone: 1600, air: 0.5, octave: 0.5, cut: 0.04 }),
            D("trap-swell-plate", "stock.reverb", { algorithm: "plate", preDelayMs: 70, decayS: 2.6, dampingDb: 7, lowCutHz: 400, width: 1.35, mix: 1 }),
          ],
          [C("trap-fx-chain", ["trap-swell", "trap-swell-plate"])]),
        V("noise-raiser", "DSL noise riser with resonant sweep for the bar before the drop.",
          [
            P("trap-riser", "noise_riser", { rise: 1.2, startHz: 300, endHz: 6000, q: 5, air: 0.3, tail: 0.03 }),
            D("trap-riser-delay", "stock.delay", { time: "1/8", feedback: 0.28, pingPong: true, hpHz: 500, lpHz: 6000, mix: 1 }),
          ],
          [C("trap-fx-chain", ["trap-riser", "trap-riser-delay"])]),
      ]),
    bus: R("Master glue with true-peak ceiling and optional tape/soft-clip", V("glue-and-limit",
      "Gentle 2.5:1 glue at -16 dBFS followed by a -1 dBTP limiter.",
      [
        D("trap-glue", "stock.compressor", { thresholdDbfs: -16, ratio: 2.5, kneeDb: 4, attackMs: 20, releaseMs: 140, makeupDb: 1, mix: 0.7 }),
        D("trap-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 }),
      ],
      [C("trap-master-chain", ["trap-glue", "trap-limiter"])]),
      [
        V("saturated-master", "Soft-clip drive before limiting for a denser, glued 808 top.",
          [
            D("trap-master-sat", "stock.saturation", { mode: "soft", driveDb: 2.5, toneHz: 7500, oversample: true, outputDb: -1, mix: 0.75 }),
            D("trap-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 90 }),
          ],
          [C("trap-master-chain", ["trap-master-sat", "trap-limiter"])]),
      ]),
  },
}
