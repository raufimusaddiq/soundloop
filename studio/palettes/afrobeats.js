// Afrobeats palette: syncopated kick/percussion, bright marimba/steel pan, warm gliding sub bass, shaker groove.
const D = (id, type, params) => ({ id, type, params })
const P = (id, patch, params) => ({ id, type: "dsl", patch, params })
const C = (id, order) => ({ id, order })
const V = (name, description, devices, chains) => ({ name, description, devices, chains })
const R = (summary, def, signatures) => ({ summary, default: def, signatures })

return {
  genre: "afrobeats",
  bpm: [96, 110],
  feel: "Syncopated 3-2 kick/percussion log-drum bounce; bright marimba hooks, 16th shaker, warm gliding sub.",
  identity: [
    "Syncopated kick with 3-2 clave feel and bouncy toms/log drum",
    "Bright marimba/steel-pan mallet lead, call-and-response 2-bar answers",
    "Warm gliding sub bass with slight tape/chorus shimmer",
  ],
  avoid: [
    "Four-on-the-floor house kick for 16 bars straight",
    "Dark trap 808 slides and empty half-time",
    "Dull closed-off top; afrobeats lives on shaker and mallet air",
  ],
  roles: {
    drums: R("Syncopated kick, 3-2 tom/log bounce, shaker and soft snare", V("afro-log-bounce",
      "Syncopated 64 Hz kick, tom pair for the 3-2 pattern, soft snare, shaker through air EQ.",
      [
        D("afro-kick", "stock.drum", { mode: "kick", pitchHz: 64, pitchDecayMs: 72, bodyDecayMs: 155, noise: 0.16, noiseDecayMs: 24, toneHz: 1450, velPitch: 2, velDecay: 0.15 }),
        D("afro-tom-hi", "stock.drum", { mode: "tom", pitchHz: 185, pitchDecayMs: 95, bodyDecayMs: 145, noise: 0.18, noiseDecayMs: 50, toneHz: 1200, velPitch: 7, velDecay: 0.35 }),
        D("afro-tom-lo", "stock.drum", { mode: "tom", pitchHz: 128, pitchDecayMs: 120, bodyDecayMs: 175, noise: 0.16, noiseDecayMs: 55, toneHz: 1050, velPitch: 6, velDecay: 0.4 }),
        D("afro-snare", "stock.drum", { mode: "snare", pitchHz: 218, pitchDecayMs: 62, bodyDecayMs: 80, noise: 0.62, noiseDecayMs: 92, toneHz: 2250, velPitch: 3, velDecay: 0.2 }),
        D("afro-shaker", "stock.drum", { mode: "hat", pitchHz: 5600, pitchDecayMs: 32, bodyDecayMs: 52, noise: 0.76, noiseDecayMs: 62, toneHz: 6900, velPitch: 3, velDecay: 0.32 }),
        D("afro-shaker-eq", "stock.eq", { hpHz: 2600, bellHz: 5400, bellGainDb: 2, bellQ: 1 }),
      ],
      [C("afro-kick-chain", ["afro-kick"]), C("afro-tom-chain", ["afro-tom-hi"]), C("afro-tom-lo-chain", ["afro-tom-lo"]), C("afro-snare-chain", ["afro-snare"]), C("afro-shaker-chain", ["afro-shaker", "afro-shaker-eq"])]),
      [
        V("amapiano-lite-log", "Softer kick, DSL clap/rim, rimshot and log-drum toms; more groove space.",
          [
            D("afro-kick-soft", "stock.drum", { mode: "kick", pitchHz: 58, pitchDecayMs: 85, bodyDecayMs: 180, noise: 0.1, noiseDecayMs: 22, toneHz: 1150, velDecay: 0.25 }),
            P("afro-clap-dsl", "clap", { cutoff: 1500, decay: 0.15, spread: 0.012, q: 2.2 }),
            D("afro-rim", "stock.drum", { mode: "snare", pitchHz: 245, pitchDecayMs: 48, bodyDecayMs: 70, noise: 0.38, noiseDecayMs: 75, toneHz: 1900, velPitch: 4, velDecay: 0.25 }),
            D("afro-log-909", "stock.drum", { mode: "tom", pitchHz: 140, pitchDecayMs: 150, bodyDecayMs: 230, noise: 0.08, noiseDecayMs: 40, toneHz: 950, velPitch: 9, velDecay: 0.5 }),
          ],
          [C("afro-kick-chain", ["afro-kick-soft"]), C("afro-clap-chain", ["afro-clap-dsl"]), C("afro-rim-chain", ["afro-rim"]), C("afro-log-chain", ["afro-log-909"])]),
        V("percussion-busy", "Extra metallic hats and shaker layers for the chorus lift.",
          [
            D("afro-hat", "stock.drum", { mode: "hat", pitchHz: 8200, pitchDecayMs: 18, bodyDecayMs: 24, noise: 0.9, noiseDecayMs: 30, toneHz: 10500, velPitch: 2, velDecay: 0.15 }),
            D("afro-hat-metal", "stock.bitcrusher", { bits: 12, downsample: 1.4, mix: 0.22 }),
            D("afro-conga", "stock.drum", { mode: "tom", pitchHz: 230, pitchDecayMs: 70, bodyDecayMs: 95, noise: 0.24, noiseDecayMs: 45, toneHz: 1650, velPitch: 8, velDecay: 0.4 }),
          ],
          [C("afro-hat-chain", ["afro-hat", "afro-hat-metal"]), C("afro-conga-chain", ["afro-conga"])]),
      ]),
    bass: R("Warm gliding sub with gentle saturation and mid presence", V("warm-glide-sub",
      "Triangle/sine sub with glide and soft saturation; bouncy offbeat phrases.",
      [
        D("afro-bass-synth", "stock.synth", { waveform: "sine", cutoffHz: 340, resonance: 0.12, attackS: 0.008, decayS: 0.3, sustain: 0.55, releaseS: 0.2, glideMs: 42, subLevel: 0.55, osc2Wave: "triangle", osc2DetuneCents: 5, osc2Level: 0.22 }),
        D("afro-bass-sat", "stock.saturation", { mode: "soft", driveDb: 2.8, toneHz: 2200, outputDb: -0.5, mix: 0.6 }),
      ],
      [C("afro-bass-chain", ["afro-bass-synth", "afro-bass-sat"])]),
      [
        V("harmonic-sub-bass", "DSL small-speaker sub with harmonics and slight punch for phone translation.",
          [
            P("afro-bass-subharm", "sub_harm", { harmonics: 0.48, drive: 1.2, tone: 850, decay: 0.55, punch: 0.35 }),
            D("afro-bass-tape", "stock.tape", { driveDb: 3, wowDepthMs: 0.35, wowRateHz: 0.4, flutterDepthMs: 0.05, flutterRateHz: 6.5, hissLevel: 0.02, toneHz: 4200 }),
          ],
          [C("afro-bass-chain", ["afro-bass-subharm", "afro-bass-tape"])]),
        V("round-fm-bass", "Plucky FM/Rhodes low bass with filter and light chorus for highlife colour.",
          [
            P("afro-bass-fm", "rhodes_tine", { index: 1.6, decay: 0.65, bell: 0.2, bark: 0.15, tremRate: 3.1, tremDepth: 0.2, bright: 0.5 }),
            D("afro-bass-chorus", "stock.chorus", { rateHz: 0.38, depthMs: 2.2, voices: 2, mix: 0.16, stereo: false }),
            D("afro-bass-lp", "stock.eq", { hpHz: 35, lpHz: 1700, bellHz: 130, bellGainDb: 1.5, bellQ: 1.2 }),
          ],
          [C("afro-bass-chain", ["afro-bass-fm", "afro-bass-chorus", "afro-bass-lp"])]),
      ]),
    keys: R("Bright marimba/steel pan, highlife guitar and organ skank", V("marimba-bounce",
      "DSL modal mallet tuned woody/bright with chorus and small room; the genre's signature hook.",
      [
        P("afro-marimba", "steel_marimba", { material: 0.42, decay: 0.75, bright: 1.3, strike: 0.42, detune: 0.6 }),
        D("afro-marimba-chorus", "stock.chorus", { rateHz: 0.55, depthMs: 3, voices: 2, mix: 0.26, stereo: true }),
        D("afro-marimba-room", "stock.reverb", { algorithm: "room", preDelayMs: 18, decayS: 1, dampingDb: 7, lowCutHz: 280, width: 1.15, mix: 0.2 }),
        D("afro-marimba-delay", "stock.delay", { time: "1/8.", feedback: 0.24, pingPong: true, hpHz: 400, lpHz: 4200, mix: 0.18 }),
      ],
      [C("afro-keys-chain", ["afro-marimba", "afro-marimba-chorus", "afro-marimba-room", "afro-marimba-delay"])]),
      [
        V("highlife-guitar-pluck", "DSL Karplus-Strong pluck with bright pick and springy decay for interlocking guitar lines.",
          [
            P("afro-guitar", "ks_pluck", { damping: 0.6, decay: 1.25, pick: 0.72 }),
            D("afro-guitar-chorus", "stock.chorus", { rateHz: 0.45, depthMs: 2.6, voices: 2, mix: 0.24, stereo: true }),
            D("afro-guitar-room", "stock.reverb", { algorithm: "room", preDelayMs: 22, decayS: 1.2, dampingDb: 6, lowCutHz: 300, width: 1.1, mix: 0.22 }),
          ],
          [C("afro-keys-chain", ["afro-guitar", "afro-guitar-chorus", "afro-guitar-room"])]),
        V("organ-skank", "DSL organ stab with short percussion decay through chorus and filter.",
          [
            P("afro-organ", "organ", { sub: 0.4, quint: 0.35, octave: 0.5, tierce: 0.38, upper: 0.28, percussion: 0.62, click: 0.45, bright: 1.18, drive: 0.4, decay: 0.2 }),
            D("afro-organ-chorus", "stock.chorus", { rateHz: 0.8, depthMs: 4.2, voices: 3, mix: 0.32, stereo: true }),
            D("afro-organ-eq", "stock.eq", { hpHz: 180, lpHz: 6800, bellHz: 900, bellGainDb: 1.5, bellQ: 1.2 }),
          ],
          [C("afro-keys-chain", ["afro-organ", "afro-organ-chorus", "afro-organ-eq"])]),
        V("stock-mallet-synth", "Stock-only triangle/sine mallet-like synth pluck through chorus and room.",
          [
            D("afro-mallet-synth", "stock.synth", { waveform: "triangle", cutoffHz: 2300, resonance: 0.18, attackS: 0.005, decayS: 0.24, sustain: 0.26, releaseS: 0.24, osc2Wave: "sine", osc2DetuneCents: 12, osc2Level: 0.35, unisonVoices: 2, unisonDetuneCents: 6, unisonSpread: 0.35, filterEnvAmount: 1800, filterDecayS: 0.2, filterSustain: 0.08 }),
            D("afro-mallet-chorus", "stock.chorus", { rateHz: 0.55, depthMs: 3, voices: 2, mix: 0.26, stereo: true }),
            D("afro-mallet-room", "stock.reverb", { algorithm: "room", preDelayMs: 18, decayS: 1, dampingDb: 7, lowCutHz: 280, width: 1.15, mix: 0.2 }),
            D("afro-mallet-delay", "stock.delay", { time: "1/8.", feedback: 0.24, pingPong: true, hpHz: 400, lpHz: 4200, mix: 0.18 }),
          ],
          [C("afro-keys-chain", ["afro-mallet-synth", "afro-mallet-chorus", "afro-mallet-room", "afro-mallet-delay"])]),
      ]),
    lead: R("Call-and-response mallet or vocal-ish flute hook, answer in 2-bar phrases", V("steel-pan-answer",
      "DSL steel pan lead with bright shimmer through delay and room, ideal for 2-bar answers.",
      [
        P("afro-lead-pan", "steel_marimba", { material: 0.85, decay: 1.15, bright: 1.45, strike: 0.35, detune: 1.2 }),
        D("afro-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.3, pingPong: true, hpHz: 450, lpHz: 5000, mix: 0.24 }),
        D("afro-lead-room", "stock.reverb", { algorithm: "room", preDelayMs: 26, decayS: 1.4, dampingDb: 6.5, lowCutHz: 300, width: 1.2, mix: 0.24 }),
      ],
      [C("afro-lead-chain", ["afro-lead-pan", "afro-lead-delay", "afro-lead-room"])]),
      [
        V("breathy-flute", "Sine/triangle flute with breath noise and gentle vibrato for call phrases.",
          [
            D("afro-lead-flute", "stock.synth", { waveform: "sine", cutoffHz: 3200, resonance: 0.1, attackS: 0.035, decayS: 0.25, sustain: 0.75, releaseS: 0.25, osc2Wave: "triangle", osc2DetuneCents: 4, osc2Level: 0.22, noiseLevel: 0.1, glideMs: 38, lfoRate: 5.6, lfoShape: "sine", lfoDest: "pitch", lfoAmount: 24 }),
            D("afro-lead-delay", "stock.delay", { time: "1/8", feedback: 0.26, pingPong: true, hpHz: 420, lpHz: 4600, mix: 0.22 }),
          ],
          [C("afro-lead-chain", ["afro-lead-flute", "afro-lead-delay"])]),
        V("guitar-lead-hook", "DSL plucked string lead with chorus and dotted delay for guitar-led hooks.",
          [
            P("afro-lead-ks", "ks_pluck", { damping: 0.54, decay: 1.5, pick: 0.78 }),
            D("afro-lead-chorus", "stock.chorus", { rateHz: 0.5, depthMs: 3.2, voices: 2, mix: 0.28, stereo: true }),
            D("afro-lead-delay", "stock.delay", { time: "1/8.", feedback: 0.28, pingPong: true, hpHz: 420, lpHz: 4800, mix: 0.24 }),
          ],
          [C("afro-lead-chain", ["afro-lead-ks", "afro-lead-chorus", "afro-lead-delay"])]),
      ]),
    texture: R("Shaker air, light chorus, room and pre-drop risers", V("shaker-air",
      "High shaker through air EQ with a small room return; place on percussion bus.",
      [
        D("afro-air-shaker", "stock.drum", { mode: "hat", pitchHz: 6400, pitchDecayMs: 28, bodyDecayMs: 46, noise: 0.68, noiseDecayMs: 58, toneHz: 7200, velPitch: 3, velDecay: 0.3 }),
        D("afro-air-eq", "stock.eq", { hpHz: 3200, bellHz: 6200, bellGainDb: 1.5, bellQ: 1 }),
        D("afro-room", "stock.reverb", { algorithm: "room", preDelayMs: 24, decayS: 1.3, dampingDb: 6, lowCutHz: 260, width: 1.2, mix: 1 }),
      ],
      [C("afro-shaker-air-chain", ["afro-air-shaker", "afro-air-eq"]), C("afro-fx-chain", ["afro-room"])]),
      [
        V("noise-riser", "DSL riser for 4/8-bar builds into the chorus.",
          [
            P("afro-riser", "noise_riser", { rise: 1.8, startHz: 280, endHz: 5200, q: 4, air: 0.45, tail: 0.05 }),
            D("afro-riser-delay", "stock.delay", { time: "1/8.", feedback: 0.26, pingPong: true, hpHz: 420, lpHz: 5200, mix: 0.24 }),
          ],
          [C("afro-fx-chain", ["afro-riser", "afro-riser-delay"])]),
        V("reverse-swell", "DSL reverse swell with room for section changes.",
          [
            P("afro-swell", "reverse_swell", { swell: 1.2, tone: 1900, air: 0.4, octave: 0.45, cut: 0.05 }),
            D("afro-swell-room", "stock.reverb", { algorithm: "room", preDelayMs: 32, decayS: 1.8, dampingDb: 6, lowCutHz: 300, width: 1.2, mix: 1 }),
          ],
          [C("afro-fx-chain", ["afro-swell", "afro-swell-room"])]),
      ]),
    bus: R("Warm glue with airy top and limiter", V("afro-glue",
      "Gentle 2:1 glue and soft saturation with -1 dBTP limiter; keep percussion airy.",
      [
        D("afro-glue", "stock.compressor", { thresholdDbfs: -16, ratio: 2.2, kneeDb: 6, attackMs: 18, releaseMs: 150, makeupDb: 1.5, mix: 0.65 }),
        D("afro-bus-sat", "stock.saturation", { mode: "soft", driveDb: 2, toneHz: 8000, outputDb: -0.5, mix: 0.55 }),
        D("afro-limiter", "stock.limiter", { inputGainDb: 0, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 110 }),
      ],
      [C("afro-master-chain", ["afro-glue", "afro-bus-sat", "afro-limiter"])]),
      [
        V("bright-master", "Tilt EQ brightening the shaker/mallet air before limiter.",
          [
            D("afro-master-eq", "stock.eq", { hpHz: 30, lpHz: 16800, bellHz: 4200, bellGainDb: 1.5, bellQ: 1.1 }),
            D("afro-limiter", "stock.limiter", { inputGainDb: 0.5, ceilingDbtp: -1, lookaheadMs: 4, releaseMs: 100 }),
          ],
          [C("afro-master-chain", ["afro-master-eq", "afro-limiter"])]),
      ]),
  },
}
